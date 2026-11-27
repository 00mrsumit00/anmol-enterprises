import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import express, { Router, Request, Response } from 'express'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import nodemailer from 'nodemailer'
import { Server as SocketIOServer } from 'socket.io'
import { OAuth2Client } from 'google-auth-library'
import { prisma } from './prisma'
import { signToken, verifyToken, authMiddleware, requireRole, requirePermission } from './auth'
import { env } from './env'
import { sendTwilioVerifyOtp, checkTwilioVerifyOtp, isTwilioLive, toE164India } from './twilio'
import { uploadImageToCloudinary, isCloudinaryConfigured } from './cloudinary'
import { calculatePricing } from './pricingEngine'
import { sendOrderInvoiceEmail } from './invoiceEmailService'
import Razorpay from 'razorpay'

// ─── UTILITIES & INITIALIZERS ────────────────────────────────────────────────

export const apiRouter = Router()
let ioInstance: SocketIOServer | null = null

export function setSocketIO(io: SocketIOServer) {
  ioInstance = io
}

// ─── ADMIN AUDIT LOGGER ───────────────────────────────────────────────────────
export async function logAdminActivity(
  req: Request,
  action: string,
  targetId: string | null | undefined,
  targetName: string | null | undefined,
  details: string
) {
  try {
    if (!req.user) return
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user.id,
        adminName: req.user.name || req.user.phone || 'Admin',
        adminRole: req.user.role,
        action,
        targetId: targetId ? String(targetId) : null,
        targetName: targetName ? String(targetName) : null,
        details,
      }
    })
    if (ioInstance) {
      ioInstance.to('admin').emit('audit_log_new')
    }
  } catch (err) {
    console.error(`Failed to record audit log for ${action}:`, err)
  }
}

// In-memory IP rate limiter tracker for OTP send requests (max 10 per IP per hour)
const ipOtpSendTracker = new Map<string, number[]>()

function checkIpOtpRateLimit(ip: string): boolean {
  if (process.env.NODE_ENV !== 'production' || ip === '127.0.0.1' || ip === '::1' || ip.includes('127.0.0.1')) {
    return true
  }
  const now = Date.now()
  const windowMs = 60 * 60 * 1000 // 1 hour window
  const maxPerIp = 10

  const timestamps = (ipOtpSendTracker.get(ip) || []).filter(t => now - t < windowMs)
  if (timestamps.length >= maxPerIp) return false
  
  timestamps.push(now)
  ipOtpSendTracker.set(ip, timestamps)
  return true
}

// In-memory rate limiter for login attempts (max 10 attempts per IP per 15 minutes)
const loginAttemptTracker = new Map<string, { count: number; firstAttempt: number }>()

function checkLoginRateLimit(ip: string): boolean {
  if (process.env.NODE_ENV !== 'production' || ip === '127.0.0.1' || ip === '::1' || ip.includes('127.0.0.1')) {
    return true
  }
  const now = Date.now()
  const windowMs = 15 * 60 * 1000 // 15 minutes
  const maxAttempts = 10

  const record = loginAttemptTracker.get(ip)
  if (!record || now - record.firstAttempt > windowMs) {
    loginAttemptTracker.set(ip, { count: 1, firstAttempt: now })
    return true
  }

  if (record.count >= maxAttempts) {
    return false
  }

  record.count++
  return true
}

function resetLoginRateLimit(ip: string): void {
  loginAttemptTracker.delete(ip)
}

// In-memory rate limiter for registration attempts (max 10 per IP per hour)
const registerAttemptTracker = new Map<string, number[]>()

function checkRegisterRateLimit(ip: string): boolean {
  if (process.env.NODE_ENV !== 'production' || ip === '127.0.0.1' || ip === '::1' || ip.includes('127.0.0.1')) {
    return true
  }
  const now = Date.now()
  const windowMs = 60 * 60 * 1000 // 1 hour
  const maxPerIp = 10

  const timestamps = (registerAttemptTracker.get(ip) || []).filter(t => now - t < windowMs)
  if (timestamps.length >= maxPerIp) return false

  timestamps.push(now)
  registerAttemptTracker.set(ip, timestamps)
  return true
}

// SSRF Defense: Validates URLs before server-side fetching
function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const hostname = parsed.hostname.toLowerCase()
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local') ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '0.0.0.0' ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('169.254.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

// Generate cryptographically secure random 6-digit OTP code using CSPRNG
function generateCsprngOtp(): string {
  const num = crypto.randomInt(100000, 1000000)
  return String(num)
}

// Send OTP via Twilio Verify Service (or fallback to dev stub)
async function sendSmsOtp(phone: string): Promise<boolean> {
  // 1. Use Twilio Verify if configured (Twilio generates and sends the code itself)
  if (isTwilioLive()) {
    const result = await sendTwilioVerifyOtp(phone)
    if (result.success) return true
    console.error('[Twilio Verify]: OTP send failed:', result.error)
    // Fall through to stub in non-production
    if (process.env.NODE_ENV === 'production') return false
  }

  // 2. Dev/test stub — log to console so developer can see the code
  console.log(`[SMS Gateway Stub]: Twilio not configured. In production, OTP would be sent to +91${phone}`)
  return true
}

// Send OTP via Brevo HTTPS API (Uses HTTPS port 443 — NEVER blocked by Render Free Tier firewall)
async function sendEmailViaBrevo(apiKey: string, toEmail: string, code: string): Promise<{ success: boolean; error?: string }> {
  try {
    const senderEmail = process.env.SMTP_USER || 'anmolenterprizes2026@gmail.com'
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey.trim(),
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        sender: {
          name: 'Anmol Enterprises',
          email: senderEmail
        },
        to: [{ email: toEmail }],
        subject: `[Anmol Enterprises] ${code} is your Email Verification Code`,
        htmlContent: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px;">
              <h2 style="color: #0c831f; margin: 0; font-size: 22px; font-weight: 800;">Anmol Enterprises — Latur</h2>
              <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Direct McCain Frozen Food Distribution</p>
            </div>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
              <p style="font-size: 13px; color: #475569; margin: 0 0 10px 0; font-weight: 600;">Your 6-Digit Email Verification Code:</p>
              <div style="font-size: 32px; font-weight: 900; letter-spacing: 6px; color: #0c831f; font-family: monospace;">
                ${code}
              </div>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin: 15px 0 0 0;">
              This code will expire in <strong>10 minutes</strong>. Please enter this code on the registration page to verify your email address. Never share this code with anyone.
            </p>
            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0 16px 0;" />
            <p style="font-size: 11px; color: #94a3b8; margin: 0; text-align: center;">
              © ${new Date().getFullYear()} Anmol Enterprises, Latur, Maharashtra. If you did not request this code, you can safely ignore this email.
            </p>
          </div>
        `
      })
    })

    const data = await res.json()
    if (!res.ok) {
      return { success: false, error: data.message || JSON.stringify(data) }
    }
    console.log(`[Brevo API]: Verification email successfully sent to ${toEmail}`)
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err.message || 'Brevo network request failed' }
  }
}

// Send OTP via Resend HTTPS API (Uses HTTPS port 443)
async function sendEmailViaResend(apiKey: string, toEmail: string, code: string): Promise<{ success: boolean; error?: string }> {
  try {
    const fromAddress = process.env.SMTP_FROM_ADDRESS || 'Anmol Enterprises <onboarding@resend.dev>'
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey.trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [toEmail],
        subject: `[Anmol Enterprises] ${code} is your Email Verification Code`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px;">
              <h2 style="color: #0c831f; margin: 0; font-size: 22px; font-weight: 800;">Anmol Enterprises — Latur</h2>
              <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Direct McCain Frozen Food Distribution</p>
            </div>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
              <p style="font-size: 13px; color: #475569; margin: 0 0 10px 0; font-weight: 600;">Your 6-Digit Email Verification Code:</p>
              <div style="font-size: 32px; font-weight: 900; letter-spacing: 6px; color: #0c831f; font-family: monospace;">
                ${code}
              </div>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin: 15px 0 0 0;">
              This code will expire in <strong>10 minutes</strong>. Please enter this code on the registration page to verify your email address.
            </p>
          </div>
        `
      })
    })

    const data = await res.json()
    if (!res.ok) {
      return { success: false, error: data.message || JSON.stringify(data) }
    }
    console.log(`[Resend API]: Verification email successfully sent to ${toEmail}`)
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err.message || 'Resend network request failed' }
  }
}

// Send OTP via standard Nodemailer SMTP (Gmail / Custom Host)
async function sendEmailViaSmtp(toEmail: string, code: string): Promise<{ success: boolean; error?: string }> {
  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim()
  const port = parseInt(process.env.SMTP_PORT || '587', 10)
  const user = (process.env.SMTP_USER || 'anmolenterprizes2026@gmail.com').trim()
  const pass = (process.env.SMTP_PASS || '').replace(/\s+/g, '')
  const from = process.env.SMTP_FROM_ADDRESS || `Anmol Enterprises <${user}>`

  if (!host || !user || !pass) {
    return { 
      success: false, 
      error: `Incomplete SMTP configuration in environment: host=${host ? 'OK' : 'MISSING'}, user=${user ? 'OK' : 'MISSING'}, pass=${pass ? 'OK' : 'MISSING'}` 
    }
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 8000, // 8s fail-fast timeout if port blocked
      socketTimeout: 8000
    })

    await transporter.sendMail({
      from,
      to: toEmail,
      subject: `[Anmol Enterprises] ${code} is your Email Verification Code`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
          <div style="text-align: center; margin-bottom: 20px;">
            <h2 style="color: #0c831f; margin: 0; font-size: 22px; font-weight: 800;">Anmol Enterprises — Latur</h2>
            <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Direct McCain Frozen Food Distribution</p>
          </div>
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
            <p style="font-size: 13px; color: #475569; margin: 0 0 10px 0; font-weight: 600;">Your 6-Digit Email Verification Code:</p>
            <div style="font-size: 32px; font-weight: 900; letter-spacing: 6px; color: #0c831f; font-family: monospace;">
              ${code}
            </div>
          </div>
          <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin: 15px 0 0 0;">
            This code will expire in <strong>10 minutes</strong>. Please enter this code on the registration page to verify your email address. Never share this code with anyone.
          </p>
          <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0 16px 0;" />
          <p style="font-size: 11px; color: #94a3b8; margin: 0; text-align: center;">
            © ${new Date().getFullYear()} Anmol Enterprises, Latur, Maharashtra. If you did not request this code, you can safely ignore this email.
          </p>
        </div>
      `
    })
    console.log(`[SMTP Nodemailer]: Verification email sent to ${toEmail}`)
    return { success: true }
  } catch (err: any) {
    const isTimeout = err.code === 'ETIMEDOUT' || err.message?.includes('timeout') || err.code === 'ECONNREFUSED'
    const note = isTimeout ? ' (Notice: Render Free Tier blocks outbound SMTP ports 25, 465, and 587. Please add BREVO_API_KEY to Render Environment variables for HTTP delivery)' : ''
    return { success: false, error: `${err.message || 'SMTP dispatch failed'}${note}` }
  }
}

// Master email OTP sender: Tries Brevo HTTPS API first, Resend second, then SMTP
async function sendEmailOtp(email: string, code: string): Promise<{ success: boolean; method?: string; error?: string }> {
  // 1. Try Brevo HTTPS API (Best for Render free tier — uses port 443)
  const brevoKey = process.env.BREVO_API_KEY || ''
  if (brevoKey && !brevoKey.includes('mock')) {
    const brevoRes = await sendEmailViaBrevo(brevoKey, email, code)
    if (brevoRes.success) return { success: true, method: 'BREVO_API' }
    console.error('[Brevo Dispatch Error]:', brevoRes.error)
  }

  // 2. Try Resend HTTPS API (Uses port 443)
  const resendKey = process.env.RESEND_API_KEY || ''
  if (resendKey && !resendKey.includes('mock')) {
    const resendRes = await sendEmailViaResend(resendKey, email, code)
    if (resendRes.success) return { success: true, method: 'RESEND_API' }
    console.error('[Resend Dispatch Error]:', resendRes.error)
  }

  // 3. Try standard SMTP (Nodemailer / Gmail)
  const smtpHost = (process.env.SMTP_HOST || 'smtp.gmail.com').trim()
  const smtpUser = (process.env.SMTP_USER || 'anmolenterprizes2026@gmail.com').trim()
  const smtpPass = (process.env.SMTP_PASS || '').replace(/\s+/g, '')
  if (smtpHost && smtpUser && smtpPass && !smtpHost.includes('mock')) {
    const smtpRes = await sendEmailViaSmtp(email, code)
    if (smtpRes.success) return { success: true, method: 'SMTP' }
    console.error('[SMTP Dispatch Error]:', smtpRes.error)
    return { success: false, method: 'SMTP', error: smtpRes.error }
  }

  // 4. In development mode with mock SMTP, stub the OTP
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[DEV OTP STUB]: 6-digit code for ${email} is ${code}`)
    return { success: true, method: 'DEV_STUB' }
  }

  return {
    success: false,
    error: 'No email service configured on Render. Render Free Tier blocks outbound SMTP ports (587/465). Please add BREVO_API_KEY (HTTP API) or SMTP credentials to your Render dashboard.'
  }
}

// ─── HEALTH CHECK (used by Railway / load balancers) ─────────────────────────

apiRouter.get('/health', async (_req: Request, res: Response) => {
  try {
    // Verify DB connection is live — not just that the process is running
    await prisma.$queryRaw`SELECT 1`
    return res.json({
      status: 'ok',
      db: 'connected',
      app: process.env.NEXT_PUBLIC_APP_NAME || 'Anmol Enterprises',
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    console.error('[Health] DB connection failed:', err)
    return res.status(503).json({ status: 'error', db: 'disconnected' })
  }
})

function generateOrderNumber() {
  const today = new Date()
  const year = today.getFullYear()
  const month = String(today.getMonth() + 1).padStart(2, '0')
  const day = String(today.getDate()).padStart(2, '0')
  const randomStr = Math.floor(1000 + Math.random() * 9000)
  return `ORD-${year}${month}${day}-${randomStr}`
}

// Send transactional SMS notification (console stub — extend with Twilio Messaging API if needed)
async function mockSendSMS(phone: string, message: string) {
  try {
    // Twilio Verify is for OTP only; transactional SMS requires Twilio Programmable Messaging.
    // For now, log to console. Upgrade to Twilio Messaging API when a phone number is provisioned.
    console.log(`[SMS Notification to ${phone}]: ${message}`)
  } catch (err) {
    console.error(`[SMS Dispatch Error for ${phone}]:`, err)
  }
}

// Mock PWA push
function mockSendPushNotification(title: string, body: string) {
  console.log(`[FCM PWA Push Notification]: ${title} - ${body}`)
  if (ioInstance) {
    ioInstance.emit('pwa_push', { title, body })
  }
}

// ─── OTP SMS VERIFICATION ENDPOINTS ──────────────────────────────────────────

const otpSendSchema = z.object({
  phone: z.string().min(10, 'Valid 10-digit mobile number required').regex(/^\+?91?\d{10}$|^\d{10}$/, 'Please enter a valid 10-digit mobile number'),
  purpose: z.enum(['SIGNUP', 'GUEST_CHECKOUT']),
})

apiRouter.post('/otp/send', async (req: Request, res: Response) => {
  try {
    const { phone, purpose } = otpSendSchema.parse(req.body)
    
    let cleanPhone = phone.replace(/\D/g, '')
    if (cleanPhone.length > 10 && cleanPhone.startsWith('91')) {
      cleanPhone = cleanPhone.substring(2)
    }

    // 1. If purpose is SIGNUP, verify mobile number is not already registered
    if (purpose === 'SIGNUP') {
      const existingUser = await prisma.user.findUnique({
        where: { phone: cleanPhone }
      })
      if (existingUser) {
        return res.status(400).json({
          error: 'This mobile number is already registered to an account. Please sign in instead.',
          alreadyRegistered: true
        })
      }
    }

    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1'
    if (!checkIpOtpRateLimit(clientIp)) {
      return res.status(429).json({
        error: 'Too many OTP requests from this IP address. Please try again after 1 hour.',
        retryAfterSeconds: 3600
      })
    }

    // Rate limit per phone: max 3 requests in 10 minutes
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000)
    const recentSendCount = await prisma.otpVerification.count({
      where: {
        phone: cleanPhone,
        createdAt: { gte: tenMinutesAgo }
      }
    })

    if (recentSendCount >= 3) {
      return res.status(429).json({
        error: 'Rate limit exceeded. Maximum 3 OTP requests allowed per 10 minutes for this mobile number.',
        retryAfterSeconds: 600
      })
    }

    // With Twilio Verify, Twilio generates and sends the OTP code itself.
    // We store a DB marker record for rate-limiting and audit only.
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000) // 10 minutes

    // Store marker record — otpHash is a sentinel value since Twilio owns the code
    await prisma.otpVerification.create({
      data: {
        phone: cleanPhone,
        otpHash: isTwilioLive() ? 'TWILIO_VERIFY' : await bcrypt.hash('000000', 4),
        purpose,
        expiresAt,
        attempts: 0,
        maxAttempts: 5,
        verified: false,
      }
    })

    // Dispatch OTP via Twilio Verify (Twilio generates and delivers the code)
    const sent = await sendSmsOtp(cleanPhone)
    if (!sent && process.env.NODE_ENV === 'production') {
      return res.status(500).json({ error: 'Failed to send OTP. Please try again.' })
    }

    return res.json({
      message: 'Verification OTP sent successfully',
      expiresAt: expiresAt.toISOString(),
      cooldownSeconds: 60
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Send OTP error:', error)
    return res.status(500).json({ error: 'Failed to send OTP verification code' })
  }
})

const otpVerifySchema = z.object({
  phone: z.string().min(10),
  code: z.string().length(6, 'OTP must be exactly 6 digits'),
  purpose: z.enum(['SIGNUP', 'GUEST_CHECKOUT']),
})

apiRouter.post('/otp/verify', async (req: Request, res: Response) => {
  try {
    const { phone, code, purpose } = otpVerifySchema.parse(req.body)

    let cleanPhone = phone.replace(/\D/g, '')
    if (cleanPhone.length > 10 && cleanPhone.startsWith('91')) {
      cleanPhone = cleanPhone.substring(2)
    }

    // Dev test code: 123456 only works in non-production when Twilio is not live
    const isDevTestCode = !env.isProd && !isTwilioLive() && code === '123456'

    // Look up most recent unexpired, unverified OTP marker record (for rate limiting)
    const otpRecord = await prisma.otpVerification.findFirst({
      where: {
        phone: cleanPhone,
        purpose,
        verified: false,
        expiresAt: { gte: new Date() }
      },
      orderBy: { createdAt: 'desc' }
    })

    if (!otpRecord && !isDevTestCode) {
      return res.status(400).json({ error: 'Invalid or expired OTP code. Please request a new OTP.' })
    }

    if (otpRecord && otpRecord.attempts >= otpRecord.maxAttempts && !isDevTestCode) {
      await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: { expiresAt: new Date() }
      })
      return res.status(400).json({ error: 'Maximum verification attempts exceeded. Please request a new OTP.' })
    }

    let isValid = false

    if (isDevTestCode) {
      // Dev-mode bypass: accept 123456 when Twilio is not live
      isValid = true
    } else if (isTwilioLive()) {
      // Twilio Verify: let Twilio validate the code the user entered
      const result = await checkTwilioVerifyOtp(cleanPhone, code)
      if (!result.success && result.status === 'expired') {
        // Expire the DB record too
        if (otpRecord) {
          await prisma.otpVerification.update({ where: { id: otpRecord.id }, data: { expiresAt: new Date() } })
        }
        return res.status(400).json({ error: 'OTP expired. Please request a new code.' })
      }
      isValid = result.success
    }

    if (!isValid) {
      if (otpRecord) {
        const updatedOtp = await prisma.otpVerification.update({
          where: { id: otpRecord.id },
          data: {
            attempts: { increment: 1 }
          }
        })

        if (updatedOtp.attempts >= otpRecord.maxAttempts) {
          await prisma.otpVerification.update({
            where: { id: otpRecord.id },
            data: { expiresAt: new Date() }
          })
          return res.status(400).json({ error: 'Invalid OTP code. Maximum attempts exceeded — OTP invalidated. Request a new OTP.' })
        }

        return res.status(400).json({ error: `Invalid OTP code. ${otpRecord.maxAttempts - updatedOtp.attempts} attempts remaining.` })
      }
      return res.status(400).json({ error: 'Invalid OTP code.' })
    }

    // Mark DB marker record as verified
    if (otpRecord) {
      await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: { verified: true }
      })
    }

    // If user exists, update phoneVerified status
    const existingUser = await prisma.user.findUnique({ where: { phone: cleanPhone } })
    if (existingUser) {
      await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          phoneVerified: true,
          phoneVerifiedAt: new Date()
        }
      })
    }

    // Generate short-lived (15 min) scoped verification proof token
    const jwtSecret = env.JWT_SECRET
    const phoneOtpToken = jwt.sign(
      {
        phone: cleanPhone,
        purpose,
        verified: true,
        type: 'PHONE_VERIFICATION_PROOF'
      },
      jwtSecret,
      { expiresIn: '15m' }
    )

    return res.json({
      message: 'Phone number verified successfully',
      phoneOtpToken,
      phone: cleanPhone,
      verified: true
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Verify OTP error:', error)
    return res.status(500).json({ error: 'Failed to verify OTP code' })
  }
})

// ─── EMAIL OTP ENDPOINTS ───────────────────────────────────────────────────

const otpEmailSendSchema = z.object({
  email: z.string().email('Valid email address required'),
  purpose: z.enum(['SIGNUP', 'GUEST_CHECKOUT']),
})

apiRouter.post('/otp/send-email', async (req: Request, res: Response) => {
  try {
    const { email, purpose } = otpEmailSendSchema.parse(req.body)
    const cleanEmail = email.toLowerCase().trim()

    // 1. If purpose is SIGNUP, verify email is not already registered
    if (purpose === 'SIGNUP') {
      const existingUser = await prisma.user.findUnique({
        where: { email: cleanEmail }
      })
      if (existingUser) {
        return res.status(400).json({
          error: 'This email address is already registered to an account. Please sign in instead.',
          alreadyRegistered: true
        })
      }
    }

    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1'
    if (!checkIpOtpRateLimit(clientIp)) {
      return res.status(429).json({
        error: 'Too many OTP requests from this IP address. Please try again after 1 hour.',
        retryAfterSeconds: 3600
      })
    }

    // Rate limit per email: max 3 requests in 10 minutes
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000)
    const recentSendCount = await prisma.otpVerification.count({
      where: {
        email: cleanEmail,
        channel: 'EMAIL',
        createdAt: { gte: tenMinutesAgo }
      }
    })

    if (recentSendCount >= 3) {
      return res.status(429).json({
        error: 'Rate limit exceeded. Maximum 3 OTP requests allowed per 10 minutes for this email address.',
        retryAfterSeconds: 600
      })
    }

    // Generate cryptographic random 6-digit code (CSPRNG)
    const rawCode = generateCsprngOtp()

    // Hash before storing — NEVER store or log plaintext OTP code
    const otpHash = await bcrypt.hash(rawCode, 10)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000) // 10 minutes expiry

    await prisma.otpVerification.create({
      data: {
        email: cleanEmail,
        channel: 'EMAIL',
        otpHash,
        purpose,
        expiresAt,
        attempts: 0,
        maxAttempts: 5,
        verified: false,
      }
    })

    // Send email OTP via configured provider (Brevo HTTPS / Resend HTTPS / SMTP)
    const sendResult = await sendEmailOtp(cleanEmail, rawCode)

    if (!sendResult.success) {
      console.error('[Send Email OTP Failed]:', sendResult.error)
      return res.status(500).json({
        error: `Could not send verification email: ${sendResult.error}`
      })
    }

    return res.json({
      message: 'Verification email OTP sent successfully',
      expiresAt: expiresAt.toISOString(),
      cooldownSeconds: 60,
      method: sendResult.method
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Send Email OTP error:', error)
    return res.status(500).json({ error: 'Failed to send email OTP verification code' })
  }
})

// ─── EMAIL DIAGNOSTICS ENDPOINT (Restricted to Super Admin) ──────────────
apiRouter.get('/otp/diagnostics', authMiddleware, requireRole(['SUPER_ADMIN']), async (_req: Request, res: Response) => {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com'
  const port = process.env.SMTP_PORT || '587'
  const user = process.env.SMTP_USER || 'anmolenterprizes2026@gmail.com'
  const passConfigured = process.env.SMTP_PASS ? 'CONFIGURED' : 'NOT_SET'
  const brevoKey = process.env.BREVO_API_KEY ? 'CONFIGURED' : 'NOT_SET'
  const resendKey = process.env.RESEND_API_KEY ? 'CONFIGURED' : 'NOT_SET'

  return res.json({
    status: 'online',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV,
    config: {
      brevoApiKey: brevoKey,
      resendApiKey: resendKey,
      smtpHost: host,
      smtpPort: port,
      smtpUser: user,
      smtpPass: passConfigured,
      fromAddress: process.env.SMTP_FROM_ADDRESS || 'Anmol Enterprises <anmolenterprizes2026@gmail.com>'
    },
    recommendation: brevoKey === 'CONFIGURED' 
      ? 'Brevo HTTPS API is active! Outbound email uses HTTPS (port 443).' 
      : 'Using SMTP. If you experience connection timeouts on Render, configure BREVO_API_KEY.'
  })
})

const otpEmailVerifySchema = z.object({
  email: z.string().email('Valid email address required'),
  code: z.string().length(6, 'OTP must be exactly 6 digits'),
  purpose: z.enum(['SIGNUP', 'GUEST_CHECKOUT']),
})

apiRouter.post('/otp/verify-email', async (req: Request, res: Response) => {
  try {
    const { email, code, purpose } = otpEmailVerifySchema.parse(req.body)
    const cleanEmail = email.toLowerCase().trim()

    // Look up most recent unexpired, unverified Email OTP record
    const otpRecord = await prisma.otpVerification.findFirst({
      where: {
        email: cleanEmail,
        channel: 'EMAIL',
        purpose,
        verified: false,
        expiresAt: { gte: new Date() }
      },
      orderBy: { createdAt: 'desc' }
    })

    if (!otpRecord) {
      return res.status(400).json({ error: 'Invalid or expired Email OTP code. Please request a new OTP.' })
    }

    // Invalidate if maximum attempts reached
    if (otpRecord.attempts >= otpRecord.maxAttempts) {
      await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: { expiresAt: new Date() }
      })
      return res.status(400).json({ error: 'Maximum verification attempts exceeded. Please request a new OTP.' })
    }

    // In development mode with mock SMTP gateway, allow '123456' as developer test code
    const smtpHost = process.env.SMTP_HOST || ''
    const isMockSmtp = !smtpHost || smtpHost.toLowerCase().includes('mock') || smtpHost.toLowerCase().includes('placeholder')
    const isDevTestCode = (process.env.NODE_ENV !== 'production' && isMockSmtp && code === '123456')

    const isValid = isDevTestCode || (await bcrypt.compare(code, otpRecord.otpHash))

    if (!isValid) {
      const updatedOtp = await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: {
          attempts: { increment: 1 }
        }
      })

      if (updatedOtp.attempts >= otpRecord.maxAttempts) {
        await prisma.otpVerification.update({
          where: { id: otpRecord.id },
          data: { expiresAt: new Date() }
        })
        return res.status(400).json({ error: 'Invalid Email OTP code. Maximum attempts exceeded — OTP invalidated. Request a new OTP.' })
      }

      return res.status(400).json({ error: `Invalid Email OTP code. ${otpRecord.maxAttempts - updatedOtp.attempts} attempts remaining.` })
    }

    // Mark OTP record as verified
    await prisma.otpVerification.update({
      where: { id: otpRecord.id },
      data: { verified: true }
    })

    // If user exists, update emailVerified status
    const existingUser = await prisma.user.findUnique({ where: { email: cleanEmail } })
    if (existingUser) {
      await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          emailVerified: true,
          emailVerifiedAt: new Date()
        }
      })
    }

    // Generate short-lived (15 min) scoped verification proof token
    const jwtSecret = env.JWT_SECRET
    const emailOtpToken = jwt.sign(
      {
        email: cleanEmail,
        purpose,
        verified: true,
        type: 'EMAIL_VERIFICATION_PROOF'
      },
      jwtSecret,
      { expiresIn: '15m' }
    )

    return res.json({
      message: 'Email address verified successfully',
      emailOtpToken,
      email: cleanEmail,
      verified: true
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Verify Email OTP error:', error)
    return res.status(500).json({ error: 'Failed to verify email OTP code' })
  }
})

// ─── AUTHENTICATION ROUTES ───────────────────────────────────────────────────

function getZodErrorMessage(error: z.ZodError): string {
  if (error.issues && error.issues.length > 0) {
    return error.issues[0].message
  }
  if ((error as any).errors && (error as any).errors.length > 0) {
    return getZodErrorMessage(error)
  }
  return 'Invalid input data'
}

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/i

const registerSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Valid email address required'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  phone: z.string().optional(),
  phoneOtpToken: z.string().optional(),
  emailOtpToken: z.string().optional(),
  isB2B: z.boolean().optional(),
  businessName: z.string().optional(),
  businessType: z.string().optional(),
  gstin: z.string().optional().refine(val => !val || !val.trim() || GSTIN_REGEX.test(val.trim()), {
    message: 'Invalid GSTIN format. Expected 15-character Indian GSTIN (e.g. 27ABCDE1234F1Z5)'
  }),
  fssaiNumber: z.string().optional(),
  monthlyVolumeEst: z.string().optional(),
  businessAddress: z.string().optional(),
})

// ─── AUTHENTICATION CHECK ENDPOINT (Verify Uniqueness) ────────────────────────
apiRouter.get('/auth/check-exists', async (req: Request, res: Response) => {
  try {
    const rawEmail = typeof req.query.email === 'string' ? req.query.email.toLowerCase().trim() : null
    let rawPhone = typeof req.query.phone === 'string' ? req.query.phone.replace(/\D/g, '') : null
    if (rawPhone && rawPhone.length > 10 && rawPhone.startsWith('91')) {
      rawPhone = rawPhone.substring(2)
    }

    let emailExists = false
    let phoneExists = false

    if (rawEmail && rawEmail.includes('@')) {
      const existingEmail = await prisma.user.findUnique({
        where: { email: rawEmail },
        select: { id: true, email: true, name: true }
      })
      emailExists = !!existingEmail
    }

    if (rawPhone && rawPhone.length === 10) {
      const existingPhone = await prisma.user.findUnique({
        where: { phone: rawPhone },
        select: { id: true, phone: true }
      })
      phoneExists = !!existingPhone
    }

    return res.json({
      exists: emailExists || phoneExists,
      emailExists,
      phoneExists,
      message: emailExists
        ? 'This email address is already registered. Please sign in instead.'
        : (phoneExists ? 'This mobile number is already registered.' : 'Available')
    })
  } catch (error) {
    console.error('Check user exists error:', error)
    return res.status(500).json({ error: 'Failed to verify account uniqueness' })
  }
})

apiRouter.post('/auth/register', async (req: Request, res: Response) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1'
    if (!checkRegisterRateLimit(clientIp)) {
      return res.status(429).json({
        error: 'Too many account registration requests from this IP address. Please try again after 1 hour.',
        retryAfterSeconds: 3600
      })
    }

    const data = registerSchema.parse(req.body)
    const cleanEmail = data.email.toLowerCase().trim()

    // 1. Check if email is already registered
    const existingEmailUser = await prisma.user.findUnique({
      where: { email: cleanEmail }
    })
    if (existingEmailUser) {
      return res.status(400).json({ error: 'This email is already registered. Please login instead.' })
    }

    // 2. Normalize optional phone if provided
    let cleanPhone: string | null = null
    if (data.phone && data.phone.trim()) {
      cleanPhone = data.phone.replace(/\D/g, '')
      if (cleanPhone.length > 10 && cleanPhone.startsWith('91')) {
        cleanPhone = cleanPhone.substring(2)
      }
      if (cleanPhone.length === 10) {
        const existingPhoneUser = await prisma.user.findUnique({
          where: { phone: cleanPhone }
        })
        if (existingPhoneUser) {
          return res.status(400).json({ error: 'This mobile number is already linked to another account.' })
        }
      } else {
        cleanPhone = null
      }
    }

    // 3. Verify Email verification proof token if supplied
    const emailProofHeader = (req.headers['x-email-otp-token'] || data.emailOtpToken) as string | undefined
    let isEmailVerified = false

    if (emailProofHeader) {
      try {
        const decoded = jwt.verify(emailProofHeader, env.JWT_SECRET) as any
        if (
          decoded &&
          decoded.type === 'EMAIL_VERIFICATION_PROOF' &&
          decoded.purpose === 'SIGNUP' &&
          decoded.verified === true &&
          decoded.email === cleanEmail
        ) {
          isEmailVerified = true
        }
      } catch (e) {}
    }

    const passwordHash = await bcrypt.hash(data.password, 10)
    
    // First user is Admin
    const totalUsers = await prisma.user.count()
    const role = totalUsers === 0 ? 'ADMIN' : 'CUSTOMER'

    // Create user and BusinessProfile if B2B (Initial credit is ₹0 until Admin verifies and enables credit)
    const user = await prisma.user.create({
      data: {
        name: data.name,
        email: cleanEmail,
        phone: cleanPhone,
        passwordHash,
        role,
        emailVerified: isEmailVerified,
        emailVerifiedAt: isEmailVerified ? new Date() : null,
        phoneVerified: false,
        businessName: data.isB2B ? (data.businessName || 'Business Partner') : null,
        isB2B: data.isB2B || false,
        isCreditEnabled: false,
        creditLimit: 0,
        businessProfile: data.isB2B ? {
          create: {
            businessName: data.businessName || 'Business Partner',
            businessType: data.businessType || 'OTHER',
            gstin: data.gstin || null,
            fssaiNumber: data.fssaiNumber || null,
            monthlyVolumeEst: data.monthlyVolumeEst || '< 50kg',
            businessAddress: data.businessAddress || null,
            verificationStatus: 'VERIFIED',
            creditTier: 'BRONZE',
          }
        } : undefined
      },
      include: {
        businessProfile: true
      }
    })

    const token = signToken(user.id, user.role)
    
    res.cookie('token', token, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production', // HTTPS-only in prod
      sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    })

    return res.status(201).json({
      message: 'Registration successful',
      user: {
        id: user.id,
        name: user.name,
        phone: user.phone,
        role: user.role,
        isB2B: user.isB2B,
        businessName: user.businessName,
        creditLimit: user.creditLimit,
        creditUsed: user.creditUsed,
        businessProfile: user.businessProfile,
      }
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Registration error:', error)
    return res.status(500).json({ error: 'Internal server error during registration' })
  }
})

const loginSchema = z.object({
  identifier: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
  password: z.string().min(1, 'Password required'),
})

apiRouter.post('/auth/login', async (req: Request, res: Response) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1'
    if (!checkLoginRateLimit(clientIp)) {
      return res.status(429).json({
        error: 'Too many failed login attempts from this IP address. Please wait 15 minutes before trying again.',
        retryAfterSeconds: 900
      })
    }

    const data = loginSchema.parse(req.body)
    const rawIdentifier = (data.identifier || data.email || data.phone || '').trim()

    if (!rawIdentifier) {
      return res.status(400).json({ error: 'Please enter your email address or mobile number' })
    }

    let user = null

    if (rawIdentifier.includes('@')) {
      // Login via email address
      const cleanEmail = rawIdentifier.toLowerCase()
      user = await prisma.user.findUnique({
        where: { email: cleanEmail },
        include: { businessProfile: true }
      })
    } else {
      // Login via phone number
      let cleanPhone = rawIdentifier.replace(/\D/g, '')
      if (cleanPhone.length > 10 && cleanPhone.startsWith('91')) {
        cleanPhone = cleanPhone.substring(2)
      }
      if (cleanPhone.length === 10) {
        user = await prisma.user.findUnique({
          where: { phone: cleanPhone },
          include: { businessProfile: true }
        })
      }
    }

    // Fallback: If not found yet, try finding by email or phone directly
    if (!user) {
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: rawIdentifier.toLowerCase() },
            { phone: rawIdentifier }
          ]
        },
        include: { businessProfile: true }
      })
    }

    if (!user || !user.passwordHash || !(await bcrypt.compare(data.password, user.passwordHash))) {
      return res.status(400).json({ error: 'Invalid email/phone or password' })
    }

    if (!user.isActive) {
      return res.status(403).json({ error: 'This account has been deactivated. Please contact support.' })
    }

    // Clear rate limit on successful authentication
    resetLoginRateLimit(clientIp)

    const token = signToken(user.id, user.role)
    
    res.cookie('token', token, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production', // HTTPS-only in prod
      sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    })

    return res.json({
      message: 'Login successful',
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        isB2B: user.isB2B,
        businessName: user.businessName,
        creditLimit: user.creditLimit,
        creditUsed: user.creditUsed,
        businessProfile: user.businessProfile,
      }
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Login error:', error)
    return res.status(500).json({ error: 'Internal server error during login' })
  }
})

// ─── GOOGLE OAUTH SIGN-IN ENDPOINT ─────────────────────────────────────────

const googleAuthSchema = z.object({
  idToken: z.string().min(1, 'Google ID Token required'),
})

apiRouter.post('/auth/google', async (req: Request, res: Response) => {
  try {
    const { idToken } = googleAuthSchema.parse(req.body)
    const clientId = process.env.GOOGLE_CLIENT_ID || ''

    if (!clientId) {
      return res.status(500).json({ error: 'Google OAuth Client ID is not configured in environment variables (GOOGLE_CLIENT_ID).' })
    }

    const googleClient = new OAuth2Client(clientId)
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: clientId
    })

    const payload = ticket.getPayload()
    if (!payload || !payload.email) {
      return res.status(400).json({ error: 'Invalid Google authentication token' })
    }

    if (!payload.email_verified) {
      return res.status(400).json({ error: 'Google account email is not verified by Google.' })
    }

    const email = payload.email.toLowerCase().trim()

    // Find existing User by email
    let user = await prisma.user.findUnique({
      where: { email },
      include: { businessProfile: true }
    })

    if (user) {
      if (!user.isActive) {
        return res.status(403).json({ error: 'This account has been deactivated. Please contact support.' })
      }
      // User exists! Link Google login & mark email verified
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          emailVerified: true,
          emailVerifiedAt: user.emailVerifiedAt || new Date(),
          authProvider: user.authProvider === 'LOCAL' ? 'GOOGLE_LINKED' : user.authProvider,
          name: user.name || payload.name || 'User'
        },
        include: { businessProfile: true }
      })
    } else {
      // Create new Google user record (phone & passwordHash null)
      const totalUsers = await prisma.user.count()
      const role = totalUsers === 0 ? 'ADMIN' : 'CUSTOMER'

      user = await prisma.user.create({
        data: {
          name: payload.name || 'Google User',
          email,
          phone: null,
          passwordHash: null,
          role,
          authProvider: 'GOOGLE',
          emailVerified: true,
          emailVerifiedAt: new Date(),
        },
        include: { businessProfile: true }
      })
    }

    // Issue standard JWT session cookie
    const token = signToken(user.id, user.role)
    res.cookie('token', token, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    })

    return res.json({
      message: 'Logged in with Google successfully',
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        isB2B: user.isB2B,
        businessName: user.businessName,
        emailVerified: user.emailVerified,
        phoneVerified: user.phoneVerified,
        businessProfile: user.businessProfile,
      }
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Google Auth Error:', error)
    return res.status(400).json({ error: 'Google Sign-In verification failed. Please try again.' })
  }
})

apiRouter.all(['/auth/logout', '/auth/signout'], (req: Request, res: Response) => {
  const isProd = process.env.NODE_ENV === 'production'
  
  // 1. Clear with matching options
  res.clearCookie('token', {
    path: '/',
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'strict' : 'lax'
  })

  // 2. Also clear default path
  res.clearCookie('token')

  // 3. Overwrite cookie with immediate epoch expiry to guarantee removal
  res.cookie('token', '', {
    path: '/',
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'strict' : 'lax',
    expires: new Date(0),
    maxAge: 0
  })

  // 4. Clear any other potential session cookies
  res.clearCookie('session', { path: '/' })
  res.cookie('session', '', { path: '/', expires: new Date(0), maxAge: 0 })

  return res.json({ success: true, message: 'Logged out successfully' })
})

apiRouter.get('/auth/me', authMiddleware, (req: Request, res: Response) => {
  return res.json({ user: req.user })
})

// ─── IN-MEMORY CATALOG CACHE FOR ULTRA-FAST READ PERFORMANCE ───────────────────
let cachedCategories: any = null
let cachedCategoriesTime = 0

let cachedProducts: any = null
let cachedProductsTime = 0

const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000 // 30 minutes in-memory cache (auto-invalidated on admin mutations)

export function invalidateCatalogCache() {
  cachedCategories = null
  cachedCategoriesTime = 0
  cachedProducts = null
  cachedProductsTime = 0
}

apiRouter.get('/categories', async (req: Request, res: Response) => {
  try {
    const now = Date.now()
    if (cachedCategories && (now - cachedCategoriesTime < CATALOG_CACHE_TTL_MS)) {
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
      return res.json(cachedCategories)
    }

    const categories = await prisma.category.findMany({
      where: { isActive: true },
      include: {
        _count: {
          select: {
            products: {
              where: { isActive: true }
            }
          }
        }
      },
      orderBy: { sortOrder: 'asc' }
    })
    cachedCategories = categories
    cachedCategoriesTime = now

    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
    return res.json(categories)
  } catch (error) {
    console.error('Fetch categories error:', error)
    return res.status(500).json({ error: 'Failed to fetch categories' })
  }
})

// ─── ADMIN CATEGORIES MANAGEMENT ──────────────────────────────────────────

apiRouter.get('/admin/categories', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const categories = await prisma.category.findMany({
      include: {
        _count: { select: { products: true } }
      },
      orderBy: { sortOrder: 'asc' }
    })
    return res.json(categories)
  } catch (error) {
    console.error('Fetch admin categories error:', error)
    return res.status(500).json({ error: 'Failed to fetch categories' })
  }
})

apiRouter.post('/admin/categories', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const { name, emoji, sortOrder } = req.body
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Category name is required' })
    }

    const cleanName = name.trim()
    let slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
    if (!slug) slug = `cat-${Date.now()}`

    const existing = await prisma.category.findFirst({
      where: {
        OR: [
          { name: { equals: cleanName, mode: 'insensitive' } },
          { slug }
        ]
      }
    })

    if (existing) {
      return res.status(409).json({ error: 'A category with this name or slug already exists.' })
    }

    const category = await prisma.category.create({
      data: {
        name: cleanName,
        slug,
        emoji: emoji && typeof emoji === 'string' ? emoji.trim() : '📦',
        sortOrder: typeof sortOrder === 'number' ? sortOrder : 0,
        isActive: true,
      }
    })

    // Invalidate caches
    invalidateCatalogCache()

    return res.status(201).json({ success: true, message: `Category "${cleanName}" created successfully`, category })
  } catch (error: any) {
    console.error('Create category error:', error)
    return res.status(500).json({ error: error.message || 'Failed to create category' })
  }
})

apiRouter.put('/admin/categories/:id', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const { name, emoji, sortOrder, isActive } = req.body

    const existing = await prisma.category.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ error: 'Category not found' })
    }

    let slug = existing.slug
    if (name && name.trim() && name.trim() !== existing.name) {
      slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
      const clash = await prisma.category.findFirst({
        where: {
          id: { not: id },
          OR: [{ name: { equals: name.trim(), mode: 'insensitive' } }, { slug }]
        }
      })
      if (clash) return res.status(409).json({ error: 'Another category with this name already exists.' })
    }

    const updated = await prisma.category.update({
      where: { id },
      data: {
        ...(name && { name: name.trim(), slug }),
        ...(emoji !== undefined && { emoji: emoji.trim() || '📦' }),
        ...(sortOrder !== undefined && { sortOrder: Number(sortOrder) }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
      }
    })

    invalidateCatalogCache()
    return res.json({ success: true, message: 'Category updated successfully', category: updated })
  } catch (error: any) {
    console.error('Update category error:', error)
    return res.status(500).json({ error: error.message || 'Failed to update category' })
  }
})

apiRouter.delete('/admin/categories/:id', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const category = await prisma.category.findUnique({
      where: { id },
      include: { _count: { select: { products: true } } }
    })
    if (!category) return res.status(404).json({ error: 'Category not found' })

    if (category._count.products > 0) {
      // Soft-deactivate if products are attached
      await prisma.category.update({
        where: { id },
        data: { isActive: false }
      })
      invalidateCatalogCache()
      return res.json({ success: true, message: `Category deactivated (contains ${category._count.products} products)` })
    }

    await prisma.category.delete({ where: { id } })
    invalidateCatalogCache()
    return res.json({ success: true, message: 'Category deleted successfully' })
  } catch (error: any) {
    console.error('Delete category error:', error)
    return res.status(500).json({ error: error.message || 'Failed to delete category' })
  }
})

// ─── ADMIN REPORTS & ANALYTICS ─────────────────────────────────────────────

apiRouter.get('/admin/reports', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const { range = '30days', startDate, endDate } = req.query as { range?: string; startDate?: string; endDate?: string }

    let dateFilter: any = {}
    const now = new Date()

    if (startDate && endDate) {
      dateFilter = {
        createdAt: {
          gte: new Date(startDate),
          lte: new Date(endDate)
        }
      }
    } else if (range === 'today') {
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      dateFilter = { createdAt: { gte: startOfDay } }
    } else if (range === '7days') {
      const past7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
      dateFilter = { createdAt: { gte: past7 } }
    } else if (range === '30days') {
      const past30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
      dateFilter = { createdAt: { gte: past30 } }
    } else if (range === 'year') {
      const startOfYear = new Date(now.getFullYear(), 0, 1)
      dateFilter = { createdAt: { gte: startOfYear } }
    }

    const orders = await prisma.order.findMany({
      where: dateFilter,
      include: {
        items: {
          include: {
            product: {
              select: { imageUrl: true, category: { select: { name: true } } }
            },
            variant: {
              select: { unitCost: true }
            }
          }
        },
        user: {
          select: { id: true, name: true, isB2B: true, businessProfile: { select: { businessName: true } } }
        }
      },
      orderBy: { createdAt: 'desc' }
    })

    // Fetch Inventory Batches for Purchases & Inward Restocks
    const batches = await prisma.inventoryBatch.findMany({
      where: dateFilter,
      include: {
        variant: {
          include: {
            product: { select: { name: true, category: { select: { name: true } } } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    })

    const totalOrders = orders.length
    let totalRevenue = 0
    let b2bRevenue = 0
    let retailRevenue = 0
    let deliveredCount = 0
    let cancelledCount = 0
    let estimatedCOGS = 0

    const statusCounts: Record<string, number> = {}
    const paymentMethodCounts: Record<string, { count: number; total: number }> = {}
    const dailyMap: Record<string, { date: string; revenue: number; orders: number }> = {}
    const productSalesMap: Record<string, { name: string; quantity: number; revenue: number; imageUrl?: string | null; category?: string }> = {}
    const categorySalesMap: Record<string, number> = {}
    let totalUnitsSold = 0

    for (const order of orders) {
      const isDelivered = order.status === 'DELIVERED'
      const isCancelled = order.status === 'CANCELLED'

      if (isDelivered) deliveredCount++
      if (isCancelled) cancelledCount++

      statusCounts[order.status] = (statusCounts[order.status] || 0) + 1

      // Count revenue & COGS for non-cancelled orders
      if (!isCancelled) {
        totalRevenue += order.totalAmount
        if (order.user?.isB2B || order.businessName) {
          b2bRevenue += order.totalAmount
        } else {
          retailRevenue += order.totalAmount
        }

        // Payment method breakdown
        const pm = order.paymentMethod || 'OTHER'
        if (!paymentMethodCounts[pm]) paymentMethodCounts[pm] = { count: 0, total: 0 }
        paymentMethodCounts[pm].count++
        paymentMethodCounts[pm].total += order.totalAmount

        // Daily trend
        const dayKey = order.createdAt.toISOString().slice(0, 10)
        if (!dailyMap[dayKey]) dailyMap[dayKey] = { date: dayKey, revenue: 0, orders: 0 }
        dailyMap[dayKey].revenue += order.totalAmount
        dailyMap[dayKey].orders += 1

        // Item breakdown & COGS calculation
        for (const item of order.items) {
          const pName = item.productName || 'McCain Item'
          const img = (item as any).product?.imageUrl || null
          const cat = (item as any).product?.category?.name || 'General'

          if (!productSalesMap[pName]) {
            productSalesMap[pName] = { name: pName, quantity: 0, revenue: 0, imageUrl: img, category: cat }
          }
          productSalesMap[pName].quantity += item.quantity
          productSalesMap[pName].revenue += item.lineTotal
          if (img && !productSalesMap[pName].imageUrl) productSalesMap[pName].imageUrl = img

          categorySalesMap[cat] = (categorySalesMap[cat] || 0) + item.lineTotal
          totalUnitsSold += item.quantity

          const variantCost = (item as any).variant?.unitCost
          if (variantCost && variantCost > 0) {
            estimatedCOGS += variantCost * item.quantity
          } else {
            // Standard cold-chain distributor benchmark: 68% COGS (32% gross margin)
            estimatedCOGS += item.lineTotal * 0.68
          }
        }
      }
    }

    // Purchases & Inward Stock aggregation
    let totalPurchaseSpend = 0
    let totalPurchasedUnits = 0
    const purchaseBatches = batches.map(b => {
      const qty = b.initialQty || b.quantity || 0
      const spend = qty * (b.unitCost || 0)
      totalPurchaseSpend += spend
      totalPurchasedUnits += qty

      return {
        id: b.id,
        batchNumber: b.batchNumber,
        supplier: b.supplier || 'McCain Foods India',
        invoiceNo: b.invoiceNo || 'N/A',
        productName: b.variant?.product?.name || 'McCain Frozen Product',
        categoryName: b.variant?.product?.category?.name || 'Frozen Foods',
        packagingType: b.variant?.packagingType || 'SINGLE',
        quantity: qty,
        unitCost: b.unitCost || 0,
        totalCost: Math.round(spend),
        expiryDate: b.expiryDate ? b.expiryDate.toISOString().slice(0, 10) : 'N/A',
        createdAt: b.createdAt.toISOString().slice(0, 10)
      }
    })

    const grossProfit = Math.max(0, Math.round(totalRevenue - estimatedCOGS))
    const grossMarginPercent = totalRevenue > 0 ? Number(((grossProfit / totalRevenue) * 100).toFixed(1)) : 0

    // Tax & GST estimates (18% standard GST on processed frozen foods)
    const outputGstEstimate = Math.round(totalRevenue * 0.18 / 1.18) // Tax component inside gross sales
    const inputGstCreditEstimate = Math.round(totalPurchaseSpend * 0.18) // ITC on inward purchases
    const netGstPayable = Math.max(0, outputGstEstimate - inputGstCreditEstimate)

    const topProducts = Object.values(productSalesMap)
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10)

    const dailyTrends = Object.values(dailyMap)
      .sort((a, b) => a.date.localeCompare(b.date))

    return res.json({
      summary: {
        totalOrders,
        totalUnitsSold,
        totalRevenue: Math.round(totalRevenue),
        b2bRevenue: Math.round(b2bRevenue),
        retailRevenue: Math.round(retailRevenue),
        deliveredCount,
        cancelledCount,
        activeOrders: totalOrders - deliveredCount - cancelledCount,
        averageOrderValue: totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0,
        // Purchases & Profitability
        totalPurchaseSpend: Math.round(totalPurchaseSpend),
        totalPurchasedUnits,
        estimatedCOGS: Math.round(estimatedCOGS),
        grossProfit,
        grossMarginPercent,
        // GST & Tax Summary
        outputGstEstimate,
        inputGstCreditEstimate,
        netGstPayable
      },
      topProducts,
      categorySales: Object.entries(categorySalesMap)
        .map(([name, revenue]) => ({ name, revenue: Math.round(revenue) }))
        .sort((a, b) => b.revenue - a.revenue),
      dailyTrends,
      paymentMethodCounts,
      statusCounts,
      purchaseBatches: purchaseBatches.slice(0, 15) // Recent 15 inward batches
    })
  } catch (error: any) {
    console.error('Reports endpoint error:', error)
    return res.status(500).json({ error: error.message || 'Failed to generate reports' })
  }
})

apiRouter.get('/products', async (req: Request, res: Response) => {
  try {
    const now = Date.now()
    if (cachedProducts && (now - cachedProductsTime < CATALOG_CACHE_TTL_MS)) {
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
      return res.json(cachedProducts)
    }

    const products = await prisma.product.findMany({
      where: { isActive: true },
      include: {
        category: true,
        variants: {
          where: { isActive: true }
        }
      },
      orderBy: { sortOrder: 'asc' }
    })
    cachedProducts = products
    cachedProductsTime = now

    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
    return res.json(products)
  } catch (error) {
    console.error('Fetch products error:', error)
    return res.status(500).json({ error: 'Failed to fetch products' })
  }
})

// Admin endpoint to fetch ALL products (including inactive)
apiRouter.get('/admin/products', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const products = await prisma.product.findMany({
      include: {
        category: true,
        variants: true
      },
      orderBy: { updatedAt: 'desc' }
    })
    return res.json(products)
  } catch (error) {
    console.error('Fetch admin products error:', error)
    return res.status(500).json({ error: 'Failed to fetch catalog' })
  }
})

import fs from 'fs'
import path from 'path'

// Admin Image Upload Endpoint (Permanent Cloudinary Cloud Storage with Local Fallback)
apiRouter.post('/admin/upload-image', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const { filename, base64Data } = req.body
    if (!base64Data) {
      return res.status(400).json({ error: 'base64Data is required' })
    }

    // 1. Primary: Upload directly to Cloudinary permanent CDN
    if (isCloudinaryConfigured()) {
      try {
        const cleanBaseName = path
          .basename(filename || `product-${Date.now()}`, path.extname(filename || ''))
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 50)
        const publicId = `${cleanBaseName || 'prod'}-${Date.now()}`

        const cloudResult = await uploadImageToCloudinary(base64Data, {
          folder: 'anmol-enterprises/products',
          publicId,
        })

        console.log(`[Upload] Image successfully uploaded to Cloudinary: ${cloudResult.url}`)
        return res.json({
          url: cloudResult.url,
          publicId: cloudResult.publicId,
          filename: filename || 'image',
        })
      } catch (cloudErr: any) {
        console.error('[Upload] Cloudinary upload failed, falling back to local storage:', cloudErr)
      }
    }

    // 2. Secondary Fallback: Save to local filesystem
    const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif']
    const rawExt = path.extname(filename || '').toLowerCase()
    const ext = allowedExtensions.includes(rawExt) ? rawExt : '.jpg'

    const baseName = path.basename(filename || `upload-${Date.now()}`, rawExt)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .toLowerCase()
      .slice(0, 80)
    const cleanName = `${baseName || 'image'}-${Date.now()}${ext}`

    const targetDir = path.join(process.cwd(), 'public', 'images', 'products')
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }

    const targetPath = path.join(targetDir, cleanName)
    const base64Clean = base64Data.replace(/^data:[^;]+;base64,/, '')
    const buffer = Buffer.from(base64Clean, 'base64')

    if (buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image exceeds maximum 10MB size limit' })
    }

    fs.writeFileSync(targetPath, buffer)
    const publicUrl = `/images/products/${cleanName}`
    console.log(`[Upload] Image saved locally: ${publicUrl} (${buffer.length} bytes)`)

    return res.json({ url: publicUrl, filename: cleanName, size: buffer.length })
  } catch (err: any) {
    console.error('Image upload failed:', err)
    return res.status(500).json({ error: err.message || 'Image upload failed' })
  }
})

// Admin Import Remote or Google Drive Image URL (Uploads directly to Cloudinary or downloads locally)
apiRouter.post('/admin/import-image-url', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const { url } = req.body
    if (!url || typeof url !== 'string') return res.status(400).json({ error: 'URL is required' })

    // Check if Google Drive link
    let directUrl = url
    let isGDrive = false
    const gDriveMatch = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/)
    if (gDriveMatch && gDriveMatch[1]) {
      const fileId = gDriveMatch[1]
      directUrl = `https://lh3.googleusercontent.com/d/${fileId}`
      isGDrive = true
    }

    // If it's already a Cloudinary URL or local path, return as is
    if (url.includes('cloudinary.com') || url.startsWith('/images/')) {
      return res.json({ url })
    }

    // SSRF Guard: Reject private IP ranges, cloud metadata endpoints, loopback
    if (!isSafeExternalUrl(directUrl)) {
      return res.status(400).json({ 
        error: 'Invalid or prohibited URL for security reasons. Private networks, localhost, and cloud metadata endpoints are strictly forbidden.' 
      })
    }

    // 1. Primary: Upload remote URL directly to Cloudinary
    if (isCloudinaryConfigured()) {
      try {
        const cloudResult = await uploadImageToCloudinary(directUrl, {
          folder: 'anmol-enterprises/products',
        })
        console.log(`[Import URL] Successfully saved remote image to Cloudinary: ${cloudResult.url}`)
        return res.json({ url: cloudResult.url, publicId: cloudResult.publicId, originalUrl: url })
      } catch (cloudErr) {
        console.warn('[Import URL] Cloudinary upload of remote URL failed, falling back:', cloudErr)
      }
    }

    // 2. Secondary Fallback: Try fetching and saving locally
    try {
      const fetchResponse = await fetch(directUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      })
      if (fetchResponse.ok) {
        const contentType = fetchResponse.headers.get('content-type') || ''
        if (contentType.startsWith('image/')) {
          const arrayBuffer = await fetchResponse.arrayBuffer()
          const buffer = Buffer.from(arrayBuffer)
          if (buffer.length > 10 * 1024 * 1024) {
            return res.status(400).json({ error: 'Remote image exceeds maximum 10MB limit' })
          }
          const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg'
          const filename = isGDrive && gDriveMatch ? `gdrive-${gDriveMatch[1]}.${ext}` : `import-${Date.now()}.${ext}`
          const targetDir = path.join(process.cwd(), 'public', 'images', 'products')
          if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true })
          }
          const targetPath = path.join(targetDir, filename)
          fs.writeFileSync(targetPath, buffer)
          console.log(`[Import URL] Successfully saved remote image locally: /images/products/${filename}`)
          return res.json({ url: `/images/products/${filename}`, originalUrl: url })
        }
      }
    } catch (downloadErr) {
      console.warn('Could not download image locally, falling back to direct URL:', downloadErr)
    }

    return res.json({ url: directUrl, originalUrl: url })
  } catch (err: any) {
    console.error('Import image URL error:', err)
    return res.status(500).json({ error: err.message || 'Import failed' })
  }
})

// Admin Create Product
const createProductSchema = z.object({
  name: z.string().min(2, 'Product name required'),
  categoryId: z.string().min(1, 'Category required'),
  description: z.string().min(5, 'Summary description required'),
  brand: z.string().default('McCain'),
  isVeg: z.boolean().default(true),
  imageUrl: z.string().min(1, 'Image URL required'),
  galleryImages: z.array(z.string()).optional(),
  isFeatured: z.boolean().default(false),
  isActive: z.boolean().default(true),
  singlePrice: z.number().min(1),
  singleB2bPrice: z.number().min(1),
  singleWeight: z.number().default(400),
  singlePieces: z.number().optional(),
  singleStock: z.number().optional(),
  boxUnits: z.number().optional(),
  boxPrice: z.number().optional(),
  boxB2bPrice: z.number().optional(),
  boxStock: z.number().optional(),
  cartonUnits: z.number().optional(),
  cartonPrice: z.number().optional(),
  cartonB2bPrice: z.number().optional(),
  cartonStock: z.number().optional(),
  reorderLevel: z.number().optional(),
})

apiRouter.post('/products', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  console.log('>>> EXPRESS POST /api/products ROUTE HIT <<<')
  try {
    const data = createProductSchema.parse(req.body)
    
    // Generate clean slug
    let baseSlug = data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
    const existing = await prisma.product.findUnique({ where: { slug: baseSlug } })
    if (existing) {
      baseSlug = `${baseSlug}-${Math.floor(100 + Math.random() * 900)}`
    }

    const boxUnits = data.boxUnits || 10
    const cartonUnits = data.cartonUnits || 50

    const product = await prisma.product.create({
      data: {
        name: data.name,
        slug: baseSlug,
        categoryId: data.categoryId,
        description: data.description,
        brand: data.brand,
        isVeg: data.isVeg,
        imageUrl: data.imageUrl,
        galleryImages: data.galleryImages || (data.imageUrl ? [data.imageUrl] : []),
        isFeatured: data.isFeatured,
        isActive: data.isActive,
        variants: {
          create: [
            {
              packagingType: 'SINGLE',
              unitsInPack: data.singlePieces || 1,
              weightGrams: data.singleWeight,
              skuCode: `MCN-${baseSlug.substring(0, 4).toUpperCase()}-${data.singleWeight}-${Date.now().toString().slice(-4)}`,
              retailPrice: data.singlePrice,
              b2bPrice: data.singleB2bPrice,
              stockCount: data.singleStock !== undefined ? Number(data.singleStock) : 100,
              reorderLevel: data.reorderLevel !== undefined ? Number(data.reorderLevel) : 10,
            },
            {
              packagingType: 'BOX',
              unitsInPack: boxUnits,
              weightGrams: data.singleWeight * boxUnits,
              skuCode: `MCN-${baseSlug.substring(0, 4).toUpperCase()}-BOX-${Date.now().toString().slice(-4)}`,
              retailPrice: data.boxPrice || data.singlePrice * 9.2,
              b2bPrice: data.boxB2bPrice || data.singleB2bPrice * 9.0,
              stockCount: data.boxStock !== undefined ? Number(data.boxStock) : 50,
              reorderLevel: 5,
            },
            {
              packagingType: 'CARTON',
              unitsInPack: cartonUnits,
              weightGrams: data.singleWeight * cartonUnits,
              skuCode: `MCN-${baseSlug.substring(0, 4).toUpperCase()}-CAR-${Date.now().toString().slice(-4)}`,
              retailPrice: data.cartonPrice || data.singlePrice * 44,
              b2bPrice: data.cartonB2bPrice || data.singleB2bPrice * 42,
              stockCount: data.cartonStock !== undefined ? Number(data.cartonStock) : 20,
              reorderLevel: 5,
            }
          ]
        }
      },
      include: {
        category: true,
        variants: true
      }
    })

    invalidateCatalogCache()
    logAdminActivity(req, 'CREATE_PRODUCT', product.id, product.name, `Product created with ${product.variants.length} packaging variants`)
    return res.status(201).json(product)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Create product error:', error)
    return res.status(500).json({ error: 'Failed to create product' })
  }
})

// Admin Update Product
const updateProductSchema = z.object({
  name: z.string().min(2).optional(),
  categoryId: z.string().optional(),
  description: z.string().min(5).optional(),
  brand: z.string().optional(),
  isVeg: z.boolean().optional(),
  imageUrl: z.string().optional(),
  galleryImages: z.array(z.string()).optional(),
  isFeatured: z.boolean().optional(),
  isActive: z.boolean().optional(),
  singlePrice: z.number().optional(),
  singleB2bPrice: z.number().optional(),
  singleWeight: z.number().optional(),
  singlePieces: z.number().optional(),
  singleStock: z.number().optional(),
  boxUnits: z.number().optional(),
  boxPrice: z.number().optional(),
  boxB2bPrice: z.number().optional(),
  boxStock: z.number().optional(),
  cartonUnits: z.number().optional(),
  cartonPrice: z.number().optional(),
  cartonB2bPrice: z.number().optional(),
  cartonStock: z.number().optional(),
  reorderLevel: z.number().optional(),
})

apiRouter.put('/products/:id', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const data = updateProductSchema.parse(req.body)

    const existingProduct = await prisma.product.findUnique({
      where: { id },
      include: { variants: true }
    })

    if (!existingProduct) return res.status(404).json({ error: 'Product not found' })

    // Update base product
    const updatedProduct = await prisma.product.update({
      where: { id },
      data: {
        name: data.name !== undefined ? data.name : existingProduct.name,
        categoryId: data.categoryId !== undefined ? data.categoryId : existingProduct.categoryId,
        description: data.description !== undefined ? data.description : existingProduct.description,
        brand: data.brand !== undefined ? data.brand : existingProduct.brand,
        isVeg: data.isVeg !== undefined ? data.isVeg : existingProduct.isVeg,
        imageUrl: data.imageUrl !== undefined ? data.imageUrl : existingProduct.imageUrl,
        galleryImages: data.galleryImages !== undefined ? data.galleryImages : existingProduct.galleryImages,
        isFeatured: data.isFeatured !== undefined ? data.isFeatured : existingProduct.isFeatured,
        isActive: data.isActive !== undefined ? data.isActive : existingProduct.isActive,
      },
      include: {
        category: true,
        variants: true
      }
    })

    // Update variant prices and stock if provided
    const singleVar = existingProduct.variants.find(v => v.packagingType === 'SINGLE')
    if (singleVar) {
      await prisma.productVariant.update({
        where: { id: singleVar.id },
        data: {
          retailPrice: data.singlePrice !== undefined ? data.singlePrice : singleVar.retailPrice,
          b2bPrice: data.singleB2bPrice !== undefined ? data.singleB2bPrice : singleVar.b2bPrice,
          stockCount: data.singleStock !== undefined ? data.singleStock : singleVar.stockCount,
          weightGrams: data.singleWeight !== undefined ? data.singleWeight : singleVar.weightGrams,
          unitsInPack: data.singlePieces !== undefined ? data.singlePieces : singleVar.unitsInPack,
          reorderLevel: data.reorderLevel !== undefined ? data.reorderLevel : singleVar.reorderLevel,
        }
      })
    }

    const boxVar = existingProduct.variants.find(v => v.packagingType === 'BOX')
    if (boxVar) {
      const bUnits = data.boxUnits !== undefined ? data.boxUnits : boxVar.unitsInPack
      await prisma.productVariant.update({
        where: { id: boxVar.id },
        data: {
          retailPrice: data.boxPrice !== undefined ? data.boxPrice : boxVar.retailPrice,
          b2bPrice: data.boxB2bPrice !== undefined ? data.boxB2bPrice : boxVar.b2bPrice,
          unitsInPack: bUnits,
          stockCount: data.boxStock !== undefined ? data.boxStock : boxVar.stockCount,
        }
      })
    }

    const cartonVar = existingProduct.variants.find(v => v.packagingType === 'CARTON')
    if (cartonVar) {
      const cUnits = data.cartonUnits !== undefined ? data.cartonUnits : cartonVar.unitsInPack
      await prisma.productVariant.update({
        where: { id: cartonVar.id },
        data: {
          retailPrice: data.cartonPrice !== undefined ? data.cartonPrice : cartonVar.retailPrice,
          b2bPrice: data.cartonB2bPrice !== undefined ? data.cartonB2bPrice : cartonVar.b2bPrice,
          unitsInPack: cUnits,
          stockCount: data.cartonStock !== undefined ? data.cartonStock : cartonVar.stockCount,
        }
      })
    }

    // Refetch final product state
    const finalProduct = await prisma.product.findUnique({
      where: { id },
      include: { category: true, variants: true }
    })

    invalidateCatalogCache()
    logAdminActivity(req, 'UPDATE_PRODUCT', id, finalProduct?.name || existingProduct.name, `Product updated: price/stock/details changed`)
    return res.json(finalProduct)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update product error:', error)
    return res.status(500).json({ error: 'Failed to update product' })
  }
})

// Admin Delete Product (Permanent Purge from DB and Store)
apiRouter.delete('/products/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string

    const target = await prisma.product.findFirst({
      where: { OR: [{ id }, { slug: id }] }
    })

    if (!target) {
      return res.status(404).json({ error: 'Product not found' })
    }

    const productId = target.id

    // Atomic transaction to permanently purge product and all dependent records from the database
    await prisma.$transaction(async (tx) => {
      // 1. Fetch all product variant IDs
      const variants = await tx.productVariant.findMany({
        where: { productId },
        select: { id: true }
      })
      const variantIds = variants.map((v) => v.id)

      // 2. Delete inventory movements and batches
      if (variantIds.length > 0) {
        await tx.stockMovement.deleteMany({ where: { variantId: { in: variantIds } } })
        await tx.inventoryBatch.deleteMany({ where: { variantId: { in: variantIds } } })
      }

      // 3. Delete order items referencing this product or its variants
      await tx.orderItem.deleteMany({ where: { productId } })
      if (variantIds.length > 0) {
        await tx.orderItem.deleteMany({ where: { variantId: { in: variantIds } } })
      }

      // 4. Delete product variants
      await tx.productVariant.deleteMany({ where: { productId } })

      // 5. Permanently delete the product
      await tx.product.delete({ where: { id: productId } })
    })

    invalidateCatalogCache()
    logAdminActivity(req, 'DELETE_PRODUCT', productId, target.name, `Product "${target.name}" permanently deleted from catalog with all variants`)
    return res.json({ message: 'Product permanently deleted from database' })
  } catch (error) {
    console.error('Delete product error:', error)
    return res.status(500).json({ error: 'Failed to delete product' })
  }
})

// ─── BULK PRODUCT IMPORT ───────────────────────────────────────────────────
// POST /admin/products/bulk-import
// Accepts an array of products. Each can have full variant definitions.
// Idempotent: uses upsert on slug — safe to run multiple times.
// Returns a summary: { created, updated, failed, errors }

const bulkVariantSchema = z.object({
  packagingType: z.enum(['SINGLE', 'BOX', 'CARTON']),
  skuCode: z.string().min(3),
  unitsInPack: z.number().int().min(1),
  weightGrams: z.number().int().min(1),
  retailPrice: z.number().positive(),
  b2bPrice: z.number().positive(),
  stockCount: z.number().int().min(0).default(0),
  minOrderQty: z.number().int().min(1).default(1),
})

const bulkProductSchema = z.object({
  name: z.string().min(2),
  slug: z.string().min(2).regex(/^[a-z0-9-]+$/, 'slug must be lowercase letters, numbers, hyphens only'),
  brand: z.string().default('McCain'),
  description: z.string().min(5),
  categorySlug: z.string().min(2),             // resolved to categoryId automatically
  imageUrl: z.string().url().optional(),
  isVeg: z.boolean().default(true),
  isFeatured: z.boolean().default(false),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().default(99),
  variants: z.array(bulkVariantSchema).min(1),
})

const bulkImportSchema = z.object({
  products: z.array(bulkProductSchema).min(1).max(200),
})

apiRouter.post('/admin/products/bulk-import', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const { products } = bulkImportSchema.parse(req.body)

    // Pre-resolve all category slugs in one query
    const categorySlugs = Array.from(new Set(products.map(p => p.categorySlug)))
    const categories = await prisma.category.findMany({
      where: { slug: { in: categorySlugs } },
    })
    const categoryMap = new Map(categories.map(c => [c.slug, c.id]))

    const results = {
      created: 0,
      updated: 0,
      failed: 0,
      errors: [] as Array<{ slug: string; error: string }>,
    }

    for (const prod of products) {
      try {
        const categoryId = categoryMap.get(prod.categorySlug)
        if (!categoryId) {
          results.failed++
          results.errors.push({ slug: prod.slug, error: `Category "${prod.categorySlug}" not found. Create it first.` })
          continue
        }

        // Check if this product already exists (for created vs updated count)
        const existing = await prisma.product.findUnique({ where: { slug: prod.slug } })

        const savedProduct = await prisma.product.upsert({
          where: { slug: prod.slug },
          update: {
            name: prod.name,
            brand: prod.brand,
            description: prod.description,
            categoryId,
            imageUrl: prod.imageUrl,
            isVeg: prod.isVeg,
            isFeatured: prod.isFeatured,
            isActive: prod.isActive,
            sortOrder: prod.sortOrder,
          },
          create: {
            name: prod.name,
            slug: prod.slug,
            brand: prod.brand,
            description: prod.description,
            categoryId,
            imageUrl: prod.imageUrl || `https://res.cloudinary.com/anmol-enterprises/image/upload/products/${prod.slug}.webp`,
            isVeg: prod.isVeg,
            isFeatured: prod.isFeatured,
            isActive: prod.isActive,
            sortOrder: prod.sortOrder,
          },
        })

        // Upsert variants
        for (const variant of prod.variants) {
          await prisma.productVariant.upsert({
            where: { skuCode: variant.skuCode },
            update: {
              retailPrice: variant.retailPrice,
              b2bPrice: variant.b2bPrice,
              stockCount: variant.stockCount,
              weightGrams: variant.weightGrams,
              unitsInPack: variant.unitsInPack,
            },
            create: {
              productId: savedProduct.id,
              packagingType: variant.packagingType,
              skuCode: variant.skuCode,
              unitsInPack: variant.unitsInPack,
              weightGrams: variant.weightGrams,
              retailPrice: variant.retailPrice,
              b2bPrice: variant.b2bPrice,
              stockCount: variant.stockCount,
              minOrderQty: variant.minOrderQty,
            },
          })
        }

        if (existing) results.updated++
        else results.created++

      } catch (productError: any) {
        results.failed++
        results.errors.push({ slug: prod.slug, error: productError?.message || 'Unknown error' })
      }
    }

    return res.status(200).json({
      message: `Bulk import complete: ${results.created} created, ${results.updated} updated, ${results.failed} failed.`,
      ...results,
    })

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        error: 'Validation failed',
        details: (error as any).errors.map((e: any) => ({ field: e.path.join('.'), message: e.message })),
      })
    }
    console.error('Bulk import error:', error)
    return res.status(500).json({ error: 'Bulk import failed' })
  }
})

// GET /admin/products/bulk-template — download the JSON template for bulk import
apiRouter.get('/admin/products/bulk-template', authMiddleware, requireRole(['ADMIN']), (_req: Request, res: Response) => {
  const template = {
    _instructions: 'Fill in this template and POST it to /api/admin/products/bulk-import. The categorySlug must match an existing category slug. SKU codes must be unique.',
    products: [
      {
        name: 'Product Name Here',
        slug: 'product-slug-lowercase-hyphens-only',
        brand: 'McCain',
        description: 'Product description (min 5 chars)',
        categorySlug: 'frozen-potato-snacks',
        imageUrl: 'https://example.com/image.webp',
        isVeg: true,
        isFeatured: false,
        isActive: true,
        sortOrder: 99,
        variants: [
          { packagingType: 'SINGLE', skuCode: 'MCN-XXX-420', unitsInPack: 1,  weightGrams: 420,   retailPrice: 199, b2bPrice: 169, stockCount: 50, minOrderQty: 1 },
          { packagingType: 'BOX',    skuCode: 'MCN-XXX-BOX', unitsInPack: 10, weightGrams: 4200,  retailPrice: 1890, b2bPrice: 1499, stockCount: 20, minOrderQty: 1 },
          { packagingType: 'CARTON', skuCode: 'MCN-XXX-CRT', unitsInPack: 50, weightGrams: 21000, retailPrice: 8999, b2bPrice: 6999, stockCount: 10, minOrderQty: 1 },
        ],
      },
    ],
  }
  return res.json(template)
})

apiRouter.get('/products/:slug', async (req: Request, res: Response) => {
  try {
    const rawParam = req.params.slug as string
    const slug = decodeURIComponent(rawParam).trim().toLowerCase()

    // 1. Try exact slug match
    let product = await prisma.product.findUnique({
      where: { slug },
      include: {
        category: true,
        variants: {
          where: { isActive: true }
        }
      }
    })

    // 2. Try ID or partial/hyphenated slug match
    if (!product) {
      const cleanSearch = slug.replace(/[^a-z0-9]/g, '')
      const allProducts = await prisma.product.findMany({
        where: { isActive: true },
        include: {
          category: true,
          variants: { where: { isActive: true } }
        }
      })

      product = allProducts.find(p => 
        p.slug.toLowerCase() === slug ||
        p.id.toLowerCase() === slug ||
        p.slug.replace(/[^a-z0-9]/g, '') === cleanSearch ||
        p.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(cleanSearch) ||
        cleanSearch.includes(p.slug.replace(/[^a-z0-9]/g, ''))
      ) || null
    }

    // 3. Fallback: Return first available active product if slug lookup somehow yields no match
    if (!product) {
      product = await prisma.product.findFirst({
        where: { isActive: true },
        include: {
          category: true,
          variants: { where: { isActive: true } }
        }
      })
    }

    if (!product) return res.status(404).json({ error: 'Product not found' })
    return res.json(product)
  } catch (error) {
    console.error('Fetch product detail error:', error)
    return res.status(500).json({ error: 'Failed to fetch product details' })
  }
})

// ─── DRIVERS (Admin only) ─────────────────────────────────────────────────────

const driverSchema = z.object({
  name: z.string().min(2),
  phone: z.string().min(10),
  vehicleNumber: z.string().min(4),
  vehicleType: z.string().default('Van'),
})

apiRouter.get('/drivers', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const drivers = await prisma.driver.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        commissions: {
          select: {
            id: true,
            totalCommission: true,
            isSettled: true,
            settledAt: true,
            createdAt: true,
          },
        },
        assignments: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    })

    const enriched = drivers.map((d) => {
      const deliveredCount = d.assignments.filter((a) => a.status === 'DELIVERED').length
      const activeCount = d.assignments.filter((a) => a.status === 'ASSIGNED' || a.status === 'OUT_FOR_DELIVERY').length
      const totalEarned = d.commissions.reduce((sum, c) => sum + (c.totalCommission || 0), 0)
      const unsettledCommission = d.commissions
        .filter((c) => !c.isSettled)
        .reduce((sum, c) => sum + (c.totalCommission || 0), 0)
      const settledCommission = d.commissions
        .filter((c) => c.isSettled)
        .reduce((sum, c) => sum + (c.totalCommission || 0), 0)

      return {
        id: d.id,
        name: d.name,
        phone: d.phone,
        vehicleNumber: d.vehicleNumber,
        vehicleType: d.vehicleType,
        isActive: d.isActive,
        createdAt: d.createdAt,
        deliveredCount,
        activeCount,
        totalEarned: Math.round(totalEarned * 100) / 100,
        unsettledCommission: Math.round(unsettledCommission * 100) / 100,
        settledCommission: Math.round(settledCommission * 100) / 100,
      }
    })

    return res.json(enriched)
  } catch (error) {
    console.error('Fetch drivers error:', error)
    return res.status(500).json({ error: 'Failed to fetch drivers' })
  }
})

apiRouter.post('/drivers', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const data = driverSchema.parse(req.body)
    const driver = await prisma.driver.create({ data })
    return res.status(201).json(driver)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Create driver error:', error)
    return res.status(500).json({ error: 'Failed to create driver' })
  }
})

const updateDriverSchema = z.object({
  name: z.string().min(2).optional(),
  phone: z.string().min(10).optional(),
  vehicleNumber: z.string().min(4).optional(),
  vehicleType: z.string().optional(),
  isActive: z.boolean().optional(),
})

apiRouter.put('/drivers/:id', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const data = updateDriverSchema.parse(req.body)
    const driver = await prisma.driver.update({
      where: { id },
      data,
    })
    return res.json(driver)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update driver error:', error)
    return res.status(500).json({ error: 'Failed to update driver' })
  }
})

apiRouter.post('/drivers/:id/settle', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const now = new Date()
    const updated = await prisma.driverCommissionLog.updateMany({
      where: {
        driverId: id,
        isSettled: false,
      },
      data: {
        isSettled: true,
        settledAt: now,
      },
    })
    return res.json({ success: true, settledCount: updated.count, settledAt: now })
  } catch (error) {
    console.error('Settle driver commissions error:', error)
    return res.status(500).json({ error: 'Failed to settle commissions' })
  }
})

apiRouter.delete('/drivers/:id', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const activeOrder = await prisma.order.findFirst({
      where: {
        driverId: id,
        status: { in: ['ASSIGNED', 'OUT_FOR_DELIVERY'] },
      },
    })
    if (activeOrder) {
      return res.status(400).json({ error: 'Cannot delete driver with active assigned deliveries. Please reassign or complete orders first.' })
    }

    await prisma.driver.delete({ where: { id } })
    return res.json({ success: true, message: 'Driver deleted successfully' })
  } catch (error) {
    console.error('Delete driver error:', error)
    return res.status(500).json({ error: 'Failed to delete driver' })
  }
})

// ─── INVENTORY (Admin only) ───────────────────────────────────────────────────

apiRouter.put('/inventory/quick-edit', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      variantId: z.string(),
      stockCount: z.number().int().nonnegative('Stock count must be positive'),
    })
    const { variantId, stockCount } = schema.parse(req.body)

    const updated = await prisma.productVariant.update({
      where: { id: variantId },
      data: { stockCount },
      include: { product: true }
    })

    invalidateCatalogCache()
    if (ioInstance) {
      ioInstance.emit('stock_update', { variantId, stockCount })
    }

    return res.json({ message: 'Stock updated successfully', variant: updated })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Stock edit error:', error)
    return res.status(500).json({ error: 'Failed to update stock' })
  }
})

apiRouter.put('/inventory/bulk-add', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      packagingType: z.enum(['SINGLE', 'BOX', 'CARTON']),
      addAmount: z.number().int().positive(),
    })
    const { packagingType, addAmount } = schema.parse(req.body)

    const result = await prisma.productVariant.updateMany({
      where: { packagingType },
      data: {
        stockCount: {
          increment: addAmount
        }
      }
    })

    invalidateCatalogCache()
    if (ioInstance) {
      ioInstance.emit('bulk_stock_update')
    }

    return res.json({ message: `Added ${addAmount} stock to all ${packagingType} variants`, count: result.count })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Bulk stock edit error:', error)
    return res.status(500).json({ error: 'Failed to apply bulk stock' })
  }
})

// GET /inventory/full — full inventory view with reserved counts, next expiry, and valuation
apiRouter.get('/inventory/full', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (_req: Request, res: Response) => {
  try {
    const products = await prisma.product.findMany({
      include: {
        category: true,
        variants: {
          include: {
            batches: {
              where: { quantity: { gt: 0 } },
              orderBy: { expiryDate: 'asc' },
            }
          }
        }
      },
      orderBy: { name: 'asc' }
    })

    // Compute reserved stock per variant from all active pending/packing/assigned orders
    const activeOrderItems = await prisma.orderItem.groupBy({
      by: ['variantId'],
      where: {
        order: {
          status: { in: ['PENDING', 'CONFIRMED', 'PACKING', 'PACKED', 'ASSIGNED', 'OUT_FOR_DELIVERY'] }
        }
      },
      _sum: {
        quantity: true
      }
    })

    const reservedMap: Record<string, number> = {}
    activeOrderItems.forEach(item => {
      reservedMap[item.variantId] = item._sum.quantity || 0
    })

    const items: any[] = []

    products.forEach(p => {
      p.variants.forEach(v => {
        const physical = v.stockCount
        const reserved = reservedMap[v.id] || 0
        const available = Math.max(0, physical - reserved)
        const nextBatch = v.batches.length > 0 ? v.batches[0] : null
        const stockValue = physical * (v.unitCost || v.b2bPrice || 0)

        items.push({
          productId: p.id,
          productName: p.name,
          brand: p.brand,
          imageUrl: p.imageUrl || (p.galleryImages && p.galleryImages[0]) || '/images/products/mccain-smiles.jpg',
          galleryImages: p.galleryImages || [],
          categoryName: p.category?.name || 'Uncategorized',
          categoryEmoji: p.category?.emoji || '📦',
          variantId: v.id,
          packagingType: v.packagingType,
          unitsInPack: v.unitsInPack,
          weightGrams: v.weightGrams,
          skuCode: v.skuCode,
          retailPrice: v.retailPrice,
          b2bPrice: v.b2bPrice,
          unitCost: v.unitCost || 0,
          reorderLevel: v.reorderLevel || 5,
          physical,
          reserved,
          available,
          stockValue,
          nextExpiry: nextBatch ? nextBatch.expiryDate : null,
          nextBatchNumber: nextBatch ? nextBatch.batchNumber : null,
          batchCount: v.batches.length,
          status: physical === 0 ? 'OUT_OF_STOCK' : available <= (v.reorderLevel || 5) ? 'LOW_STOCK' : 'IN_STOCK',
          updatedAt: v.updatedAt,
        })
      })
    })

    return res.json({ items })
  } catch (error) {
    console.error('Fetch full inventory error:', error)
    return res.status(500).json({ error: 'Failed to fetch inventory' })
  }
})

// POST /inventory/receive — Stock In receipt from McCain or supplier
apiRouter.post('/inventory/receive', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      variantId: z.string(),
      supplier: z.string().default('McCain Foods India'),
      invoiceNo: z.string().optional(),
      batchNumber: z.string().min(1, 'Batch number is required'),
      mfgDate: z.string().optional(),
      expiryDate: z.string().min(1, 'Expiry date is required'),
      quantity: z.number().int().positive('Quantity must be positive'),
      unitCost: z.number().nonnegative().optional(),
      notes: z.string().optional(),
    })

    const body = schema.parse(req.body)

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create the inventory batch record
      const batch = await tx.inventoryBatch.create({
        data: {
          variantId: body.variantId,
          batchNumber: body.batchNumber,
          supplier: body.supplier,
          invoiceNo: body.invoiceNo || null,
          mfgDate: body.mfgDate ? new Date(body.mfgDate) : null,
          expiryDate: new Date(body.expiryDate),
          quantity: body.quantity,
          initialQty: body.quantity,
          unitCost: body.unitCost || 0,
        }
      })

      // 2. Increment physical stock on variant
      const updateData: any = {
        stockCount: { increment: body.quantity },
      }
      if (body.unitCost && body.unitCost > 0) {
        updateData.unitCost = body.unitCost
      }

      const updatedVariant = await tx.productVariant.update({
        where: { id: body.variantId },
        data: updateData,
        include: { product: true }
      })

      // 3. Log stock movement
      const movement = await tx.stockMovement.create({
        data: {
          variantId: body.variantId,
          type: 'RECEIVE',
          quantity: body.quantity,
          balanceAfter: updatedVariant.stockCount,
          batchNumber: body.batchNumber,
          invoiceNo: body.invoiceNo || null,
          reason: `Stock receipt from ${body.supplier}`,
          notes: body.notes || null,
          performedBy: req.user!.id as string,
        }
      })

      return { batch, updatedVariant, movement }
    })

    invalidateCatalogCache()
    logAdminActivity(req, 'RECEIVE_INVENTORY', body.variantId, `${result.updatedVariant.product.name} (${result.updatedVariant.packagingType})`, `Received ${body.quantity} units (Batch: ${body.batchNumber}, Supplier: ${body.supplier})`)
    if (ioInstance) {
      ioInstance.emit('stock_update', { variantId: body.variantId, stockCount: result.updatedVariant.stockCount })
      ioInstance.emit('inventory_movement_new', result.movement)
    }

    return res.status(201).json({
      message: `Successfully received ${body.quantity} units of ${result.updatedVariant.product.name} (${result.updatedVariant.packagingType})`,
      data: result
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Receive stock error:', error)
    return res.status(500).json({ error: error.message || 'Failed to receive stock' })
  }
})

// POST /inventory/issue — Manual Stock Out (Damage, Cold Chain Defrost, Sampling, Return to supplier)
apiRouter.post('/inventory/issue', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      variantId: z.string(),
      quantity: z.number().int().positive('Quantity must be positive'),
      reason: z.string().min(1, 'Reason is required'),
      notes: z.string().optional(),
    })

    const body = schema.parse(req.body)

    const variant = await prisma.productVariant.findUnique({
      where: { id: body.variantId },
      include: {
        product: true,
        batches: {
          where: { quantity: { gt: 0 } },
          orderBy: { expiryDate: 'asc' } // FEFO deduction
        }
      }
    })

    if (!variant) return res.status(404).json({ error: 'Product variant not found' })

    if (variant.stockCount < body.quantity) {
      return res.status(400).json({
        error: `Insufficient physical stock. Available: ${variant.stockCount}, Requested: ${body.quantity}`
      })
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Deduct from batches using FEFO (First Expire, First Out)
      let remainingToDeduct = body.quantity
      for (const batch of variant.batches) {
        if (remainingToDeduct <= 0) break
        const deductFromBatch = Math.min(batch.quantity, remainingToDeduct)
        await tx.inventoryBatch.update({
          where: { id: batch.id },
          data: { quantity: { decrement: deductFromBatch } }
        })
        remainingToDeduct -= deductFromBatch
      }

      // 2. Decrement physical stock on variant
      const updatedVariant = await tx.productVariant.update({
        where: { id: body.variantId },
        data: { stockCount: { decrement: body.quantity } }
      })

      // 3. Log stock movement
      const movement = await tx.stockMovement.create({
        data: {
          variantId: body.variantId,
          type: 'ISSUE',
          quantity: body.quantity,
          balanceAfter: updatedVariant.stockCount,
          reason: body.reason,
          notes: body.notes || null,
          performedBy: req.user!.id as string,
        }
      })

      return { updatedVariant, movement }
    })

    invalidateCatalogCache()
    logAdminActivity(req, 'ISSUE_INVENTORY', body.variantId, `${variant.product.name} (${variant.packagingType})`, `Issued/Dispatched ${body.quantity} units (${body.reason})`)
    if (ioInstance) {
      ioInstance.emit('stock_update', { variantId: body.variantId, stockCount: result.updatedVariant.stockCount })
      ioInstance.emit('inventory_movement_new', result.movement)
    }

    return res.json({
      message: `Issued ${body.quantity} units for "${body.reason}"`,
      data: result
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Issue stock error:', error)
    return res.status(500).json({ error: error.message || 'Failed to issue stock' })
  }
})

// POST /inventory/pos-sale — Universal Multi-item Store Counter Sale & Stock Issue with Bill/Invoice Generation
apiRouter.post('/inventory/pos-sale', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const itemSchema = z.object({
      variantId: z.string(),
      quantity: z.number().int().positive('Quantity must be positive'),
      unitPrice: z.number().nonnegative().optional(),
    })

    const schema = z.object({
      actionType: z.enum(['SALE', 'DAMAGE', 'DEFROST', 'SAMPLING', 'RETURN_SUPPLIER', 'OTHER']),
      customerName: z.string().optional(),
      customerPhone: z.string().optional(),
      paymentMethod: z.enum(['CASH_ON_DELIVERY', 'UPI', 'CREDIT_ACCOUNT']).default('CASH_ON_DELIVERY'),
      notes: z.string().optional(),
      items: z.array(itemSchema).min(1, 'At least 1 item is required'),
    })

    const body = schema.parse(req.body)

    // Pre-fetch all variants with product and batches
    const variantIds = body.items.map(i => i.variantId)
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: {
        product: true,
        batches: {
          where: { quantity: { gt: 0 } },
          orderBy: { expiryDate: 'asc' }
        }
      }
    })

    const variantMap = new Map(variants.map(v => [v.id, v]))

    // Validate stock for all items
    for (const item of body.items) {
      const v = variantMap.get(item.variantId)
      if (!v) {
        return res.status(404).json({ error: `Product variant not found: ${item.variantId}` })
      }
      if (v.stockCount < item.quantity) {
        return res.status(400).json({
          error: `Insufficient stock for ${v.product.name} (${v.packagingType}). Available: ${v.stockCount}, Requested: ${item.quantity}`
        })
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Deduct stock for each item using FEFO and record StockMovement
      const updatedVariantsList: any[] = []
      const movementList: any[] = []
      let totalAmount = 0
      const orderItemsData: any[] = []

      for (const item of body.items) {
        const v = variantMap.get(item.variantId)!
        let remainingToDeduct = item.quantity

        for (const batch of v.batches) {
          if (remainingToDeduct <= 0) break
          const deductFromBatch = Math.min(batch.quantity, remainingToDeduct)
          await tx.inventoryBatch.update({
            where: { id: batch.id },
            data: { quantity: { decrement: deductFromBatch } }
          })
          remainingToDeduct -= deductFromBatch
        }

        const updatedVariant = await tx.productVariant.update({
          where: { id: v.id },
          data: { stockCount: { decrement: item.quantity } }
        })
        updatedVariantsList.push(updatedVariant)

        const movementReason = body.actionType === 'SALE' 
          ? `Store Counter Sale: ${body.customerName || 'Walk-in Customer'}` 
          : `Stock Issue: ${body.actionType}`

        const movement = await tx.stockMovement.create({
          data: {
            variantId: v.id,
            type: 'ISSUE',
            quantity: item.quantity,
            balanceAfter: updatedVariant.stockCount,
            reason: movementReason,
            notes: body.notes || null,
            performedBy: req.user!.id as string,
          }
        })
        movementList.push(movement)

        // Compute price for sale
        const effectivePrice = item.unitPrice ?? v.retailPrice
        const lineTotal = effectivePrice * item.quantity
        totalAmount += lineTotal

        orderItemsData.push({
          productId: v.productId,
          variantId: v.id,
          productName: v.product.name,
          variantSku: v.skuCode,
          packagingType: v.packagingType,
          weightGrams: v.weightGrams,
          quantity: item.quantity,
          unitPrice: effectivePrice,
          lineTotal,
        })
      }

      // 2. If it's a SALE, generate a real Order record so an official invoice/bill is generated
      let createdOrder: any = null
      if (body.actionType === 'SALE') {
        const orderNumber = `POS-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`
        
        createdOrder = await tx.order.create({
          data: {
            orderNumber,
            userId: null,
            guestName: body.customerName?.trim() || 'Store Walk-in Customer',
            guestPhone: body.customerPhone?.trim() || 'N/A',
            deliveryAddress: 'Direct Store Pickup / Latur Counter',
            deliveryCity: 'Latur',
            deliveryPincode: '413512',
            deliverySlot: 'IMMEDIATE',
            deliveryDate: new Date(),
            status: 'DELIVERED',
            paymentMethod: body.paymentMethod,
            paymentStatus: 'PAID',
            subtotal: totalAmount,
            deliveryFee: 0,
            coldHandlingFee: 0,
            discountAmount: 0,
            totalAmount,
            notes: body.notes ? `Counter POS Sale: ${body.notes}` : 'Direct Store Counter Sale',
            packedAt: new Date(),
            dispatchedAt: new Date(),
            deliveredAt: new Date(),
            items: {
              create: orderItemsData
            }
          },
          include: {
            items: true
          }
        })

        // Also add an order status log
        await tx.orderStatusLog.create({
          data: {
            orderId: createdOrder.id,
            toStatus: 'DELIVERED',
            note: 'Order fulfilled directly at store counter',
            changedBy: req.user!.id as string,
          }
        })
      }

      return { updatedVariantsList, movementList, createdOrder, totalAmount }
    })

    invalidateCatalogCache()
    const io = ioInstance
    if (io) {
      result.updatedVariantsList.forEach(v => {
        io.emit('stock_update', { variantId: v.id, stockCount: v.stockCount })
      })
      result.movementList.forEach(m => {
        io.emit('inventory_movement_new', m)
      })
      if (result.createdOrder) {
        io.emit('new_order', result.createdOrder)
      }
    }

    return res.status(201).json({
      success: true,
      message: body.actionType === 'SALE'
        ? `Store sale completed! Bill #${result.createdOrder?.orderNumber} generated for ₹${result.totalAmount}.`
        : `Successfully issued ${body.items.length} items from stock for ${body.actionType}.`,
      orderId: result.createdOrder?.id || null,
      orderNumber: result.createdOrder?.orderNumber || null,
      totalAmount: result.totalAmount,
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('POS Sale / Issue stock error:', error)
    return res.status(500).json({ error: error.message || 'Failed to process store sale/issue' })
  }
})

// GET /inventory/batches — list all active batches sorted by FEFO expiry date
apiRouter.get('/inventory/batches', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (_req: Request, res: Response) => {
  try {
    const batches = await prisma.inventoryBatch.findMany({
      include: {
        variant: {
          include: { product: true }
        }
      },
      orderBy: { expiryDate: 'asc' }
    })

    return res.json({ batches })
  } catch (error) {
    console.error('Fetch batches error:', error)
    return res.status(500).json({ error: 'Failed to fetch batches' })
  }
})

// GET /inventory/movements — audit log of all stock movements (Receive, Issue, Dispatch, Return)
apiRouter.get('/inventory/movements', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const limit = Math.min(100, parseInt(req.query.limit as string) || 50)
    const movements = await prisma.stockMovement.findMany({
      include: {
        variant: {
          include: { product: true }
        }
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    })

    return res.json({ movements })
  } catch (error) {
    console.error('Fetch movements error:', error)
    return res.status(500).json({ error: 'Failed to fetch stock movements' })
  }
})

// ─── USER SAVED ADDRESSES ───────────────────────────────────────────────────

const addressSchema = z.object({
  label: z.string().default('Home'),
  flatNo: z.string().min(1, 'Flat/House/Shop number is required'),
  street: z.string().min(1, 'Street/Area is required'),
  landmark: z.string().nullish(),
  city: z.string().default('Latur'),
  pincode: z.string().length(6, 'Pincode must be 6 digits'),
  isDefault: z.boolean().optional().default(false),
})

apiRouter.get('/addresses', authMiddleware, async (req: Request, res: Response) => {
  try {
    const addresses = await prisma.address.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: 'desc' }
    })
    return res.json(addresses)
  } catch (error) {
    console.error('Fetch addresses error:', error)
    return res.status(500).json({ error: 'Failed to fetch saved addresses' })
  }
})

apiRouter.post('/addresses', authMiddleware, async (req: Request, res: Response) => {
  try {
    const data = addressSchema.parse(req.body)
    const userId = req.user!.id

    if (data.isDefault) {
      await prisma.address.updateMany({
        where: { userId },
        data: { isDefault: false }
      })
    }

    const address = await prisma.address.create({
      data: {
        userId,
        label: data.label || 'Home',
        flatNo: data.flatNo,
        street: data.street,
        landmark: data.landmark || null,
        city: data.city || 'Latur',
        pincode: data.pincode,
        isDefault: data.isDefault || false,
      }
    })

    return res.status(201).json(address)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Create address error:', error)
    return res.status(500).json({ error: 'Failed to save address' })
  }
})

apiRouter.delete('/addresses/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const userId = req.user!.id

    const existing = await prisma.address.findFirst({
      where: { id, userId }
    })
    if (!existing) return res.status(404).json({ error: 'Address not found' })

    await prisma.address.delete({ where: { id } })
    return res.json({ message: 'Address deleted successfully' })
  } catch (error) {
    console.error('Delete address error:', error)
    return res.status(500).json({ error: 'Failed to delete address' })
  }
})

apiRouter.put('/addresses/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const userId = req.user!.id
    const data = addressSchema.parse(req.body)

    const existing = await prisma.address.findFirst({
      where: { id, userId }
    })
    if (!existing) return res.status(404).json({ error: 'Address not found' })

    if (data.isDefault) {
      await prisma.address.updateMany({
        where: { userId, id: { not: id } },
        data: { isDefault: false }
      })
    }

    const updated = await prisma.address.update({
      where: { id },
      data: {
        label: data.label,
        flatNo: data.flatNo,
        street: data.street,
        landmark: data.landmark || null,
        city: data.city,
        pincode: data.pincode,
        isDefault: data.isDefault,
      }
    })

    return res.json(updated)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update address error:', error)
    return res.status(500).json({ error: 'Failed to update address' })
  }
})

apiRouter.put('/addresses', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = (req.query.id as string) || (req.body?.id as string)
    if (!id) return res.status(400).json({ error: 'Address ID required' })
    const userId = req.user!.id
    const data = addressSchema.parse(req.body)

    const existing = await prisma.address.findFirst({
      where: { id, userId }
    })
    if (!existing) return res.status(404).json({ error: 'Address not found' })

    if (data.isDefault) {
      await prisma.address.updateMany({
        where: { userId, id: { not: id } },
        data: { isDefault: false }
      })
    }

    const updated = await prisma.address.update({
      where: { id },
      data: {
        label: data.label,
        flatNo: data.flatNo,
        street: data.street,
        landmark: data.landmark || null,
        city: data.city,
        pincode: data.pincode,
        isDefault: data.isDefault,
      }
    })

    return res.json(updated)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update address error:', error)
    return res.status(500).json({ error: 'Failed to update address' })
  }
})

apiRouter.put('/addresses/:id/set-default', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const userId = req.user!.id

    const existing = await prisma.address.findFirst({
      where: { id, userId }
    })
    if (!existing) return res.status(404).json({ error: 'Address not found' })

    await prisma.$transaction([
      prisma.address.updateMany({
        where: { userId },
        data: { isDefault: false }
      }),
      prisma.address.update({
        where: { id },
        data: { isDefault: true }
      })
    ])

    return res.json({ success: true, message: 'Address set as default' })
  } catch (error) {
    console.error('Set default address error:', error)
    return res.status(500).json({ error: 'Failed to set default address' })
  }
})

// ─── ORDERS ROUTES ───────────────────────────────────────────────────────────

const orderItemSchema = z.object({
  productId: z.string(),
  variantId: z.string(),
  quantity: z.number().int().positive(),
})

const orderCreateSchema = z.object({
  guestName: z.string().optional(),
  guestPhone: z.string().optional(),
  addressId: z.string().optional(),
  deliveryAddress: z.string(),
  deliveryCity: z.string(),
  deliveryPincode: z.string(),
  deliverySlot: z.string().optional().default('EXPRESS_LOCAL'),
  deliveryDate: z.string().optional().transform(str => str ? new Date(str) : new Date()),
  paymentMethod: z.enum(['CASH_ON_DELIVERY', 'UPI', 'CARD', 'CREDIT_ACCOUNT']),
  items: z.array(orderItemSchema).min(1, 'Order must contain at least 1 item'),
  notes: z.string().optional(),
  couponCode: z.string().optional().nullable(),
  couponDiscount: z.number().optional().default(0),
})

apiRouter.post('/orders', async (req: Request, res: Response) => {
  try {
    // Authenticate user token
    let loggedInUser = null
    const token = req.cookies?.token
    if (token) {
      const decoded = verifyToken(token)
      if (decoded) {
        loggedInUser = await prisma.user.findUnique({ where: { id: decoded.userId } })
      }
    }

    if (!loggedInUser) {
      return res.status(401).json({ error: 'Authentication required: Please login or register to complete your order.' })
    }

    const data = orderCreateSchema.parse(req.body)
    const orderNumber = generateOrderNumber()

    // Normalize contact phone
    let cleanContactPhone = (data.guestPhone || loggedInUser?.phone || '').replace(/\D/g, '')
    if (cleanContactPhone.length > 10 && cleanContactPhone.startsWith('91')) {
      cleanContactPhone = cleanContactPhone.substring(2)
    }

    // Database transaction to validate stock and create order atomically
    const order = await prisma.$transaction(async (tx) => {
      const customerPhone = loggedInUser?.phone || (cleanContactPhone || null)
      const customerEmail = loggedInUser?.email || (req.body as any).guestEmail || null

      // 1. Calculate pricing securely on the server (Base prices, active campaigns, coupons, delivery)
      const pricing = await calculatePricing({
        items: data.items.map((i: any) => ({ variantId: i.variantId, quantity: i.quantity })),
        userId: loggedInUser?.id,
        isB2B: Boolean(loggedInUser?.isB2B),
        paymentMethod: data.paymentMethod,
        couponCode: data.couponCode || (req.body as any).couponCode,
        userPhone: customerPhone,
        userEmail: customerEmail,
        tx,
      })

      // 2. Process items and validate stock atomically
      const processedItems = []
      for (const pItem of pricing.items) {
        const variant = await tx.productVariant.findUnique({
          where: { id: pItem.variantId },
          include: { product: true }
        })

        if (!variant) {
          throw new Error(`Variant ${pItem.variantId} not found`)
        }

        if (variant.stockCount < pItem.quantity) {
          throw new Error(`Insufficient stock for ${variant.product.name} (${variant.packagingType}). Available: ${variant.stockCount}, Requested: ${pItem.quantity}`)
        }

        processedItems.push({
          productId: pItem.productId,
          variantId: pItem.variantId,
          productName: pItem.productName,
          variantSku: pItem.variantSku,
          packagingType: pItem.packagingType,
          weightGrams: pItem.weightGrams,
          quantity: pItem.quantity,
          originalUnitPrice: pItem.regularUnitPrice,
          campaignDiscount: pItem.campaignDiscountPerUnit,
          campaignId: pItem.campaignId,
          unitPrice: pItem.effectiveUnitPrice,
          lineTotal: pItem.lineTotal,
        })

        // Atomic stock decrement with DB-level concurrency guard
        const decrementResult = await tx.productVariant.updateMany({
          where: {
            id: variant.id,
            stockCount: { gte: pItem.quantity }
          },
          data: {
            stockCount: {
              decrement: pItem.quantity
            }
          }
        })

        if (decrementResult.count === 0) {
          throw new Error(`Insufficient stock for ${variant.product.name} (${variant.packagingType}). Another customer just purchased the remaining units. Please refresh your cart.`)
        }
      }

      // 3. Totals and fees from pricing engine
      const subtotal = pricing.subtotal
      const deliveryFee = pricing.delivery.fee
      const convenienceFee = pricing.convenienceFee
      const finalTotalAmount = pricing.grandTotal
      const validCampaignId = pricing.activeCampaign?.id || null
      const validCampaignDiscount = pricing.campaignSavings || 0
      const validCouponCode = pricing.appliedCoupon?.code || null
      const validCouponDiscount = pricing.appliedCoupon?.discount || 0
      const totalSavings = pricing.totalSavings || 0

      // 4. Handle credit limit checks for B2B (SEC-01: Row-level lock to prevent TOCTOU race condition)
      if (data.paymentMethod === 'CREDIT_ACCOUNT') {
        if (!loggedInUser || !loggedInUser.isB2B) {
          throw new Error('Only B2B accounts can order using credit')
        }
        // Acquire row lock on user record in Neon PostgreSQL
        const lockedRows: any[] = await tx.$queryRaw`
          SELECT id, "isB2B", "isCreditEnabled", "creditLimit", "creditUsed" 
          FROM "users" 
          WHERE id = ${loggedInUser.id} 
          FOR UPDATE
        `
        const liveUser = lockedRows && lockedRows.length > 0 ? lockedRows[0] : null
        if (!liveUser || !liveUser.isB2B || !liveUser.isCreditEnabled) {
          throw new Error('B2B Store Credit facility is not enabled for your account. Please contact Anmol Enterprises administration.')
        }
        const creditLimit = Number(liveUser.creditLimit) || 0
        const creditUsed = Number(liveUser.creditUsed) || 0
        const remainingCredit = creditLimit - creditUsed
        if (remainingCredit < finalTotalAmount) {
          throw new Error(`Insufficient credit limit. Available: ₹${remainingCredit.toFixed(2)}, Order Total: ₹${finalTotalAmount.toFixed(2)}`)
        }

        // Update credit used inside the same locked transaction
        await tx.user.update({
          where: { id: loggedInUser.id },
          data: {
            creditUsed: {
              increment: finalTotalAmount
            }
          }
        })
      }

      // Validate addressId foreign key if provided
      let validAddressId: string | null = null
      if (data.addressId) {
        const addr = await tx.address.findUnique({ where: { id: data.addressId } })
        if (addr) validAddressId = data.addressId
      }

      // If coupon was successfully applied, increment its timesUsed count
      if (validCouponCode) {
        await tx.coupon.update({
          where: { code: validCouponCode },
          data: { timesUsed: { increment: 1 } },
        })
      }

      // 5. Create Order (Starts in PENDING - Awaiting Admin Confirmation)
      const newOrder = await tx.order.create({
        data: {
          orderNumber,
          userId: loggedInUser?.id || null,
          businessName: loggedInUser?.isB2B ? loggedInUser.businessName : null,
          guestName: data.guestName || loggedInUser?.name || null,
          guestPhone: cleanContactPhone || loggedInUser?.phone || null,
          addressId: validAddressId,
          deliveryAddress: data.deliveryAddress,
          deliveryCity: data.deliveryCity,
          deliveryPincode: data.deliveryPincode,
          deliverySlot: data.deliverySlot,
          deliveryDate: data.deliveryDate,
          paymentMethod: data.paymentMethod,
          paymentStatus: data.paymentMethod === 'CREDIT_ACCOUNT' ? 'CREDIT_PENDING' : 'PENDING',
          status: 'PENDING',
          subtotal,
          deliveryFee,
          coldHandlingFee: convenienceFee,
          campaignId: validCampaignId,
          campaignDiscount: validCampaignDiscount,
          couponCode: validCouponCode,
          couponDiscount: validCouponDiscount,
          totalSavings,
          totalAmount: finalTotalAmount,
          notes: data.notes,
          items: {
            create: processedItems
          },
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: 'PENDING',
              changedBy: (loggedInUser?.id || 'system') as string,
              note: 'Order placed & awaiting confirmation'
            }
          }
        }
      })

      return newOrder
    }, { maxWait: 10000, timeout: 20000 })

    // 5. Outside transaction: safely update user profile phone if needed without risking order abort
    if (loggedInUser && !loggedInUser.phone && cleanContactPhone.length === 10) {
      try {
        const existingPhoneUser = await prisma.user.findFirst({
          where: { phone: cleanContactPhone }
        })
        if (!existingPhoneUser) {
          await prisma.user.update({
            where: { id: loggedInUser.id },
            data: { phone: cleanContactPhone }
          })
        }
      } catch (phoneErr) {
        console.warn('Could not sync phone to user profile:', phoneErr)
      }
    }

    // Notify administrators via socket in real-time
    if (ioInstance) {
      ioInstance.to('admin').emit('new_order', order)
    }

    mockSendSMS(
      loggedInUser?.phone || data.guestPhone || '',
      `Order placed successfully! Order #${orderNumber} for ₹${order.totalAmount}. Thank you for choosing Anmol Frozen Express.`
    )
    mockSendPushNotification('Order Received!', `New order #${orderNumber} placed for ₹${order.totalAmount}`)

    return res.status(201).json(order)
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Create order error:', error)
    return res.status(400).json({ error: error.message || 'Failed to place order' })
  }
})

// ─── RAZORPAY PAYMENT GATEWAY ENDPOINTS ──────────────────────────────────────

// GET /api/config/razorpay-key — public client key
apiRouter.get('/config/razorpay-key', (_req: Request, res: Response) => {
  return res.json({
    keyId: env.RAZORPAY_KEY_ID || '',
    isTestMode: !env.isProd,
    hasRealKeys: Boolean(
      env.RAZORPAY_KEY_ID &&
      env.RAZORPAY_KEY_SECRET &&
      !env.RAZORPAY_KEY_ID.includes('placeholder') &&
      !env.RAZORPAY_KEY_ID.includes('mock')
    )
  })
})

// POST /api/create-order — Standard Razorpay Order Creation Endpoint
apiRouter.post('/create-order', async (req: Request, res: Response) => {
  try {
    const keyId = env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || ''
    const keySecret = env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || ''

    if (!keyId || !keySecret) {
      return res.status(401).json({ error: 'Razorpay API credentials missing or unauthorized' })
    }

    let amountInPaise = 0
    let currency = req.body.currency || 'INR'
    let receipt = req.body.receipt || ''
    let notes = req.body.notes || {}
    let matchedOrder: any = null

    // Support both orderId (database order lookup) and direct amount in paise
    if (req.body.orderId) {
      matchedOrder = await prisma.order.findUnique({
        where: { id: req.body.orderId }
      })
      if (!matchedOrder) {
        return res.status(404).json({ error: 'Order not found' })
      }
      if (matchedOrder.paymentStatus === 'PAID') {
        return res.status(400).json({ error: 'Order has already been paid' })
      }
      amountInPaise = Math.round(matchedOrder.totalAmount * 100)
      receipt = matchedOrder.orderNumber
      notes = {
        orderId: matchedOrder.id,
        orderNumber: matchedOrder.orderNumber,
        customerCity: matchedOrder.deliveryCity || ''
      }
    } else {
      const rawAmount = Number(req.body.amount)
      if (isNaN(rawAmount) || rawAmount < 100) {
        return res.status(400).json({ error: 'Amount must be at least 100 paise (₹1.00)' })
      }
      amountInPaise = Math.round(rawAmount)
      receipt = receipt || `rcpt_${Date.now().toString().slice(-8)}`
    }

    if (amountInPaise < 100) {
      return res.status(400).json({ error: 'Minimum order amount is 100 paise (₹1.00)' })
    }

    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret })
    const rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency,
      receipt,
      notes
    })

    if (matchedOrder) {
      await prisma.order.update({
        where: { id: matchedOrder.id },
        data: { razorpayOrderId: rzpOrder.id }
      })
    }

    return res.json({
      order_id: rzpOrder.id,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      key_id: keyId,
      keyId: keyId,
      receipt: rzpOrder.receipt
    })
  } catch (error: any) {
    console.error('[Razorpay create-order error]:', error)
    if (error?.statusCode === 401 || (error?.error && error?.error?.code === 'BAD_REQUEST_ERROR' && error?.message?.includes('auth'))) {
      return res.status(401).json({ error: 'Razorpay authentication failed' })
    }
    return res.status(500).json({ error: error?.error?.description || error.message || 'Failed to create Razorpay order' })
  }
})

// POST /api/verify-payment — Standard Razorpay Signature Verification Endpoint
apiRouter.post('/verify-payment', async (req: Request, res: Response) => {
  try {
    const keySecret = env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || ''
    if (!keySecret) {
      return res.status(500).json({ error: 'Razorpay secret key not configured' })
    }

    const order_id = req.body.razorpay_order_id || req.body.order_id
    const payment_id = req.body.razorpay_payment_id || req.body.payment_id
    const signature = req.body.razorpay_signature || req.body.signature

    if (!order_id || !payment_id || !signature) {
      return res.status(400).json({ error: 'Missing required parameters: order_id, payment_id, and signature are all required' })
    }

    // Algorithm: HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET)
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${order_id}|${payment_id}`)
      .digest('hex')

    const isValid = timingSafeEqualStr(expectedSignature, signature)

    if (!isValid) {
      console.warn(`[Razorpay Signature Mismatch]: Verification failed for order ${order_id}`)
      return res.status(400).json({ success: false, error: 'Signature verification failed' })
    }

    // Database order reconciliation if linked
    const dbOrderId = req.body.orderId
    let orderToUpdate = null
    if (dbOrderId) {
      orderToUpdate = await prisma.order.findUnique({ where: { id: dbOrderId } })
    } else {
      orderToUpdate = await prisma.order.findFirst({ where: { razorpayOrderId: order_id } })
    }

    if (orderToUpdate && orderToUpdate.paymentStatus !== 'PAID') {
      const updateResult = await prisma.order.updateMany({
        where: { id: orderToUpdate.id, paymentStatus: { not: 'PAID' } },
        data: {
          paymentStatus: 'PAID',
          status: orderToUpdate.status === 'PENDING' ? 'CONFIRMED' : orderToUpdate.status,
          notes: orderToUpdate.notes 
            ? `${orderToUpdate.notes} | Paid via Razorpay: ${payment_id}` 
            : `Paid via Razorpay: ${payment_id}`
        }
      })

      if (updateResult.count > 0) {
        await prisma.orderStatusLog.create({
          data: {
            orderId: orderToUpdate.id,
            fromStatus: orderToUpdate.status,
            toStatus: orderToUpdate.status === 'PENDING' ? 'CONFIRMED' : orderToUpdate.status,
            changedBy: 'razorpay_gateway',
            note: `Payment verified successfully (ID: ${payment_id})`
          }
        })

        if (ioInstance) {
          ioInstance.to('admin').emit('order_status_update', { id: orderToUpdate.id, paymentStatus: 'PAID' })
          ioInstance.to(`order-${orderToUpdate.id}`).emit('order_status_update', { id: orderToUpdate.id, paymentStatus: 'PAID' })
        }
      }
    }

    return res.json({
      success: true,
      message: 'Payment verified successfully',
      payment_id,
      order_id
    })
  } catch (error: any) {
    console.error('[Razorpay verify-payment error]:', error)
    return res.status(500).json({ error: error.message || 'Payment verification failed' })
  }
})

// POST /api/razorpay/create-order — generates order with Razorpay
apiRouter.post('/razorpay/create-order', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.body
    if (!orderId || typeof orderId !== 'string') {
      return res.status(400).json({ error: 'Order ID is required' })
    }

    // Fetch order from DB — NEVER trust client-submitted amount
    const order = await prisma.order.findUnique({
      where: { id: orderId }
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    if (order.paymentStatus === 'PAID') {
      return res.status(400).json({ error: 'Order has already been paid' })
    }

    // Idempotency: Reuse existing active Razorpay order if already generated
    if (order.razorpayOrderId && !order.razorpayOrderId.startsWith('order_mock_')) {
      return res.json({
        orderId: order.id,
        razorpayOrderId: order.razorpayOrderId,
        amount: Math.round(order.totalAmount * 100),
        currency: 'INR',
        keyId: env.RAZORPAY_KEY_ID,
        isMock: false
      })
    }

    const amountInPaise = Math.round(order.totalAmount * 100)
    const hasLiveKeys = Boolean(
      env.RAZORPAY_KEY_ID &&
      env.RAZORPAY_KEY_SECRET &&
      !env.RAZORPAY_KEY_ID.includes('placeholder') &&
      !env.RAZORPAY_KEY_ID.includes('mock')
    )

    // Production gate: In production, real keys are strictly required
    if (env.isProd && !hasLiveKeys) {
      console.error('[Razorpay] FATAL: Production environment without configured RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.')
      return res.status(500).json({ error: 'Payment gateway not configured for production.' })
    }

    // Development fallback mode: strictly restricted to non-production
    if (!hasLiveKeys) {
      const mockRzpOrderId = `order_mock_${order.id.slice(-8)}_${Date.now()}`
      await prisma.order.update({
        where: { id: order.id },
        data: { razorpayOrderId: mockRzpOrderId }
      })
      console.log(`[Razorpay DEV Mock]: Generated mock order ${mockRzpOrderId} for ₹${order.totalAmount}`)
      return res.json({
        orderId: order.id,
        razorpayOrderId: mockRzpOrderId,
        amount: amountInPaise,
        currency: 'INR',
        keyId: 'rzp_test_mock_key',
        isMock: true
      })
    }

    // Real Razorpay API Order Creation
    const basicAuth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${basicAuth}`
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: 'INR',
        receipt: order.orderNumber,
        notes: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          customerCity: order.deliveryCity
        }
      })
    })

    const rzpData = await rzpRes.json()

    if (!rzpRes.ok) {
      console.error('[Razorpay API Error]:', rzpData)
      return res.status(502).json({ error: rzpData.error?.description || 'Failed to create payment order with Razorpay' })
    }

    // Persist Razorpay Order ID to database
    await prisma.order.update({
      where: { id: order.id },
      data: { razorpayOrderId: rzpData.id }
    })

    return res.json({
      orderId: order.id,
      razorpayOrderId: rzpData.id,
      amount: rzpData.amount,
      currency: rzpData.currency,
      keyId: env.RAZORPAY_KEY_ID,
      isMock: false
    })
  } catch (error: any) {
    console.error('Create Razorpay order error:', error)
    return res.status(500).json({ error: error.message || 'Internal server error while initiating payment' })
  }
})

// Helper for constant-time cryptographic comparison (protects against timing attacks)
function timingSafeEqualStr(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

// POST /api/razorpay/verify — verifies payment signature (fast-path UX)
apiRouter.post('/razorpay/verify', async (req: Request, res: Response) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body

    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing required payment verification parameters' })
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true }
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    // Idempotent: If already marked PAID (e.g. webhook arrived first), return OK without duplicate writes
    if (order.paymentStatus === 'PAID') {
      return res.json({ success: true, message: 'Payment already verified', order })
    }

    const isMock = razorpay_order_id.startsWith('order_mock_')

    if (isMock) {
      // Hard gate: Never allow mock signature in production!
      if (env.isProd) {
        return res.status(403).json({ error: 'Mock payments are forbidden in production' })
      }
      // Strict mock signature check: rejects tampered signatures even in development
      if (razorpay_signature !== 'mock_signature') {
        return res.status(400).json({ error: 'Invalid payment signature. Payment verification failed.' })
      }
      console.log(`[Razorpay DEV Mock]: Verified mock payment for order ${order.orderNumber}`)
    } else {
      // Real HMAC SHA256 Signature Verification with timingSafeEqualStr
      const secret = env.RAZORPAY_KEY_SECRET
      const expectedSignature = crypto
        .createHmac('sha256', secret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex')

      if (!timingSafeEqualStr(expectedSignature, razorpay_signature)) {
        console.warn(`[Razorpay Verification Failure]: Signature mismatch for order ${order.orderNumber}`)
        return res.status(400).json({ error: 'Invalid payment signature. Payment verification failed.' })
      }
    }

    // Atomic conditional update: only update if not already marked PAID by a concurrent webhook
    const updateResult = await prisma.order.updateMany({
      where: {
        id: order.id,
        paymentStatus: { not: 'PAID' }
      },
      data: {
        paymentStatus: 'PAID',
        status: order.status === 'PENDING' ? 'CONFIRMED' : order.status,
        notes: order.notes 
          ? `${order.notes} | Paid via Razorpay: ${razorpay_payment_id}`
          : `Paid via Razorpay: ${razorpay_payment_id}`
      }
    })

    const updatedOrder = await prisma.order.findUnique({
      where: { id: order.id },
      include: { items: true }
    })

    // Only fire audit log and socket broadcast if THIS request performed the state transition
    if (updateResult.count > 0) {
      await prisma.orderStatusLog.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: updatedOrder!.status,
          changedBy: 'razorpay_gateway',
          note: `Payment verified successfully (ID: ${razorpay_payment_id})`
        }
      })

      if (ioInstance) {
        ioInstance.to('admin').emit('order_status_update', updatedOrder)
        ioInstance.to(`order-${order.id}`).emit('order_status_update', updatedOrder)
      }
    }

    return res.json({ success: true, message: 'Payment verified successfully', order: updatedOrder })
  } catch (error: any) {
    console.error('Verify Razorpay payment error:', error)
    return res.status(500).json({ error: error.message || 'Payment verification failed' })
  }
})

// POST /api/webhooks/razorpay — asynchronous reconciliation source of truth
apiRouter.post('/webhooks/razorpay', async (req: Request, res: Response) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string | undefined
    if (!signature) {
      return res.status(400).json({ error: 'Missing x-razorpay-signature header' })
    }

    const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET || env.RAZORPAY_KEY_SECRET
    if (!webhookSecret) {
      console.warn('[Razorpay Webhook]: No webhook secret configured')
      return res.status(500).json({ error: 'Webhook secret not configured' })
    }

    // Use rawBody buffer captured in express middleware
    const payload = (req as any).rawBody || Buffer.from(JSON.stringify(req.body))
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(payload)
      .digest('hex')

    if (!timingSafeEqualStr(expectedSignature, signature)) {
      console.warn('[Razorpay Webhook]: Invalid webhook signature')
      return res.status(400).json({ error: 'Invalid webhook signature' })
    }

    const event = req.body
    console.log(`[Razorpay Webhook]: Received event ${event.event}`)

    // Handle payment.captured or order.paid
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      const paymentEntity = event.payload?.payment?.entity
      const rzpOrderId = paymentEntity?.order_id || event.payload?.order?.entity?.id
      const paymentId = paymentEntity?.id || 'webhook_captured'
      const noteOrderId = paymentEntity?.notes?.orderId || event.payload?.order?.entity?.notes?.orderId

      let order = null
      if (rzpOrderId) {
        order = await prisma.order.findFirst({ where: { razorpayOrderId: rzpOrderId } })
      }
      if (!order && noteOrderId) {
        order = await prisma.order.findUnique({ where: { id: noteOrderId } })
      }

      if (order) {
        // Race condition guard: Check if customer switched to COD while payment was in transit
        const wasSwitchedToCod = order.paymentMethod === 'CASH_ON_DELIVERY'

        const updateResult = await prisma.order.updateMany({
          where: {
            id: order.id,
            paymentStatus: { not: 'PAID' }
          },
          data: {
            paymentStatus: 'PAID',
            // If order was switched to COD, convert back to ONLINE to prevent driver collecting cash
            ...(wasSwitchedToCod ? { paymentMethod: 'ONLINE_UPI' } : {}),
            status: order.status === 'PENDING' ? 'CONFIRMED' : order.status,
            notes: wasSwitchedToCod
              ? `[DISPATCH ALERT: PAID ONLINE - DO NOT COLLECT CASH] Online payment captured via Razorpay (${paymentId}). ${order.notes || ''}`.trim()
              : order.notes 
                ? `${order.notes} | Reconciled via Webhook: ${paymentId}`
                : `Reconciled via Webhook: ${paymentId}`
          }
        })

        if (updateResult.count > 0) {
          const updatedOrder = await prisma.order.findUnique({
            where: { id: order.id },
            include: { items: true }
          })

          await prisma.orderStatusLog.create({
            data: {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: updatedOrder!.status,
              changedBy: 'razorpay_webhook',
              note: wasSwitchedToCod
                ? `CRITICAL DISPATCH RECONCILIATION: Payment captured via Webhook (ID: ${paymentId}) after order was marked COD. Switched to PAID ONLINE to prevent duplicate cash collection.`
                : `Payment captured & verified via Webhook (ID: ${paymentId})`
            }
          })

          if (ioInstance) {
            ioInstance.to('admin').emit('order_status_update', updatedOrder)
            ioInstance.to(`order-${order.id}`).emit('order_status_update', updatedOrder)
          }

          console.log(`[Razorpay Webhook]: Reconciled order ${order.orderNumber} to PAID (wasSwitchedToCod: ${wasSwitchedToCod})`)
        } else {
          console.log(`[Razorpay Webhook]: Order ${order.orderNumber} already marked PAID (idempotent skip)`)
        }
      }
    }

    return res.json({ status: 'ok' })
  } catch (error: any) {
    console.error('Razorpay Webhook Error:', error)
    return res.status(500).json({ error: error.message || 'Webhook processing failed' })
  }
})

// POST /api/orders/:id/switch-to-cod — fallback for abandoned or failed online payments
apiRouter.post('/orders/:id/switch-to-cod', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const order = await prisma.order.findUnique({ where: { id } })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    // Authorization check: User must own the order, or be STAFF/ADMIN/SUPER_ADMIN
    const isOwner = order.userId === req.user!.id
    const isStaffOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role)
    if (!isOwner && !isStaffOrAdmin) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to modify this order.' })
    }

    if (order.paymentStatus === 'PAID') {
      return res.status(400).json({ error: 'Cannot switch a paid order to COD' })
    }

    // In-flight guard: If order has a live Razorpay order ID, verify with Razorpay API before allowing switch
    if (order.razorpayOrderId && !order.razorpayOrderId.startsWith('order_mock_') && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
      try {
        const authHeader = 'Basic ' + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')
        const rzpOrderRes = await fetch(`https://api.razorpay.com/v1/orders/${order.razorpayOrderId}`, {
          headers: { Authorization: authHeader }
        })
        if (rzpOrderRes.ok) {
          const rzpOrderData = await rzpOrderRes.json()
          if (rzpOrderData.status === 'paid' || (rzpOrderData.amount_paid && rzpOrderData.amount_paid > 0)) {
            // Already paid on Razorpay! Reconcile immediately
            await prisma.order.update({
              where: { id: order.id },
              data: {
                paymentStatus: 'PAID',
                status: order.status === 'PENDING' ? 'CONFIRMED' : order.status,
                notes: order.notes ? `${order.notes} | Paid via Razorpay` : 'Paid via Razorpay'
              }
            })
            return res.status(400).json({ 
              error: 'Payment has already been received on Razorpay. This order is paid and cannot be switched to COD.' 
            })
          }
        }
      } catch (rzpErr) {
        console.error('Error verifying Razorpay order status during switch-to-cod:', rzpErr)
      }
    }

    // Atomic update: only proceed if order is still NOT paid
    const updateResult = await prisma.order.updateMany({
      where: {
        id,
        paymentStatus: { not: 'PAID' }
      },
      data: {
        paymentMethod: 'CASH_ON_DELIVERY',
        status: order.status === 'PENDING' ? 'CONFIRMED' : order.status
      }
    })

    if (updateResult.count === 0) {
      return res.status(400).json({ error: 'Order was paid while switching to COD. Cannot switch to COD.' })
    }

    const updatedOrder = await prisma.order.findUnique({ where: { id } })

    await prisma.orderStatusLog.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: updatedOrder!.status,
        changedBy: 'customer',
        note: 'Customer switched payment method to Cash on Delivery (COD)'
      }
    })

    if (ioInstance) {
      ioInstance.to('admin').emit('order_status_update', updatedOrder)
      ioInstance.to(`order-${order.id}`).emit('order_status_update', updatedOrder)
    }

    return res.json({ success: true, order: updatedOrder })
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Failed to switch to COD' })
  }
})

// ─── B2B WALLET TOP-UP & CREDIT REPAYMENT ENDPOINTS ─────────────────────────

// POST /api/wallet/topup/create-order — initializes online payment order for wallet credit
apiRouter.post('/wallet/topup/create-order', authMiddleware, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const schema = z.object({
      amount: z.number().min(10, 'Minimum top-up amount is ₹10').max(500000, 'Maximum top-up amount is ₹5,00,000')
    })
    const { amount } = schema.parse(req.body)

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, phone: true, email: true, isB2B: true, creditLimit: true, creditUsed: true }
    })
    if (!user) return res.status(404).json({ error: 'User not found' })

    const amountInPaise = Math.round(amount * 100)

    // Check if real Razorpay gateway credentials are configured
    const hasRealRazorpay = Boolean(
      env.RAZORPAY_KEY_ID &&
      env.RAZORPAY_KEY_SECRET &&
      !env.RAZORPAY_KEY_ID.includes('placeholder') &&
      !env.RAZORPAY_KEY_ID.includes('mock')
    )

    if (!hasRealRazorpay) {
      if (env.isProd) {
        return res.status(500).json({ error: 'Payment gateway is temporarily unavailable' })
      }
      // Development mock order
      const mockRzpOrderId = `order_mock_topup_${Date.now()}`
      return res.json({
        success: true,
        razorpayOrderId: mockRzpOrderId,
        amount: amountInPaise,
        currency: 'INR',
        keyId: env.RAZORPAY_KEY_ID || 'rzp_test_mock',
        isMock: true,
        user: { name: user.name, phone: user.phone, email: user.email }
      })
    }

    // Real Razorpay API Order Creation
    const basicAuth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${basicAuth}`,
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: 'INR',
        receipt: `topup_${userId.slice(-6)}_${Date.now().toString().slice(-6)}`,
        notes: {
          purpose: 'B2B_WALLET_TOPUP',
          userId: user.id,
          userName: user.name || '',
          userPhone: user.phone || '',
        },
      }),
    })

    const rzpData = await rzpRes.json()
    if (!rzpRes.ok) {
      console.error('[Razorpay Topup Error]:', rzpData)
      return res.status(502).json({ error: rzpData.error?.description || 'Failed to initialize payment gateway' })
    }

    return res.json({
      success: true,
      razorpayOrderId: rzpData.id,
      amount: amountInPaise,
      currency: 'INR',
      keyId: env.RAZORPAY_KEY_ID,
      isMock: false,
      user: { name: user.name, phone: user.phone, email: user.email }
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: getZodErrorMessage(error) })
    console.error('Wallet create topup error:', error)
    return res.status(500).json({ error: error.message || 'Failed to initiate wallet top-up' })
  }
})

// POST /api/wallet/topup/verify — verifies payment signature and credits customer wallet balance
apiRouter.post('/wallet/topup/verify', authMiddleware, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const schema = z.object({
      razorpay_order_id: z.string(),
      razorpay_payment_id: z.string(),
      razorpay_signature: z.string(),
      amount: z.number().positive(),
    })
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount } = schema.parse(req.body)

    const isMock = razorpay_order_id.startsWith('order_mock_')

    if (isMock) {
      if (env.isProd) {
        return res.status(403).json({ error: 'Mock payments are forbidden in production' })
      }
      if (razorpay_signature !== 'mock_signature') {
        return res.status(400).json({ error: 'Invalid payment signature' })
      }
    } else {
      const secret = env.RAZORPAY_KEY_SECRET
      const expectedSignature = crypto
        .createHmac('sha256', secret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex')

      if (!timingSafeEqualStr(expectedSignature, razorpay_signature)) {
        console.warn(`[Razorpay Topup Verification Failure]: Signature mismatch for user ${userId}`)
        return res.status(400).json({ error: 'Invalid payment signature. Verification failed.' })
      }
    }

    // Atomic Balance Update with row-level lock
    const result = await prisma.$transaction(async (tx) => {
      const lockedRows: any[] = await tx.$queryRaw`
        SELECT id, name, "creditLimit", "creditUsed", "isCreditEnabled" 
        FROM "users" 
        WHERE id = ${userId} 
        FOR UPDATE
      `
      const liveUser = lockedRows && lockedRows.length > 0 ? lockedRows[0] : null
      if (!liveUser) throw new Error('User not found')

      const oldCreditUsed = Number(liveUser.creditUsed) || 0
      const oldCreditLimit = Number(liveUser.creditLimit) || 0
      // Repay dues: decrement creditUsed by amount (clamp at 0 or surplus)
      const newCreditUsed = Math.max(0, oldCreditUsed - amount)

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: { creditUsed: newCreditUsed },
        select: { id: true, name: true, phone: true, isB2B: true, creditLimit: true, creditUsed: true }
      })

      // Record financial trail in CreditAuditLog
      await tx.creditAuditLog.create({
        data: {
          adminId: userId,
          adminName: liveUser.name || 'B2B Customer',
          targetUserId: userId,
          businessName: liveUser.name,
          action: 'WALLET_TOPUP',
          oldCreditEnabled: Boolean(liveUser.isCreditEnabled),
          newCreditEnabled: Boolean(liveUser.isCreditEnabled),
          oldCreditLimit: oldCreditLimit,
          newCreditLimit: oldCreditLimit,
          reason: `Customer online top-up / dues repayment of ₹${amount.toFixed(2)} (Payment ID: ${razorpay_payment_id})`
        }
      })

      return {
        updatedUser,
        oldCreditUsed,
        newCreditUsed,
        availableCredit: Math.max(0, oldCreditLimit - newCreditUsed)
      }
    })

    if (ioInstance) {
      ioInstance.to('admin').emit('b2b_wallet_topup', {
        userId,
        amount,
        newCreditUsed: result.newCreditUsed,
        paymentId: razorpay_payment_id
      })
    }

    return res.json({
      success: true,
      message: `Payment of ₹${amount.toFixed(2)} received successfully! Your available wallet balance is now ₹${result.availableCredit.toFixed(2)}.`,
      user: result.updatedUser,
      availableCredit: result.availableCredit,
      creditUsed: result.newCreditUsed
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: getZodErrorMessage(error) })
    console.error('Verify wallet topup error:', error)
    return res.status(500).json({ error: error.message || 'Failed to verify wallet top-up payment' })
  }
})

apiRouter.get('/orders', authMiddleware, async (req: Request, res: Response) => {
  try {
    const orders = await prisma.order.findMany({
      where: { userId: req.user!.id },
      include: {
        items: {
          include: {
            product: true,
            variant: true
          }
        },
        review: true
      },
      orderBy: { createdAt: 'desc' }
    })
    return res.json(orders)
  } catch (error) {
    console.error('Fetch customer orders error:', error)
    return res.status(500).json({ error: 'Failed to fetch orders' })
  }
})

apiRouter.get('/orders/all', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const orders = await prisma.order.findMany({
      include: {
        items: {
          include: {
            product: true,
            variant: true
          }
        },
        driver: true,
        user: true
      },
      orderBy: [
        { deliveryDate: 'asc' },
        { createdAt: 'desc' }
      ]
    })
    return res.json(orders)
  } catch (error) {
    console.error('Fetch admin orders error:', error)
    return res.status(500).json({ error: 'Failed to fetch all orders' })
  }
})

// GET /orders/:id — requires auth; only the order owner or STAFF/ADMIN can view
apiRouter.get('/orders/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            product: true,
            variant: true
          }
        },
        driver: true,
        user: true,
        statusHistory: { orderBy: { createdAt: 'desc' } }
      }
    })

    if (!order) return res.status(404).json({ error: 'Order not found' })

    // Authorization: only the order's owner or SUPER_ADMIN/STAFF/ADMIN may view it
    const isOwner = order.userId === req.user!.id
    const isStaffOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role)
    if (!isOwner && !isStaffOrAdmin) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this order.' })
    }

    return res.json(order)
  } catch (error) {
    console.error('Fetch order detail error:', error)
    return res.status(500).json({ error: 'Failed to fetch order details' })
  }
})

apiRouter.put('/orders/:id/status', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const schema = z.object({
      status: z.enum(['PENDING', 'CONFIRMED', 'PACKING', 'PACKED', 'ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED']),
      note: z.string().optional()
    })
    const { status, note } = schema.parse(req.body)

    const currentOrder = await prisma.order.findUnique({ where: { id } })
    if (!currentOrder) return res.status(404).json({ error: 'Order not found' })

    // ── All state-changing operations are in ONE transaction ──────────────────
    // If any step fails, the entire operation rolls back atomically.
    // This prevents stock/credit from diverging from order status on DB errors.
    const order = await prisma.$transaction(async (tx) => {
      const timestampData: any = { status }
      if (status === 'PACKED') timestampData.packedAt = new Date()
      else if (status === 'OUT_FOR_DELIVERY') timestampData.dispatchedAt = new Date()
      else if (status === 'DELIVERED') {
        timestampData.deliveredAt = new Date()
        timestampData.paymentStatus = 'PAID'

        // Log DISPATCH movement on successful delivery if not previously logged
        const items = await tx.orderItem.findMany({ where: { orderId: id } })
        for (const item of items) {
          const variant = await tx.productVariant.findUnique({ where: { id: item.variantId } })
          if (variant) {
            await tx.stockMovement.create({
              data: {
                variantId: item.variantId,
                type: 'DISPATCH',
                quantity: item.quantity,
                balanceAfter: variant.stockCount,
                reason: `Order #${currentOrder.orderNumber} successfully delivered`,
                performedBy: req.user!.id as string,
              }
            })
          }
        }
      } else if (status === 'CANCELLED' || status === 'RETURNED') {
        // SEC-03: Return credit if paid via credit account ONLY if transitioning from non-cancelled/non-returned state
        if (!['CANCELLED', 'RETURNED'].includes(currentOrder.status)) {
          if (currentOrder.paymentMethod === 'CREDIT_ACCOUNT' && currentOrder.userId) {
            await tx.user.update({
              where: { id: currentOrder.userId },
              data: { creditUsed: { decrement: currentOrder.totalAmount } },
            })
          }
        }

        // Restock all items and log RETURN movement — inside transaction
        const items = await tx.orderItem.findMany({ where: { orderId: id } })
        for (const item of items) {
          const updatedVariant = await tx.productVariant.update({
            where: { id: item.variantId },
            data: { stockCount: { increment: item.quantity } },
          })

          await tx.stockMovement.create({
            data: {
              variantId: item.variantId,
              type: 'RETURN',
              quantity: item.quantity,
              balanceAfter: updatedVariant.stockCount,
              reason: status === 'RETURNED' 
                ? `Delivery unsuccessful / Product returned (Order #${currentOrder.orderNumber})` 
                : `Order #${currentOrder.orderNumber} cancelled`,
              notes: note || undefined,
              performedBy: req.user!.id as string,
            }
          })
        }
      }

      return await tx.order.update({
        where: { id },
        data: {
          ...timestampData,
          statusHistory: {
            create: {
              fromStatus: currentOrder.status, // actual current status, not hardcoded
              toStatus: status,
              changedBy: req.user!.id as string,
              note: note || `Status updated to ${status}`,
            },
          },
        },
        include: {
          items: {
            include: {
              product: true,
              variant: true
            }
          },
          driver: true,
          user: true,
          statusHistory: { orderBy: { createdAt: 'desc' } }
        },
      })
    })

    // Emit live socket updates
    const io = ioInstance
    if (io) {
      io.to(`order-${id}`).emit('order_status_update', order)
      io.emit('order_list_update', order)
    }

    // Trigger notification services in background
    const userPhone = currentOrder.guestPhone || (order as any).user?.phone
    if (userPhone) {
      mockSendSMS(userPhone, `Order #${currentOrder.orderNumber} status is now: ${status}.`)
    }
    mockSendPushNotification(`Order Update`, `Order #${currentOrder.orderNumber} is now ${status}`)

    // When order is successfully delivered, automatically dispatch official Tax Invoice to customer via email
    if (status === 'DELIVERED') {
      const recipientEmail = (order as any).user?.email
      sendOrderInvoiceEmail(id, recipientEmail).catch((err) => {
        console.error(`[Invoice Auto-Email]: Delivery email failed for order #${currentOrder.orderNumber}:`, err)
      })
    }

    // Record security & admin audit log
    await logAdminActivity(
      req,
      'UPDATE_ORDER_STATUS',
      id,
      currentOrder.orderNumber,
      `Updated Order #${currentOrder.orderNumber} status from "${currentOrder.status}" to "${status}"${note ? ` (Note: ${note})` : ''}`
    )

    return res.json(order)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update status error:', error)
    return res.status(500).json({ error: 'Failed to update order status' })
  }
})

apiRouter.put('/orders/:id/assign', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const schema = z.object({
      driverId: z.string()
    })
    const { driverId } = schema.parse(req.body)

    const order = await prisma.order.update({
      where: { id },
      data: {
        driverId,
        status: 'ASSIGNED',
        statusHistory: {
          create: {
            fromStatus: 'PACKED',
            toStatus: 'ASSIGNED',
            changedBy: req.user!.id as string,
            note: 'Driver assigned'
          }
        }
      },
      include: { items: true, driver: true }
    })

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', order)
      ioInstance.emit('order_list_update', order)
    }

    // Record security & admin audit log
    await logAdminActivity(
      req,
      'ASSIGN_DRIVER',
      id,
      order.orderNumber,
      `Assigned driver "${order.driver?.name || 'Driver'}" (${order.driver?.phone || 'N/A'}) to Order #${order.orderNumber}`
    )

    return res.json(order)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Assign driver error:', error)
    return res.status(500).json({ error: 'Failed to assign driver' })
  }
})

// ─── PERMANENT DELETE ORDER (Admin, Super Admin & Staff / Sub-Admins) ────────
const handleDeleteOrder = async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        user: true,
      }
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    const customerName = order.user?.name || order.businessName || order.guestName || 'Customer'
    const customerPhone = order.user?.phone || order.guestPhone || 'N/A'
    const itemsCount = order.items?.length || 0
    const itemsSummary = order.items?.map(i => `${i.quantity}x ${i.productName}`).join(', ') || 'No items'

    // If order was in progress (not delivered/cancelled/returned), restore inventory stock & B2B credit
    if (!['DELIVERED', 'CANCELLED', 'RETURNED'].includes(order.status)) {
      for (const item of order.items) {
        if (item.variantId) {
          await prisma.productVariant.update({
            where: { id: item.variantId },
            data: { stockCount: { increment: item.quantity } },
          }).catch(() => {})
        }
      }

      if (order.paymentMethod === 'CREDIT_ACCOUNT' && order.userId) {
        await prisma.user.update({
          where: { id: order.userId },
          data: { creditUsed: { decrement: order.totalAmount } },
        }).catch(() => {})
      }
    }

    // Permanently purge order (cascades related items, logs, reviews, complaints, commissions)
    await prisma.order.delete({
      where: { id }
    })

    // Record Security & Admin Audit Log
    await logAdminActivity(
      req,
      'DELETE_ORDER',
      order.id,
      order.orderNumber,
      `Permanently deleted Order #${order.orderNumber} (Customer: ${customerName} | Phone: ${customerPhone} | Amount: ₹${order.totalAmount} | Status: ${order.status} | Items: ${itemsSummary})`
    )

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_deleted', { orderId: id, orderNumber: order.orderNumber })
      ioInstance.to('admin').emit('order_list_update')
    }

    return res.json({
      success: true,
      message: `Order #${order.orderNumber} has been permanently deleted and audit log recorded.`
    })
  } catch (error: any) {
    console.error('Permanent delete order error:', error)
    return res.status(500).json({ error: error.message || 'Failed to permanently delete order' })
  }
}

apiRouter.delete('/orders/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), handleDeleteOrder)
apiRouter.delete('/admin/orders/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), handleDeleteOrder)

// ─── SEND TAX INVOICE EMAIL (Manual or On-Demand Trigger) ─────────────────────
apiRouter.post('/orders/:id/send-invoice-email', authMiddleware, async (req: Request, res: Response) => {
  try {
    const orderId = req.params.id as string
    const { email } = req.body || {}

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { user: true }
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    // Role guard: Only admin, staff, or the order owner can trigger invoice email
    const isStaffOrAdmin = req.user && ['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user.role)
    const isOwner = req.user && order.userId === req.user.id
    if (!isStaffOrAdmin && !isOwner) {
      return res.status(403).json({ error: 'Unauthorized to request invoice email for this order' })
    }

    const recipientEmail = (email && typeof email === 'string' && email.trim()) || order.user?.email
    if (!recipientEmail || !recipientEmail.includes('@')) {
      return res.status(400).json({ 
        error: 'Customer has no registered email address. Please enter an email address or share the invoice via WhatsApp.' 
      })
    }

    const result = await sendOrderInvoiceEmail(orderId, recipientEmail)
    if (!result.success) {
      return res.status(400).json({ error: result.error || 'Failed to send invoice email' })
    }

    // Audit log
    if (isStaffOrAdmin) {
      logAdminActivity(
        req,
        'SEND_INVOICE_EMAIL',
        order.id,
        order.orderNumber,
        `Emailed official Tax Invoice for Order #${order.orderNumber} to ${recipientEmail}`
      )
    }

    return res.json({ success: true, message: `Tax Invoice successfully sent to ${recipientEmail}` })
  } catch (error: any) {
    console.error('Send invoice email endpoint error:', error)
    return res.status(500).json({ error: error.message || 'Internal server error sending invoice email' })
  }
})

// ─── ADMIN B2B BUSINESS ACCOUNTS MANAGEMENT ─────────────────────────────────

// ─── ADMIN REGISTERED USERS MANAGEMENT (RETAIL & BUSINESS) ─────────────

apiRouter.get('/admin/users', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const typeFilter = ((req.query.type as string) || 'ALL').toUpperCase()
    const statusFilter = ((req.query.status as string) || 'ALL').toUpperCase()
    const search = ((req.query.search as string) || '').trim()

    const whereClause: any = {}

    // Registered Users list is strictly for actual customers (Retail & B2B).
    // Admins, Sub-Admins, and Staff are managed exclusively in Staff Management.
    const roleCondition = { role: 'CUSTOMER' }

    // Filter by type: RETAIL vs B2B vs ALL
    if (typeFilter === 'RETAIL') {
      whereClause.isB2B = false
    } else if (typeFilter === 'B2B') {
      whereClause.isB2B = true
    }

    // Filter by account or verification status
    if (statusFilter === 'ACTIVE') {
      whereClause.isActive = true
    } else if (statusFilter === 'DISABLED') {
      whereClause.isActive = false
    } else if (statusFilter === 'PENDING') {
      whereClause.isB2B = true
      whereClause.businessProfile = { verificationStatus: 'PENDING' }
    } else if (statusFilter === 'VERIFIED') {
      whereClause.isB2B = true
      whereClause.businessProfile = { verificationStatus: 'VERIFIED' }
    }

    // Keyword search
    if (search) {
      whereClause.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search } },
        { email: { contains: search, mode: 'insensitive' } },
        { businessName: { contains: search, mode: 'insensitive' } },
        { businessProfile: { gstin: { contains: search, mode: 'insensitive' } } }
      ]
    }

    // Combine with role condition
    const finalWhere = {
      ...whereClause,
      ...roleCondition,
    }

    const [users, totalCount, retailCount, b2bCount, pendingB2bCount, creditAgg, ordersCount] = await Promise.all([
      prisma.user.findMany({
        where: finalWhere,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          authProvider: true,
          isB2B: true,
          businessName: true,
          isCreditEnabled: true,
          creditLimit: true,
          creditUsed: true,
          phoneVerified: true,
          emailVerified: true,
          isActive: true,
          createdAt: true,
          businessProfile: true,
          addresses: {
            orderBy: { isDefault: 'desc' }
          },
          orders: {
            select: { id: true, totalAmount: true, status: true, createdAt: true },
            orderBy: { createdAt: 'desc' }
          },
          _count: { select: { orders: true } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.user.count({ where: roleCondition }),
      prisma.user.count({ where: { isB2B: false, ...roleCondition } }),
      prisma.user.count({ where: { isB2B: true, ...roleCondition } }),
      prisma.businessProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.user.aggregate({
        where: roleCondition,
        _sum: { creditLimit: true }
      }),
      prisma.order.count()
    ])

    return res.json({
      users,
      stats: {
        total: totalCount,
        retailCount,
        b2bCount,
        pendingB2bCount,
        creditAllocated: creditAgg._sum.creditLimit || 0,
        totalOrders: ordersCount
      }
    })
  } catch (error) {
    console.error('Fetch admin users error:', error)
    return res.status(500).json({ error: 'Failed to fetch registered users' })
  }
})

// Toggle user active / disabled status
apiRouter.put('/admin/users/:id/toggle-active', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const user = await prisma.user.findUnique({ where: { id: userId } })
    if (!user) return res.status(404).json({ error: 'User not found' })

    if (user.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin accounts cannot be deactivated.' })
    }
    if (user.role === 'ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin can deactivate Admin accounts.' })
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { isActive: !user.isActive }
    })

    return res.json({
      success: true,
      message: `User ${updated.name || updated.phone} is now ${updated.isActive ? 'ACTIVE' : 'DEACTIVATED'}`,
      user: updated
    })
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Failed to update user status' })
  }
})

// Toggle / Upgrade between Retail and B2B
apiRouter.put('/admin/users/:id/toggle-b2b', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const { isB2B, businessName, businessType, gstin, businessAddress } = req.body

    if (gstin && gstin.trim() && !GSTIN_REGEX.test(gstin.trim())) {
      return res.status(400).json({ error: 'Invalid GSTIN format. Expected 15-character Indian GSTIN (e.g. 27ABCDE1234F1Z5)' })
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessProfile: true }
    })
    if (!user) return res.status(404).json({ error: 'User not found' })

    if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
      return res.status(403).json({ error: 'Admin and Super Admin accounts cannot be modified as customer accounts.' })
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        isB2B,
        businessName: isB2B ? (businessName || user.businessName || `${user.name}'s Enterprise`) : user.businessName,
        businessProfile: isB2B ? {
          upsert: {
            create: {
              businessName: businessName || user.businessName || `${user.name}'s Enterprise`,
              businessType: businessType || 'OTHER',
              gstin: gstin || null,
              businessAddress: businessAddress || null,
              verificationStatus: 'VERIFIED',
              isCreditEnabled: false
            },
            update: {
              businessName: businessName || user.businessName || undefined,
              businessType: businessType || undefined,
              gstin: gstin || undefined,
              businessAddress: businessAddress !== undefined ? businessAddress : undefined
            }
          }
        } : undefined
      },
      include: { businessProfile: true }
    })

    return res.json({
      success: true,
      message: `User ${updated.name} updated to ${isB2B ? 'B2B Business Account' : 'Retail Customer'}`,
      user: updated
    })
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Failed to update user type' })
  }
})

// ─── CREATE USER (Admin & Super Admin) ──────────────────────────────────────────
apiRouter.post('/admin/users', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      name: z.string().min(2, 'Name must be at least 2 characters'),
      phone: z.string().regex(/^\d{10}$/, 'Phone must be exactly 10 digits').optional().or(z.literal('')),
      email: z.string().email('Invalid email').optional().or(z.literal('')),
      password: z.string().min(6, 'Password must be at least 6 characters').optional().or(z.literal('')),
      role: z.enum(['CUSTOMER', 'STAFF', 'ADMIN']).default('CUSTOMER'),
      isB2B: z.boolean().default(false),
    }).refine(data => (data.phone && data.phone.trim()) || (data.email && data.email.trim()), {
      message: 'Either a 10-digit mobile number or an email address is required',
      path: ['phone']
    })
    const { name, phone, email, password, role, isB2B } = schema.parse(req.body)

    // Only SUPER_ADMIN can create ADMIN accounts
    if (role === 'ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin can create Admin accounts.' })
    }

    const cleanPhone = phone && phone.trim() ? phone.trim() : null
    const cleanEmail = email && email.trim() ? email.trim().toLowerCase() : null

    // Check phone uniqueness if provided
    if (cleanPhone) {
      const existing = await prisma.user.findUnique({ where: { phone: cleanPhone } })
      if (existing) return res.status(409).json({ error: 'A user with this phone number already exists.' })
    }

    // Check email uniqueness if provided
    if (cleanEmail) {
      const existingEmail = await prisma.user.findUnique({ where: { email: cleanEmail } })
      if (existingEmail) return res.status(409).json({ error: 'A user with this email already exists.' })
    }

    const passwordHash = password && password.trim() ? await bcrypt.hash(password.trim(), 10) : null

    const user = await prisma.user.create({
      data: {
        name,
        phone: cleanPhone,
        email: cleanEmail,
        passwordHash,
        role,
        isB2B,
        phoneVerified: false,
        emailVerified: !!cleanEmail,
        isActive: true,
        authProvider: cleanEmail ? 'EMAIL' : 'PHONE',
        businessName: isB2B ? `${name}'s Business` : null,
      }
    })

    logAdminActivity(req, 'CREATE_USER', user.id, user.name || user.phone || 'New User', `Created ${user.role} user: ${user.name} (${user.phone || user.email || 'No contact'})${user.isB2B ? ' [B2B]' : ''}`)
    return res.status(201).json({ success: true, message: `User "${name}" (${role}) created successfully.`, user })
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: getZodErrorMessage(error) })
    return res.status(500).json({ error: error.message || 'Failed to create user' })
  }
})

// ─── UPDATE USER BASIC INFO & ROLE & PASSWORD (Admin & Super Admin) ──────────────────────────
apiRouter.patch('/admin/users/:id', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const schema = z.object({
      name: z.string().min(2).optional(),
      phone: z.string().regex(/^\d{10}$/, 'Phone must be exactly 10 digits').optional(),
      email: z.string().email('Invalid email').optional().or(z.literal('')),
      password: z.string().min(6, 'Password must be at least 6 characters').optional().or(z.literal('')),
      role: z.enum(['CUSTOMER', 'STAFF', 'ADMIN']).optional(),
    })
    const updates = schema.parse(req.body)

    const user = await prisma.user.findUnique({ where: { id: userId } })
    if (!user) return res.status(404).json({ error: 'User not found' })

    // Hierarchy guards
    if (user.role === 'SUPER_ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin accounts can only be managed by Super Admin.' })
    }
    if (user.role === 'ADMIN' && req.user?.role !== 'SUPER_ADMIN' && req.user?.id !== userId) {
      return res.status(403).json({ error: 'Only Super Admin can edit other Admin accounts.' })
    }

    // Role elevation guard: only SUPER_ADMIN can grant or revoke ADMIN role
    if (updates.role && updates.role !== user.role) {
      if ((updates.role === 'ADMIN' || user.role === 'ADMIN') && req.user?.role !== 'SUPER_ADMIN') {
        return res.status(403).json({ error: 'Only Super Admin can assign or change Admin roles.' })
      }
    }

    // Check phone uniqueness if changing
    if (updates.phone && updates.phone !== user.phone) {
      const clash = await prisma.user.findUnique({ where: { phone: updates.phone } })
      if (clash) return res.status(409).json({ error: 'Another user already has this phone number.' })
    }

    // Check email uniqueness if changing
    if (updates.email && updates.email !== user.email) {
      const clash = await prisma.user.findUnique({ where: { email: updates.email } })
      if (clash) return res.status(409).json({ error: 'Another user already has this email.' })
    }

    let passwordHash: string | undefined = undefined
    if (updates.password && updates.password.trim()) {
      passwordHash = await bcrypt.hash(updates.password.trim(), 10)
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(updates.name && { name: updates.name }),
        ...(updates.phone && { phone: updates.phone }),
        ...(updates.email !== undefined && { email: updates.email || null }),
        ...(updates.role && { role: updates.role }),
        ...(passwordHash && { passwordHash }),
      }
    })

    logAdminActivity(req, 'UPDATE_USER', userId, updated.name || updated.phone || 'User', `Updated details for user ${updated.name || updated.phone}`)
    return res.json({ success: true, message: 'User info updated successfully.', user: updated })
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: getZodErrorMessage(error) })
    return res.status(500).json({ error: error.message || 'Failed to update user' })
  }
})

// ─── DELETE USER (Admin & Super Admin) ──────────────────────────────────────────
apiRouter.delete('/admin/users/:id', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string

    const user = await prisma.user.findUnique({ where: { id: userId } })
    if (!user) return res.status(404).json({ error: 'User not found' })

    // Protect Super Admin from deletion
    if (user.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin accounts cannot be deleted.' })
    }

    // Only Super Admin can delete Admin accounts
    if (user.role === 'ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin can delete Admin accounts.' })
    }

    // Anonymize orders to preserve order history integrity (do not hard-delete orders)
    await prisma.order.updateMany({
      where: { userId },
      data: { userId: null, guestName: user.name || 'Deleted User', guestPhone: user.phone || '' }
    })

    // Delete user (cascades: addresses, otpVerification, businessProfile via Prisma relations)
    await prisma.user.delete({ where: { id: userId } })

    logAdminActivity(req, 'DELETE_USER', userId, user.name || user.phone || 'Deleted User', `Deleted user account "${user.name || user.phone}" (Role: ${user.role})`)

    return res.json({ success: true, message: `User "${user.name || user.phone}" has been deleted.` })
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Failed to delete user' })
  }
})


// ─── GET USER ORDERS (Admin) ──────────────────────────────────────────────────
apiRouter.get('/admin/users/:id/orders', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        isB2B: true,
        businessName: true,
      }
    })
    if (!user) return res.status(404).json({ error: 'User not found' })

    const orders = await prisma.order.findMany({
      where: { userId },
      include: {
        items: true,
        driver: {
          select: { id: true, name: true, vehicleNumber: true, phone: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    })

    const totalSpent = orders.reduce((sum, o) => sum + (o.status !== 'CANCELLED' ? o.totalAmount : 0), 0)

    return res.json({
      success: true,
      user,
      totalSpent,
      totalOrders: orders.length,
      orders
    })
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Failed to fetch user orders' })
  }
})

apiRouter.get('/admin/business-accounts', authMiddleware, requireRole(['ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const statusFilter = req.query.status as string | undefined
    const typeFilter = req.query.type as string | undefined
    
    const whereClause: any = {}
    if (typeFilter === 'RETAIL') {
      whereClause.isB2B = false
    } else if (typeFilter === 'B2B') {
      whereClause.isB2B = true
    } else if (!typeFilter) {
      // If legacy call without type filter, keep isB2B: true
      whereClause.isB2B = true
    }

    if (statusFilter && statusFilter !== 'ALL') {
      whereClause.businessProfile = { verificationStatus: statusFilter }
    }

    const users = await prisma.user.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        authProvider: true,
        isB2B: true,
        isCreditEnabled: true,
        businessName: true,
        creditLimit: true,
        creditUsed: true,
        phoneVerified: true,
        emailVerified: true,
        isActive: true,
        createdAt: true,
        businessProfile: true,
        addresses: {
          take: 2,
          orderBy: { isDefault: 'desc' }
        },
        _count: { select: { orders: true } }
      },
      orderBy: { createdAt: 'desc' }
    })

    return res.json(users)
  } catch (error) {
    console.error('Fetch business accounts error:', error)
    return res.status(500).json({ error: 'Failed to fetch business accounts' })
  }
})

// Toggle Credit Facility for B2B Account
apiRouter.put('/admin/business-accounts/:id/toggle-credit', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const schema = z.object({
      isCreditEnabled: z.boolean(),
      creditLimit: z.number().min(0).optional(),
    })
    const { isCreditEnabled, creditLimit } = schema.parse(req.body)

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessProfile: true }
    })

    if (!user) return res.status(404).json({ error: 'Business user not found' })

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        isCreditEnabled,
        creditLimit: creditLimit !== undefined ? creditLimit : user.creditLimit,
        businessProfile: user.businessProfile ? {
          update: {
            isCreditEnabled
          }
        } : undefined
      },
      include: { businessProfile: true }
    })

    // Record Audit Log Entry for Financial B2B Credit Change
    await prisma.creditAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name || req.user!.phone || 'Admin',
        targetUserId: user.id,
        businessName: user.businessName || user.name,
        action: 'TOGGLE_CREDIT',
        oldCreditEnabled: user.isCreditEnabled,
        newCreditEnabled: isCreditEnabled,
        oldCreditLimit: user.creditLimit,
        newCreditLimit: updatedUser.creditLimit,
        reason: `Credit facility ${isCreditEnabled ? 'ENABLED' : 'DISABLED'} by admin ${req.user!.name || req.user!.phone}`
      }
    })

    logAdminActivity(req, 'TOGGLE_CREDIT', user.id, user.businessName || user.name, `Credit facility ${isCreditEnabled ? 'ENABLED' : 'DISABLED'} (Limit: Rs ${updatedUser.creditLimit})`)

    return res.json({
      message: `Credit facility ${isCreditEnabled ? 'ENABLED' : 'DISABLED'} for ${user.businessName || user.name}`,
      user: updatedUser
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Toggle credit error:', error)
    return res.status(500).json({ error: 'Failed to update credit status' })
  }
})

apiRouter.put('/admin/business-accounts/:id/verify', authMiddleware, requireRole(['ADMIN']), async (req: Request, res: Response) => {
  try {
    const userId = req.params.id as string
    const schema = z.object({
      verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
      creditLimit: z.number().min(0).optional(),
      creditTier: z.enum(['BRONZE', 'SILVER', 'GOLD']).optional(),
      notes: z.string().optional()
    })
    const data = schema.parse(req.body)

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessProfile: true }
    })

    if (!user) return res.status(404).json({ error: 'Business user not found' })

    // Update credit limit on User
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        creditLimit: data.creditLimit !== undefined ? data.creditLimit : user.creditLimit,
        businessProfile: user.businessProfile ? {
          update: {
            verificationStatus: data.verificationStatus,
            creditTier: data.creditTier || user.businessProfile.creditTier,
            approvedBy: req.user!.id,
            approvedAt: data.verificationStatus === 'VERIFIED' ? new Date() : user.businessProfile.approvedAt,
          }
        } : {
          create: {
            businessName: user.businessName || 'Business Owner',
            businessType: 'OTHER',
            verificationStatus: data.verificationStatus,
            creditTier: data.creditTier || 'BRONZE',
            approvedBy: req.user!.id,
            approvedAt: data.verificationStatus === 'VERIFIED' ? new Date() : undefined,
          }
        }
      },
      include: { businessProfile: true }
    })

    // Record Audit Log Entry for Financial B2B Verification Change
    await prisma.creditAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name || req.user!.phone || 'Admin',
        targetUserId: user.id,
        businessName: user.businessName || user.name,
        action: 'VERIFY_BUSINESS',
        oldCreditEnabled: user.isCreditEnabled,
        newCreditEnabled: updatedUser.isCreditEnabled,
        oldCreditLimit: user.creditLimit,
        newCreditLimit: updatedUser.creditLimit,
        reason: `Business verification status set to ${data.verificationStatus}`
      }
    })

    logAdminActivity(req, 'VERIFY_B2B', user.id, user.businessName || user.name, `B2B account verification updated to ${data.verificationStatus} (Tier: ${data.creditTier || 'BRONZE'}, Limit: Rs ${updatedUser.creditLimit})`)

    // Send SMS notification mock
    if (updatedUser.phone) {
      mockSendSMS(updatedUser.phone, `Anmol Enterprises B2B Status: Your business account is now ${data.verificationStatus}. Credit Limit: Rs ${updatedUser.creditLimit}`)
    }

    return res.json({
      message: `Business account updated to ${data.verificationStatus}`,
      user: updatedUser
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Verify business account error:', error)
    return res.status(500).json({ error: 'Failed to verify business account' })
  }
})

// GET /admin/credit-audit-logs — fetch financial audit history
apiRouter.get('/admin/credit-audit-logs', authMiddleware, requireRole(['ADMIN']), async (_req: Request, res: Response) => {
  try {
    const logs = await prisma.creditAuditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100
    })
    return res.json(logs)
  } catch (error) {
    console.error('Fetch audit logs error:', error)
    return res.status(500).json({ error: 'Failed to fetch credit audit logs' })
  }
})

// ─── SUB-ADMIN & STAFF ACCESS MANAGEMENT ─────────────────

// GET /admin/sub-admins — fetch all Sub-Admin & Staff accounts with permissions
apiRouter.get('/admin/sub-admins', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (_req: Request, res: Response) => {
  try {
    const staffMembers = await prisma.user.findMany({
      where: {
        role: { in: ['ADMIN', 'STAFF'] }
      },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        permissions: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' }
    })

    return res.json({ staffMembers })
  } catch (error) {
    console.error('Fetch sub-admins error:', error)
    return res.status(500).json({ error: 'Failed to fetch sub-admin accounts' })
  }
})

// POST /admin/sub-admins — create new Sub-Admin / Staff account with permissions
apiRouter.post('/admin/sub-admins', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const callerRole = req.user!.role

    const schema = z.object({
      name: z.string().min(2, 'Name must be at least 2 characters'),
      phone: z.string().regex(/^\d{10}$/, 'Phone must be exactly 10 digits'),
      email: z.string().email('Invalid email').optional().or(z.literal('')),
      password: z.string().min(6, 'Password must be at least 6 characters'),
      role: z.enum(['STAFF', 'ADMIN']).default('STAFF'),
      permissions: z.array(z.string()).default(['orders']),
    })

    const body = schema.parse(req.body)

    // Security check: Sub-admin (ADMIN) can ONLY create operational STAFF, cannot create ADMIN or SUPER_ADMIN
    if (callerRole === 'ADMIN' && body.role !== 'STAFF') {
      return res.status(403).json({ error: 'Sub-Admins can only create Staff Dispatch Manager accounts.' })
    }

    const existingPhone = await prisma.user.findUnique({ where: { phone: body.phone } })
    if (existingPhone) {
      return res.status(409).json({ error: 'A staff member with this phone number already exists.' })
    }

    if (body.email && body.email.trim()) {
      const existingEmail = await prisma.user.findUnique({ where: { email: body.email.trim().toLowerCase() } })
      if (existingEmail) {
        return res.status(409).json({ error: 'A staff member with this email address already exists.' })
      }
    }

    const passwordHash = await bcrypt.hash(body.password, 10)

    const newStaff = await prisma.user.create({
      data: {
        name: body.name,
        phone: body.phone,
        email: body.email && body.email.trim() ? body.email.trim().toLowerCase() : null,
        passwordHash,
        role: body.role,
        permissions: body.permissions,
        isActive: true,
        phoneVerified: true,
      }
    })

    // Log security audit event
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: 'CREATE_STAFF',
        targetId: newStaff.id,
        targetName: newStaff.name,
        details: `Created ${newStaff.role} account "${newStaff.name}" (+91 ${newStaff.phone}) with permissions: [${body.permissions.join(', ')}]`,
      }
    })

    return res.status(201).json({
      message: `${newStaff.role === 'ADMIN' ? 'Sub-admin' : 'Staff'} "${newStaff.name}" created successfully.`,
      staff: newStaff
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Create sub-admin error:', error)
    return res.status(500).json({ error: error.message || 'Failed to create sub-admin' })
  }
})

// PUT /admin/sub-admins/:id — update staff profile details (name, phone, email, password, role)
apiRouter.put('/admin/sub-admins/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const callerRole = req.user!.role
    const id = req.params.id as string

    const targetUser = await prisma.user.findUnique({ where: { id } })
    if (!targetUser) return res.status(404).json({ error: 'User not found' })

    // Strict guard: No one can edit a SUPER_ADMIN via this endpoint
    if (targetUser.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin credentials cannot be modified by staff.' })
    }

    // Strict guard: Sub-admin (ADMIN) can only edit STAFF
    if (callerRole === 'ADMIN' && targetUser.role === 'ADMIN' && targetUser.id !== req.user!.id) {
      return res.status(403).json({ error: 'Sub-Admins can only edit Staff Dispatch Manager accounts.' })
    }

    const schema = z.object({
      name: z.string().min(2, 'Name must be at least 2 characters').optional(),
      phone: z.string().regex(/^\d{10}$/, 'Phone must be exactly 10 digits').optional(),
      email: z.string().email('Invalid email').optional().or(z.literal('')),
      password: z.string().min(6, 'Password must be at least 6 characters').optional().or(z.literal('')),
      role: z.enum(['STAFF', 'ADMIN']).optional(),
    })

    const body = schema.parse(req.body)

    // Security check: Sub-admin cannot promote anyone to ADMIN or SUPER_ADMIN
    if (callerRole === 'ADMIN' && body.role && body.role !== 'STAFF') {
      return res.status(403).json({ error: 'Sub-Admins cannot change role to Sub-Admin.' })
    }

    // Check duplicate phone if phone changed
    if (body.phone && body.phone !== targetUser.phone) {
      const existingPhone = await prisma.user.findUnique({ where: { phone: body.phone } })
      if (existingPhone && existingPhone.id !== id) {
        return res.status(409).json({ error: 'A staff member with this phone number already exists.' })
      }
    }

    // Check duplicate email if email changed
    if (body.email && body.email.trim() && body.email.trim().toLowerCase() !== targetUser.email) {
      const existingEmail = await prisma.user.findUnique({ where: { email: body.email.trim().toLowerCase() } })
      if (existingEmail && existingEmail.id !== id) {
        return res.status(409).json({ error: 'A staff member with this email address already exists.' })
      }
    }

    const updateData: any = {}
    if (body.name) updateData.name = body.name
    if (body.phone) updateData.phone = body.phone
    if (body.email !== undefined) {
      updateData.email = body.email && body.email.trim() ? body.email.trim().toLowerCase() : null
    }
    if (body.role && callerRole === 'SUPER_ADMIN') {
      updateData.role = body.role
    }
    if (body.password && body.password.trim()) {
      updateData.passwordHash = await bcrypt.hash(body.password, 10)
    }

    const updatedUser = await prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        permissions: true,
        isActive: true,
      }
    })

    // Log security audit event
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: 'UPDATE_STAFF',
        targetId: targetUser.id,
        targetName: updatedUser.name,
        details: `Updated details for ${updatedUser.name} (${updatedUser.role}, +91 ${updatedUser.phone})`,
      }
    })

    return res.json({
      message: `Staff member "${updatedUser.name}" updated successfully.`,
      user: updatedUser
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update sub-admin error:', error)
    return res.status(500).json({ error: error.message || 'Failed to update staff member' })
  }
})

// PUT /admin/sub-admins/:id/permissions — update module permissions
apiRouter.put('/admin/sub-admins/:id/permissions', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const callerRole = req.user!.role
    const id = req.params.id as string
    const schema = z.object({
      permissions: z.array(z.string()),
    })
    const { permissions } = schema.parse(req.body)

    const targetUser = await prisma.user.findUnique({ where: { id } })
    if (!targetUser) return res.status(404).json({ error: 'User not found' })

    // Strict guard: No one can edit a SUPER_ADMIN's permissions
    if (targetUser.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin permissions are master-level and cannot be modified.' })
    }

    // Strict guard: Sub-admin (ADMIN) can only edit permissions of STAFF
    if (callerRole === 'ADMIN' && targetUser.role === 'ADMIN' && targetUser.id !== req.user!.id) {
      return res.status(403).json({ error: 'Sub-Admins can only modify permissions for Staff Dispatch Managers.' })
    }

    const oldPerms = targetUser.permissions.join(', ') || 'none'
    const newPerms = permissions.join(', ') || 'none'

    const updatedUser = await prisma.user.update({
      where: { id },
      data: { permissions },
      select: {
        id: true,
        name: true,
        role: true,
        permissions: true,
      }
    })

    // Log security audit event
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: 'UPDATE_PERMISSIONS',
        targetId: targetUser.id,
        targetName: targetUser.name,
        details: `Updated permissions for ${targetUser.name}: [${newPerms}] (was: [${oldPerms}])`,
      }
    })

    return res.json({
      message: `Permissions updated successfully for ${updatedUser.name}.`,
      user: updatedUser
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: getZodErrorMessage(error) })
    }
    console.error('Update permissions error:', error)
    return res.status(500).json({ error: error.message || 'Failed to update permissions' })
  }
})

// PUT /admin/sub-admins/:id/status — toggle active / disabled status
apiRouter.put('/admin/sub-admins/:id/status', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const callerRole = req.user!.role
    const id = req.params.id as string
    const targetUser = await prisma.user.findUnique({ where: { id } })
    if (!targetUser) return res.status(404).json({ error: 'User not found' })

    // Strict guard: Super Admin account can NEVER be disabled
    if (targetUser.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin account cannot be disabled.' })
    }

    // Strict guard: Sub-admin (ADMIN) cannot disable another ADMIN or themselves
    if (callerRole === 'ADMIN' && targetUser.role === 'ADMIN') {
      return res.status(403).json({ error: 'Sub-Admins cannot disable other Sub-Admin accounts.' })
    }

    const newStatus = !targetUser.isActive

    const updated = await prisma.user.update({
      where: { id },
      data: { isActive: newStatus },
      select: { id: true, name: true, isActive: true }
    })

    // Log security audit event
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: newStatus ? 'ENABLE_ACCOUNT' : 'DISABLE_ACCOUNT',
        targetId: targetUser.id,
        targetName: targetUser.name,
        details: `${newStatus ? 'Enabled' : 'Disabled'} account access for ${targetUser.name}`,
      }
    })

    return res.json({
      message: `Account ${newStatus ? 'enabled' : 'disabled'} successfully.`,
      user: updated
    })
  } catch (error: any) {
    console.error('Toggle status error:', error)
    return res.status(500).json({ error: error.message || 'Failed to toggle account status' })
  }
})

// DELETE /admin/sub-admins/:id — delete a sub-admin / staff member
apiRouter.delete('/admin/sub-admins/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const callerRole = req.user!.role
    const id = req.params.id as string
    const targetUser = await prisma.user.findUnique({ where: { id } })
    if (!targetUser) return res.status(404).json({ error: 'User not found' })

    // Strict guard: Super Admin account can NEVER be deleted
    if (targetUser.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super Admin account cannot be deleted.' })
    }

    // Strict guard: Sub-admin (ADMIN) can only delete STAFF, never an ADMIN
    if (callerRole === 'ADMIN' && targetUser.role === 'ADMIN') {
      return res.status(403).json({ error: 'Sub-Admins cannot delete Sub-Admin accounts. Only Super Admin has this right.' })
    }

    await prisma.user.delete({ where: { id } })

    // Log security audit event
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: 'DELETE_SUBADMIN',
        targetId: targetUser.id,
        targetName: targetUser.name,
        details: `Deleted ${targetUser.role} account "${targetUser.name}" (+91 ${targetUser.phone})`,
      }
    })

    return res.json({
      message: `Account "${targetUser.name}" deleted successfully.`
    })
  } catch (error: any) {
    console.error('Delete sub-admin error:', error)
    return res.status(500).json({ error: error.message || 'Failed to delete sub-admin' })
  }
})

// GET /admin/audit-logs — fetch security audit logs
apiRouter.get('/admin/audit-logs', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const limit = Math.min(1000, parseInt(req.query.limit as string) || 200)
    const { action, search } = req.query

    const where: any = {}
    if (action && action !== 'ALL') {
      where.action = String(action)
    }

    if (search && String(search).trim()) {
      const q = String(search).trim()
      where.OR = [
        { adminName: { contains: q, mode: 'insensitive' } },
        { targetName: { contains: q, mode: 'insensitive' } },
        { details: { contains: q, mode: 'insensitive' } },
        { action: { contains: q, mode: 'insensitive' } },
      ]
    }

    const logs = await prisma.adminAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
    })

    return res.json({ logs })
  } catch (error) {
    console.error('Fetch audit logs error:', error)
    return res.status(500).json({ error: 'Failed to fetch audit logs' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ─── CUSTOMER CHAT & BROADCAST MESSAGING API ─────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// In-memory rate limiting for chat messages: max 20 messages per user per minute
const chatRateLimitTracker = new Map<string, number[]>()

function checkChatRateLimit(userId: string): boolean {
  const now = Date.now()
  const windowMs = 60 * 1000 // 1 minute
  const maxPerMin = 20

  const timestamps = (chatRateLimitTracker.get(userId) || []).filter(t => now - t < windowMs)
  if (timestamps.length >= maxPerMin) return false

  timestamps.push(now)
  chatRateLimitTracker.set(userId, timestamps)
  return true
}

// ─── 1. CUSTOMER: Get active conversation & messages ──────────────────────────
apiRouter.get('/chat/conversation', authMiddleware, async (req: Request, res: Response) => {
  try {
    const customerId = req.user!.id

    let conversation = await prisma.chatConversation.findUnique({
      where: { customerId },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 100,
        },
      },
    })

    if (!conversation) {
      conversation = await prisma.chatConversation.create({
        data: {
          customerId,
          status: 'OPEN',
          lastMessagePreview: 'Started conversation',
        },
        include: {
          messages: true,
        },
      })
    }

    // Auto-mark unread messages for customer as read
    if (conversation.unreadForCustomer > 0) {
      await prisma.$transaction([
        prisma.chatConversation.update({
          where: { id: conversation.id },
          data: { unreadForCustomer: 0 },
        }),
        prisma.chatMessage.updateMany({
          where: {
            conversationId: conversation.id,
            senderRole: 'ADMIN',
            readAt: null,
          },
          data: { readAt: new Date() },
        }),
      ])
      conversation.unreadForCustomer = 0
    }

    return res.json({ conversation })
  } catch (error: any) {
    console.error('Get customer chat error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch conversation' })
  }
})

// ─── 2. CUSTOMER: Send a chat message ─────────────────────────────────────────
apiRouter.post('/chat/send', authMiddleware, async (req: Request, res: Response) => {
  try {
    const customerId = req.user!.id
    if (!checkChatRateLimit(customerId)) {
      return res.status(429).json({ error: 'Too many messages sent. Please slow down.' })
    }

    const schema = z.object({
      body: z.string().trim().min(1, 'Message cannot be empty').max(2000, 'Message cannot exceed 2000 characters'),
      orderId: z.string().optional().nullable(),
      clientMessageId: z.string().optional(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid input' })
    }

    const { body, orderId, clientMessageId } = parsed.data

    // Check optional order ownership if provided
    if (orderId) {
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { id: true, userId: true },
      })
      if (!order || (order.userId && order.userId !== customerId && !['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role))) {
        return res.status(403).json({ error: 'Invalid order reference' })
      }
    }

    // Upsert or retrieve conversation
    let conversation = await prisma.chatConversation.findUnique({
      where: { customerId },
    })

    if (!conversation) {
      conversation = await prisma.chatConversation.create({
        data: {
          customerId,
          status: 'OPEN',
          orderId: orderId || null,
        },
      })
    } else if (orderId && !conversation.orderId) {
      conversation = await prisma.chatConversation.update({
        where: { id: conversation.id },
        data: { orderId },
      })
    }

    // Idempotency check if clientMessageId is present
    if (clientMessageId) {
      const existing = await prisma.chatMessage.findUnique({
        where: {
          conversationId_clientMessageId: {
            conversationId: conversation.id,
            clientMessageId,
          },
        },
      })
      if (existing) {
        return res.json({ message: existing, duplicate: true })
      }
    }

    const preview = body.length > 80 ? `${body.substring(0, 77)}...` : body

    const [newMessage, updatedConv] = await prisma.$transaction([
      prisma.chatMessage.create({
        data: {
          conversationId: conversation.id,
          senderRole: 'CUSTOMER',
          senderId: customerId,
          body,
          orderId: orderId || conversation.orderId || null,
          clientMessageId: clientMessageId || null,
          sheetSyncStatus: 'PENDING',
        },
      }),
      prisma.chatConversation.update({
        where: { id: conversation.id },
        data: {
          status: 'OPEN',
          lastMessageAt: new Date(),
          lastMessagePreview: preview,
          unreadForAdmin: { increment: 1 },
        },
      }),
    ])

    // Broadcast in real-time
    if (ioInstance) {
      ioInstance.to('admin').emit('chat:message', {
        message: newMessage,
        conversationId: conversation.id,
        sender: {
          id: req.user!.id,
          name: req.user!.name,
          phone: req.user!.phone,
          isB2B: req.user!.isB2B,
        },
      })
      ioInstance.to('admin').emit('chat:conversation-updated', {
        conversation: updatedConv,
      })
      ioInstance.to(`user:${customerId}`).emit('chat:message', {
        message: newMessage,
        conversationId: conversation.id,
      })
    }

    return res.status(201).json({ message: newMessage, conversation: updatedConv })
  } catch (error: any) {
    console.error('Customer send chat error:', error)
    return res.status(500).json({ error: error.message || 'Failed to send message' })
  }
})

// ─── 3. ADMIN: List all conversations ─────────────────────────────────────────
apiRouter.get('/admin/chat/conversations', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const search = (req.query.search as string || '').trim().toLowerCase()
    const status = req.query.status as string // 'ALL' | 'OPEN' | 'RESOLVED'

    const where: any = {}
    if (status && status !== 'ALL') {
      where.status = status
    }

    if (search) {
      where.customer = {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
          { businessName: { contains: search, mode: 'insensitive' } },
        ],
      }
    }

    const conversations = await prisma.chatConversation.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            isB2B: true,
            businessName: true,
          },
        },
        order: {
          select: {
            id: true,
            status: true,
            totalAmount: true,
            createdAt: true,
          },
        },
      },
    })

    return res.json({ conversations })
  } catch (error: any) {
    console.error('Admin fetch chat conversations error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch conversations' })
  }
})

// ─── 4. ADMIN: Get single conversation messages & mark admin read ─────────────
apiRouter.get('/admin/chat/:conversationId/messages', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const conversationId = String(req.params.conversationId)

    const conversation = await prisma.chatConversation.findUnique({
      where: { id: conversationId },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            isB2B: true,
            businessName: true,
          },
        },
        order: {
          select: {
            id: true,
            status: true,
            totalAmount: true,
            createdAt: true,
          },
        },
      },
    })

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' })
    }

    const messages = await prisma.chatMessage.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      take: 200,
    })

    // Reset unreadForAdmin and mark customer messages as read
    if (conversation.unreadForAdmin > 0) {
      await prisma.$transaction([
        prisma.chatConversation.update({
          where: { id: conversationId },
          data: { unreadForAdmin: 0 },
        }),
        prisma.chatMessage.updateMany({
          where: {
            conversationId,
            senderRole: 'CUSTOMER',
            readAt: null,
          },
          data: { readAt: new Date() },
        }),
      ])
      conversation.unreadForAdmin = 0

      if (ioInstance) {
        ioInstance.to(`user:${conversation.customerId}`).emit('chat:read', {
          conversationId,
        })
      }
    }

    return res.json({ conversation, messages })
  } catch (error: any) {
    console.error('Admin fetch conversation messages error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch messages' })
  }
})

// ─── 5. ADMIN: Send reply message to customer ─────────────────────────────────
apiRouter.post('/admin/chat/:conversationId/reply', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const conversationId = String(req.params.conversationId)

    const schema = z.object({
      body: z.string().trim().min(1, 'Reply cannot be empty').max(2000, 'Reply cannot exceed 2000 characters'),
      orderId: z.string().optional().nullable(),
      clientMessageId: z.string().optional(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reply' })
    }

    const { body, orderId, clientMessageId } = parsed.data

    const conversation = await prisma.chatConversation.findUnique({
      where: { id: conversationId },
    })

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' })
    }

    if (clientMessageId) {
      const existing = await prisma.chatMessage.findUnique({
        where: {
          conversationId_clientMessageId: {
            conversationId,
            clientMessageId,
          },
        },
      })
      if (existing) {
        return res.json({ message: existing, duplicate: true })
      }
    }

    const preview = body.length > 80 ? `${body.substring(0, 77)}...` : body

    const [replyMessage, updatedConv] = await prisma.$transaction([
      prisma.chatMessage.create({
        data: {
          conversationId,
          senderRole: 'ADMIN',
          senderId: `${req.user!.name} (${req.user!.role})`,
          body,
          orderId: orderId || conversation.orderId || null,
          clientMessageId: clientMessageId || null,
          sheetSyncStatus: 'PENDING',
        },
      }),
      prisma.chatConversation.update({
        where: { id: conversationId },
        data: {
          lastMessageAt: new Date(),
          lastMessagePreview: preview,
          unreadForCustomer: { increment: 1 },
          ...(orderId ? { orderId } : {}),
        },
      }),
    ])

    // Broadcast in real-time
    if (ioInstance) {
      ioInstance.to(`user:${conversation.customerId}`).emit('chat:message', {
        message: replyMessage,
        conversationId,
      })
      ioInstance.to('admin').emit('chat:message', {
        message: replyMessage,
        conversationId,
      })
      ioInstance.to('admin').emit('chat:conversation-updated', {
        conversation: updatedConv,
      })
    }

    return res.status(201).json({ message: replyMessage, conversation: updatedConv })
  } catch (error: any) {
    console.error('Admin reply error:', error)
    return res.status(500).json({ error: error.message || 'Failed to send reply' })
  }
})

// ─── 6. ADMIN: Update conversation status (OPEN / RESOLVED) ───────────────────
apiRouter.patch('/admin/chat/:conversationId/status', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const conversationId = String(req.params.conversationId)
    const { status } = req.body

    if (!['OPEN', 'RESOLVED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be OPEN or RESOLVED.' })
    }

    const conversation = await prisma.chatConversation.update({
      where: { id: conversationId },
      data: { status },
      include: {
        customer: {
          select: { id: true, name: true, phone: true },
        },
      },
    })

    if (ioInstance) {
      ioInstance.to('admin').emit('chat:conversation-updated', { conversation })
    }

    return res.json({ conversation })
  } catch (error: any) {
    console.error('Update conversation status error:', error)
    return res.status(500).json({ error: error.message || 'Failed to update status' })
  }
})

// ─── 7. ADMIN: Start or link chat for specific order (PDF point 5 requirement) 
apiRouter.post('/admin/chat/for-order/:orderId', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.orderId)
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, user: { select: { id: true, name: true, phone: true } } },
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    if (!order.userId) {
      return res.status(400).json({ error: 'This order was placed by a guest without an account' })
    }

    let conversation = await prisma.chatConversation.findUnique({
      where: { customerId: order.userId },
    })

    if (!conversation) {
      conversation = await prisma.chatConversation.create({
        data: {
          customerId: order.userId,
          status: 'OPEN',
          orderId: order.id,
          lastMessagePreview: `Order #${order.id.slice(-6)} query started`,
        },
      })
    } else {
      conversation = await prisma.chatConversation.update({
        where: { id: conversation.id },
        data: { orderId: order.id },
      })
    }

    return res.json({ conversation })
  } catch (error: any) {
    console.error('Admin chat for order error:', error)
    return res.status(500).json({ error: error.message || 'Failed to start chat for order' })
  }
})

// ─── 7b. ADMIN: Send in-app chat message directly for an order ──────────────
apiRouter.post('/admin/chat/send-for-order', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const { orderId, body } = req.body
    if (!orderId || !body || !body.trim()) {
      return res.status(400).json({ error: 'orderId and body are required' })
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { user: true },
    })

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    let customerId = order.userId
    if (!customerId) {
      const phoneClean = (order.guestPhone || '').replace(/\D/g, '').slice(-10)
      if (phoneClean) {
        const matched = await prisma.user.findFirst({
          where: { phone: { contains: phoneClean } }
        })
        if (matched) customerId = matched.id
      }
    }

    if (!customerId) {
      return res.status(400).json({ error: 'Customer account not found for this order. You can still reach them on WhatsApp.' })
    }

    let conversation = await prisma.chatConversation.findUnique({
      where: { customerId },
    })

    const preview = body.length > 80 ? `${body.substring(0, 77)}...` : body

    if (!conversation) {
      conversation = await prisma.chatConversation.create({
        data: {
          customerId,
          status: 'OPEN',
          orderId: order.id,
          lastMessagePreview: preview,
          lastMessageAt: new Date(),
        },
      })
    } else {
      conversation = await prisma.chatConversation.update({
        where: { id: conversation.id },
        data: {
          orderId: order.id,
          lastMessagePreview: preview,
          lastMessageAt: new Date(),
        },
      })
    }

    const chatMsg = await prisma.chatMessage.create({
      data: {
        conversationId: conversation.id,
        senderRole: 'ADMIN',
        senderId: `${req.user!.name} (${req.user!.role})`,
        body: body.trim(),
        orderId: order.id,
        sheetSyncStatus: 'PENDING',
      },
    })

    if (ioInstance) {
      ioInstance.to(`user:${customerId}`).emit('chat:message', {
        message: chatMsg,
        conversationId: conversation.id,
      })
      ioInstance.to('admin').emit('chat:message', {
        message: chatMsg,
        conversationId: conversation.id,
      })
      ioInstance.to('admin').emit('chat:conversation-updated', { conversation })
    }

    return res.json({ success: true, message: chatMsg, conversationId: conversation.id })
  } catch (error: any) {
    console.error('Send chat for order error:', error)
    return res.status(500).json({ error: error.message || 'Failed to send chat message' })
  }
})

// ─── 8. BROADCASTS: Preview recipient count ───────────────────────────────────
apiRouter.get('/admin/broadcasts/recipient-count', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const audience = (req.query.audience as string || 'ALL').toUpperCase()

    const where: any = { isActive: true, role: 'CUSTOMER' }
    if (audience === 'B2B') where.isB2B = true
    if (audience === 'B2C') where.isB2B = false

    const count = await prisma.user.count({ where })
    return res.json({ count, audience })
  } catch (error: any) {
    console.error('Broadcast recipient count error:', error)
    return res.status(500).json({ error: error.message || 'Failed to calculate recipient count' })
  }
})

// ─── 9. ADMIN: Create and publish Broadcast ───────────────────────────────────
apiRouter.post('/admin/broadcasts', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      title: z.string().trim().min(3, 'Title must be at least 3 characters').max(80, 'Title cannot exceed 80 characters'),
      body: z.string().trim().min(5, 'Message must be at least 5 characters').max(1000, 'Message cannot exceed 1000 characters'),
      audience: z.enum(['ALL', 'B2B', 'B2C']).default('ALL'),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid input' })
    }

    const { title, body, audience } = parsed.data

    const customerFilter: any = { isActive: true, role: 'CUSTOMER' }
    if (audience === 'B2B') customerFilter.isB2B = true
    if (audience === 'B2C') customerFilter.isB2B = false

    const targetUsers = await prisma.user.findMany({
      where: customerFilter,
      select: { id: true },
    })

    if (targetUsers.length === 0) {
      return res.status(400).json({ error: `No active customers found for audience "${audience}"` })
    }

    const broadcast = await prisma.broadcast.create({
      data: {
        title,
        body,
        audience,
        createdBy: req.user!.id,
        recipientCount: targetUsers.length,
        sheetSyncStatus: 'PENDING',
        recipients: {
          createMany: {
            data: targetUsers.map((u) => ({
              customerId: u.id,
            })),
          },
        },
      },
      include: {
        author: {
          select: { name: true, role: true },
        },
      },
    })

    // Log in admin audit logs
    await prisma.adminAuditLog.create({
      data: {
        adminId: req.user!.id,
        adminName: req.user!.name,
        adminRole: req.user!.role,
        action: 'CREATE_BROADCAST',
        targetId: broadcast.id,
        targetName: broadcast.title,
        details: `Created broadcast "${title}" targeting ${audience} (${targetUsers.length} recipients)`,
      },
    })

    // Emit live event to each recipient user room and to admin room
    if (ioInstance) {
      targetUsers.forEach((u) => {
        ioInstance!.to(`user:${u.id}`).emit('broadcast:new', {
          id: broadcast.id,
          title: broadcast.title,
          body: broadcast.body,
          createdAt: broadcast.createdAt,
        })
      })
      ioInstance.to('admin').emit('broadcast:created', { broadcast })
    }

    return res.status(201).json({ broadcast, recipientCount: targetUsers.length })
  } catch (error: any) {
    console.error('Create broadcast error:', error)
    return res.status(500).json({ error: error.message || 'Failed to create broadcast' })
  }
})

// ─── 10. ADMIN: Get list of past broadcasts ───────────────────────────────────
apiRouter.get('/admin/broadcasts', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const broadcasts = await prisma.broadcast.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        author: {
          select: { name: true, role: true },
        },
        _count: {
          select: {
            recipients: true,
          },
        },
      },
    })

    return res.json({ broadcasts })
  } catch (error: any) {
    console.error('Fetch broadcasts error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch broadcasts' })
  }
})

// ─── 11. CUSTOMER: Get personal broadcast updates ─────────────────────────────
apiRouter.get('/updates', authMiddleware, async (req: Request, res: Response) => {
  try {
    const customerId = req.user!.id

    const recipientRecords = await prisma.broadcastRecipient.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        broadcast: {
          select: {
            id: true,
            title: true,
            body: true,
            createdAt: true,
            audience: true,
            author: {
              select: { name: true },
            },
          },
        },
      },
    })

    const updates = recipientRecords.map((r) => ({
      id: r.id,
      broadcastId: r.broadcast.id,
      title: r.broadcast.title,
      body: r.broadcast.body,
      createdAt: r.broadcast.createdAt,
      readAt: r.readAt,
      author: r.broadcast.author.name,
    }))

    const unreadCount = updates.filter((u) => !u.readAt).length

    return res.json({ updates, unreadCount })
  } catch (error: any) {
    console.error('Fetch customer updates error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch updates' })
  }
})

// ─── 12. CUSTOMER: Mark a broadcast update as read ────────────────────────────
apiRouter.patch('/updates/:recipientId/read', authMiddleware, async (req: Request, res: Response) => {
  try {
    const customerId = req.user!.id
    const recipientId = String(req.params.recipientId)

    const record = await prisma.broadcastRecipient.findFirst({
      where: { id: recipientId, customerId },
    })

    if (!record) {
      return res.status(404).json({ error: 'Update not found' })
    }

    const updated = await prisma.broadcastRecipient.update({
      where: { id: recipientId },
      data: { readAt: new Date() },
    })

    return res.json({ success: true, update: updated })
  } catch (error: any) {
    console.error('Mark update read error:', error)
    return res.status(500).json({ error: error.message || 'Failed to mark update as read' })
  }
})

// ─── 13. CUSTOMER: Get combined unread counters for badge in navbar ───────────
apiRouter.get('/chat/badges', authMiddleware, async (req: Request, res: Response) => {
  try {
    const customerId = req.user!.id

    const [conv, unreadUpdatesCount] = await prisma.$transaction([
      prisma.chatConversation.findUnique({
        where: { customerId },
        select: { unreadForCustomer: true },
      }),
      prisma.broadcastRecipient.count({
        where: { customerId, readAt: null },
      }),
    ])

    const unreadChat = conv?.unreadForCustomer || 0
    const totalUnread = unreadChat + unreadUpdatesCount

    return res.json({
      unreadChat,
      unreadUpdates: unreadUpdatesCount,
      totalUnread,
    })
  } catch (error: any) {
    console.error('Get chat badges error:', error)
    return res.status(500).json({ error: error.message || 'Failed to fetch badges' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ─── ORDER ACCEPT, CANCEL & EDIT WORKFLOW ──────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// 1. ADMIN: Accept Order (moves from PENDING / Awaiting Confirmation -> CONFIRMED)
apiRouter.put('/orders/:id/accept', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const order = await prisma.order.findUnique({ where: { id } })
    if (!order) return res.status(404).json({ error: 'Order not found' })

    const updated = await prisma.order.update({
      where: { id },
      data: {
        status: 'CONFIRMED',
        statusHistory: {
          create: {
            fromStatus: order.status,
            toStatus: 'CONFIRMED',
            changedBy: req.user!.name,
            note: 'Order confirmed and accepted by Anmol admin',
          },
        },
      },
      include: { items: true },
    })

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', updated)
      ioInstance.to('admin').emit('order_list_update')
      if (order.userId) {
        ioInstance.to(`user:${order.userId}`).emit('order_status_update', updated)
      }
    }

    logAdminActivity(req, 'ACCEPT_ORDER', id, `Order #${order.orderNumber || id.slice(-6)}`, `Order accepted & confirmed by admin`)

    return res.json(updated)
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to accept order' })
  }
})

// 2. CUSTOMER: Cancel Order (allowed while PENDING or CONFIRMED before packing)
apiRouter.post('/orders/:id/cancel', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const { reason } = req.body
    const customerId = req.user!.id

    const order = await prisma.order.findUnique({
      where: { id },
      include: { items: true },
    })

    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (order.userId !== customerId && !['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role)) {
      return res.status(403).json({ error: 'Unauthorized to cancel this order' })
    }

    if (!['PENDING', 'CONFIRMED'].includes(order.status)) {
      return res.status(400).json({ error: `Cannot cancel order in "${order.status}" status. Cold chain dispatch already underway.` })
    }

    // SEC-02: Atomically restore stock and B2B credit upon customer order cancellation
    const updated = await prisma.$transaction(async (tx) => {
      // Restore stock counts for variants
      for (const item of order.items) {
        if (item.variantId) {
          await tx.productVariant.update({
            where: { id: item.variantId },
            data: { stockCount: { increment: item.quantity } },
          }).catch(() => {})
        }
      }

      // Restore B2B store credit if paid via credit account
      if (order.paymentMethod === 'CREDIT_ACCOUNT' && order.userId) {
        await tx.user.update({
          where: { id: order.userId },
          data: { creditUsed: { decrement: order.totalAmount } },
        }).catch((err) => console.error('Failed to restore customer credit on cancellation:', err))
      }

      return await tx.order.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancellationReason: reason || 'Cancelled by customer',
          statusHistory: {
            create: {
              fromStatus: order.status,
              toStatus: 'CANCELLED',
              changedBy: req.user!.name,
              note: `Cancelled: ${reason || 'Customer requested cancellation'}`,
            },
          },
        },
      })
    })

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', updated)
      ioInstance.to('admin').emit('order_list_update')
    }

    if (['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role)) {
      logAdminActivity(req, 'CANCEL_ORDER', id, `Order #${order.orderNumber || id.slice(-6)}`, `Order cancelled: ${reason || 'Admin cancelled order'}`)
    }

    return res.json({ success: true, order: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to cancel order' })
  }
})

// 3. CUSTOMER: Edit Order (slot, notes, address note while PENDING or CONFIRMED)
apiRouter.put('/orders/:id/edit', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const { deliverySlot, notes } = req.body
    const customerId = req.user!.id

    const order = await prisma.order.findUnique({ where: { id } })
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (order.userId !== customerId && !['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(req.user!.role)) {
      return res.status(403).json({ error: 'Unauthorized to edit this order' })
    }

    if (!['PENDING', 'CONFIRMED'].includes(order.status)) {
      return res.status(400).json({ error: 'Order packing has begun. Details cannot be modified.' })
    }

    const updated = await prisma.order.update({
      where: { id },
      data: {
        ...(deliverySlot ? { deliverySlot } : {}),
        ...(notes !== undefined ? { notes } : {}),
      },
    })

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', updated)
      ioInstance.to('admin').emit('order_list_update')
    }

    return res.json({ success: true, order: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to edit order' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ─── PROMOTIONS, CAMPAIGNS & OFFERS ENGINE ────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// 1. STOREFRONT: Get Active Festive Campaign (e.g. Diwali Dhamaka)
apiRouter.get('/campaigns/active', async (req: Request, res: Response) => {
  try {
    const isB2B = req.query.isB2B === 'true'
    const audienceFilter = isB2B
      ? { in: ['ALL', 'B2B_ONLY'] as any[] }
      : { in: ['ALL', 'B2C_ONLY'] as any[] }

    const now = new Date()
    const campaign = await prisma.campaign.findFirst({
      where: {
        isActive: true,
        startDate: { lte: now },
        endDate: { gte: now },
        audience: audienceFilter,
      },
      orderBy: { createdAt: 'desc' },
    })

    return res.json({ campaign })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch active campaign' })
  }
})

// 2. STOREFRONT: Real-Time Cart Pricing & Offer Evaluation (Powers Domino's-style Cart)
apiRouter.post('/cart/pricing', async (req: Request, res: Response) => {
  try {
    const { items, paymentMethod, couponCode } = req.body

    // Optional user token
    let userId: string | null = null
    let isB2B = false
    let userPhone: string | null = null
    let userEmail: string | null = null

    const token = req.cookies?.token
    if (token) {
      const decoded = verifyToken(token)
      if (decoded?.userId) {
        const user = await prisma.user.findUnique({ where: { id: decoded.userId } })
        if (user) {
          userId = user.id
          isB2B = Boolean(user.isB2B)
          userPhone = user.phone
          userEmail = user.email
        }
      }
    }

    // B2B pricing is strictly reserved for verified B2B accounts approved in the database
    // Retail users and guests cannot override or claim B2B pricing
    if (req.body.isB2B !== undefined) {
      isB2B = isB2B && Boolean(req.body.isB2B)
    }

    const pricing = await calculatePricing({
      items: Array.isArray(items) ? items : [],
      userId,
      isB2B,
      paymentMethod,
      couponCode,
      userPhone,
      userEmail,
    })

    return res.json(pricing)
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to calculate cart pricing' })
  }
})

// 3. ADMIN: List Campaigns
apiRouter.get('/admin/campaigns', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (_req: Request, res: Response) => {
  try {
    const campaigns = await prisma.campaign.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { orders: true } } },
    })
    return res.json({ campaigns })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch campaigns' })
  }
})

// 4. ADMIN: Create Campaign
apiRouter.post('/admin/campaigns', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      name: z.string().trim().min(2).max(100),
      bannerText: z.string().trim().min(2).max(255),
      badgeText: z.string().trim().max(30).optional().default('DIWALI SALE'),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).default('PERCENTAGE'),
      discountValue: z.number().positive(),
      scope: z.enum(['ALL', 'CATEGORY', 'PRODUCT']).default('ALL'),
      categoryIds: z.array(z.string()).optional().default([]),
      productIds: z.array(z.string()).optional().default([]),
      excludedProductIds: z.array(z.string()).optional().default([]),
      audience: z.enum(['ALL', 'B2C_ONLY', 'B2B_ONLY']).default('ALL'),
      minOrderAmount: z.number().nonnegative().optional().default(0),
      maxDiscountPerItem: z.number().positive().optional().nullable(),
      maxTotalDiscount: z.number().positive().optional().nullable(),
      allowCouponStacking: z.boolean().optional().default(true),
      isActive: z.boolean().optional().default(true),
      startDate: z.string(),
      endDate: z.string(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid campaign data' })
    }

    const campaign = await prisma.campaign.create({
      data: {
        ...parsed.data,
        startDate: new Date(parsed.data.startDate),
        endDate: new Date(parsed.data.endDate),
      },
    })

    return res.status(201).json({ campaign })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to create campaign' })
  }
})

// 5. ADMIN: Update Campaign
apiRouter.put('/admin/campaigns/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const existing = await prisma.campaign.findUnique({ where: { id } })
    if (!existing) return res.status(404).json({ error: 'Campaign not found' })

    const schema = z.object({
      name: z.string().trim().min(2).max(100),
      bannerText: z.string().trim().min(2).max(255),
      badgeText: z.string().trim().max(30).optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']),
      discountValue: z.number().positive(),
      scope: z.enum(['ALL', 'CATEGORY', 'PRODUCT']),
      categoryIds: z.array(z.string()).optional(),
      productIds: z.array(z.string()).optional(),
      excludedProductIds: z.array(z.string()).optional(),
      audience: z.enum(['ALL', 'B2C_ONLY', 'B2B_ONLY']),
      minOrderAmount: z.number().nonnegative().optional(),
      maxDiscountPerItem: z.number().positive().optional().nullable(),
      maxTotalDiscount: z.number().positive().optional().nullable(),
      allowCouponStacking: z.boolean().optional(),
      isActive: z.boolean().optional(),
      startDate: z.string(),
      endDate: z.string(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid campaign data' })
    }

    const updated = await prisma.campaign.update({
      where: { id },
      data: {
        ...parsed.data,
        startDate: new Date(parsed.data.startDate),
        endDate: new Date(parsed.data.endDate),
      },
    })

    return res.json({ campaign: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update campaign' })
  }
})

// 6. ADMIN: Toggle Campaign Active (Kill-Switch)
apiRouter.patch('/admin/campaigns/:id/toggle', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const campaign = await prisma.campaign.findUnique({ where: { id } })
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' })

    const updated = await prisma.campaign.update({
      where: { id },
      data: { isActive: !campaign.isActive },
    })

    return res.json({ campaign: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to toggle campaign status' })
  }
})

// 7. ADMIN: Delete Campaign
apiRouter.delete('/admin/campaigns/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    await prisma.campaign.delete({ where: { id } })
    return res.json({ success: true, message: 'Campaign deleted successfully' })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to delete campaign' })
  }
})

// 8. ADMIN: List coupons
apiRouter.get('/admin/coupons', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (_req: Request, res: Response) => {
  try {
    const coupons = await prisma.coupon.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { orders: true } } },
    })
    return res.json({ coupons })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch coupons' })
  }
})

// 9. ADMIN: Create coupon
apiRouter.post('/admin/coupons', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      code: z.string().trim().min(2).max(20).toUpperCase(),
      description: z.string().optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).default('FIXED'),
      discountValue: z.number().positive(),
      minOrderAmount: z.number().nonnegative().default(0),
      maxDiscountAmount: z.number().positive().optional().nullable(),
      paymentConstraint: z.enum(['ALL', 'COD_ONLY', 'ONLINE_ONLY']).default('COD_ONLY'),
      audience: z.enum(['ALL', 'B2C_ONLY', 'B2B_ONLY']).optional().default('ALL'),
      isFirstOrderOnly: z.boolean().optional().default(false),
      perCustomerLimit: z.number().int().positive().optional().nullable().default(1),
      usageLimit: z.number().int().positive().optional().nullable(),
      allowStacking: z.boolean().optional().default(false),
      startsAt: z.string().optional().nullable(),
      expiresAt: z.string().optional().nullable(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon data' })
    }

    const {
      code,
      description,
      discountType,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      paymentConstraint,
      audience,
      isFirstOrderOnly,
      perCustomerLimit,
      usageLimit,
      allowStacking,
      startsAt,
      expiresAt,
    } = parsed.data

    const existing = await prisma.coupon.findUnique({ where: { code } })
    if (existing) return res.status(400).json({ error: `Coupon code "${code}" already exists.` })

    const coupon = await prisma.coupon.create({
      data: {
        code,
        description,
        discountType,
        discountValue,
        minOrderAmount,
        maxDiscountAmount,
        paymentConstraint,
        audience,
        isFirstOrderOnly,
        perCustomerLimit,
        usageLimit,
        allowStacking,
        startsAt: startsAt ? new Date(startsAt) : new Date(),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
    })

    return res.status(201).json({ coupon })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to create coupon' })
  }
})

// 10. ADMIN: Update Coupon
apiRouter.put('/admin/coupons/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const existing = await prisma.coupon.findUnique({ where: { id } })
    if (!existing) return res.status(404).json({ error: 'Coupon not found' })

    const schema = z.object({
      description: z.string().optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']),
      discountValue: z.number().positive(),
      minOrderAmount: z.number().nonnegative(),
      maxDiscountAmount: z.number().positive().optional().nullable(),
      paymentConstraint: z.enum(['ALL', 'COD_ONLY', 'ONLINE_ONLY']),
      audience: z.enum(['ALL', 'B2C_ONLY', 'B2B_ONLY']).optional(),
      isFirstOrderOnly: z.boolean().optional(),
      perCustomerLimit: z.number().int().positive().optional().nullable(),
      usageLimit: z.number().int().positive().optional().nullable(),
      allowStacking: z.boolean().optional(),
      startsAt: z.string().optional().nullable(),
      expiresAt: z.string().optional().nullable(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon data' })
    }

    const updated = await prisma.coupon.update({
      where: { id },
      data: {
        ...parsed.data,
        startsAt: parsed.data.startsAt ? new Date(parsed.data.startsAt) : undefined,
        expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
      },
    })

    return res.json({ coupon: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update coupon' })
  }
})

// 11. ADMIN: Toggle coupon status
apiRouter.patch('/admin/coupons/:id/toggle', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const coupon = await prisma.coupon.findUnique({ where: { id } })
    if (!coupon) return res.status(404).json({ error: 'Coupon not found' })

    const updated = await prisma.coupon.update({
      where: { id },
      data: { isActive: !coupon.isActive },
    })

    return res.json({ coupon: updated })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to toggle coupon' })
  }
})

// 12. ADMIN: Delete coupon
apiRouter.delete('/admin/coupons/:id', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    await prisma.coupon.delete({ where: { id } })
    return res.json({ success: true, message: 'Coupon deleted successfully' })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to delete coupon' })
  }
})

// 13. STOREFRONT: Validate & Calculate Coupon
apiRouter.post('/coupons/validate', async (req: Request, res: Response) => {
  try {
    const { code, orderAmount, paymentMethod } = req.body
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Please enter a coupon code' })
    }

    const cleanCode = code.trim().toUpperCase()
    const coupon = await prisma.coupon.findUnique({ where: { code: cleanCode } })

    if (!coupon || !coupon.isActive) {
      return res.status(404).json({ error: 'Invalid or inactive coupon code' })
    }

    const now = new Date()
    if (coupon.startsAt && new Date(coupon.startsAt) > now) {
      return res.status(400).json({ error: 'This coupon is not active yet' })
    }

    if (coupon.expiresAt && new Date(coupon.expiresAt) < now) {
      return res.status(400).json({ error: 'This coupon has expired' })
    }

    if (coupon.usageLimit && coupon.timesUsed >= coupon.usageLimit) {
      return res.status(400).json({ error: 'Coupon usage limit reached' })
    }

    const subtotal = Number(orderAmount) || 0
    if (subtotal < coupon.minOrderAmount) {
      return res.status(400).json({ error: `Minimum order amount of ₹${coupon.minOrderAmount} required for this coupon.` })
    }

    // Payment method restriction
    if (coupon.paymentConstraint === 'COD_ONLY' && paymentMethod && paymentMethod !== 'CASH_ON_DELIVERY') {
      return res.status(400).json({ error: 'This coupon is exclusively valid on Cash on Delivery orders.' })
    }

    if (coupon.paymentConstraint === 'ONLINE_ONLY' && paymentMethod === 'CASH_ON_DELIVERY') {
      return res.status(400).json({ error: 'This coupon is exclusively valid on Online Prepaid orders.' })
    }

    // Calculate discount
    let discount = 0
    if (coupon.discountType === 'FIXED') {
      discount = Math.min(coupon.discountValue, subtotal)
    } else {
      discount = (subtotal * coupon.discountValue) / 100
      if (coupon.maxDiscountAmount) {
        discount = Math.min(discount, coupon.maxDiscountAmount)
      }
    }
    discount = Math.round(discount * 100) / 100

    return res.json({
      valid: true,
      code: coupon.code,
      discount,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      description: coupon.description,
      finalAmount: Math.max(0, subtotal - discount),
    })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to validate coupon' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ─── DELIVERY BOY (DRIVER) PORTAL & DISTANCE COMMISSION ───────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// 8. DRIVER: Authenticate Driver by Phone
apiRouter.post('/driver/auth', async (req: Request, res: Response) => {
  try {
    const { phone } = req.body
    if (!phone) return res.status(400).json({ error: 'Phone number is required' })

    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10)
    const driver = await prisma.driver.findFirst({
      where: {
        phone: { contains: cleanPhone },
        isActive: true,
      },
    })

    if (!driver) {
      return res.status(404).json({ error: 'Driver profile not found or inactive. Contact Anmol Operations.' })
    }

    const token = signToken(driver.id, 'DRIVER')

    res.cookie('driver_token', token, {
      httpOnly: true,
      secure: env.isProd,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
    })

    return res.json({ driver, token })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Driver authentication failed' })
  }
})

// 9. DRIVER: Get Assigned Orders & Daily Commission Summary
apiRouter.get('/driver/orders', async (req: Request, res: Response) => {
  try {
    const driverId = (req.query.driverId as string) || (req.headers['x-driver-id'] as string)
    if (!driverId) return res.status(400).json({ error: 'Driver ID required' })

    const driver = await prisma.driver.findUnique({
      where: { id: driverId },
      include: {
        commissions: {
          orderBy: { createdAt: 'desc' },
          take: 100,
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                deliveryAddress: true,
                deliveryCity: true,
                totalAmount: true,
              },
            },
          },
        },
      },
    })

    if (!driver) {
      return res.status(404).json({ error: 'Driver not found' })
    }

    const orders = await prisma.order.findMany({
      where: {
        driverId,
        status: { in: ['ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        items: true,
        driverCommission: true,
      },
    })

    const totalDelivered = orders.filter((o) => o.status === 'DELIVERED').length

    const commissions = driver.commissions || []
    const totalEarnings = commissions.reduce((sum, c) => sum + (c.totalCommission || 0), 0)
    const unsettledEarnings = commissions
      .filter((c) => !c.isSettled)
      .reduce((sum, c) => sum + (c.totalCommission || 0), 0)
    const settledEarnings = commissions
      .filter((c) => c.isSettled)
      .reduce((sum, c) => sum + (c.totalCommission || 0), 0)

    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const todayEarnings = commissions
      .filter((c) => new Date(c.createdAt) >= todayStart)
      .reduce((sum, c) => sum + (c.totalCommission || 0), 0)

    return res.json({
      orders,
      driver: {
        id: driver.id,
        name: driver.name,
        phone: driver.phone,
        vehicleNumber: driver.vehicleNumber,
        vehicleType: driver.vehicleType,
        isActive: driver.isActive,
        createdAt: driver.createdAt,
      },
      stats: {
        totalDelivered,
        totalEarnings: Math.round(totalEarnings * 100) / 100,
        todayEarnings: Math.round(todayEarnings * 100) / 100,
        unsettledEarnings: Math.round(unsettledEarnings * 100) / 100,
        settledEarnings: Math.round(settledEarnings * 100) / 100,
        activeOrders: orders.filter((o) => o.status !== 'DELIVERED').length,
      },
      commissions: commissions.map((c) => ({
        id: c.id,
        orderId: c.orderId,
        orderNumber: c.order?.orderNumber,
        deliveryAddress: c.order?.deliveryAddress,
        deliveryCity: c.order?.deliveryCity,
        orderTotal: c.order?.totalAmount,
        distanceKm: c.distanceKm,
        baseFee: c.baseFee,
        perKmRate: c.perKmRate,
        totalCommission: c.totalCommission,
        isSettled: c.isSettled,
        settledAt: c.settledAt,
        createdAt: c.createdAt,
      })),
    })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch driver orders' })
  }
})

// 9b. DRIVER: Mark Order Out for Delivery (Start Delivery Run)
apiRouter.post('/driver/orders/:id/start-delivery', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const { driverId } = req.body

    const order = await prisma.order.findUnique({
      where: { id },
      include: { driver: true },
    })

    if (!order) return res.status(404).json({ error: 'Order not found' })

    const updatedOrder = await prisma.order.update({
      where: { id },
      data: {
        status: 'OUT_FOR_DELIVERY',
        statusHistory: {
          create: {
            fromStatus: order.status,
            toStatus: 'OUT_FOR_DELIVERY',
            changedBy: order.driver?.name || 'Driver',
            note: 'Out for doorstep delivery in freezer dispatch vehicle.',
          },
        },
      },
    })

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', updatedOrder)
      ioInstance.to('admin').emit('order_list_update')
      if (order.userId) {
        ioInstance.to(`user:${order.userId}`).emit('order_status_update', updatedOrder)
      }
    }

    return res.json({ success: true, order: updatedOrder })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to start delivery' })
  }
})

// 10. DRIVER: Mark Order Delivered & Record Distance Commission
apiRouter.post('/driver/orders/:id/deliver', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id)
    const { driverId, distanceKm, deliveryNotes } = req.body

    const order = await prisma.order.findUnique({
      where: { id },
      include: { driver: true },
    })

    if (!order) return res.status(404).json({ error: 'Order not found' })

    const dist = Math.max(1, Number(distanceKm) || 4.5) // default 4.5km if GPS not provided
    const baseFee = 25
    const perKmRate = 8
    const totalCommission = Math.round((baseFee + dist * perKmRate) * 100) / 100

    const now = new Date()

    const [updatedOrder, commLog] = await prisma.$transaction([
      prisma.order.update({
        where: { id },
        data: {
          status: 'DELIVERED',
          deliveredAt: now,
          statusHistory: {
            create: {
              fromStatus: order.status,
              toStatus: 'DELIVERED',
              changedBy: order.driver?.name || 'Driver',
              note: `Delivered safely. Distance: ${dist} km.${deliveryNotes ? ` Note: ${deliveryNotes}` : ''}`,
            },
          },
        },
      }),
      prisma.driverCommissionLog.upsert({
        where: { orderId: id },
        create: {
          driverId: driverId || order.driverId!,
          orderId: id,
          distanceKm: dist,
          baseFee,
          perKmRate,
          totalCommission,
        },
        update: {
          distanceKm: dist,
          totalCommission,
        },
      }),
    ])

    if (ioInstance) {
      ioInstance.to(`order-${id}`).emit('order_status_update', updatedOrder)
      ioInstance.to('admin').emit('order_list_update')
      if (order.userId) {
        ioInstance.to(`user:${order.userId}`).emit('order_status_update', updatedOrder)
      }
    }

    return res.json({ success: true, order: updatedOrder, commission: commLog })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to mark delivery' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ─── REVIEWS, COMPLAINTS & SERVICE RATINGS ─────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// 10. PUBLIC: Get Customer Reviews for Storefront Marquee
const REVIEW_AVATAR_PALETTE = [
  'bg-emerald-600',
  'bg-amber-600',
  'bg-blue-600',
  'bg-purple-600',
  'bg-rose-600',
  'bg-indigo-600',
  'bg-teal-600',
  'bg-amber-700',
]

apiRouter.get('/reviews', async (_req: Request, res: Response) => {
  try {
    const dbReviews = await prisma.orderReview.findMany({
      where: {
        rating: { gte: 4 },
      },
      include: {
        user: {
          select: {
            name: true,
            businessName: true,
            isB2B: true,
            businessProfile: {
              select: {
                businessName: true,
                businessType: true,
              },
            },
          },
        },
        order: {
          select: {
            guestName: true,
            businessName: true,
            deliveryCity: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    })

    const formatted = dbReviews.map((r, idx) => {
      const isB2B = r.user?.isB2B || !!r.order?.businessName || !!r.user?.businessName || !!r.user?.businessProfile
      const name = r.user?.name || r.order?.guestName || 'Verified Customer'
      const business =
        r.user?.businessProfile?.businessName ||
        r.user?.businessName ||
        r.order?.businessName ||
        (isB2B ? 'Hotel / Cafe Partner' : 'Retail Customer')
      const bType = r.user?.businessProfile?.businessType
      const role = isB2B ? (bType ? `${bType} Partner` : 'Commercial Buyer') : 'Verified Buyer'
      const tag = isB2B ? (bType ? `${bType} Client` : 'Commercial Partner') : 'Express Delivery'
      const location = r.order?.deliveryCity ? `${r.order.deliveryCity}, Maharashtra` : 'Latur'
      const defaultComment =
        r.rating >= 5
          ? 'McCain products arrived in rock-solid frozen condition. Very quick delivery and professional service!'
          : 'Great cold-chain express delivery in Latur.'
      const comment = r.comment && r.comment.trim() ? r.comment.trim() : defaultComment
      const avatarBg = REVIEW_AVATAR_PALETTE[idx % REVIEW_AVATAR_PALETTE.length]

      return {
        id: r.id,
        name,
        role,
        business,
        location,
        rating: r.rating,
        comment,
        tag,
        verified: true,
        avatarBg,
      }
    })

    return res.json(formatted)
  } catch (err: any) {
    console.error('Fetch reviews error:', err)
    return res.status(500).json({ error: 'Failed to fetch reviews' })
  }
})

// 11. CUSTOMER: Submit Review & Service Grade for Delivered Order
apiRouter.post('/orders/:id/review', authMiddleware, async (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.id)
    const customerId = req.user!.id

    const schema = z.object({
      rating: z.number().int().min(1).max(5),
      serviceGrade: z.enum(['EXCELLENT', 'GOOD', 'AVERAGE', 'POOR']).default('EXCELLENT'),
      comment: z.string().max(500).optional(),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review data' })
    }

    const { rating, serviceGrade, comment } = parsed.data

    const order = await prisma.order.findUnique({ where: { id: orderId } })
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (order.userId !== customerId) return res.status(403).json({ error: 'Unauthorized' })
    if (order.status !== 'DELIVERED') {
      return res.status(400).json({ error: 'You can review orders after they are delivered.' })
    }

    const review = await prisma.orderReview.upsert({
      where: { orderId },
      create: {
        orderId,
        userId: customerId,
        rating,
        serviceGrade,
        comment,
      },
      update: {
        rating,
        serviceGrade,
        comment,
      },
    })

    return res.status(201).json({ success: true, review })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to submit review' })
  }
})

// 12. CUSTOMER: Raise an Order Complaint
apiRouter.post('/orders/:id/complaint', authMiddleware, async (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.id)
    const customerId = req.user!.id

    const schema = z.object({
      issueType: z.enum(['DEFROSTED', 'DAMAGED_PACKET', 'WRONG_ITEM', 'LATE_DELIVERY', 'COLD_CHAIN_BROKEN', 'OTHER']),
      description: z.string().min(5, 'Please provide complaint details').max(1000),
    })

    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid complaint data' })
    }

    const { issueType, description } = parsed.data

    const order = await prisma.order.findUnique({ where: { id: orderId } })
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (order.userId !== customerId) return res.status(403).json({ error: 'Unauthorized' })

    const complaint = await prisma.orderComplaint.upsert({
      where: { orderId },
      create: {
        orderId,
        userId: customerId,
        issueType,
        description,
        status: 'OPEN',
      },
      update: {
        issueType,
        description,
        status: 'OPEN',
      },
    })

    if (ioInstance) {
      ioInstance.to('admin').emit('new_complaint', {
        orderId,
        complaint,
        customerName: req.user!.name,
      })
    }

    return res.status(201).json({ success: true, complaint })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to submit complaint' })
  }
})

// 13. ADMIN: Get all complaints
apiRouter.get('/admin/complaints', authMiddleware, requireRole(['SUPER_ADMIN', 'ADMIN', 'STAFF']), async (_req: Request, res: Response) => {
  try {
    const complaints = await prisma.orderComplaint.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { name: true, phone: true } },
        order: { select: { id: true, orderNumber: true, totalAmount: true, status: true } },
      },
    })
    return res.json({ complaints })
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch complaints' })
  }
})




