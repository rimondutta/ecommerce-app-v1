"use client"

import { useEffect, useState, useMemo } from "react"
import Link from "next/link"
import {
  Search,
  Filter,
  Eye,
  Trash2,
  Download,
  Truck,
  ExternalLink,
  CheckCircle2,
} from "lucide-react"
import SteadfastCourierModal, {
  type AdminOrderListItem,
} from "@/components/admin/SteadfastCourierModal"

type StatusTab = "all" | "pending" | "processing" | "shipped" | "delivered"

function isOrderCourierEligible(order: AdminOrderListItem): boolean {
  if (order.courier?.bookingStatus === "booked" && order.courier?.consignmentId) {
    return false
  }
  if (order.fulfillmentStatus === "delivered" || order.fulfillmentStatus === "cancelled") {
    return false
  }
  return true
}

function getOrderCodAmount(order: AdminOrderListItem): number {
  if (order.paymentStatus === "paid") return 0
  return Math.max(0, Math.round(Number(order.totalAmount || 0)))
}

export default function AdminOrdersPage() {
  const [orders, setOrders] = useState<AdminOrderListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [activeTab, setActiveTab] = useState<StatusTab>("all")
  const [searchQuery, setSearchQuery] = useState("")
  const [courierFilter, setCourierFilter] = useState<"all" | "unbooked" | "booked">("all")
  const [showFilterMenu, setShowFilterMenu] = useState(false)

  // Bulk selection & Steadfast modal state
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [modalOrderIds, setModalOrderIds] = useState<string[]>([])
  const [isCourierModalOpen, setIsCourierModalOpen] = useState(false)
  const [notice, setNotice] = useState("")

  const fetchOrders = () => {
    fetch("/api/admin/orders?limit=100")
      .then((res) => res.json())
      .then((data) => {
        if (data.orders) setOrders(data.orders)
        setLoading(false)
      })
      .catch((err) => {
        console.error(err)
        setLoading(false)
      })
  }

  useEffect(() => {
    fetchOrders()
  }, [])

  const filteredOrders = useMemo(() => {
    return orders.filter((order) => {
      if (activeTab === "pending" && order.fulfillmentStatus !== "unfulfilled") return false
      if (activeTab === "processing" && order.fulfillmentStatus !== "processing") return false
      if (activeTab === "shipped" && order.fulfillmentStatus !== "shipped") return false
      if (activeTab === "delivered" && order.fulfillmentStatus !== "delivered") return false

      const isBooked = order.courier?.bookingStatus === "booked" && Boolean(order.courier?.consignmentId)
      if (courierFilter === "booked" && !isBooked) return false
      if (courierFilter === "unbooked" && isBooked) return false

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase()
        const idMatch = order._id.toLowerCase().includes(q)
        const invMatch = (order.invoiceNumber || "").toLowerCase().includes(q)
        const nameMatch = (order.customerName || "").toLowerCase().includes(q)
        const emailMatch = (order.customerEmail || "").toLowerCase().includes(q)
        const phoneMatch = (order.shippingAddress?.phone || "").toLowerCase().includes(q)
        const consMatch = (order.courier?.consignmentId || "").toLowerCase().includes(q)
        if (!idMatch && !invMatch && !nameMatch && !emailMatch && !phoneMatch && !consMatch) {
          return false
        }
      }

      return true
    })
  }, [orders, activeTab, courierFilter, searchQuery])

  const selectedOrders = useMemo(() => {
    const idSet = new Set(selectedIds)
    return orders.filter((o) => idSet.has(o._id))
  }, [orders, selectedIds])

  const eligibleSelectedOrders = useMemo(
    () => selectedOrders.filter(isOrderCourierEligible),
    [selectedOrders]
  )

  const selectedTotalCod = useMemo(
    () => selectedOrders.reduce((sum, o) => sum + getOrderCodAmount(o), 0),
    [selectedOrders]
  )

  const visibleIds = useMemo(() => filteredOrders.map((o) => o._id), [filteredOrders])
  const allVisibleSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id))

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds((prev) => prev.filter((id) => !visibleIds.includes(id)))
    } else {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...visibleIds])))
    }
  }

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    )
  }

  const openBulkCourierModal = () => {
    if (eligibleSelectedOrders.length > 0) {
      setModalOrderIds(eligibleSelectedOrders.map((o) => o._id))
      setIsCourierModalOpen(true)
      return
    }
    if (selectedOrders.length > 0) {
      setNotice("All selected orders are already booked or delivered/cancelled.")
      setTimeout(() => setNotice(""), 4000)
      return
    }
    const eligibleVisible = filteredOrders.filter(isOrderCourierEligible)
    if (eligibleVisible.length === 0) {
      setNotice("No eligible orders found in the current view to send to Steadfast.")
      setTimeout(() => setNotice(""), 4000)
      return
    }
    setSelectedIds(eligibleVisible.map((o) => o._id))
    setModalOrderIds(eligibleVisible.map((o) => o._id))
    setIsCourierModalOpen(true)
  }

  const openSingleCourierModal = (orderId: string) => {
    setModalOrderIds([orderId])
    setIsCourierModalOpen(true)
  }

  const modalOrders = useMemo(() => {
    const idSet = new Set(modalOrderIds)
    return orders.filter((o) => idSet.has(o._id))
  }, [orders, modalOrderIds])

  const handleExportOrders = () => {
    const headers = [
      "Order ID",
      "Invoice",
      "Customer",
      "Phone",
      "COD Amount",
      "Fulfillment",
      "Payment",
      "Courier",
      "Consignment ID",
      "Courier Status",
    ]
    const rows = filteredOrders.map((o) => [
      o._id,
      o.invoiceNumber || `#ORD-${o._id.slice(-8).toUpperCase()}`,
      o.customerName || "",
      o.shippingAddress?.phone || "",
      String(getOrderCodAmount(o)),
      o.fulfillmentStatus || "unfulfilled",
      o.paymentStatus || "pending",
      o.courier?.name || "",
      o.courier?.consignmentId || "",
      o.courierStatus || "",
    ])
    const csv = [headers.join(","), ...rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(","))].join("\n")
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = `orders-${new Date().toISOString().slice(0, 10)}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  const deleteOrder = async (id: string) => {
    if (!window.confirm("Are you sure you want to delete this order?")) return
    try {
      const res = await fetch(`/api/admin/orders/${id}`, { method: "DELETE" })
      if (res.ok) {
        setSelectedIds((prev) => prev.filter((x) => x !== id))
        fetchOrders()
      } else {
        alert("Failed to delete order")
      }
    } catch (err) {
      console.error(err)
      alert("Error deleting order")
    }
  }

  return (
    <div className="max-w-6xl mx-auto w-full min-w-0 space-y-4 sm:space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <h1 className="text-xl sm:text-2xl font-semibold text-gray-900">Orders Management</h1>
        <div className="flex flex-wrap gap-2 sm:gap-3">
          <button
            onClick={handleExportOrders}
            className="inline-flex items-center gap-2 bg-white border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 rounded-md hover:bg-gray-50 shadow-sm transition-colors"
          >
            <Download size={15} />
            Export
          </button>
          <button
            onClick={openBulkCourierModal}
            className="inline-flex items-center gap-2 bg-emerald-600 text-white px-3.5 py-1.5 text-sm font-medium rounded-md hover:bg-emerald-700 shadow-sm transition-colors"
          >
            <Truck size={15} />
            Courier
          </button>
        </div>
      </div>

      {notice && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm px-4 py-2.5 rounded-lg">
          {notice}
        </div>
      )}

      {/* Bulk Selection Summary Bar */}
      {selectedOrders.length > 0 && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <span className="font-semibold text-gray-900">
              Selected: {selectedOrders.length} Order{selectedOrders.length === 1 ? "" : "s"}
            </span>
            <span className="text-gray-300">|</span>
            <span className="font-semibold text-emerald-800">
              Total COD: ৳{selectedTotalCod.toLocaleString()}
            </span>
            {eligibleSelectedOrders.length < selectedOrders.length && (
              <span className="text-xs text-amber-700">
                ({eligibleSelectedOrders.length} eligible for Steadfast)
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelectedIds([])}
              className="px-3 py-1.5 text-xs font-medium text-gray-600 hover:text-gray-900 bg-white border border-gray-200 rounded-md"
            >
              Clear
            </button>
            {eligibleSelectedOrders.length > 0 && (
              <button
                onClick={openBulkCourierModal}
                className="inline-flex items-center gap-2 px-4 py-1.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md shadow-sm transition-colors"
              >
                <Truck size={15} />
                Send {eligibleSelectedOrders.length} Order{eligibleSelectedOrders.length === 1 ? "" : "s"} to Steadfast
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Content Card */}
      <div className="bg-white rounded-lg shadow-sm border border-gray-200 overflow-hidden flex flex-col">
        {/* Tabs */}
        <div className="flex items-center px-4 pt-2 border-b border-gray-200 gap-4 overflow-x-auto">
          {(
            [
              { key: "all", label: "All" },
              { key: "pending", label: "Pending" },
              { key: "processing", label: "Processing" },
              { key: "shipped", label: "Shipped" },
              { key: "delivered", label: "Delivered" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`text-sm font-medium border-b-2 pb-3 px-1 whitespace-nowrap transition-colors ${
                activeTab === tab.key
                  ? "text-gray-900 border-gray-900"
                  : "text-gray-500 hover:text-gray-700 border-transparent"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Search & Filter Bar */}
        <div className="p-3 sm:p-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 sm:gap-3 border-b border-gray-200 bg-white">
          <div className="relative flex-1 w-full max-w-2xl">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search orders, phone, consignment..."
              className="w-full !bg-white border border-gray-300 rounded-md py-1.5 pl-9 pr-3 text-sm focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 transition-shadow placeholder:text-gray-400 !text-black"
            />
          </div>
          <div className="relative self-end sm:self-auto">
            <button
              onClick={() => setShowFilterMenu((v) => !v)}
              className={`flex items-center gap-2 border rounded-md px-3 py-1.5 text-sm shadow-sm transition-colors ${
                courierFilter !== "all"
                  ? "bg-emerald-50 border-emerald-300 text-emerald-800"
                  : "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
              }`}
            >
              <Filter size={15} />
              <span>
                {courierFilter === "all"
                  ? "Filter"
                  : courierFilter === "unbooked"
                  ? "Unbooked Only"
                  : "Booked Only"}
              </span>
            </button>
            {showFilterMenu && (
              <div className="absolute right-0 mt-1 w-44 bg-white border border-gray-200 rounded-md shadow-lg z-20 py-1 text-sm">
                {(
                  [
                    { key: "all", label: "All Courier States" },
                    { key: "unbooked", label: "Not Yet Booked" },
                    { key: "booked", label: "Booked with Courier" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    onClick={() => {
                      setCourierFilter(opt.key)
                      setShowFilterMenu(false)
                    }}
                    className={`w-full text-left px-3 py-1.5 hover:bg-gray-50 ${
                      courierFilter === opt.key ? "font-semibold text-emerald-700" : "text-gray-700"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Mobile Card View (< md) */}
        <div className="md:hidden divide-y divide-gray-100">
          {!loading && filteredOrders.length > 0 && (
            <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-xs text-gray-600">
              <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  className="w-4 h-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-600"
                />
                Select All ({filteredOrders.length})
              </label>
              <span>{selectedIds.length} selected</span>
            </div>
          )}
          {loading ? (
            <div className="px-4 py-12 text-center text-gray-500">
              <div className="flex flex-col items-center gap-3">
                <div className="w-8 h-8 border-2 border-gray-300 border-t-gray-900 rounded-full animate-spin" />
                <p className="text-sm">Loading orders...</p>
              </div>
            </div>
          ) : filteredOrders.length === 0 ? (
            <div className="px-4 py-12 text-center text-gray-400 text-sm">No orders found</div>
          ) : (
            filteredOrders.map((order) => {
              const isBooked =
                order.courier?.bookingStatus === "booked" &&
                Boolean(order.courier?.consignmentId)
              const eligible = isOrderCourierEligible(order)
              const codAmount = getOrderCodAmount(order)

              return (
                <div
                  key={order._id}
                  className={`p-4 space-y-3 ${
                    selectedIds.includes(order._id) ? "bg-emerald-50/40" : "bg-white"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(order._id)}
                        onChange={() => toggleSelectOne(order._id)}
                        aria-label={`Select order ${order.invoiceNumber || order._id}`}
                        className="mt-1 w-4 h-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-600 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="font-semibold text-sm text-gray-900 truncate">
                          {order.invoiceNumber || `#ORD-${order._id.slice(-8).toUpperCase()}`}
                        </div>
                        <div className="text-sm font-medium text-gray-800 truncate">
                          {order.customerName}
                        </div>
                        <div className="text-xs text-gray-500">
                          {order.shippingAddress?.phone || "No phone saved"} •{" "}
                          {new Date(order.createdAt).toLocaleDateString()}
                        </div>
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-sm font-bold text-gray-900">
                        ৳{order.totalAmount?.toLocaleString()}
                      </div>
                      <div className="text-[11px] text-gray-500">
                        {order.paymentStatus === "paid"
                          ? "Paid (COD ৳0)"
                          : `COD ৳${codAmount.toLocaleString()}`}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${
                          order.fulfillmentStatus === "delivered"
                            ? "bg-green-100 text-green-800"
                            : order.fulfillmentStatus === "shipped"
                            ? "bg-blue-100 text-blue-800"
                            : order.fulfillmentStatus === "processing"
                            ? "bg-yellow-100 text-yellow-800"
                            : order.fulfillmentStatus === "cancelled"
                            ? "bg-red-100 text-red-800"
                            : "bg-gray-100 text-gray-800"
                        }`}
                      >
                        {order.fulfillmentStatus
                          ? order.fulfillmentStatus.charAt(0).toUpperCase() +
                            order.fulfillmentStatus.slice(1)
                          : "Unfulfilled"}
                      </span>
                      {isBooked ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-100 text-emerald-800">
                          <CheckCircle2 size={11} />
                          {order.courier?.consignmentId}
                        </span>
                      ) : order.courier?.bookingStatus === "failed" ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-red-100 text-red-700">
                          Booking Failed
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1">
                      {eligible && (
                        <button
                          onClick={() => openSingleCourierModal(order._id)}
                          className="p-1.5 text-emerald-600 hover:bg-emerald-50 rounded-md"
                          title="Send to Steadfast Courier"
                        >
                          <Truck size={16} />
                        </button>
                      )}
                      <Link
                        href={`/admin/orders/${order._id}`}
                        className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-md"
                        title="View Order"
                      >
                        <Eye size={16} />
                      </Link>
                      <a
                        href={`/api/orders/${order._id}/invoice`}
                        target="_blank"
                        rel="noopener noreferrer"
                        download={`Invoice-${order.invoiceNumber || order._id}.pdf`}
                        className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-md"
                        title="Download Invoice PDF"
                      >
                        <Download size={16} />
                      </a>
                      <button
                        onClick={() => deleteOrder(order._id)}
                        className="p-1.5 text-red-500 hover:bg-red-50 rounded-md"
                        title="Delete Order"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* Desktop Table View (md+) */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm text-left text-gray-600">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="px-5 py-3 font-medium text-gray-500 w-12">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAll}
                    aria-label="Select all visible orders"
                    className="w-4 h-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-600"
                  />
                </th>
                <th className="px-5 py-3 font-medium text-gray-500">Order ID</th>
                <th className="px-5 py-3 font-medium text-gray-500">Customer</th>
                <th className="px-5 py-3 font-medium text-gray-500">Date</th>
                <th className="px-5 py-3 font-medium text-gray-500">COD / Total</th>
                <th className="px-5 py-3 font-medium text-gray-500">Fulfillment</th>
                <th className="px-5 py-3 font-medium text-gray-500">Courier</th>
                <th className="px-5 py-3 font-medium text-gray-500 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-5 py-12 text-center text-gray-500">
                    <div className="flex flex-col items-center gap-3">
                      <div className="w-8 h-8 border-2 border-gray-300 border-t-gray-900 rounded-full animate-spin" />
                      <p>Loading orders...</p>
                    </div>
                  </td>
                </tr>
              ) : filteredOrders.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-5 py-12 text-center text-gray-400">
                    No orders found
                  </td>
                </tr>
              ) : (
                filteredOrders.map((order) => {
                  const isBooked =
                    order.courier?.bookingStatus === "booked" &&
                    Boolean(order.courier?.consignmentId)
                  const eligible = isOrderCourierEligible(order)
                  const codAmount = getOrderCodAmount(order)

                  return (
                    <tr
                      key={order._id}
                      className={`hover:bg-gray-50 group transition-colors ${
                        selectedIds.includes(order._id) ? "bg-emerald-50/40" : ""
                      }`}
                    >
                      <td className="px-5 py-4">
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(order._id)}
                          onChange={() => toggleSelectOne(order._id)}
                          aria-label={`Select order ${order.invoiceNumber || order._id}`}
                          className="w-4 h-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-600"
                        />
                      </td>
                      <td className="px-5 py-4 font-medium text-gray-900">
                        <div className="flex flex-col gap-1">
                          <span>{order.invoiceNumber || `#ORD-${order._id.slice(-8).toUpperCase()}`}</span>
                          {order.source === "ai_agent" && (
                            <span className="inline-flex items-center gap-1 w-max px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-700 border border-purple-200">
                              ✨ AI Order
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-5 py-4">
                        <div className="font-medium text-gray-900">{order.customerName}</div>
                        <div className="text-xs text-gray-500 mt-0.5">
                          {order.shippingAddress?.phone || "No phone saved"}
                        </div>
                      </td>
                      <td className="px-5 py-4 text-gray-600">
                        {new Date(order.createdAt).toLocaleDateString()}
                      </td>
                      <td className="px-5 py-4">
                        <div className="font-medium text-gray-900">
                          ৳{order.totalAmount?.toLocaleString()}
                        </div>
                        <div className="text-xs text-gray-500">
                          {order.paymentStatus === "paid"
                            ? "Paid (COD ৳0)"
                            : `COD ৳${codAmount.toLocaleString()}`}
                        </div>
                      </td>
                      <td className="px-5 py-4">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                            order.fulfillmentStatus === "delivered"
                              ? "bg-green-100 text-green-800"
                              : order.fulfillmentStatus === "shipped"
                              ? "bg-blue-100 text-blue-800"
                              : order.fulfillmentStatus === "processing"
                              ? "bg-yellow-100 text-yellow-800"
                              : order.fulfillmentStatus === "cancelled"
                              ? "bg-red-100 text-red-800"
                              : "bg-gray-100 text-gray-800"
                          }`}
                        >
                          {order.fulfillmentStatus
                            ? order.fulfillmentStatus.charAt(0).toUpperCase() +
                              order.fulfillmentStatus.slice(1)
                            : "Unfulfilled"}
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        {isBooked ? (
                          <div className="space-y-0.5">
                            <div className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                              <CheckCircle2 size={13} />
                              <span>{order.courier?.name || "Steadfast"}</span>
                            </div>
                            <div className="flex items-center gap-1 text-xs font-mono text-gray-600">
                              <span>{order.courier?.consignmentId}</span>
                              {order.courier?.trackingUrl && (
                                <a
                                  href={order.courier.trackingUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-blue-600 hover:text-blue-800"
                                  title="Track on Steadfast"
                                >
                                  <ExternalLink size={12} />
                                </a>
                              )}
                            </div>
                            {order.courierStatus && (
                              <div className="text-[11px] text-gray-500 capitalize">
                                {order.courierStatus.replace(/_/g, " ")}
                              </div>
                            )}
                          </div>
                        ) : order.courier?.bookingStatus === "failed" ? (
                          <span
                            className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700"
                            title={order.courier?.lastError || "Booking failed"}
                          >
                            Booking Failed
                          </span>
                        ) : (
                          <span className="text-xs text-gray-400">Not Booked</span>
                        )}
                      </td>
                      <td className="px-5 py-4 text-right">
                        <div className="flex items-center justify-end gap-1">
                          {eligible && (
                            <button
                              onClick={() => openSingleCourierModal(order._id)}
                              className="p-1.5 text-emerald-600 hover:text-emerald-800 hover:bg-emerald-50 rounded-md transition-colors"
                              title="Send to Steadfast Courier"
                            >
                              <Truck size={16} />
                            </button>
                          )}
                          <Link
                            href={`/admin/orders/${order._id}`}
                            className="p-1.5 text-gray-400 hover:text-gray-900 hover:bg-gray-100 rounded-md transition-colors"
                            title="View Order"
                          >
                            <Eye size={16} />
                          </Link>
                          <a
                            href={`/api/orders/${order._id}/invoice`}
                            target="_blank"
                            rel="noopener noreferrer"
                            download={`Invoice-${order.invoiceNumber || order._id}.pdf`}
                            className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-md transition-colors"
                            title="Download Invoice PDF"
                          >
                            <Download size={16} />
                          </a>
                          <button
                            onClick={() => deleteOrder(order._id)}
                            className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors"
                            title="Delete Order"
                          >
                            <Trash2 size={16} />
                          </button>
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

      {/* Steadfast Bulk Courier Modal */}
      <SteadfastCourierModal
        isOpen={isCourierModalOpen}
        orders={modalOrders}
        onRemoveOrder={(orderId) => {
          setModalOrderIds((prev) => prev.filter((id) => id !== orderId))
          setSelectedIds((prev) => prev.filter((id) => id !== orderId))
        }}
        onClose={() => setIsCourierModalOpen(false)}
        onSuccessRefresh={fetchOrders}
      />
    </div>
  )
}
