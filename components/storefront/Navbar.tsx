'use client'

import React, { useState, useEffect, useRef, useMemo, Suspense } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { 
  Snowflake, User, LogOut, 
  LayoutDashboard, MapPin, ChevronDown, Zap, Mic, Search, Wallet, Sparkles, ArrowRight, MessageSquare,
  Navigation, X
} from 'lucide-react'
import { useCart } from '@/hooks/useCart'
import { useToast } from '@/components/ui/Toast'
import AnimatedLogo from './AnimatedLogo'
import { getLaturDeliveryEstimate } from '@/lib/deliverySchedule'

const PLACEHOLDERS = [
  'Search "french fries"',
  'Search "crispy smiles"',
  'Search "chilli garlic bites"',
  'Search "cheese nuggets"',
  'Search "aloo tikki"',
  'Search "veggie fingers"',
  'Search "super wedges"',
  'Search "mini samosa"'
]

function NavbarContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const { isB2BMode, setB2B } = useCart()
  const { showToast } = useToast()

  // Hide search bar on profile/account, checkout & chat pages
  const isProfileOrCheckout = pathname.startsWith('/account') || pathname.startsWith('/checkout') || pathname.startsWith('/chat')

  const [searchQuery, setSearchQuery] = useState(searchParams.get('q') || '')
  const [isSearchFocused, setIsSearchFocused] = useState(false)
  const searchContainerRef = useRef<HTMLDivElement>(null)

  // Auto-clear search when returning to homepage or navigating away from search
  useEffect(() => {
    if (pathname === '/') {
      const q = searchParams.get('q')
      if (!q) {
        setSearchQuery('')
      } else {
        setSearchQuery(q)
      }
    } else {
      const q = searchParams.get('q')
      if (q) setSearchQuery(q)
    }
  }, [pathname, searchParams])

  // Listen for explicit clear-search events
  useEffect(() => {
    const handleClear = () => {
      setSearchQuery('')
      setIsSearchFocused(false)
    }
    window.addEventListener('clear-search', handleClear)
    return () => window.removeEventListener('clear-search', handleClear)
  }, [])

  const [user, setUser] = useState<any>(null)
  const [showDropdown, setShowDropdown] = useState(false)
  const [showLocationModal, setShowLocationModal] = useState(false)
  const [selectedCity, setSelectedCity] = useState('Latur City')
  const [savedAddressText, setSavedAddressText] = useState('Home - Latur City, Maharashtra')
  const [isDetectingLocation, setIsDetectingLocation] = useState(false)
  const [manualAreaInput, setManualAreaInput] = useState('')
  const [isScrolled, setIsScrolled] = useState(false)
  const [placeholderIndex, setPlaceholderIndex] = useState(0)

  // Fetch live products & categories for instant search suggestions
  const { data: allProducts = [] } = useQuery({
    queryKey: ['products'],
    queryFn: async () => {
      const res = await fetch('/api/products')
      if (!res.ok) return []
      return res.json()
    },
    staleTime: 60000,
  })

  const { data: allCategories = [] } = useQuery({
    queryKey: ['categories'],
    queryFn: async () => {
      const res = await fetch('/api/categories')
      if (!res.ok) return []
      return res.json()
    },
    staleTime: 60000,
  })

  // Fetch unread messages & broadcast updates badges
  const { data: badgeData } = useQuery({
    queryKey: ['chat-badges'],
    queryFn: async () => {
      const res = await fetch('/api/chat/badges')
      if (!res.ok) return { totalUnread: 0, unreadChat: 0, unreadUpdates: 0 }
      return res.json() as Promise<{ totalUnread: number; unreadChat: number; unreadUpdates: number }>
    },
    refetchInterval: 15000,
  })
  const totalUnreadBadges = badgeData?.totalUnread || 0
  const deliveryEstimate = useMemo(() => getLaturDeliveryEstimate(), [])

  // Dismiss search dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(e.target as Node)) {
        setIsSearchFocused(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Calculate live matching suggestions
  const searchSuggestions = useMemo(() => {
    if (!searchQuery.trim() || !allProducts.length) return { items: [], cats: [] }
    const q = searchQuery.toLowerCase().trim()
    const tokens = q.split(/\s+/).filter(Boolean)

    const matches = allProducts.filter((p: any) => {
      const name = (p.name || '').toLowerCase()
      const desc = (p.description || '').toLowerCase()
      const cat = (p.category?.name || '').toLowerCase()
      return tokens.some((t: string) => name.includes(t) || cat.includes(t) || desc.includes(t))
    }).slice(0, 4)

    const matchedCats = allCategories.filter((c: any) => {
      const cName = (c.name || '').toLowerCase()
      return tokens.some((t: string) => cName.includes(t))
    }).slice(0, 2)

    return { items: matches, cats: matchedCats }
  }, [searchQuery, allProducts, allCategories])

  // Rotating placeholder effect every 2.5s
  useEffect(() => {
    const timer = setInterval(() => {
      setPlaceholderIndex((prev) => (prev + 1) % PLACEHOLDERS.length)
    }, 2500)
    return () => clearInterval(timer)
  }, [])

  // Read saved address from checkout info or user profile
  useEffect(() => {
    try {
      const saved = localStorage.getItem('checkout_delivery_info')
      if (saved) {
        const info = JSON.parse(saved)
        if (info.address) {
          const shortAddr = info.address.length > 26 ? `${info.address.slice(0, 24)}...` : info.address
          setSavedAddressText(`${info.city || 'Home'} - ${shortAddr}`)
          return
        } else if (info.area) {
          const display = info.city || info.area
          setSavedAddressText(display)
          setSelectedCity(display)
          return
        } else if (info.city) {
          setSavedAddressText(info.city)
          setSelectedCity(info.city)
          return
        }
      }
      if (user?.businessAddress) {
        setSavedAddressText(`Office - ${user.businessAddress.slice(0, 24)}...`)
      }
    } catch {}
  }, [user])

  // ─── Modern Location Selector Handlers ──────────────────────────────────────────
  const handleDetectLocation = () => {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      showToast('Geolocation is not supported by your browser', 'error')
      return
    }
    setIsDetectingLocation(true)
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude } = position.coords
        try {
          // Reverse-geocode using OpenStreetMap Nominatim
          const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json`
          )
          const data = await res.json()
          const addr = data.address || {}

          // Dynamically extract city/town/district
          const detectedCity =
            addr.city ||
            addr.town ||
            addr.village ||
            addr.municipality ||
            addr.state_district ||
            addr.county ||
            'Latur'

          // Dynamically extract human-readable locality/neighborhood
          const resolvedArea =
            addr.suburb ||
            addr.neighbourhood ||
            addr.residential ||
            addr.road ||
            addr.quarter ||
            addr.hamlet ||
            ''

          // Combine area and city dynamically without hardcoding
          const fullDisplay = resolvedArea && resolvedArea.toLowerCase() !== detectedCity.toLowerCase()
            ? `${resolvedArea}, ${detectedCity}`
            : (resolvedArea || detectedCity)

          setSelectedCity(fullDisplay)
          setSavedAddressText(fullDisplay)
          try {
            localStorage.setItem(
              'checkout_delivery_info',
              JSON.stringify({
                city: fullDisplay,
                area: resolvedArea || detectedCity,
                district: detectedCity,
                lat: latitude,
                lon: longitude,
                timestamp: Date.now(),
              })
            )
          } catch (e) {
            console.warn('LocalStorage error:', e)
          }
          setShowLocationModal(false)
          showToast(`📍 Location set to: ${fullDisplay}`, 'success')
        } catch (err) {
          // Fallback to coordinates with clean label if offline
          const fallback = `GPS (${latitude.toFixed(2)}, ${longitude.toFixed(2)})`
          setSelectedCity(fallback)
          setSavedAddressText(fallback)
          setShowLocationModal(false)
          showToast('📍 Location detected via GPS', 'success')
        } finally {
          setIsDetectingLocation(false)
        }
      },
      (error) => {
        setIsDetectingLocation(false)
        let msg = 'Unable to retrieve your location'
        if (error.code === error.PERMISSION_DENIED) {
          msg = 'Location permission denied. Please enter your area manually below.'
        }
        showToast(msg, 'error')
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    )
  }

  const handleManualAreaSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = manualAreaInput.trim()
    if (!trimmed) {
      showToast('Please enter your area or landmark', 'error')
      return
    }

    const displayLocation = trimmed
    setSelectedCity(displayLocation)
    setSavedAddressText(displayLocation)
    try {
      localStorage.setItem(
        'checkout_delivery_info',
        JSON.stringify({
          city: displayLocation,
          area: trimmed,
          timestamp: Date.now(),
        })
      )
    } catch (e) {
      console.warn('LocalStorage error:', e)
    }
    setShowLocationModal(false)
    setManualAreaInput('')
    showToast(`📍 Delivery area updated to ${trimmed}`, 'success')
  }

  // Track window scroll for desktop compact search bar
  useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 40)
    }
    window.addEventListener('scroll', handleScroll, { passive: true })
    handleScroll()
    return () => window.removeEventListener('scroll', handleScroll)
  }, [])

  // Fetch logged in user reactively on mount, navigation, and auth events
  useEffect(() => {
    const fetchUser = () => {
      fetch('/api/auth/me')
        .then((res) => res.json())
        .then((data) => {
          if (data && data.user) {
            setUser(data.user)
            setB2B(Boolean(data.user.isB2B))
          } else {
            setUser(null)
            setB2B(false)
          }
        })
        .catch(() => {
          setUser(null)
          setB2B(false)
        })
    }

    fetchUser()

    const handleAuthEvent = () => fetchUser()
    window.addEventListener('auth-change', handleAuthEvent)
    window.addEventListener('storage', handleAuthEvent)

    return () => {
      window.removeEventListener('auth-change', handleAuthEvent)
      window.removeEventListener('storage', handleAuthEvent)
    }
  }, [pathname])

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (searchQuery.trim()) {
      router.push(`/search?q=${encodeURIComponent(searchQuery.trim())}`)
    } else {
      router.push('/')
    }
  }

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { 
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })
    } catch {}

    try {
      localStorage.removeItem('user')
      localStorage.removeItem('auth')
      localStorage.removeItem('token')
      sessionStorage.clear()
    } catch {}

    setUser(null)
    setB2B(false)
    setShowDropdown(false)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('auth-change'))
      window.location.href = '/'
    }
  }

  return (
    <header className="sticky top-0 z-[100] w-full bg-white no-print font-sans">

      {/* Brand Orange Gradient Top Strip */}
      <div className="h-[3px] w-full bg-gradient-to-r from-[#FF6B00] via-[#FFC700] to-[#FF6B00]" />

      {/* Main Navbar Body */}
      <div className={`border-b border-gray-200/80 transition-all duration-200 ${isScrolled ? 'shadow-md bg-white/95 backdrop-blur-md' : 'shadow-sm bg-white'}`}>
        <div className="max-w-7xl mx-auto px-3 sm:px-5">

          {/* Main Navbar Bar (Single Row on Desktop, Two Rows on Mobile via CSS Order) */}
          <div className={`flex flex-wrap lg:flex-nowrap items-center justify-between gap-y-2 gap-x-3 sm:gap-x-4 transition-all duration-200 ${isScrolled ? 'py-1.5' : 'py-2'}`}>

            {/* Left: Logo + Delivery ETA (order-1) */}
            <div className="flex items-center gap-3 sm:gap-4 shrink-0 order-1">

              {/* Animated Logo */}
              <AnimatedLogo />

              {/* On Chat route: compact Delivering to Home button matching approved reference */}
              {pathname.startsWith('/chat') ? (
                <button
                  type="button"
                  onClick={() => setShowLocationModal(true)}
                  className="flex items-center gap-2 px-2.5 py-1 rounded-xl hover:bg-orange-50/70 transition-all select-none text-left border-l border-gray-200/80 pl-3 ml-1"
                >
                  <div className="w-7 h-7 rounded-full bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
                    <MapPin className="w-3.5 h-3.5 text-emerald-500 fill-emerald-100" />
                  </div>
                  <div className="leading-tight text-left">
                    <span className="text-[10px] text-gray-400 font-medium block">Delivering to</span>
                    <span className="text-xs font-black text-gray-900 flex items-center gap-0.5">
                      <span>{savedAddressText.split('-')[0]?.trim() || 'Home'}</span>
                      <ChevronDown className="w-3 h-3 text-gray-400" />
                    </span>
                  </div>
                </button>
              ) : (
                /* Delivery ETA — desktop */
                <button
                  onClick={() => setShowLocationModal(!showLocationModal)}
                  className="hidden sm:flex flex-col text-left hover:bg-orange-50/70 px-2 py-1 rounded-xl transition-all select-none max-w-[240px]"
                >
                  <div className="flex items-center gap-1.5 leading-tight">
                    <span className="flex items-center gap-1.5 font-black text-[13px] text-gray-900">
                      <span className="relative flex h-2 w-2 shrink-0">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                      </span>
                      {deliveryEstimate.badge}
                    </span>
                    <span className="text-[9px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.2 rounded-md border border-emerald-200">
                      nearby
                    </span>
                  </div>
                  <span className="text-[11px] text-gray-500 font-medium flex items-center gap-0.5 leading-tight mt-0.5 truncate">
                    <MapPin className="w-3 h-3 text-[#FF6B00] shrink-0" />
                    <span className="truncate">{savedAddressText}</span>
                    <ChevronDown className="w-3 h-3 text-gray-400 shrink-0 ml-0.5" />
                  </span>
                </button>
              )}
            </div>

            {/* Middle: Single Permanent Search Bar (Center on desktop, Row 2 on mobile) */}
            {!isProfileOrCheckout && (
              <div 
                ref={searchContainerRef}
                className="order-3 lg:order-2 w-full lg:w-auto lg:flex-1 max-w-none lg:max-w-xl xl:max-w-2xl lg:mx-4 sm:lg:mx-6 pb-1 lg:pb-0 transition-all duration-200 relative"
              >
                <form onSubmit={handleSearchSubmit} className="w-full relative">
                  <div className="relative flex items-center">
                    <Search className="w-4 h-4 text-gray-400 absolute left-3.5 pointer-events-none shrink-0" />
                    <input
                      type="text"
                      placeholder={PLACEHOLDERS[placeholderIndex]}
                      value={searchQuery}
                      onFocus={() => setIsSearchFocused(true)}
                      onChange={(e) => {
                        setSearchQuery(e.target.value)
                        setIsSearchFocused(true)
                      }}
                      className="w-full bg-[#f4f6fb] hover:bg-[#edf1f7] focus:bg-white border border-gray-200 focus:border-[#0c831f] text-gray-900 placeholder-gray-400 text-sm font-medium rounded-2xl pl-10 pr-10 py-2.5 focus:outline-none transition-all shadow-xs focus:shadow-md focus:shadow-emerald-600/10"
                    />
                    {searchQuery ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('')
                          setIsSearchFocused(false)
                        }}
                        className="absolute right-3.5 text-gray-400 hover:text-gray-700 font-bold text-sm"
                      >
                        ✕
                      </button>
                    ) : (
                      <button
                        type="button"
                        title="Voice Search (Coming soon)"
                        className="absolute right-3.5 text-gray-400 hover:text-gray-600"
                      >
                        <Mic className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </form>

                {/* Instant Live Autocomplete Dropdown Preview */}
                {isSearchFocused && searchQuery.trim().length >= 1 && (
                  <div className="absolute top-full left-0 right-0 mt-1.5 bg-white rounded-2xl shadow-2xl border border-gray-200 overflow-hidden z-50 animate-in fade-in slide-in-from-top-1 duration-150 font-sans">
                    {/* Category shortcuts if matched */}
                    {searchSuggestions.cats.length > 0 && (
                      <div className="p-2 border-b border-gray-100 bg-gray-50/70 flex items-center gap-1.5 flex-wrap">
                        <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wider px-1">Categories:</span>
                        {searchSuggestions.cats.map((c: any) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setIsSearchFocused(false)
                              router.push(`/?category=${c.slug}#catalog`)
                            }}
                            className="inline-flex items-center gap-1 bg-white hover:bg-emerald-50 text-gray-800 hover:text-[#0c831f] text-xs font-bold px-2.5 py-1 rounded-xl border border-gray-200 transition-colors"
                          >
                            <span>{c.emoji || '🍟'}</span>
                            <span>{c.name}</span>
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Matching Products Preview */}
                    {searchSuggestions.items.length > 0 ? (
                      <div className="divide-y divide-gray-100">
                        {searchSuggestions.items.map((prod: any) => {
                          const singleVar = prod.variants?.find((v: any) => v.packagingType === 'SINGLE') || {}
                          const price = isB2BMode ? (singleVar.b2bPrice || prod.price) : (singleVar.retailPrice || prod.price)
                          const packLabel = singleVar.unitsInPack > 1 ? `${singleVar.unitsInPack} Pcs` : `${singleVar.weightGrams || 400}g`

                          return (
                            <button
                              key={prod.id}
                              type="button"
                              onClick={() => {
                                setIsSearchFocused(false)
                                router.push(`/product/${prod.slug}`)
                              }}
                              className="w-full flex items-center justify-between p-2.5 sm:p-3 hover:bg-emerald-50/60 transition-colors text-left group"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div className="w-10 h-10 rounded-xl bg-gray-50 border border-gray-200 p-0.5 shrink-0 flex items-center justify-center overflow-hidden">
                                  <img
                                    src={prod.imageUrl || '/images/products/mccain-smiles.jpg'}
                                    alt={prod.name}
                                    className="max-h-full max-w-full object-contain"
                                    onError={(e) => {
                                      (e.target as HTMLImageElement).src = '/images/products/mccain-smiles.jpg'
                                    }}
                                  />
                                </div>
                                <div className="min-w-0">
                                  <h4 className="text-xs font-bold text-gray-900 group-hover:text-[#0c831f] transition-colors truncate">
                                    {prod.name}
                                  </h4>
                                  <div className="flex items-center gap-2 text-[10px] text-gray-400 font-semibold mt-0.5">
                                    <span>{packLabel}</span>
                                    <span>•</span>
                                    <span className="text-gray-500">{prod.category?.name || 'McCain'}</span>
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0 pl-2">
                                <span className="font-black text-xs text-gray-900">
                                  ₹{price}
                                </span>
                                <ArrowRight className="w-3.5 h-3.5 text-gray-400 group-hover:text-[#0c831f] group-hover:translate-x-0.5 transition-all" />
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="p-3 text-center text-xs text-gray-500">
                        Press Enter to view all results & suggestions for &ldquo;{searchQuery}&rdquo;
                      </div>
                    )}

                    {/* View all search results link */}
                    <button
                      type="button"
                      onClick={() => {
                        setIsSearchFocused(false)
                        router.push(`/search?q=${encodeURIComponent(searchQuery.trim())}`)
                      }}
                      className="w-full p-2.5 bg-gray-50 hover:bg-emerald-50 border-t border-gray-100 text-xs font-bold text-[#0c831f] flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <span>View all matching products for &ldquo;{searchQuery}&rdquo;</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Right: Wallet + Admin badge + B2B indicator + User avatar (order-2 on mobile, lg:order-3 on desktop) */}
            <div className="flex items-center gap-2 shrink-0 order-2 lg:order-3">

              {/* Helpdesk & Chat Pill */}
              <Link
                href="/chat"
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-orange-50 hover:bg-orange-100 text-orange-600 text-xs font-bold transition-all border border-orange-200/80 shadow-xs relative active:scale-95"
                title="Customer Helpdesk & Chat"
              >
                <MessageSquare className="w-3.5 h-3.5 text-orange-500" />
                <span className="hidden sm:inline">Help & Chat</span>
                {totalUnreadBadges > 0 && (
                  <span className="min-w-4 h-4 px-1 rounded-full bg-orange-500 text-white text-[10px] font-black flex items-center justify-center animate-pulse">
                    {totalUnreadBadges}
                  </span>
                )}
              </Link>

              {/* Wallet Pill (Live available balance: creditLimit - creditUsed) */}
              <Link
                href="/account"
                className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-full bg-emerald-50 hover:bg-emerald-100/80 text-emerald-800 text-xs font-bold transition-all border border-emerald-200 shadow-xs active:scale-95"
                title="Wallet / Available B2B Credit"
              >
                <Wallet className="w-3.5 h-3.5 text-[#0c831f]" />
                <span>₹{(user ? Math.max(0, (user.creditLimit || 0) - (user.creditUsed || 0)) : 0).toLocaleString('en-IN')}</span>
              </Link>

              {/* Admin Button — visible for super admin, admin, and staff */}
              {user && ['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(user.role) && (
                <Link
                  href="/admin/products"
                  className="hidden md:flex items-center gap-1 bg-amber-500 hover:bg-amber-600 text-white font-black text-xs px-3 py-1.5 rounded-2xl shadow-sm transition-all active:scale-95"
                  title="Admin Management Portal"
                >
                  <LayoutDashboard className="w-3.5 h-3.5" />
                  <span>Admin</span>
                </Link>
              )}

              {/* B2B Mode Active Indicator (read-only pill — shows when B2B is ON) */}
              {isB2BMode && (
                <span className="hidden sm:flex items-center gap-1 bg-purple-100 text-purple-800 text-[10px] font-black px-2.5 py-1 rounded-full border border-purple-200">
                  💼 B2B ON
                </span>
              )}

              {/* User Avatar (logged in) OR Guest Icon (not logged in) */}
              {user ? (
                <div className="relative">
                  <button
                    onClick={() => setShowDropdown(!showDropdown)}
                    className="active:scale-95 transition-all select-none"
                    title={user.name}
                  >
                    <div className="w-9 h-9 rounded-full bg-white shadow-md border-2 border-gray-100 hover:border-emerald-300 text-gray-900 font-black flex items-center justify-center text-sm uppercase relative transition-colors">
                      {(user.name || user.phone || 'U').charAt(0).toUpperCase()}
                      <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 bg-emerald-500 rounded-full border-2 border-white shadow-xs" title="Logged In" />
                    </div>
                  </button>

                  {/* Invisible backdrop to close dropdown */}
                  {showDropdown && (
                    <div
                      className="fixed inset-0 z-[998]"
                      onClick={() => setShowDropdown(false)}
                    />
                  )}

                  {/* User Dropdown */}
                  {showDropdown && (
                    <div className="absolute right-0 mt-2 w-60 bg-white border border-gray-200 rounded-3xl shadow-2xl overflow-hidden py-2 z-[999] text-xs font-semibold">

                      {/* User info header */}
                      <div className="px-4 py-3 border-b border-gray-100 bg-gradient-to-r from-orange-50 to-yellow-50">
                        <div className="flex items-center gap-2.5">
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-[#FF6B00] to-[#FFC700] text-white font-black flex items-center justify-center text-base uppercase shrink-0">
                            {user.name.charAt(0)}
                          </div>
                          <div className="min-w-0">
                            <p className="font-black text-gray-900 truncate text-sm">{user.name}</p>
                            <p className="text-[10px] text-gray-500 font-bold">+91 {user.phone}</p>
                            <span className="inline-block text-[9px] bg-emerald-100 text-emerald-800 font-black px-2 py-0.5 rounded-full uppercase mt-0.5">
                              {user.role === 'SUPER_ADMIN' ? 'SUPER ADMIN' : user.role}{user.isB2B ? ' · B2B' : ''}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Admin links */}
                      {['SUPER_ADMIN', 'ADMIN', 'STAFF'].includes(user.role) && (
                        <>
                          <Link
                            href="/admin/products"
                            className="flex items-center gap-2 px-4 py-2.5 hover:bg-emerald-50 text-emerald-800 font-bold"
                            onClick={() => setShowDropdown(false)}
                          >
                            <LayoutDashboard className="w-4 h-4 text-emerald-600" />
                            👑 Admin Products & Catalog
                          </Link>
                          <Link
                            href="/admin/orders"
                            className="flex items-center gap-2 px-4 py-2.5 hover:bg-gray-50 text-gray-700 font-bold"
                            onClick={() => setShowDropdown(false)}
                          >
                            <LayoutDashboard className="w-4 h-4 text-blue-600" />
                            Orders Dispatch
                          </Link>
                        </>
                      )}

                      {/* Wallet balance display for mobile / quick check */}
                      <Link
                        href="/account"
                        onClick={() => setShowDropdown(false)}
                        className="flex items-center justify-between px-4 py-2.5 bg-emerald-50/60 hover:bg-emerald-50 border-y border-emerald-100/80 transition-colors"
                      >
                        <span className="flex items-center gap-2 text-emerald-900 font-bold">
                          <Wallet className="w-4 h-4 text-[#0c831f]" />
                          Wallet Balance:
                        </span>
                        <span className="font-extrabold text-emerald-700 font-mono text-sm">
                          ₹{(user ? Math.max(0, (user.creditLimit || 0) - (user.creditUsed || 0)) : 0).toLocaleString('en-IN')}
                        </span>
                      </Link>

                      <Link
                        href="/account"
                        className="flex items-center gap-2 px-4 py-2.5 hover:bg-gray-50 text-gray-700 font-bold"
                        onClick={() => setShowDropdown(false)}
                      >
                        <User className="w-4 h-4 text-gray-500" />
                        My Account & Orders
                      </Link>

                      <button
                        onClick={handleLogout}
                        className="w-full flex items-center gap-2 px-4 py-2.5 hover:bg-rose-50 text-rose-600 font-bold text-left border-t border-gray-100 mt-1"
                      >
                        <LogOut className="w-4 h-4" />
                        Logout
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                /* Guest: clean circular icon button */
                <Link
                  href="/account"
                  className="flex items-center justify-center w-9 h-9 rounded-full bg-gray-100 hover:bg-orange-50 hover:ring-2 hover:ring-[#FF6B00]/30 text-gray-500 hover:text-[#FF6B00] transition-all active:scale-95"
                  title="Login / Sign up"
                >
                  <User className="w-5 h-5" />
                </Link>
              )}
            </div>
          </div>

        </div>
      </div>

      {/* Location City Picker Modal */}
      {showLocationModal && (
        <div 
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-200"
          onClick={() => setShowLocationModal(false)}
        >
          <div
            className="relative w-full max-w-md bg-white rounded-2xl shadow-2xl border border-gray-100 overflow-hidden transform transition-all p-6"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-4 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
                  <MapPin className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-base text-gray-900 leading-none">
                    Select Delivery Location
                  </h3>
                  <p className="text-xs text-gray-500 mt-1">
                    Serving Latur & adjoining regions
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowLocationModal(false)}
                className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-600 flex items-center justify-center transition cursor-pointer"
                aria-label="Close Modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-5 space-y-4">
              {/* Option 1: GPS Detect Button */}
              <button
                type="button"
                onClick={handleDetectLocation}
                disabled={isDetectingLocation}
                className="w-full flex items-center justify-center gap-2.5 py-3 px-4 rounded-xl bg-[#0c831f] hover:bg-[#0a6f1a] text-white font-bold text-sm shadow-md shadow-emerald-700/15 transition active:scale-[0.99] disabled:opacity-75 cursor-pointer"
              >
                {isDetectingLocation ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    <span>Detecting precise location...</span>
                  </>
                ) : (
                  <>
                    <Navigation className="w-4 h-4 fill-current" />
                    <span>Detect my current location</span>
                  </>
                )}
              </button>

              {/* Divider */}
              <div className="relative flex items-center justify-center">
                <div className="border-t border-gray-200 w-full" />
                <span className="bg-white px-3 text-xs uppercase tracking-wider font-bold text-gray-400 absolute">
                  OR
                </span>
              </div>

              {/* Option 2: Manual Search / Entry */}
              <form onSubmit={handleManualAreaSubmit} className="space-y-3">
                <label className="block text-xs font-bold text-gray-700">
                  Enter Area, Landmark or Street
                </label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={manualAreaInput}
                      onChange={(e) => setManualAreaInput(e.target.value)}
                      placeholder="e.g. Ausa Road, Shivaji Chowk, MIDC..."
                      className="w-full pl-9 pr-3 py-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition"
                    />
                  </div>
                  <button
                    type="submit"
                    className="px-4 py-2.5 bg-gray-900 hover:bg-black text-white text-sm font-bold rounded-xl transition cursor-pointer shrink-0"
                  >
                    Set Area
                  </button>
                </div>
              </form>

              {/* Current Selection Footnote */}
              <div className="bg-emerald-50/70 border border-emerald-100/80 rounded-xl p-3 flex items-center gap-2.5 text-xs text-emerald-900 mt-2">
                <MapPin className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="truncate">
                  Currently delivering to: <strong>{selectedCity}</strong>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

    </header>
  )
}

export default function Navbar() {
  return (
    <Suspense fallback={<header className="sticky top-0 z-[100] w-full bg-white h-16 shadow-xs border-b border-gray-100" />}>
      <NavbarContent />
    </Suspense>
  )
}
