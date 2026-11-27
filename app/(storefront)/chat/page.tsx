'use client'

import React, { useState, useEffect, useRef, Suspense } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { useSearchParams, useRouter } from 'next/navigation'
import {
  MessageSquare,
  Radio,
  Send,
  Phone,
  ArrowLeft,
  CheckCheck,
  Clock,
  Sparkles,
  RefreshCw,
  Plus,
  Package,
  RotateCcw,
  MessageCircle,
  FileText,
  Zap,
  ChevronUp,
  ChevronDown,
  Mic,
} from 'lucide-react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useToast } from '@/components/ui/Toast'
import { useSocket } from '@/hooks/useSocket'

interface ChatMessage {
  id: string
  conversationId: string
  senderRole: 'CUSTOMER' | 'ADMIN'
  senderId: string
  body: string
  orderId: string | null
  readAt: string | null
  createdAt: string
}

interface BroadcastUpdate {
  id: string
  broadcastId: string
  title: string
  body: string
  author: string
  createdAt: string
  readAt: string | null
}

const QUICK_ACTIONS = [
  {
    id: 'track',
    label: 'Track order',
    icon: Package,
    color: 'text-[#FF6B00]',
    bgColor: 'bg-orange-50',
  },
  {
    id: 'delivery_time',
    label: 'Delivery time',
    icon: Clock,
    color: 'text-[#FF6B00]',
    bgColor: 'bg-orange-50',
    prompt: 'Hi, what are the expected delivery hours for Latur today?',
  },
  {
    id: 'return',
    label: 'Return / Replace',
    icon: RotateCcw,
    color: 'text-[#FF6B00]',
    bgColor: 'bg-orange-50',
    prompt: 'Hi, I need assistance regarding an item return or replacement for my recent order.',
  },
  {
    id: 'other',
    label: 'Other query',
    icon: MessageCircle,
    color: 'text-[#FF6B00]',
    bgColor: 'bg-orange-50',
    prompt: 'Hi Anmol Support, ',
  },
]

// Anmol Enterprises Customer Portal Quick Chat Options
const QUICK_CHAT_OPTIONS = [
  { id: '1', label: '🚚 Order live status?', text: 'Hello Anmol Support, where is my order right now? Please provide the live delivery status.' },
  { id: '2', label: '⏱️ Delivery time in Latur?', text: 'Hi, what is the expected delivery time for my order in Latur today?' },
  { id: '3', label: '❄️ Sub-zero (-18°C) packing', text: 'Please ensure frozen items are delivered in cold bags at sub-zero (-18°C).' },
  { id: '4', label: '🍟 Add more McCain items', text: 'Can I add more McCain French Fries / Snacks to my current order?' },
  { id: '5', label: '📄 Send GST Tax Invoice', text: 'Please send the official GST Tax Invoice / Bill for my order.' },
  { id: '6', label: '🔄 Return / Replacement', text: 'I need assistance regarding an item return or replacement for my recent order.' },
  { id: '7', label: '💼 B2B wholesale rate list', text: 'Please share the B2B wholesale carton price list for my hotel/cafe.' },
  { id: '8', label: '📞 Call before reaching', text: 'Please instruct the delivery partner to call on my number before reaching.' },
]

function CustomerChatContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const orderIdParam = searchParams.get('orderId')
  const orderNumberParam = searchParams.get('orderNumber')

  const { showToast } = useToast()
  const queryClient = useQueryClient()
  const socket = useSocket()

  const [checkingAuth, setCheckingAuth] = useState(true)
  const [isAuthenticated, setIsAuthenticated] = useState(false)

  // Verify authentication on mount and redirect if not logged in
  useEffect(() => {
    let isMounted = true
    async function verifyAuth() {
      try {
        const res = await fetch('/api/auth/me')
        if (!res.ok) {
          router.replace('/account?redirect=/chat')
          return
        }
        const data = await res.json()
        if (!data || !data.user) {
          router.replace('/account?redirect=/chat')
          return
        }
        if (isMounted) {
          setIsAuthenticated(true)
          setCheckingAuth(false)
        }
      } catch {
        router.replace('/account?redirect=/chat')
      }
    }
    verifyAuth()
    return () => {
      isMounted = false
    }
  }, [router])

  const [activeTab, setActiveTab] = useState<'CHAT' | 'UPDATES'>('CHAT')
  const [inputText, setInputText] = useState('')
  const [isQuickChatOpen, setIsQuickChatOpen] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [statusRequestedTime, setStatusRequestedTime] = useState<string | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // 1. Fetch support chat conversation & messages with high-frequency auto-refresh (every 3s)
  const {
    data: convData,
    isLoading: convLoading,
    refetch: refetchChat,
  } = useQuery({
    queryKey: ['customer-chat-conversation'],
    enabled: isAuthenticated,
    queryFn: async () => {
      const res = await fetch('/api/chat/conversation')
      if (res.status === 401) {
        router.replace('/account?redirect=/chat')
        throw new Error('Unauthorized')
      }
      if (!res.ok) throw new Error('Failed to load conversation')
      return res.json() as Promise<{
        conversation: {
          id: string
          status: string
          orderId: string | null
          messages: ChatMessage[]
        }
      }>
    },
    refetchInterval: 3000, // Seamless auto-refresh every 3 seconds
    refetchOnWindowFocus: true,
  })

  const conversation = convData?.conversation
  const messages = conversation?.messages || []

  // 2. Fetch user's recent orders for smart tracking
  const { data: userOrders = [] } = useQuery<any[]>({
    queryKey: ['customer-recent-orders-chat'],
    enabled: isAuthenticated,
    queryFn: async () => {
      try {
        const res = await fetch('/api/orders')
        if (res.status === 401) {
          router.replace('/account?redirect=/chat')
          return []
        }
        if (!res.ok) return []
        const data = await res.json()
        return Array.isArray(data) ? data : []
      } catch {
        return []
      }
    },
  })

  // 3. Fetch broadcast updates (every 10s auto-refresh)
  const {
    data: updatesData,
    isLoading: updatesLoading,
    refetch: refetchUpdates,
  } = useQuery({
    queryKey: ['customer-updates'],
    enabled: isAuthenticated,
    queryFn: async () => {
      const res = await fetch('/api/updates')
      if (res.status === 401) {
        router.replace('/account?redirect=/chat')
        throw new Error('Unauthorized')
      }
      if (!res.ok) throw new Error('Failed to load updates')
      return res.json() as Promise<{
        updates: BroadcastUpdate[]
        unreadCount: number
      }>
    },
    refetchInterval: 10000,
  })

  const updates = updatesData?.updates || []
  const unreadUpdatesCount = updatesData?.unreadCount || 0

  // Auto-scroll messages to bottom smoothly
  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior, block: 'end' })
    }
  }

  useEffect(() => {
    scrollToBottom('auto')
    const t = setTimeout(() => scrollToBottom('smooth'), 120)
    return () => clearTimeout(t)
  }, [messages.length, activeTab, statusRequestedTime])

  // Real-time socket events for instant push synchronization
  useEffect(() => {
    if (!socket) return

    const handleChatMessage = () => {
      refetchChat()
      queryClient.invalidateQueries({ queryKey: ['customer-chat-conversation'] })
      queryClient.invalidateQueries({ queryKey: ['chat-badges'] })
    }

    const handleNewBroadcast = () => {
      refetchUpdates()
      queryClient.invalidateQueries({ queryKey: ['customer-updates'] })
      queryClient.invalidateQueries({ queryKey: ['chat-badges'] })
      showToast('New broadcast announcement received!', 'info')
    }

    socket.on('chat:message', handleChatMessage)
    socket.on('broadcast:new', handleNewBroadcast)

    return () => {
      socket.off('chat:message', handleChatMessage)
      socket.off('broadcast:new', handleNewBroadcast)
    }
  }, [socket, queryClient, refetchChat, refetchUpdates, showToast])

  // Send message mutation
  const sendMessageMutation = useMutation({
    mutationFn: async (text: string) => {
      const res = await fetch('/api/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: text,
          orderId: orderIdParam || conversation?.orderId || null,
          clientMessageId: `cust_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || 'Failed to send message')
      }
      return res.json()
    },
    onSuccess: () => {
      setInputText('')
      queryClient.invalidateQueries({ queryKey: ['customer-chat-conversation'] })
    },
    onError: (err: any) => {
      showToast(err.message || 'Error sending message', 'error')
    },
  })

  // Mark update read mutation
  const markUpdateReadMutation = useMutation({
    mutationFn: async (recipientId: string) => {
      const res = await fetch(`/api/updates/${recipientId}/read`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
      })
      return res.json()
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customer-updates'] })
      queryClient.invalidateQueries({ queryKey: ['chat-badges'] })
    },
  })

  const handleSendMessage = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!inputText.trim() || sendMessageMutation.isPending) return
    sendMessageMutation.mutate(inputText.trim())
  }

  // 1-Tap Quick Chat sender (Matching user screenshot)
  const handleSendQuickChat = (text: string) => {
    if (sendMessageMutation.isPending) return
    sendMessageMutation.mutate(text)
  }

  // Speech-to-Text Voice Input handler
  const handleToggleVoiceInput = () => {
    if (typeof window === 'undefined') return

    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SpeechRecognition) {
      showToast('Speech recognition not supported in this browser. Please type your message.', 'info')
      return
    }

    try {
      if (isListening) {
        setIsListening(false)
        return
      }

      const recognition = new SpeechRecognition()
      recognition.lang = 'en-IN'
      recognition.continuous = false
      recognition.interimResults = false

      recognition.onstart = () => {
        setIsListening(true)
        showToast('Listening... Speak your query 🎙️', 'info')
      }

      recognition.onresult = (event: any) => {
        const transcript = event.results[0][0].transcript
        if (transcript) {
          setInputText((prev) => (prev ? `${prev} ${transcript}` : transcript))
          showToast(`Voice captured: "${transcript}"`, 'success')
        }
      }

      recognition.onerror = () => {
        setIsListening(false)
      }

      recognition.onend = () => {
        setIsListening(false)
      }

      recognition.start()
    } catch {
      setIsListening(false)
      showToast('Could not start microphone', 'error')
    }
  }

  const formatCurrentTime = () => {
    return new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
  }

  const handleQuickAction = (action: typeof QUICK_ACTIONS[0]) => {
    if (action.id === 'track') {
      const timeNow = formatCurrentTime()
      setStatusRequestedTime(timeNow)

      // Find user's latest active or recent order
      const latestOrder = userOrders[0]
      const orderNumber = orderNumberParam || latestOrder?.orderNumber
      const prompt = orderNumber
        ? `Hello Anmol Support, could you please provide the live status and expected delivery time for my Order #${orderNumber}?`
        : `Hello Anmol Support, could you please provide the live status and expected delivery time for my recent order?`

      sendMessageMutation.mutate(prompt)
      return
    }

    if (action.id === 'other') {
      setInputText(action.prompt || 'Hi Anmol Support, ')
      setTimeout(() => inputRef.current?.focus(), 50)
      return
    }

    if (action.prompt) {
      sendMessageMutation.mutate(action.prompt)
    }
  }

  const formatTime = (isoString: string) => {
    try {
      const date = new Date(isoString)
      return date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
    } catch {
      return ''
    }
  }

  const formatDate = (isoString: string) => {
    try {
      const date = new Date(isoString)
      return date.toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    } catch {
      return isoString
    }
  }

  if (checkingAuth) {
    return (
      <div className="flex-1 w-full bg-[#F4F6F8] flex items-center justify-center min-h-[70vh] p-4">
        <div className="bg-white rounded-3xl p-8 shadow-sm border border-slate-200/80 flex flex-col items-center text-center max-w-sm w-full">
          <div className="w-14 h-14 rounded-2xl bg-orange-50 border border-orange-100 flex items-center justify-center text-[#FF6B00] mb-4 shadow-sm animate-pulse">
            <MessageSquare className="w-7 h-7 text-[#FF6B00]" />
          </div>
          <h2 className="text-base font-bold text-slate-800 tracking-tight">Anmol Support</h2>
          <p className="text-xs text-slate-400 mt-1 font-medium">Connecting to customer chat...</p>
          <div className="mt-6 flex items-center gap-2 text-xs font-semibold text-slate-500">
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#FF6B00]" />
            <span>Verifying session</span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 top-[56px] sm:top-[60px] md:top-[64px] z-30 w-full bg-[#F4F6F8] flex flex-col font-sans overflow-hidden">
      {/* ─── MAIN CHAT CARD CONTAINER (Full height, fixed layout on mobile & desktop) ────────────── */}
      <div className="w-full flex-1 max-w-none md:max-w-4xl md:mx-auto bg-white md:my-2 md:rounded-3xl md:border md:border-slate-200/90 md:shadow-xl flex flex-col overflow-hidden h-full min-h-0">
        
        {/* ─── NAVY SUPPORT APP BAR (#0D2037) ─────────────── */}
        <div className="bg-[#0D2037] text-white px-4 py-3 sm:py-3.5 flex items-center justify-between shadow-sm select-none shrink-0 relative z-20">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="p-1.5 -ml-1 hover:bg-white/10 rounded-full transition-colors active:scale-95 text-white"
              aria-label="Back to storefront"
            >
              <ArrowLeft className="w-5 h-5" />
            </Link>

            {/* Profile Avatar with Emblem Badge */}
            <div className="relative">
              <div className="w-10 h-10 rounded-full bg-white p-1 flex items-center justify-center overflow-hidden shadow-xs border border-white/20">
                <Image
                  src="/icons/emblem.png"
                  alt="Anmol Support"
                  width={34}
                  height={34}
                  className="w-full h-full object-contain"
                />
              </div>
            </div>

            <div className="leading-tight">
              <h1 className="font-extrabold text-[15px] sm:text-base text-white">
                Anmol Support
              </h1>
              {/* Clean Online Status Pill (Removed "Usually replies in a few minutes") */}
              <div className="text-xs text-[#00D084] font-bold flex items-center gap-1.5 mt-0.5">
                <span className="w-2 h-2 rounded-full bg-[#00D084] inline-block animate-pulse" />
                <span>Online</span>
              </div>
            </div>
          </div>

          {/* Right Action: Direct Call Button (Admin Contact: 9112449612) */}
          <div className="flex items-center gap-2 text-white">
            <a
              href="tel:+919112449612"
              className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 active:scale-95 text-white flex items-center justify-center transition shadow-xs"
              title="Call Helpline: +91 9112449612"
            >
              <Phone className="w-4 h-4 fill-current text-white" />
            </a>
          </div>
        </div>

        {/* ─── TAB NAVIGATION: MESSAGES vs UPDATES (Directly below navy bar, NO Top Order Card) ───────── */}
        <div className="bg-white px-4 py-2.5 border-b border-slate-100 select-none shrink-0">
          <div className="flex bg-[#F1F3F5] p-1 rounded-2xl text-xs font-bold gap-1 max-w-md mx-auto">
            <button
              onClick={() => setActiveTab('CHAT')}
              className={`flex-1 py-2 flex items-center justify-center gap-2 rounded-xl transition-all ${
                activeTab === 'CHAT'
                  ? 'bg-[#0D2037] text-white shadow-xs font-extrabold'
                  : 'text-slate-600 hover:text-slate-900 font-semibold'
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>Messages</span>
            </button>

            <button
              onClick={() => setActiveTab('UPDATES')}
              className={`flex-1 py-2 flex items-center justify-center gap-2 rounded-xl transition-all relative ${
                activeTab === 'UPDATES'
                  ? 'bg-[#0D2037] text-white shadow-xs font-extrabold'
                  : 'text-slate-600 hover:text-slate-900 font-semibold'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              <span>Updates</span>
              {unreadUpdatesCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[9px] font-black bg-amber-500 text-white">
                  {unreadUpdatesCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* ─── TAB 1: SUPPORT CHAT ────────────────────────────── */}
        {activeTab === 'CHAT' && (
          <div className="flex-1 flex flex-col min-h-0 bg-white relative">
            
            {/* Messages Scroll Area */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3.5 relative z-10 bg-white">
              
              {/* Centered Date Badge with subtle rule line */}
              <div className="relative flex items-center justify-center my-2 select-none">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-100" />
                </div>
                <div className="relative bg-[#EAECEF] text-slate-600 text-[11px] font-bold px-3.5 py-0.5 rounded-full tracking-wide">
                  Today
                </div>
              </div>

              {convLoading ? (
                <div className="p-8 text-center text-xs text-slate-400">Loading conversation...</div>
              ) : messages.length === 0 ? (
                <div className="text-center py-10 px-4">
                  <div className="w-12 h-12 rounded-2xl bg-orange-50 text-[#FF6B00] mx-auto flex items-center justify-center mb-2.5 shadow-2xs">
                    <MessageSquare className="w-6 h-6" />
                  </div>
                  <h3 className="font-extrabold text-slate-900 text-sm">
                    Welcome to Anmol Support
                  </h3>
                  <p className="text-xs text-slate-500 mt-1 max-w-xs mx-auto leading-relaxed">
                    Ask questions about orders, today&apos;s delivery slots in Latur, or wholesale pricing. Tap quick queries below or message us directly.
                  </p>
                </div>
              ) : (
                messages.map((msg) => {
                  const isCustomer = msg.senderRole === 'CUSTOMER'

                  return (
                    <div
                      key={msg.id}
                      className={`flex ${isCustomer ? 'justify-end' : 'justify-start items-start gap-2.5'}`}
                    >
                      {!isCustomer && (
                        <div className="w-8 h-8 rounded-full bg-white border border-slate-200 p-1 shrink-0 flex items-center justify-center shadow-2xs mt-0.5">
                          <Image
                            src="/icons/emblem.png"
                            alt="Support"
                            width={24}
                            height={24}
                            className="w-full h-full object-contain"
                          />
                        </div>
                      )}

                      <div
                        className={`relative max-w-[85%] sm:max-w-[78%] rounded-2xl p-3 shadow-2xs ${
                          isCustomer
                            ? 'bg-[#FFE885] text-[#111B21] rounded-tr-xs border border-amber-300/60 shadow-xs'
                            : 'bg-[#F0F4F8] text-[#111B21] rounded-tl-xs border border-slate-200/70'
                        }`}
                      >
                        {!isCustomer && (
                          <div className="text-xs font-bold text-[#0D2037] mb-1">
                            Anmol Support
                          </div>
                        )}

                        <p className="text-xs sm:text-sm leading-relaxed whitespace-pre-wrap break-words font-medium">
                          {msg.body}
                        </p>

                        <div
                          className={`flex items-center justify-end gap-1 mt-1 text-[10px] ${
                            isCustomer ? 'text-slate-600' : 'text-slate-400'
                          }`}
                        >
                          <span>{formatTime(msg.createdAt)}</span>
                          {isCustomer && (
                            <CheckCheck className="w-3.5 h-3.5 text-[#1976D2]" />
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}

              {/* System Event Pill: Order status requested (Approved Reference UI) */}
              {statusRequestedTime && (
                <div className="flex justify-center my-2.5 animate-in fade-in zoom-in-95 duration-200">
                  <div className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-[#E8F1FC] text-[#1E60BE] text-xs font-semibold shadow-2xs border border-blue-100">
                    <FileText className="w-3.5 h-3.5 text-[#1E60BE]" />
                    <span>Order status requested • {statusRequestedTime}</span>
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* ─── QUICK CHAT OPTIONS (Horizontal Chips Bar + Expandable Drawer) ─────── */}
            <div className="shrink-0 bg-slate-50 border-t border-slate-100 flex flex-col z-20">
              {/* Expandable Drawer if user clicks Zap toggle */}
              {isQuickChatOpen && (
                <div className="p-2.5 sm:p-3 bg-white border-b border-slate-100 animate-in fade-in slide-in-from-bottom-2 duration-150">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100">
                    <div className="flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5 text-amber-500 fill-current" />
                      <span className="text-xs font-bold text-slate-800">Anmol Customer Quick Queries</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsQuickChatOpen(false)}
                      className="p-1 rounded-md text-slate-400 hover:text-slate-700"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[160px] overflow-y-auto">
                    {QUICK_CHAT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          handleSendQuickChat(opt.text)
                          setIsQuickChatOpen(false)
                        }}
                        disabled={sendMessageMutation.isPending}
                        className="flex items-center justify-between p-2 rounded-xl border border-slate-200/80 bg-slate-50/60 hover:bg-amber-50 hover:border-amber-300 text-left text-xs font-semibold text-slate-800 transition-all cursor-pointer active:scale-[0.98]"
                      >
                        <span className="truncate pr-1">{opt.label}</span>
                        <Send className="w-3 h-3 text-amber-600 shrink-0" />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Horizontal Scrollable Chips Row (Always visible, never covers messages!) */}
              <div className="px-3 py-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar select-none">
                <button
                  type="button"
                  onClick={() => setIsQuickChatOpen(!isQuickChatOpen)}
                  className={`shrink-0 text-[11px] font-bold px-2.5 py-1 rounded-lg flex items-center gap-1 transition-all ${
                    isQuickChatOpen
                      ? 'bg-amber-500 text-slate-950 font-black'
                      : 'bg-amber-100/80 text-amber-900 hover:bg-amber-200'
                  }`}
                  title="Toggle Quick Queries"
                >
                  <Zap className="w-3 h-3 fill-current" />
                  <span>Quick</span>
                  {isQuickChatOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
                </button>

                {QUICK_CHAT_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSendQuickChat(opt.text)}
                    disabled={sendMessageMutation.isPending}
                    className="shrink-0 text-xs font-semibold px-3 py-1 rounded-full bg-white hover:bg-amber-50 text-slate-700 hover:text-amber-700 border border-slate-200 shadow-2xs transition-all active:scale-95 whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* ─── COMPOSER BAR ──────────── */}
            <form
              onSubmit={handleSendMessage}
              className="relative z-10 p-2.5 sm:p-3 bg-white border-t border-slate-100 flex items-center gap-2 shrink-0 md:rounded-b-3xl"
            >
              <div className="flex-1 flex items-center bg-[#F3F4F6] rounded-full px-4 py-1.5 border border-slate-200/60 focus-within:border-orange-400 focus-within:bg-white transition-all">
                <input
                  ref={inputRef}
                  type="text"
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  placeholder="Type here..."
                  maxLength={2000}
                  className="w-full bg-transparent text-slate-900 placeholder-slate-400 text-xs sm:text-sm focus:outline-none py-1.5"
                />
              </div>

              {inputText.trim() ? (
                <button
                  type="submit"
                  disabled={sendMessageMutation.isPending}
                  className="w-10 h-10 rounded-full bg-[#FF6B00] hover:bg-[#E05E00] disabled:opacity-40 text-white flex items-center justify-center shadow-md shadow-orange-500/25 active:scale-95 transition-all shrink-0 cursor-pointer"
                  title="Send message"
                >
                  {sendMessageMutation.isPending ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4 ml-0.5" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleToggleVoiceInput}
                  className={`w-10 h-10 rounded-full flex items-center justify-center shadow-xs transition-all active:scale-95 shrink-0 ${
                    isListening
                      ? 'bg-rose-500 text-white animate-pulse'
                      : 'bg-[#EBF2FE] hover:bg-[#DCE7FD] text-[#1A73E8]'
                  }`}
                  title={isListening ? 'Listening...' : 'Voice Input'}
                  aria-label="Voice input"
                >
                  <Mic className="w-5 h-5" />
                </button>
              )}
            </form>
          </div>
        )}

        {/* ─── TAB 2: BROADCAST ANNOUNCEMENTS ─────────────────────────────────── */}
        {activeTab === 'UPDATES' && (
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-slate-50">
            {updatesLoading ? (
              <div className="p-8 text-center text-xs text-slate-400">Loading broadcasts...</div>
            ) : updates.length === 0 ? (
              <div className="text-center py-16 px-4">
                <Radio className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                <h3 className="font-bold text-slate-800 text-base">
                  No announcements yet
                </h3>
                <p className="text-xs text-slate-400 mt-1 max-w-sm mx-auto">
                  Festive discounts, new product arrivals, and delivery schedule updates will be published here.
                </p>
              </div>
            ) : (
              updates.map((update) => (
                <div
                  key={update.id}
                  onClick={() => {
                    if (!update.readAt) {
                      markUpdateReadMutation.mutate(update.id)
                    }
                  }}
                  className={`p-4 rounded-2xl border transition ${
                    !update.readAt
                      ? 'bg-amber-50/60 border-amber-300 shadow-xs'
                      : 'bg-white border-slate-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div className="flex items-center gap-2">
                      <span className="p-1.5 rounded-lg bg-orange-100 text-orange-600">
                        <Sparkles className="w-4 h-4" />
                      </span>
                      <h4 className="font-extrabold text-slate-900 text-sm sm:text-base">
                        {update.title}
                      </h4>
                    </div>

                    {!update.readAt && (
                      <span className="px-2 py-0.5 rounded-full text-[9px] font-black bg-amber-500 text-white uppercase">
                        NEW
                      </span>
                    )}
                  </div>

                  <p className="text-xs sm:text-sm text-slate-700 leading-relaxed whitespace-pre-wrap font-medium">
                    {update.body}
                  </p>

                  <div className="flex items-center justify-between pt-3 mt-3 border-t border-slate-100 text-[11px] text-slate-400 font-semibold">
                    <span>From: Anmol Enterprises ({update.author})</span>
                    <span>{formatDate(update.createdAt)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

      </div>
    </div>
  )
}

export default function CustomerChatPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[85vh] bg-[#F4F6F8] py-6 flex items-center justify-center font-sans">
          <div className="w-full max-w-lg bg-white rounded-3xl border border-slate-200 p-8 text-center text-sm text-slate-400 shadow-lg">
            Loading Helpdesk & Chat...
          </div>
        </div>
      }
    >
      <CustomerChatContent />
    </Suspense>
  )
}
