'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { 
  Printer, Check, XCircle, Search, RefreshCw, Calendar, 
  DollarSign, Package, X, Clock, Download, Phone, Truck,
  AlertCircle, ChevronRight, Snowflake, AlertTriangle, MessageCircle,
  Eye, FileText, CheckCircle2, Sparkles, MapPin, User, ExternalLink,
  FileSpreadsheet, Zap, Send, Plus, Trash2, MessageSquare
} from 'lucide-react'
import { useToast } from '@/components/ui/Toast'
import { useSocket } from '@/hooks/useSocket'
import { exportOrdersBankStatement } from '@/lib/excelStatementExport'

// Helper to extract today's date in local IST format (YYYY-MM-DD)
const getTodayLocalDateStr = () => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
}

// Helper to extract local date string in YYYY-MM-DD from an order timestamp
const getOrderLocalDate = (dateVal: any) => {
  if (!dateVal) return ''
  try {
    const d = new Date(dateVal)
    if (isNaN(d.getTime())) return ''
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d)
  } catch {
    return ''
  }
}

export default function AdminOrdersPage() {
  const queryClient = useQueryClient()
  const { showToast } = useToast()

  // State Filters: Default to ACTIVE (Pending Dispatch) & Today's Date!
  const [statusFilter, setStatusFilter] = useState<'ACTIVE' | 'ALL' | 'DELIVERED' | 'RETURNED'>('ACTIVE')
  const [stageFilter, setStageFilter] = useState<string>('ALL')
  const [searchQuery, setSearchQuery] = useState('')
  
  const [fromDate, setFromDate] = useState<string>(() => getTodayLocalDateStr())
  const [toDate, setToDate] = useState<string>(() => getTodayLocalDateStr())
  
  // Interactive Modal States
  const [selectedSummaryOrder, setSelectedSummaryOrder] = useState<any | null>(null)
  const [whatsAppModalOrder, setWhatsAppModalOrder] = useState<any | null>(null)
  const [whatsAppMessage, setWhatsAppMessage] = useState<string>('')
  const [selectedTemplateKey, setSelectedTemplateKey] = useState<string>('DISPATCH')
  const [isSendingInApp, setIsSendingInApp] = useState(false)
  const [customTemplates, setCustomTemplates] = useState<Array<{ key: string; title: string; badge: string; text: string }>>([])
  const [isCreatingTemplate, setIsCreatingTemplate] = useState(false)
  const [newTemplateTitle, setNewTemplateTitle] = useState('')
  const [newTemplateBadge, setNewTemplateBadge] = useState('')

  // Permanent Delete Order Modal State
  const [orderToDelete, setOrderToDelete] = useState<any | null>(null)
  const [isDeletingOrder, setIsDeletingOrder] = useState(false)

  // Load custom templates from localStorage
  useEffect(() => {
    try {
      const saved = localStorage.getItem('anmol_admin_chat_templates')
      if (saved) {
        setCustomTemplates(JSON.parse(saved))
      }
    } catch {}
  }, [])

  // Flash tracking for real-time new orders
  const [flashingOrders, setFlashingOrders] = useState<Record<string, boolean>>({})

  // Track single order undergoing a status mutation for micro-spinner feedback
  const [updatingStatusId, setUpdatingStatusId] = useState<string | null>(null)

  // Fetch initial orders
  const { data: orders = [], isLoading: ordersLoading, refetch, isFetching } = useQuery({
    queryKey: ['admin-orders'],
    queryFn: async () => {
      const res = await fetch('/api/orders/all')
      if (!res.ok) throw new Error('Failed to fetch orders')
      return res.json()
    }
  })

  // Connect Socket.io for live dashboard updates
  const socket = useSocket()

  useEffect(() => {
    if (!socket) return

    // Triggered when a customer places a new order
    socket.on('new_order', (newOrder: any) => {
      queryClient.setQueryData(['admin-orders'], (oldOrders: any[] | undefined) => {
        if (!oldOrders) return [newOrder]
        if (oldOrders.some(o => o.id === newOrder.id)) return oldOrders
        return [newOrder, ...oldOrders]
      })

      // Add flashing highlight animation
      setFlashingOrders(current => ({ ...current, [newOrder.id]: true }))
      setTimeout(() => {
        setFlashingOrders(current => ({ ...current, [newOrder.id]: false }))
      }, 5000)

      showToast(`⚡ New order placed: #${newOrder.orderNumber}`, 'success')
    })

    // Triggered when an order status is updated
    socket.on('order_list_update', (updatedOrder: any) => {
      queryClient.setQueryData(['admin-orders'], (oldOrders: any[] | undefined) => {
        if (!oldOrders) return [updatedOrder]
        return oldOrders.map(o => o.id === updatedOrder.id ? { ...o, ...updatedOrder } : o)
      })

      // If open in summary modal, update it live too
      setSelectedSummaryOrder((current: any) => {
        if (current && current.id === updatedOrder.id) return { ...current, ...updatedOrder }
        return current
      })
    })

    return () => {
      socket.off('new_order')
      socket.off('order_list_update')
    }
  }, [socket, queryClient, showToast])

  // Update order status with INSTANT Optimistic UI Update (0ms latency)
  const updateStatus = async (orderId: string, status: string, note?: string) => {
    // 1. Snapshot previous state for rollback on network or server error
    const previousOrders = queryClient.getQueryData<any[]>(['admin-orders']) || []
    const targetOrder = previousOrders.find(o => o.id === orderId)

    setUpdatingStatusId(orderId)

    // 2. Build optimistic patch
    const nowIso = new Date().toISOString()
    const optimisticPatch: any = {
      status,
      updatedAt: nowIso
    }
    if (status === 'PACKED') optimisticPatch.packedAt = nowIso
    else if (status === 'OUT_FOR_DELIVERY') optimisticPatch.dispatchedAt = nowIso
    else if (status === 'DELIVERED') {
      optimisticPatch.deliveredAt = nowIso
      optimisticPatch.paymentStatus = 'PAID'
    }

    // 3. Immediately mutate React Query cache (0ms instant UI reflection)
    queryClient.setQueryData<any[]>(['admin-orders'], (old = []) =>
      old.map(o => o.id === orderId ? { ...o, ...optimisticPatch } : o)
    )

    // Also update summary modal order immediately if open
    setSelectedSummaryOrder((prev: any) => {
      if (prev && prev.id === orderId) {
        return { ...prev, ...optimisticPatch }
      }
      return prev
    })

    // Instant toast feedback
    showToast(`Status updated to: ${status}`, 'success')

    try {
      const res = await fetch(`/api/orders/${orderId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, note })
      })
      const serverOrder = await res.json()
      if (!res.ok) throw new Error(serverOrder.error || 'Failed to update status')

      // 4. Merge server confirmation smoothly into cache without full table re-fetch
      queryClient.setQueryData<any[]>(['admin-orders'], (old = []) =>
        old.map(o => o.id === orderId ? { ...o, ...serverOrder } : o)
      )

      setSelectedSummaryOrder((prev: any) => {
        if (prev && prev.id === orderId) {
          return { ...prev, ...serverOrder }
        }
        return prev
      })
    } catch (err: any) {
      // 5. Rollback on network or server failure
      queryClient.setQueryData(['admin-orders'], previousOrders)
      if (targetOrder) {
        setSelectedSummaryOrder((prev: any) => (prev && prev.id === orderId ? targetOrder : prev))
      }
      showToast(err.message || 'Action failed, reverted status', 'error')
    } finally {
      setUpdatingStatusId(null)
    }
  }

  // Permanently delete order (admin & sub-admins with full audit log)
  const handlePermanentlyDeleteOrder = async () => {
    if (!orderToDelete) return
    setIsDeletingOrder(true)
    try {
      const res = await fetch(`/api/orders/${orderToDelete.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Failed to delete order')
      }
      showToast(data.message || `Order #${orderToDelete.orderNumber || orderToDelete.id.slice(-6)} permanently deleted`, 'success')
      queryClient.setQueryData(['admin-orders'], (oldOrders: any[] | undefined) => {
        if (!oldOrders) return []
        return oldOrders.filter(o => o.id !== orderToDelete.id)
      })
      queryClient.invalidateQueries({ queryKey: ['admin-orders'] })
      setOrderToDelete(null)
      if (selectedSummaryOrder?.id === orderToDelete.id) {
        setSelectedSummaryOrder(null)
      }
    } catch (err: any) {
      showToast(err.message || 'Error deleting order', 'error')
    } finally {
      setIsDeletingOrder(false)
    }
  }

  // Quick Date Range Preset Helpers
  const setDatePreset = (preset: 'today' | 'yesterday' | 'last7' | 'thisMonth') => {
    const todayStr = getTodayLocalDateStr()
    const now = new Date()

    if (preset === 'today') {
      setFromDate(todayStr)
      setToDate(todayStr)
    } else if (preset === 'yesterday') {
      const y = new Date(now)
      y.setDate(y.getDate() - 1)
      const yStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(y)
      setFromDate(yStr)
      setToDate(yStr)
    } else if (preset === 'last7') {
      const past7 = new Date(now)
      past7.setDate(past7.getDate() - 7)
      const p7Str = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(past7)
      setFromDate(p7Str)
      setToDate(todayStr)
    } else if (preset === 'thisMonth') {
      const firstDay = new Date(now.getFullYear(), now.getMonth(), 1)
      const fStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(firstDay)
      setFromDate(fStr)
      setToDate(todayStr)
    }
  }

  // Dynamic Date Range Helper variables (IST Timezone consistent)
  const todayStr = getTodayLocalDateStr()
  const now = new Date()
  const yDate = new Date(now)
  yDate.setDate(yDate.getDate() - 1)
  const yStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(yDate)
  const past7Date = new Date(now)
  past7Date.setDate(past7Date.getDate() - 7)
  const p7Str = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(past7Date)
  const firstDayMonth = new Date(now.getFullYear(), now.getMonth(), 1)
  const fMonthStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(firstDayMonth)

  const isTodayActive = fromDate === todayStr && toDate === todayStr
  const isYesterdayActive = fromDate === yStr && toDate === yStr
  const isLast7Active = fromDate === p7Str && toDate === todayStr
  const isThisMonthActive = fromDate === fMonthStr && toDate === todayStr

  const getDateRangeLabel = () => {
    if (!fromDate && !toDate) return 'all time'
    if (isTodayActive) return 'today'
    if (isYesterdayActive) return 'yesterday'
    if (isLast7Active) return 'last 7 days'
    if (isThisMonthActive) return 'this month'
    if (fromDate === toDate) return fromDate
    return `${fromDate} to ${toDate}`
  }
  const datePeriodLabel = getDateRangeLabel()

  // 1. Orders scoped to the currently active date filter (for upper KPI cards & stage tab counts)
  const dateFilteredOrders = orders.filter((order: any) => {
    const orderDate = getOrderLocalDate(order.createdAt || order.deliveryDate)
    if (fromDate && orderDate < fromDate) return false
    if (toDate && orderDate > toDate) return false
    return true
  })

  // 2. Orders further filtered by Status and Search Query (for the table list)
  const getFilteredOrders = () => {
    return dateFilteredOrders.filter((order: any) => {
      // Status Filter
      if (statusFilter === 'ACTIVE') {
        // Exclude completed or returned orders from active dispatch workspace
        if (['DELIVERED', 'RETURNED', 'CANCELLED'].includes(order.status)) return false
        if (stageFilter !== 'ALL' && order.status !== stageFilter) return false
      } else if (statusFilter === 'DELIVERED') {
        if (order.status !== 'DELIVERED') return false
      } else if (statusFilter === 'RETURNED') {
        if (!['RETURNED', 'CANCELLED'].includes(order.status)) return false
      }
      // When statusFilter === 'ALL', no status exclusion

      // Search Filter
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase()
        const matchNum = order.orderNumber?.toLowerCase().includes(query)
        const matchPhone = order.guestPhone?.includes(query) || order.user?.phone?.includes(query)
        const matchName = order.guestName?.toLowerCase().includes(query) || order.user?.name?.toLowerCase().includes(query) || order.businessName?.toLowerCase().includes(query)
        const matchAddr = order.deliveryAddress?.toLowerCase().includes(query)
        
        if (!matchNum && !matchPhone && !matchName && !matchAddr) return false
      }

      return true
    })
  }

  const filtered = getFilteredOrders()

  // 3. Real-time KPI calculations dynamically scoped to the date filter
  const totalOrdersCount = dateFilteredOrders.length

  // Needs action: PENDING, CONFIRMED or PACKING in selected date range
  const needsActionCount = dateFilteredOrders.filter((o: any) => ['PENDING', 'CONFIRMED', 'PACKING'].includes(o.status)).length

  // Unassigned: PACKED or CONFIRMED without assigned driver in selected date range
  const unassignedCount = dateFilteredOrders.filter((o: any) => (o.status === 'PACKED' || o.status === 'CONFIRMED') && !o.driverId).length

  // Out for delivery in selected date range
  const outForDeliveryCount = dateFilteredOrders.filter((o: any) => o.status === 'OUT_FOR_DELIVERY').length

  // Delivered in selected date range
  const deliveredOrders = dateFilteredOrders.filter((o: any) => o.status === 'DELIVERED')
  const deliveredCount = deliveredOrders.length
  const deliveredEarned = deliveredOrders.reduce((sum: number, o: any) => sum + (o.totalAmount || 0), 0)

  // COD to collect in selected date range: CASH_ON_DELIVERY orders not cancelled and not paid yet
  const codOrders = dateFilteredOrders.filter((o: any) => 
    o.paymentMethod === 'CASH_ON_DELIVERY' && 
    o.status !== 'CANCELLED' && 
    o.paymentStatus !== 'PAID'
  )
  const codAmount = codOrders.reduce((sum: number, o: any) => sum + (o.totalAmount || 0), 0)
  const codOrdersCount = codOrders.length

  // 4. Dynamic stage filter pill counts scoped to the selected date filter
  const statusCounts = {
    ACTIVE: dateFilteredOrders.filter((o: any) => !['DELIVERED', 'RETURNED', 'CANCELLED'].includes(o.status)).length,
    ALL: dateFilteredOrders.length,
    DELIVERED: dateFilteredOrders.filter((o: any) => o.status === 'DELIVERED').length,
    RETURNED: dateFilteredOrders.filter((o: any) => ['RETURNED', 'CANCELLED'].includes(o.status)).length,
    CONFIRMED: dateFilteredOrders.filter((o: any) => o.status === 'CONFIRMED').length,
    PACKING: dateFilteredOrders.filter((o: any) => o.status === 'PACKING').length,
    PACKED: dateFilteredOrders.filter((o: any) => o.status === 'PACKED').length,
    ASSIGNED: dateFilteredOrders.filter((o: any) => o.status === 'ASSIGNED').length,
    OUT_FOR_DELIVERY: dateFilteredOrders.filter((o: any) => o.status === 'OUT_FOR_DELIVERY').length,
    PENDING: dateFilteredOrders.filter((o: any) => o.status === 'PENDING').length,
  }

  // Export to Bank-Statement Style Excel Workbook (.xlsx)
  const handleExportStatement = () => {
    try {
      if (!filtered || filtered.length === 0) {
        showToast('No orders found to export for current filter', 'warning')
        return
      }

      exportOrdersBankStatement(filtered, {
        fromDate,
        toDate,
        statusFilter: statusFilter === 'ACTIVE' 
          ? 'Pending Dispatch (Active Queue)' 
          : statusFilter === 'ALL' 
            ? 'All Orders' 
            : statusFilter === 'DELIVERED' 
              ? 'Delivered Orders' 
              : 'Returned / Cancelled',
        generatedBy: 'Admin'
      })
      showToast('Excel Orders Statement exported successfully! 📊', 'success')
    } catch (err: any) {
      showToast(err.message || 'Export failed', 'error')
    }
  }

  // Elapsed time helper (e.g. "24m in stage")
  const getTimeInStage = (dateStr: string) => {
    if (!dateStr) return '0m'
    const diffMs = Date.now() - new Date(dateStr).getTime()
    const diffMins = Math.floor(diffMs / 60000)
    if (diffMins < 60) return `${diffMins}m in stage`
    const diffHours = Math.floor(diffMins / 60)
    return `${diffHours}h ${diffMins % 60}m in stage`
  }

  // Predefined WhatsApp Templates generator for an order
  const getWhatsAppTemplates = (order: any) => {
    if (!order) return []
    const customerName = order.businessName ? `${order.businessName} (${order.guestName || order.user?.name || 'Customer'})` : (order.guestName || order.user?.name || 'Customer')
    const driverName = order.driver?.name || 'our dispatch team'
    const driverPhone = order.driver?.phone ? `+91 ${order.driver.phone}` : 'the store'
    const itemCount = order.items?.length || 1
    const totalAmt = order.totalAmount || 0
    const isCOD = order.paymentMethod === 'CASH_ON_DELIVERY'

    return [
      {
        key: 'DISPATCH',
        title: '🚚 Out for Delivery Notice',
        badge: 'Recommended for In-Transit',
        text: `Hello ${customerName}! 👋 Your Anmol Enterprises order #${order.orderNumber} (${itemCount} frozen items) is out for delivery with our rider ${driverName} (${driverPhone}). Total amount to collect: ₹${totalAmt} (${isCOD ? '💵 Please keep cash ready' : '✓ Paid Online'}). Our rider will reach your location shortly!`
      },
      {
        key: 'PACKING',
        title: '❄️ Order Confirmed & Packing',
        badge: 'For Confirmed Orders',
        text: `Hello ${customerName}! ✅ Your order #${order.orderNumber} has been confirmed and is being packed in our -18°C insulated cold bags at Anmol Enterprises Latur. We will dispatch it shortly!`
      },
      {
        key: 'LOCATION',
        title: '📍 Need Exact Address / Landmark',
        badge: 'For Address Help',
        text: `Hello ${customerName}, our delivery partner is in your area for order #${order.orderNumber} but needs help locating: "${order.deliveryAddress}". Could you please reply with your exact live location or nearby landmark on WhatsApp? Thank you!`
      },
      {
        key: 'DELIVERED',
        title: '🎉 Delivery Completed & Freezer Tip',
        badge: 'Post-Delivery Followup',
        text: `Hello ${customerName}! 🎉 Your order #${order.orderNumber} has been successfully delivered. Please transfer your McCain frozen snacks into your freezer immediately at -18°C to maintain maximum crispiness and freshness. Thank you for ordering from Anmol Enterprises!`
      }
    ]
  }

  // Open WhatsApp Modal and prefill appropriate template
  const handleOpenWhatsApp = (order: any) => {
    setWhatsAppModalOrder(order)
    const templates = getWhatsAppTemplates(order)
    let defaultKey = 'DISPATCH'
    if (order.status === 'CONFIRMED' || order.status === 'PACKING') defaultKey = 'PACKING'
    else if (order.status === 'DELIVERED') defaultKey = 'DELIVERED'
    
    setSelectedTemplateKey(defaultKey)
    const chosen = templates.find(t => t.key === defaultKey) || templates[0]
    setWhatsAppMessage(chosen.text)
  }

  // Handle template selection change
  const handleSelectTemplate = (template: any) => {
    setSelectedTemplateKey(template.key)
    setWhatsAppMessage(template.text)
  }

  // Send WhatsApp message
  const handleSendWhatsApp = () => {
    if (!whatsAppModalOrder) return
    const phone = (whatsAppModalOrder.guestPhone || whatsAppModalOrder.user?.phone || '').replace(/\D/g, '').slice(-10)
    if (!phone) {
      showToast('Customer phone number not available', 'error')
      return
    }

    const encoded = encodeURIComponent(whatsAppMessage)
    window.open(`https://wa.me/91${phone}?text=${encoded}`, '_blank')
    showToast('Opening WhatsApp chat...', 'success')
    setWhatsAppModalOrder(null)
  }

  // Save new custom template to localStorage
  const handleSaveCustomTemplate = () => {
    if (!newTemplateTitle.trim() || !whatsAppMessage.trim()) {
      showToast('Please enter a template title and message content', 'error')
      return
    }
    const newTpl = {
      key: `custom_${Date.now()}`,
      title: newTemplateTitle.trim(),
      badge: newTemplateBadge.trim() || 'Custom',
      text: whatsAppMessage.trim(),
    }
    const updated = [newTpl, ...customTemplates]
    setCustomTemplates(updated)
    try {
      localStorage.setItem('anmol_admin_chat_templates', JSON.stringify(updated))
    } catch {}
    setIsCreatingTemplate(false)
    setNewTemplateTitle('')
    setNewTemplateBadge('')
    showToast('Custom template saved successfully!', 'success')
  }

  // Delete custom template from localStorage
  const handleDeleteCustomTemplate = (key: string, e: React.MouseEvent) => {
    e.stopPropagation()
    const updated = customTemplates.filter(t => t.key !== key)
    setCustomTemplates(updated)
    try {
      localStorage.setItem('anmol_admin_chat_templates', JSON.stringify(updated))
    } catch {}
    showToast('Template deleted', 'info')
  }

  // Send message directly to customer's in-app chat
  const handleSendInAppChat = async () => {
    if (!whatsAppModalOrder) return
    if (!whatsAppMessage.trim()) {
      showToast('Please type a message before sending', 'error')
      return
    }

    setIsSendingInApp(true)
    try {
      const res = await fetch('/api/admin/chat/send-for-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: whatsAppModalOrder.id,
          body: whatsAppMessage.trim(),
        }),
      })

      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Failed to send in-app message')
      }

      showToast(`Sent directly to customer's in-app chat!`, 'success')
      setWhatsAppModalOrder(null)
    } catch (err: any) {
      showToast(err.message || 'Failed to send message', 'error')
    } finally {
      setIsSendingInApp(false)
    }
  }

  return (
    <div className="flex flex-col gap-3.5 sm:gap-4.5 font-sans text-white">
      
      {/* 1. Header with Title, Date, and Export Button */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <div className="flex items-center gap-2.5 sm:gap-3 flex-wrap">
            <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight">Orders dispatch</h1>
            <span className="text-[11px] sm:text-xs font-semibold text-slate-400 bg-[#111625] border border-slate-800 px-2.5 sm:px-3 py-1 rounded-full">
              {new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}
            </span>
          </div>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">Real-time express dispatch management and cold-chain order logistics.</p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={() => refetch()}
            disabled={isFetching}
            className="p-2.5 bg-[#111625] border border-slate-800 rounded-xl hover:bg-slate-800/80 text-slate-300 transition-colors shadow-xl"
            title="Refresh Orders"
          >
            <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin text-amber-400' : ''}`} />
          </button>

          {/* 📥 Top Bar Excel Bank-Statement Export Button */}
          <button
            onClick={handleExportStatement}
            className="inline-flex items-center gap-2 px-4 py-2.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 rounded-xl text-xs font-black shadow-lg shadow-amber-500/20 transition-all active:scale-95 cursor-pointer"
            title="Download Bank-Statement Style Excel Statement (.xlsx)"
          >
            <FileSpreadsheet className="w-4 h-4 text-slate-950" />
            <span>Export Statement (Excel)</span>
          </button>
        </div>
      </div>

      {/* 2. Operational KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 sm:gap-3.5">
        {/* Total orders */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-800/80 shadow-md sm:shadow-xl flex flex-col justify-between">
          <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Total orders</span>
          <div className="mt-1.5 sm:mt-2">
            <span className="text-lg sm:text-2xl font-black text-white leading-none">{totalOrdersCount}</span>
            <span className="text-[10px] sm:text-[11px] text-slate-500 font-medium block mt-0.5 sm:mt-1 capitalize truncate" title={datePeriodLabel}>
              {datePeriodLabel}
            </span>
          </div>
        </div>

        {/* Needs action */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-800/80 shadow-md sm:shadow-xl flex flex-col justify-between">
          <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Needs action</span>
          <div className="mt-1.5 sm:mt-2">
            <span className={`text-lg sm:text-2xl font-black leading-none ${needsActionCount > 0 ? 'text-amber-400' : 'text-white'}`}>
              {needsActionCount}
            </span>
            <span className="text-[10px] sm:text-[11px] text-slate-500 font-medium block mt-0.5 sm:mt-1">before dispatch</span>
          </div>
        </div>

        {/* Unassigned */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-800/80 shadow-md sm:shadow-xl flex flex-col justify-between">
          <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Unassigned</span>
          <div className="mt-1.5 sm:mt-2">
            <span className={`text-lg sm:text-2xl font-black leading-none ${unassignedCount > 0 ? 'text-rose-400' : 'text-white'}`}>
              {unassignedCount}
            </span>
            <span className="text-[10px] sm:text-[11px] text-slate-500 font-medium block mt-0.5 sm:mt-1">assign a driver</span>
          </div>
        </div>

        {/* Out for delivery */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-800/80 shadow-md sm:shadow-xl flex flex-col justify-between">
          <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Out for delivery</span>
          <div className="mt-1.5 sm:mt-2">
            <span className="text-lg sm:text-2xl font-black text-orange-400 leading-none">{outForDeliveryCount}</span>
            <span className="text-[10px] sm:text-[11px] text-slate-500 font-medium block mt-0.5 sm:mt-1">on the road</span>
          </div>
        </div>

        {/* Delivered */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-800/80 shadow-md sm:shadow-xl flex flex-col justify-between">
          <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Delivered</span>
          <div className="mt-1.5 sm:mt-2">
            <span className="text-lg sm:text-2xl font-black text-emerald-400 leading-none">{deliveredCount}</span>
            <span className="text-[10px] sm:text-[11px] text-emerald-400 font-semibold block mt-0.5 sm:mt-1">₹{Number(deliveredEarned.toFixed(2)).toLocaleString('en-IN')} earned</span>
          </div>
        </div>

        {/* 💵 COD to collect */}
        <div className="bg-[#111625] p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-amber-500/30 shadow-md sm:shadow-xl bg-gradient-to-br from-[#111625] to-amber-950/20 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[9px] sm:text-[10px] font-black uppercase tracking-wider text-amber-400">COD to collect</span>
            <DollarSign className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-amber-400" />
          </div>
          <div className="mt-1.5 sm:mt-2">
            <span className="text-lg sm:text-2xl font-black text-white leading-none">₹{codAmount.toLocaleString('en-IN')}</span>
            <span className="text-[10px] sm:text-[11px] text-amber-300 font-medium block mt-0.5 sm:mt-1">across {codOrdersCount} orders</span>
          </div>
        </div>
      </div>

      {/* 3. Search Bar, Quick Date Presets & Streamlined Dispatch Tabs */}
      <div className="bg-[#111625] p-3 sm:p-4 rounded-xl sm:rounded-2xl shadow-xl border border-slate-800/80 flex flex-col gap-3 sm:gap-3.5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Search input */}
          <div className="relative flex-1">
            <Search className="absolute left-3.5 top-3 w-4 h-4 text-slate-500" />
            <input
              type="text"
              placeholder="Search order number, customer, phone or area..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-10 py-2.5 bg-[#0B0F19] border border-slate-800 text-white placeholder-slate-500 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 font-medium"
            />
            {searchQuery && (
              <button onClick={() => setSearchQuery('')} className="absolute right-3.5 top-3 text-slate-500 hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Date range filter with 1-click presets */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 text-xs">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-bold text-slate-400 flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-amber-400" /> Date:
              </span>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="bg-[#0B0F19] border border-slate-800 text-slate-200 rounded-xl px-2 py-1 sm:px-2.5 sm:py-1.5 font-medium focus:outline-none focus:border-amber-500 text-xs"
              />
              <span className="text-slate-500 font-bold">to</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="bg-[#0B0F19] border border-slate-800 text-slate-200 rounded-xl px-2 py-1 sm:px-2.5 sm:py-1.5 font-medium focus:outline-none focus:border-amber-500 text-xs"
              />
            </div>

            {/* Quick 1-Click Date Presets (Scrollable on mobile) */}
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
              <button
                type="button"
                onClick={() => setDatePreset('today')}
                className={`px-2.5 py-1 sm:py-1.5 rounded-lg font-bold text-[11px] whitespace-nowrap transition-all ${
                  isTodayActive
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
                    : 'bg-[#0B0F19] text-slate-400 hover:text-white border border-slate-800'
                }`}
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => setDatePreset('yesterday')}
                className={`px-2.5 py-1 sm:py-1.5 rounded-lg font-bold text-[11px] whitespace-nowrap transition-all ${
                  isYesterdayActive
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
                    : 'bg-[#0B0F19] text-slate-400 hover:text-white border border-slate-800 hover:border-slate-700'
                }`}
              >
                Yesterday
              </button>
              <button
                type="button"
                onClick={() => setDatePreset('last7')}
                className={`px-2.5 py-1 sm:py-1.5 rounded-lg font-bold text-[11px] whitespace-nowrap transition-all ${
                  isLast7Active
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
                    : 'bg-[#0B0F19] text-slate-400 hover:text-white border border-slate-800 hover:border-slate-700'
                }`}
              >
                Last 7 Days
              </button>
              <button
                type="button"
                onClick={() => setDatePreset('thisMonth')}
                className={`px-2.5 py-1 sm:py-1.5 rounded-lg font-bold text-[11px] whitespace-nowrap transition-all ${
                  isThisMonthActive
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
                    : 'bg-[#0B0F19] text-slate-400 hover:text-white border border-slate-800 hover:border-slate-700'
                }`}
              >
                This Month
              </button>
              {(fromDate || toDate) && (
                <button
                  type="button"
                  onClick={() => { setFromDate(''); setToDate('') }}
                  className="px-2 py-1 text-slate-500 hover:text-rose-400 font-bold text-[11px] whitespace-nowrap transition-colors ml-1"
                  title="Clear date filter to show all time"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 🎯 4 Streamlined Core Operational Tabs */}
        <div className="pt-2 border-t border-slate-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
            {[
              { id: 'ACTIVE', label: '⚡ Pending Dispatch', count: statusCounts.ACTIVE, badgeColor: 'bg-amber-400 text-slate-950' },
              { id: 'ALL', label: '📦 All Orders', count: statusCounts.ALL, badgeColor: 'bg-slate-700 text-white' },
              { id: 'DELIVERED', label: '✅ Delivered', count: statusCounts.DELIVERED, badgeColor: 'bg-emerald-500 text-white' },
              { id: 'RETURNED', label: '⚠️ Returned / Issues', count: statusCounts.RETURNED, badgeColor: 'bg-rose-500 text-white' },
            ].map((tab) => {
              const active = statusFilter === tab.id
              return (
                <button
                  key={tab.id}
                  onClick={() => {
                    setStatusFilter(tab.id as any)
                    setStageFilter('ALL')
                  }}
                  className={`px-3.5 py-2 rounded-xl text-xs font-black transition-all whitespace-nowrap flex items-center gap-2 ${
                    active 
                      ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/20' 
                      : 'bg-[#0B0F19] text-slate-400 hover:text-white border border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-black ${
                    active ? 'bg-slate-950 text-amber-300' : 'bg-slate-800 text-slate-400'
                  }`}>
                    {tab.count}
                  </span>
                </button>
              )
            })}
          </div>

          {/* Sub-Stage Quick Pills (Visible when in Pending Dispatch tab) */}
          {statusFilter === 'ACTIVE' && (
            <div className="flex items-center gap-1.5 overflow-x-auto text-[11px] font-bold">
              <span className="text-slate-500 text-[10px] uppercase font-bold tracking-wider mr-1">Stage:</span>
              {[
                { id: 'ALL', label: 'All Active' },
                { id: 'CONFIRMED', label: `Confirmed (${statusCounts.CONFIRMED})` },
                { id: 'PACKING', label: `Packing (${statusCounts.PACKING})` },
                { id: 'PACKED', label: `Packed (${statusCounts.PACKED})` },
                { id: 'OUT_FOR_DELIVERY', label: `Out for delivery (${statusCounts.OUT_FOR_DELIVERY})` },
              ].map((sub) => {
                const active = stageFilter === sub.id
                return (
                  <button
                    key={sub.id}
                    onClick={() => setStageFilter(sub.id)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all whitespace-nowrap ${
                      active
                        ? 'bg-slate-800 text-amber-300 border border-amber-500/40'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                    }`}
                  >
                    {sub.label}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* 4. Orders Data Table with Vertical Scrolling & Sticky Header */}
      <div className="bg-[#111625] border border-slate-800/80 shadow-xl rounded-2xl overflow-hidden">
        <div className="overflow-x-auto max-h-[calc(100vh-320px)] min-h-[280px] overflow-y-auto">
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 bg-[#0E1320] border-b border-slate-800 z-10">
              <tr>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider">Order</th>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider">Customer</th>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider">Items Summary</th>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider">Amount</th>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider">Status</th>
                <th className="px-5 py-3.5 text-xs font-bold text-slate-400 uppercase tracking-wider text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {ordersLoading ? (
                <tr>
                  <td colSpan={6} className="px-5 py-16 text-center">
                    <div className="flex flex-col items-center justify-center gap-3 text-slate-500">
                      <div className="w-6 h-6 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
                      <span className="text-xs font-medium">Loading orders dispatch list...</span>
                    </div>
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-16 text-center text-slate-500">
                    <Package className="w-8 h-8 mx-auto mb-2 opacity-40 text-slate-400" />
                    <p className="text-sm font-medium text-slate-400">No orders found matching your search or filters.</p>
                  </td>
                </tr>
              ) : (
                filtered.map((order: any) => {
                  const isHighlighted = flashingOrders[order.id]
                  const customerName = order.businessName 
                    ? `${order.businessName} (${order.guestName || order.user?.name || 'Customer'})` 
                    : (order.guestName || order.user?.name || 'Customer')
                  const customerPhone = order.guestPhone || order.user?.phone || ''
                  const initials = customerName.slice(0, 2).toUpperCase()
                  const isCOD = order.paymentMethod === 'CASH_ON_DELIVERY'
                  const cleanPhone = customerPhone.replace(/\D/g, '').slice(-10)

                  return (
                    <tr 
                      key={order.id}
                      className={`hover:bg-slate-800/40 transition-all ${
                        isHighlighted ? 'bg-amber-500/10 border-l-4 border-l-amber-500' : ''
                      }`}
                    >
                      {/* Order info + Time in Stage */}
                      <td className="px-5 py-4">
                        <div className="flex flex-col">
                          <span className="font-extrabold text-sm text-white font-mono">#{order.orderNumber}</span>
                          <span className="text-[10px] font-bold text-amber-300 bg-amber-500/10 px-2 py-0.5 rounded-full w-fit mt-1 border border-amber-500/30">
                            {getTimeInStage(order.updatedAt || order.createdAt)}
                          </span>
                        </div>
                      </td>

                      {/* Customer info + Locality Area */}
                      <td className="px-5 py-4">
                        <div className="flex items-center gap-3">
                          <div className="w-9 h-9 rounded-full bg-slate-800 border border-slate-700 text-slate-300 flex items-center justify-center font-bold text-xs shrink-0">
                            {initials}
                          </div>
                          <div>
                            <span className="font-bold text-sm text-white leading-none block">{customerName}</span>
                            <span className="text-[11px] text-slate-400 font-medium block mt-1 truncate max-w-[180px]">
                              {order.deliveryCity || 'Latur'} {customerPhone ? `· +91 ${customerPhone}` : ''}
                            </span>
                          </div>
                        </div>
                      </td>

                      {/* Items Column — With interactive "View Summary" button + mini thumbnail image stack */}
                      <td className="px-5 py-4">
                        <div className="flex flex-col gap-1.5 items-start">
                          <button
                            onClick={() => setSelectedSummaryOrder(order)}
                            className="inline-flex items-center gap-2 px-3 py-1.5 bg-[#0B0F19] hover:bg-amber-500/10 text-slate-300 hover:text-amber-300 border border-slate-800 hover:border-amber-500/40 rounded-xl text-xs font-bold transition-all shadow-2xs group cursor-pointer text-left"
                            title="Click to view full Order Summary with product photos and prices"
                          >
                            {/* Product photo avatar bubbles stack */}
                            <div className="flex -space-x-2 shrink-0">
                              {order.items?.slice(0, 3).map((it: any, idx: number) => {
                                const photo = it.product?.imageUrl || '/images/products/french-fries.jpg'
                                return (
                                  <img
                                    key={idx}
                                    src={photo}
                                    alt=""
                                    className="w-5 h-5 rounded-full object-cover border-2 border-[#111625] shadow-2xs bg-white"
                                    onError={(e: any) => { e.target.src = '/images/products/french-fries.jpg' }}
                                  />
                                )
                              })}
                            </div>
                            <span>{order.items?.length || 0} {order.items?.length === 1 ? 'item' : 'items'}</span>
                            <span className="text-[10px] text-amber-400 font-extrabold uppercase tracking-wide group-hover:underline flex items-center gap-0.5">
                              Summary <ChevronRight className="w-3 h-3 transition-transform group-hover:translate-x-0.5" />
                            </span>
                          </button>

                          {/* Quick first item preview line */}
                          {order.items?.[0] && (
                            <span className="text-[11px] text-slate-400 truncate max-w-[190px] font-medium">
                              {order.items[0].quantity}× {order.items[0].productName}
                              {order.items.length > 1 ? ` +${order.items.length - 1} more` : ''}
                            </span>
                          )}

                          <span className="inline-flex items-center gap-1 text-[9px] font-bold text-sky-300 bg-sky-500/10 px-2 py-0.5 rounded-full border border-sky-500/30">
                            <Snowflake className="w-3 h-3 text-sky-400" /> Keep frozen
                          </span>
                        </div>
                      </td>

                      {/* Amount + COD vs Paid Online */}
                      <td className="px-5 py-4">
                        <div className="flex flex-col">
                          <span className="font-black text-sm text-white">₹{order.totalAmount}</span>
                          <span className={`text-[10px] font-bold mt-0.5 ${
                            isCOD ? 'text-amber-400' : 'text-emerald-400'
                          }`}>
                            {isCOD ? 'Collect cash' : 'Paid online'}
                          </span>
                        </div>
                      </td>

                      {/* Status */}
                      <td className="px-5 py-4">
                        <span className={`text-[10px] font-extrabold px-2.5 py-1 rounded-full uppercase tracking-wider ${
                          order.status === 'CONFIRMED' ? 'bg-blue-500/10 text-blue-400 border border-blue-500/30' :
                          order.status === 'PACKING' ? 'bg-amber-500/10 text-amber-400 border border-amber-500/30' :
                          order.status === 'PACKED' ? 'bg-purple-500/10 text-purple-400 border border-purple-500/30' :
                          order.status === 'ASSIGNED' ? 'bg-indigo-500/10 text-indigo-400 border border-indigo-500/30' :
                          order.status === 'OUT_FOR_DELIVERY' ? 'bg-orange-500/20 text-orange-300 border border-orange-500/40 animate-pulse' :
                          order.status === 'DELIVERED' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30' :
                          'bg-slate-800 text-slate-300 border border-slate-700'
                        }`}>
                          {order.status}
                        </span>
                      </td>

                      {/* Actions Column: Invoice Bill + WhatsApp Chat with Templates + Call + Single Workflow Button */}
                      <td className="px-5 py-4 text-right">
                        <div className="inline-flex items-center gap-1.5 justify-end">
                          
                          {/* Invoice Bill print */}
                          <a
                            href={`/admin/orders/${order.id}/invoice`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-2 bg-[#0B0F19] hover:bg-amber-500/10 text-slate-400 hover:text-amber-300 border border-slate-800 rounded-xl transition-all shadow-2xs"
                            title="Print Invoice Bill"
                          >
                            <Printer className="w-4 h-4" />
                          </a>

                          {/* 💬 WhatsApp Chat Option with Predefined Templates (in front of Call icon) */}
                          {cleanPhone && (
                            <button
                              onClick={() => handleOpenWhatsApp(order)}
                              className="p-2 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-xl transition-all shadow-2xs active:scale-95 flex items-center justify-center cursor-pointer"
                              title={`Chat on WhatsApp with templates (+91 ${cleanPhone})`}
                            >
                              <MessageCircle className="w-4 h-4 fill-emerald-400/20" />
                            </button>
                          )}

                          {/* 💬 Customer Support Chat Link */}
                          <Link
                            href={`/admin/messages?search=${encodeURIComponent(customerPhone || order.id)}`}
                            className="p-2 bg-orange-500/10 hover:bg-orange-500/20 text-orange-400 border border-orange-500/30 rounded-xl transition-all shadow-2xs"
                            title="Open Real-time Chat with Customer"
                          >
                            <MessageCircle className="w-4 h-4" />
                          </Link>

                          {/* 📞 Phone Call */}
                          {cleanPhone && (
                            <a
                              href={`tel:+91${cleanPhone}`}
                              className="p-2 bg-[#0B0F19] hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 rounded-xl transition-all shadow-2xs"
                              title={`Call Customer +91 ${cleanPhone}`}
                            >
                              <Phone className="w-4 h-4" />
                            </a>
                          )}

                          {/* 🗑️ Permanent Delete Order */}
                          <button
                            onClick={() => setOrderToDelete(order)}
                            className="p-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 rounded-xl transition-all shadow-2xs active:scale-95 flex items-center justify-center cursor-pointer"
                            title="Permanently Delete Order"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>

                          {/* Single Primary Workflow Button */}
                          {order.status === 'PENDING' && (
                            <button
                              onClick={() => updateStatus(order.id, 'CONFIRMED')}
                              disabled={updatingStatusId === order.id}
                              className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white font-extrabold rounded-xl text-xs shadow-xs transition-all active:scale-95 flex items-center gap-1.5"
                            >
                              {updatingStatusId === order.id && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                              <span>Accept Order</span>
                            </button>
                          )}

                          {order.status === 'CONFIRMED' && (
                            <button
                              onClick={() => updateStatus(order.id, 'PACKING')}
                              disabled={updatingStatusId === order.id}
                              className="px-3.5 py-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 disabled:opacity-60 text-slate-950 font-extrabold rounded-xl text-xs shadow-xs transition-all active:scale-95 flex items-center gap-1.5"
                            >
                              {updatingStatusId === order.id && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-950" />}
                              <span>Start packing</span>
                            </button>
                          )}

                          {order.status === 'PACKING' && (
                            <button
                              onClick={() => updateStatus(order.id, 'PACKED')}
                              disabled={updatingStatusId === order.id}
                              className="px-3.5 py-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 disabled:opacity-60 text-slate-950 font-extrabold rounded-xl text-xs shadow-xs transition-all active:scale-95 flex items-center gap-1.5"
                            >
                              {updatingStatusId === order.id && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-950" />}
                              <span>Mark packed</span>
                            </button>
                          )}

                          {(order.status === 'PACKED' || order.status === 'ASSIGNED') && (
                            <button
                              onClick={() => updateStatus(order.id, 'OUT_FOR_DELIVERY')}
                              disabled={updatingStatusId === order.id}
                              className="px-3.5 py-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 disabled:opacity-60 text-slate-950 font-extrabold rounded-xl text-xs shadow-xs transition-all active:scale-95 flex items-center gap-1.5"
                            >
                              {updatingStatusId === order.id && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-950" />}
                              <span>Dispatch</span>
                            </button>
                          )}

                          {order.status === 'OUT_FOR_DELIVERY' && (
                            <div className="flex items-center gap-1.5">
                              <button
                                onClick={() => updateStatus(order.id, 'DELIVERED')}
                                disabled={updatingStatusId === order.id}
                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white font-extrabold rounded-xl text-xs shadow-xs transition-all active:scale-95 flex items-center gap-1"
                              >
                                {updatingStatusId === order.id ? (
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Check className="w-3.5 h-3.5" />
                                )}
                                <span>Delivered</span>
                              </button>
                              <button
                                onClick={() => {
                                  const reason = prompt('Reason for return (e.g. Customer unreachable / Refused delivery / Defrosted in transit):')
                                  if (reason) {
                                    updateStatus(order.id, 'RETURNED', reason)
                                  }
                                }}
                                disabled={updatingStatusId === order.id}
                                className="px-2.5 py-1.5 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-60 text-rose-400 border border-rose-500/30 font-bold rounded-xl text-xs transition-all active:scale-95"
                                title="Mark unsuccessful delivery & restock cold items"
                              >
                                Return
                              </button>
                            </div>
                          )}

                          {order.status === 'DELIVERED' && (
                            <div className="flex items-center gap-1.5">
                              <span className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-500/10 text-emerald-400 rounded-xl text-xs font-bold border border-emerald-500/30">
                                <Check className="w-3.5 h-3.5" /> Delivered
                              </span>
                              <button
                                onClick={() => {
                                  const reason = prompt('Enter return reason (Items will be restocked to Cold Room):')
                                  if (reason) {
                                    updateStatus(order.id, 'RETURNED', reason)
                                  }
                                }}
                                className="px-2 py-1 text-[11px] text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-all"
                                title="Customer returned after delivery"
                              >
                                Return
                              </button>
                            </div>
                          )}

                          {order.status === 'RETURNED' && (
                            <span className="inline-flex items-center gap-1 px-3 py-1.5 bg-rose-500/10 text-rose-400 rounded-xl text-xs font-bold border border-rose-500/30">
                              <XCircle className="w-3.5 h-3.5" /> Returned to Cold Room
                            </span>
                          )}

                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 5. RICH ORDER SUMMARY MODAL (Product Photos, Prices, Cold Specs & Print Bill) */}
      {selectedSummaryOrder && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-in fade-in duration-150">
          <div className="bg-[#111625] rounded-3xl max-w-3xl w-full p-6 shadow-2xl flex flex-col gap-5 max-h-[90vh] overflow-hidden border border-slate-800">
            
            {/* Modal Top Header */}
            <div className="flex items-start justify-between pb-3.5 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-2xl bg-amber-500 text-slate-950 flex items-center justify-center font-black text-lg shadow-sm">
                  📦
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-extrabold text-lg text-white">
                      Order #{selectedSummaryOrder.orderNumber}
                    </h3>
                    <span className={`text-[10px] font-black px-2.5 py-0.5 rounded-full uppercase tracking-wider ${
                      selectedSummaryOrder.status === 'CONFIRMED' ? 'bg-blue-500/10 text-blue-400 border border-blue-500/30' :
                      selectedSummaryOrder.status === 'PACKING' ? 'bg-amber-500/10 text-amber-400 border border-amber-500/30' :
                      selectedSummaryOrder.status === 'PACKED' ? 'bg-purple-500/10 text-purple-400 border border-purple-500/30' :
                      selectedSummaryOrder.status === 'OUT_FOR_DELIVERY' ? 'bg-orange-500/20 text-orange-300 border border-orange-500/40 animate-pulse' :
                      selectedSummaryOrder.status === 'DELIVERED' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30' :
                      'bg-slate-800 text-slate-300 border border-slate-700'
                    }`}>
                      {selectedSummaryOrder.status}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-medium mt-0.5">
                    Placed on {new Date(selectedSummaryOrder.createdAt).toLocaleDateString('en-IN', {
                      weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'
                    })} at {new Date(selectedSummaryOrder.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
              </div>

              <button 
                onClick={() => setSelectedSummaryOrder(null)}
                className="w-8 h-8 rounded-full bg-[#0B0F19] hover:bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center font-bold text-sm border border-slate-800 transition-all"
              >
                ✕
              </button>
            </div>

            {/* Customer & Delivery Context Bar */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-[#0B0F19] p-3.5 rounded-2xl border border-slate-800 text-xs">
              {/* Customer */}
              <div className="flex flex-col gap-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Customer Details</span>
                <span className="font-extrabold text-sm text-white">
                  {selectedSummaryOrder.businessName ? `${selectedSummaryOrder.businessName} (${selectedSummaryOrder.guestName || selectedSummaryOrder.user?.name || 'Customer'})` : (selectedSummaryOrder.guestName || selectedSummaryOrder.user?.name || 'Customer')}
                </span>
                <span className="text-slate-300 font-medium flex items-center gap-1">
                  <Phone className="w-3 h-3 text-slate-500" />
                  +91 {selectedSummaryOrder.guestPhone || selectedSummaryOrder.user?.phone || 'N/A'}
                </span>
                <span className="text-slate-400 font-medium flex items-start gap-1 mt-0.5">
                  <MapPin className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                  <span className="line-clamp-2">{selectedSummaryOrder.deliveryAddress}</span>
                </span>
              </div>

              {/* Delivery Partner */}
              <div className="flex flex-col gap-1 md:border-l md:border-slate-800 md:pl-4">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Dispatch & Driver</span>
                {selectedSummaryOrder.driver ? (
                  <div className="flex flex-col gap-0.5 mt-0.5">
                    <span className="font-bold text-sm text-white flex items-center gap-1.5">
                      <Truck className="w-4 h-4 text-indigo-400" />
                      {selectedSummaryOrder.driver.name}
                    </span>
                    <span className="text-slate-400 text-[11px] font-mono">Vehicle: {selectedSummaryOrder.driver.vehicleNumber}</span>
                    <span className="text-slate-400 text-[11px]">Phone: +91 {selectedSummaryOrder.driver.phone}</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-amber-300 bg-amber-500/10 border border-amber-500/30 px-2.5 py-1.5 rounded-xl font-bold mt-1 w-fit">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                    <span>No delivery driver assigned yet</span>
                  </div>
                )}
                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-sky-300 bg-sky-500/10 px-2 py-0.5 rounded-md w-fit mt-1 border border-sky-500/30">
                  <Snowflake className="w-3 h-3 text-sky-400" /> Cold-Chain Express (-18°C)
                </span>
              </div>
            </div>

            {/* Product Items Breakdown with Photos and Prices */}
            <div className="flex flex-col gap-2 overflow-y-auto max-h-[38vh] pr-1">
              <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
                Order Items ({selectedSummaryOrder.items?.length || 0})
              </span>

              <div className="flex flex-col gap-2.5">
                {selectedSummaryOrder.items?.map((item: any, idx: number) => {
                  const productPhoto = item.product?.imageUrl || '/images/products/french-fries.jpg'
                  const itemWeight = item.variant?.weightGrams ? `${item.variant.weightGrams}g` : `${item.weightGrams || ''}g`
                  const itemLineTotal = item.lineTotal || (item.unitPrice * item.quantity)

                  return (
                    <div 
                      key={idx}
                      className="bg-[#0B0F19] border border-slate-800 rounded-2xl p-3 shadow-2xs flex items-center justify-between gap-3 hover:border-amber-500/40 transition-colors"
                    >
                      {/* Product Image & Details */}
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div className="w-14 h-14 rounded-xl border border-slate-800 bg-[#111625] overflow-hidden shrink-0 flex items-center justify-center p-1">
                          <img
                            src={productPhoto}
                            alt={item.productName}
                            className="w-full h-full object-contain"
                            onError={(e: any) => { e.target.src = '/images/products/french-fries.jpg' }}
                          />
                        </div>

                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-extrabold text-sm text-white truncate">{item.productName}</span>
                            <span className="text-[10px] font-bold text-emerald-300 bg-emerald-500/10 px-1.5 py-0.2 rounded border border-emerald-500/30">
                              🟢 100% Veg
                            </span>
                          </div>

                          <div className="flex items-center gap-2 text-xs text-slate-400 mt-1 flex-wrap font-medium">
                            <span className="bg-slate-800 text-slate-300 font-bold px-2 py-0.5 rounded-md text-[10px] border border-slate-700">
                              {item.packagingType}
                            </span>
                            {itemWeight && <span>Weight: {itemWeight}</span>}
                            <span>•</span>
                            <span className="text-slate-300 font-semibold">₹{item.unitPrice} each</span>
                          </div>
                        </div>
                      </div>

                      {/* Quantity & Line Total */}
                      <div className="flex flex-col items-end shrink-0">
                        <span className="text-xs font-bold text-slate-400">Qty: {item.quantity}</span>
                        <span className="text-base font-black text-white mt-0.5">₹{itemLineTotal}</span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Financial Summary & Actions Bottom Bar */}
            <div className="pt-3 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              {/* Payment Status & Total */}
              <div className="flex items-center gap-4">
                <div>
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Total Amount</span>
                  <span className="text-2xl font-black text-white leading-none mt-0.5 block">
                    ₹{selectedSummaryOrder.totalAmount}
                  </span>
                </div>
                <div className="h-8 w-px bg-slate-800" />
                <div>
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Payment</span>
                  <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-300 mt-0.5">
                    {selectedSummaryOrder.paymentMethod === 'CASH_ON_DELIVERY' ? '💵 Cash on Delivery' : selectedSummaryOrder.paymentMethod === 'CREDIT_ACCOUNT' ? '💼 B2B Credit' : '💳 Paid Online via Razorpay'}
                  </span>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2 flex-wrap">
                {/* Print Bill Button */}
                <a
                  href={`/admin/orders/${selectedSummaryOrder.id}/invoice`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 bg-[#0B0F19] hover:bg-amber-500/10 text-slate-300 hover:text-amber-300 border border-slate-800 hover:border-amber-500/40 rounded-xl text-xs font-bold transition-all shadow-2xs active:scale-95"
                  title="Print Official Tax Invoice"
                >
                  <Printer className="w-4 h-4 text-amber-400" />
                  <span>Print Tax Invoice</span>
                </a>

                {/* WhatsApp button inside summary */}
                <button
                  onClick={() => {
                    const orderToChat = selectedSummaryOrder
                    setSelectedSummaryOrder(null)
                    handleOpenWhatsApp(orderToChat)
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold transition-all shadow-2xs active:scale-95 cursor-pointer"
                >
                  <MessageCircle className="w-4 h-4 fill-white/20" />
                  <span>Chat on WhatsApp</span>
                </button>

                {/* Permanently Delete Order Button in Summary */}
                <button
                  onClick={() => setOrderToDelete(selectedSummaryOrder)}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 rounded-xl text-xs font-bold transition-all shadow-2xs active:scale-95 cursor-pointer"
                  title="Permanently Delete Order"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Delete Order</span>
                </button>

                {/* Close */}
                <button
                  onClick={() => setSelectedSummaryOrder(null)}
                  className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-bold transition-all cursor-pointer"
                >
                  Close
                </button>
              </div>

            </div>

          </div>
        </div>
      )}

      {/* 6. IN-APP & WHATSAPP CUSTOMER MESSAGING MODAL */}
      {whatsAppModalOrder && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-in fade-in duration-150">
          <div className="bg-[#111625] rounded-3xl max-w-xl w-full p-6 shadow-2xl flex flex-col gap-4 border border-slate-800 max-h-[90vh] overflow-y-auto">
            
            {/* Header */}
            <div className="flex items-start justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-orange-500/20 border border-orange-500/30 text-orange-400 flex items-center justify-center shadow-md">
                  <MessageSquare className="w-6 h-6 fill-orange-400/20" />
                </div>
                <div>
                  <h3 className="font-extrabold text-base text-white flex items-center gap-2">
                    <span>Message Customer</span>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                      In-App & WhatsApp
                    </span>
                  </h3>
                  <p className="text-xs text-slate-400 font-medium mt-0.5">
                    Order #{whatsAppModalOrder.orderNumber} • {whatsAppModalOrder.guestName || whatsAppModalOrder.user?.name || 'Customer'} (+91 {whatsAppModalOrder.guestPhone || whatsAppModalOrder.user?.phone})
                  </p>
                </div>
              </div>

              <button 
                onClick={() => setWhatsAppModalOrder(null)}
                className="w-8 h-8 rounded-full bg-[#0B0F19] hover:bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center font-bold text-sm border border-slate-800 transition-all cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Predefined Templates Choice */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
                  Select Message Template
                </span>
                <button
                  type="button"
                  onClick={() => setIsCreatingTemplate(!isCreatingTemplate)}
                  className="text-xs font-bold text-orange-400 hover:text-orange-300 flex items-center gap-1 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{isCreatingTemplate ? 'Cancel New' : '+ New Template'}</span>
                </button>
              </div>

              {/* Add Custom Template Form */}
              {isCreatingTemplate && (
                <div className="p-3 bg-[#0B0F19] rounded-2xl border border-orange-500/30 flex flex-col gap-2.5 animate-in fade-in">
                  <span className="text-[11px] font-bold text-orange-300">Save current message text as a template:</span>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      placeholder="Template Title (e.g. Cold Chain Alert)"
                      value={newTemplateTitle}
                      onChange={(e) => setNewTemplateTitle(e.target.value)}
                      className="bg-slate-900 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-orange-500"
                    />
                    <input
                      type="text"
                      placeholder="Badge Tag (e.g. Alert)"
                      value={newTemplateBadge}
                      onChange={(e) => setNewTemplateBadge(e.target.value)}
                      className="bg-slate-900 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setIsCreatingTemplate(false)}
                      className="px-3 py-1 text-xs text-slate-400 hover:text-white"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveCustomTemplate}
                      className="px-3 py-1 bg-orange-600 hover:bg-orange-500 text-white font-bold rounded-lg text-xs"
                    >
                      Save Template
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto pr-1">
                {/* Built-in templates */}
                {getWhatsAppTemplates(whatsAppModalOrder).map((tpl) => {
                  const isSelected = selectedTemplateKey === tpl.key

                  return (
                    <button
                      key={tpl.key}
                      type="button"
                      onClick={() => handleSelectTemplate(tpl)}
                      className={`p-3 rounded-2xl border text-left transition-all flex flex-col gap-1 cursor-pointer ${
                        isSelected 
                          ? 'border-emerald-500 bg-emerald-500/10 ring-2 ring-emerald-500/20 shadow-xs' 
                          : 'border-slate-800 bg-[#0B0F19] hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-xs text-white">{tpl.title}</span>
                        {isSelected && <Check className="w-3.5 h-3.5 text-emerald-400" />}
                      </div>
                      <span className="text-[10px] text-slate-400 font-medium">{tpl.badge}</span>
                    </button>
                  )
                })}

                {/* Custom Admin Templates */}
                {customTemplates.map((tpl) => {
                  const isSelected = selectedTemplateKey === tpl.key

                  return (
                    <div
                      key={tpl.key}
                      onClick={() => handleSelectTemplate(tpl)}
                      className={`p-3 rounded-2xl border text-left transition-all flex flex-col gap-1 cursor-pointer relative group ${
                        isSelected 
                          ? 'border-orange-500 bg-orange-500/10 ring-2 ring-orange-500/20 shadow-xs' 
                          : 'border-slate-800 bg-[#0B0F19] hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-xs text-white">{tpl.title}</span>
                        <div className="flex items-center gap-1.5">
                          {isSelected && <Check className="w-3.5 h-3.5 text-orange-400" />}
                          <button
                            type="button"
                            onClick={(e) => handleDeleteCustomTemplate(tpl.key, e)}
                            className="opacity-0 group-hover:opacity-100 p-0.5 text-rose-400 hover:text-rose-300 transition-opacity"
                            title="Delete template"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                      <span className="text-[10px] text-orange-400/80 font-medium">{tpl.badge}</span>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Live Editable Text Area */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-300">Message Content (Editable):</span>
                <span className="text-[10px] text-slate-500">{whatsAppMessage.length} characters</span>
              </div>
              <textarea
                rows={5}
                value={whatsAppMessage}
                onChange={(e) => setWhatsAppMessage(e.target.value)}
                className="w-full bg-[#0B0F19] border border-slate-800 rounded-2xl p-3 text-xs text-slate-200 font-medium focus:outline-none focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 resize-none leading-relaxed"
                placeholder="Type your message..."
              />
            </div>

            {/* Bottom Modal Actions */}
            <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-slate-800/80">
              <Link
                href={`/admin/messages?search=${encodeURIComponent((whatsAppModalOrder.guestPhone || whatsAppModalOrder.user?.phone || '').slice(-10))}`}
                className="text-xs text-slate-400 hover:text-orange-400 flex items-center gap-1 font-semibold transition-colors"
                target="_blank"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Open Full Chat Thread</span>
              </Link>

              <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                <button
                  type="button"
                  onClick={() => setWhatsAppModalOrder(null)}
                  className="px-3.5 py-2 text-xs font-bold text-slate-400 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl transition-all"
                >
                  Cancel
                </button>

                {/* Secondary Option: WhatsApp */}
                <button
                  type="button"
                  onClick={handleSendWhatsApp}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#0B0F19] hover:bg-slate-800 border border-emerald-500/40 text-emerald-400 rounded-xl text-xs font-bold transition-all active:scale-95 cursor-pointer"
                  title="Forward to customer via WhatsApp"
                >
                  <MessageCircle className="w-3.5 h-3.5" />
                  <span>WhatsApp</span>
                </button>

                {/* Primary Option: In-App Chat Message */}
                <button
                  type="button"
                  onClick={handleSendInAppChat}
                  disabled={isSendingInApp || !whatsAppMessage.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 disabled:opacity-60 text-white rounded-xl text-xs font-black shadow-md shadow-orange-500/20 transition-all active:scale-95 cursor-pointer"
                >
                  {isSendingInApp ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>Send In-App Chat</span>
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* ⚠️ Permanent Delete Order Confirmation Dialog */}
      {orderToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4 animate-fadeIn">
          <div className="bg-[#111827] border border-rose-500/30 rounded-2xl w-full max-w-lg p-6 shadow-2xl flex flex-col gap-5 text-white animate-scaleUp">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center shrink-0">
                <Trash2 className="w-6 h-6 text-rose-400" />
              </div>
              <div className="flex flex-col gap-1">
                <h3 className="text-lg font-black text-white">Permanently Delete Order?</h3>
                <p className="text-xs text-rose-300/90 font-medium leading-relaxed">
                  This action is irreversible. All order records, item lines, and dispatch history will be permanently erased.
                </p>
              </div>
            </div>

            {/* Order details snapshot */}
            <div className="bg-[#0B0F19] border border-slate-800 rounded-xl p-4 flex flex-col gap-2.5 text-xs font-medium">
              <div className="flex items-center justify-between pb-2 border-b border-slate-800/80">
                <span className="text-slate-400">Order ID:</span>
                <span className="font-mono font-bold text-amber-400">#{orderToDelete.orderNumber || orderToDelete.id.slice(-6)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Customer:</span>
                <span className="font-semibold text-slate-200">{orderToDelete.customerName || orderToDelete.guestName || orderToDelete.user?.name || 'Customer'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Phone:</span>
                <span className="font-mono text-slate-300">{orderToDelete.customerPhone || orderToDelete.guestPhone || orderToDelete.user?.phone || 'N/A'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Total Amount:</span>
                <span className="font-bold text-white">₹{orderToDelete.totalAmount}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Current Status:</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-300">{orderToDelete.status}</span>
              </div>
            </div>

            <div className="p-3 bg-rose-950/40 border border-rose-500/20 rounded-xl text-xs text-rose-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
              <span>An immutable security audit log will be generated recording your admin account details, IP, and timestamp.</span>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setOrderToDelete(null)}
                disabled={isDeletingOrder}
                className="px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-all disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handlePermanentlyDeleteOrder}
                disabled={isDeletingOrder}
                className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-rose-600 to-rose-700 hover:from-rose-500 hover:to-rose-600 text-white text-xs font-bold transition-all flex items-center gap-2 shadow-lg shadow-rose-600/30 disabled:opacity-50 active:scale-95 cursor-pointer"
              >
                {isDeletingOrder ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Deleting Order...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    <span>Yes, Permanently Delete</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
