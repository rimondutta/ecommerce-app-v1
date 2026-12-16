"use client"

import { useState, useMemo } from "react"
import {
  X,
  Truck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Trash2,
  RefreshCw,
  Download,
  ExternalLink,
} from "lucide-react"

export interface AdminOrderListItem {
  _id: string
  source?: string
  orderNumber?: string
  invoiceNumber?: string
  customerName?: string
  customerEmail?: string
  shippingAddress?: {
    name?: string
    phone?: string
    addressLine1?: string
    city?: string
    postcode?: string
  }
  items?: Array<{
    title?: string
    quantity?: number
  }>
  totalAmount?: number
  fulfillmentStatus?: string
  paymentStatus?: string
  paymentMethod?: string
  notes?: string
  courier?: {
    name?: string
    code?: string
    consignmentId?: string
    trackingCode?: string
    trackingId?: string
    trackingUrl?: string
    codAmount?: number
    bookingStatus?: string
    lastError?: string
  }
  courierStatus?: string
  createdAt: string | Date
}

export interface BookingResultItem {
  orderId: string
  invoice: string
  success: boolean
  alreadyBooked?: boolean
  consignmentId?: string
  trackingCode?: string
  trackingUrl?: string
  codAmount?: number
  status?: string
  error?: string
}

interface BookingResponse {
  total: number
  succeeded: number
  failed: number
  results: BookingResultItem[]
}

interface Props {
  isOpen: boolean
  orders: AdminOrderListItem[]
  onRemoveOrder: (orderId: string) => void
  onClose: () => void
  onSuccessRefresh: () => void
}

function normalizePhonePreview(raw?: string): string | null {
  if (!raw) return null
  let digits = raw.replace(/[^\d]/g, "")
  if (digits.startsWith("880") && digits.length === 13) digits = "0" + digits.slice(3)
  else if (digits.startsWith("88") && digits.length === 13) digits = digits.slice(2)
  return /^01[3-9]\d{8}$/.test(digits) ? digits : null
}

function getOrderRef(order: AdminOrderListItem): string {
  return order.invoiceNumber || `#ORD-${order._id.slice(-8).toUpperCase()}`
}

function getProductSummary(order: AdminOrderListItem): string {
  if (!order.items || order.items.length === 0) return "E-commerce parcel"
  return order.items
    .map((item) => `${item.title || "Item"} × ${item.quantity || 1}`)
    .join(", ")
}

function getFullAddress(order: AdminOrderListItem): string {
  return [
    order.shippingAddress?.addressLine1,
    order.shippingAddress?.city,
    order.shippingAddress?.postcode,
  ]
    .filter(Boolean)
    .join(", ")
}

function getDefaultCod(order: AdminOrderListItem): number {
  if (order.paymentStatus === "paid") return 0
  return Math.max(0, Math.round(Number(order.totalAmount || 0)))
}

export default function SteadfastCourierModal({
  isOpen,
  orders,
  onRemoveOrder,
  onClose,
  onSuccessRefresh,
}: Props) {
  const [codOverrides, setCodOverrides] = useState<Record<string, number>>({})
  const [noteOverrides, setNoteOverrides] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState("")
  const [results, setResults] = useState<BookingResponse | null>(null)

  const validatedOrders = useMemo(() => {
    return orders.map((order) => {
      const name = (order.shippingAddress?.name || order.customerName || "").trim()
      const phone = normalizePhonePreview(order.shippingAddress?.phone)
      const address = getFullAddress(order)
      const cod =
        codOverrides[order._id] !== undefined
          ? codOverrides[order._id]
          : getDefaultCod(order)
      const note =
        noteOverrides[order._id] !== undefined
          ? noteOverrides[order._id]
          : order.notes || ""

      const errors: string[] = []
      if (!name || name.length < 2) errors.push("Customer name required")
      if (!phone) errors.push("Valid 11-digit BD phone (01XXXXXXXXX) required")
      if (!address || address.length < 5) errors.push("Delivery address required")
      if (!Number.isFinite(cod) || cod < 0) errors.push("COD amount must be ≥ 0")

      return {
        order,
        name,
        rawPhone: order.shippingAddress?.phone || "—",
        address: address || "—",
        cod,
        note,
        summary: getProductSummary(order),
        errors,
        isValid: errors.length === 0,
      }
    })
  }, [orders, codOverrides, noteOverrides])

  const totalCod = useMemo(
    () => validatedOrders.reduce((sum, item) => sum + (Number.isFinite(item.cod) ? item.cod : 0), 0),
    [validatedOrders]
  )

  const invalidCount = useMemo(
    () => validatedOrders.filter((item) => !item.isValid).length,
    [validatedOrders]
  )

  if (!isOpen) return null

  const buildOverridesPayload = (targetOrders: AdminOrderListItem[]) => {
    const overrides: Record<string, { codAmount?: number; note?: string }> = {}
    for (const o of targetOrders) {
      const cod =
        codOverrides[o._id] !== undefined ? codOverrides[o._id] : getDefaultCod(o)
      const note =
        noteOverrides[o._id] !== undefined ? noteOverrides[o._id] : o.notes || ""
      overrides[o._id] = { codAmount: cod, note }
    }
    return overrides
  }

  const handleConfirmSend = async () => {
    if (orders.length === 0 || invalidCount > 0) return
    setSubmitting(true)
    setSubmitError("")

    try {
      const res = await fetch("/api/admin/orders/courier/steadfast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: orders.map((o) => o._id),
          overrides: buildOverridesPayload(orders),
        }),
      })

      const data = await res.json()
      if (!res.ok) {
        setSubmitError(data.error || "Failed to submit orders to Steadfast.")
        return
      }

      setResults(data)
      onSuccessRefresh()
    } catch {
      setSubmitError("Network error while contacting server.")
    } finally {
      setSubmitting(false)
    }
  }

  const handleRetrySingle = async (orderId: string) => {
    const targetOrder = orders.find((o) => o._id === orderId)
    if (!targetOrder) return
    setRetryingId(orderId)

    try {
      const res = await fetch("/api/admin/orders/courier/steadfast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: [orderId],
          overrides: buildOverridesPayload([targetOrder]),
        }),
      })
      const data: BookingResponse = await res.json()
      if (res.ok && data.results?.[0] && results) {
        const updatedItem = data.results[0]
        const nextResults = results.results.map((r) =>
          r.orderId === orderId ? updatedItem : r
        )
        const succeeded = nextResults.filter((r) => r.success).length
        setResults({
          total: nextResults.length,
          succeeded,
          failed: nextResults.length - succeeded,
          results: nextResults,
        })
        onSuccessRefresh()
      }
    } finally {
      setRetryingId(null)
    }
  }

  const handleExportResults = () => {
    if (!results) return
    const headers = ["Order ID", "Invoice", "Consignment ID", "Tracking Code", "COD Amount", "Result", "Error"]
    const rows = results.results.map((r) => [
      r.orderId,
      r.invoice,
      r.consignmentId || "",
      r.trackingCode || "",
      r.codAmount !== undefined ? String(r.codAmount) : "",
      r.success ? "Success" : "Failed",
      (r.error || "").replace(/"/g, '""'),
    ])
    const csv = [headers.join(","), ...rows.map((row) => row.map((c) => `"${c}"`).join(","))].join("\n")
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = `steadfast-booking-results-${new Date().toISOString().slice(0, 10)}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  const handleClose = () => {
    setResults(null)
    setSubmitError("")
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-2 sm:p-4">
      <div className="bg-white rounded-xl shadow-2xl border border-gray-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 sm:py-4 border-b border-gray-200 bg-gray-50">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center">
              <Truck size={20} />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-gray-900">
                {results ? "Bulk Courier Submission Results" : "Send Orders to Steadfast Courier"}
              </h2>
              <p className="text-xs text-gray-500">
                {results
                  ? `Processed ${results.total} order${results.total === 1 ? "" : "s"}`
                  : `Review ${orders.length} selected order${orders.length === 1 ? "" : "s"} before dispatch`}
              </p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="p-1.5 text-gray-400 hover:text-gray-700 hover:bg-gray-200/70 rounded-md transition-colors"
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 sm:space-y-5">
          {results ? (
            <>
              {/* Results Summary Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                  <div className="text-xs font-medium text-gray-500 uppercase">Total Orders</div>
                  <div className="mt-1 text-2xl font-bold text-gray-900">{results.total}</div>
                </div>
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
                  <div className="text-xs font-medium text-emerald-700 uppercase">Successfully Booked</div>
                  <div className="mt-1 text-2xl font-bold text-emerald-800">{results.succeeded}</div>
                </div>
                <div className="rounded-lg border border-red-200 bg-red-50 p-4">
                  <div className="text-xs font-medium text-red-700 uppercase">Failed</div>
                  <div className="mt-1 text-2xl font-bold text-red-800">{results.failed}</div>
                </div>
              </div>

              {/* Results Table */}
              <div className="border border-gray-200 rounded-lg overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-gray-50 border-b border-gray-200 text-xs uppercase text-gray-500">
                    <tr>
                      <th className="px-4 py-3 font-medium">Order ID</th>
                      <th className="px-4 py-3 font-medium">Consignment ID</th>
                      <th className="px-4 py-3 font-medium">Result</th>
                      <th className="px-4 py-3 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {results.results.map((r) => (
                      <tr key={r.orderId} className="hover:bg-gray-50">
                        <td className="px-4 py-3 font-medium text-gray-900">
                          <div>{r.invoice}</div>
                          <div className="text-xs text-gray-400">#{r.orderId.slice(-8).toUpperCase()}</div>
                        </td>
                        <td className="px-4 py-3 font-mono text-gray-800">
                          {r.consignmentId ? (
                            <div className="flex items-center gap-1.5">
                              <span>{r.consignmentId}</span>
                              {r.trackingUrl && (
                                <a
                                  href={r.trackingUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-blue-600 hover:text-blue-800"
                                  title="Open Steadfast Tracking"
                                >
                                  <ExternalLink size={14} />
                                </a>
                              )}
                            </div>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {r.success ? (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800">
                              <CheckCircle2 size={13} />
                              {r.alreadyBooked ? "Already Booked" : "Success"}
                            </span>
                          ) : (
                            <div className="space-y-1">
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">
                                <XCircle size={13} />
                                Failed
                              </span>
                              {r.error && <p className="text-xs text-red-600">{r.error}</p>}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {!r.success && (
                            <button
                              onClick={() => handleRetrySingle(r.orderId)}
                              disabled={retryingId === r.orderId}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
                            >
                              <RefreshCw size={12} className={retryingId === r.orderId ? "animate-spin" : ""} />
                              Retry
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <>
              {/* Top Summary Banner */}
              <div className="flex flex-wrap items-center justify-between gap-4 bg-gray-50 border border-gray-200 rounded-lg p-4">
                <div className="flex flex-wrap items-center gap-6">
                  <div>
                    <div className="text-xs text-gray-500">Selected Orders</div>
                    <div className="text-lg font-semibold text-gray-900">{orders.length} Orders</div>
                  </div>
                  <div className="h-8 w-px bg-gray-200 hidden sm:block" />
                  <div>
                    <div className="text-xs text-gray-500">Total COD Amount</div>
                    <div className="text-lg font-semibold text-emerald-700">
                      ৳{totalCod.toLocaleString()}
                    </div>
                  </div>
                </div>
                {invalidCount > 0 && (
                  <div className="flex items-center gap-2 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-md">
                    <AlertTriangle size={15} />
                    {invalidCount} order{invalidCount > 1 ? "s have" : " has"} missing/invalid details
                  </div>
                )}
              </div>

              {submitError && (
                <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                  <XCircle size={16} className="shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              {orders.length === 0 ? (
                <div className="text-center py-10 text-gray-500 text-sm">
                  No orders selected. Select one or more orders from the table to dispatch.
                </div>
              ) : (
                <div className="space-y-3">
                  {validatedOrders.map(({ order, name, rawPhone, address, cod, note, summary, errors, isValid }) => (
                    <div
                      key={order._id}
                      className={`rounded-lg border p-4 transition-colors ${
                        isValid ? "border-gray-200 bg-white" : "border-red-300 bg-red-50/40"
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-gray-900">{getOrderRef(order)}</span>
                            <span className="text-xs text-gray-500">• {name || "Unknown Customer"}</span>
                            <span className="text-xs font-mono text-gray-600">• {rawPhone}</span>
                          </div>
                          <p className="text-xs text-gray-600">
                            <span className="font-medium text-gray-700">Address:</span> {address}
                          </p>
                          <p className="text-xs text-gray-500">
                            <span className="font-medium text-gray-700">Products:</span> {summary}
                          </p>
                        </div>
                        <button
                          onClick={() => onRemoveOrder(order._id)}
                          className="inline-flex items-center gap-1 text-xs text-red-600 hover:text-red-800 hover:bg-red-50 px-2 py-1 rounded-md transition-colors"
                          title="Remove from selection"
                        >
                          <Trash2 size={14} />
                          Remove
                        </button>
                      </div>

                      {!isValid && (
                        <div className="mt-2 text-xs text-red-700 font-medium">
                          Validation error: {errors.join(" • ")}
                        </div>
                      )}

                      <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 border-t border-gray-100">
                        <div>
                          <label className="block text-xs font-medium text-gray-600 mb-1">
                            COD Amount (৳)
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={cod}
                            onChange={(e) =>
                              setCodOverrides((prev) => ({
                                ...prev,
                                [order._id]: Number(e.target.value),
                              }))
                            }
                            className="w-full bg-white border border-gray-300 rounded-md px-2.5 py-1.5 text-sm text-gray-900 focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <label className="block text-xs font-medium text-gray-600 mb-1">
                            Parcel Delivery Instructions
                          </label>
                          <input
                            type="text"
                            maxLength={250}
                            placeholder="Optional delivery note for Steadfast rider..."
                            value={note}
                            onChange={(e) =>
                              setNoteOverrides((prev) => ({
                                ...prev,
                                [order._id]: e.target.value,
                              }))
                            }
                            className="w-full bg-white border border-gray-300 rounded-md px-2.5 py-1.5 text-sm text-gray-900 focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 px-4 sm:px-6 py-3.5 sm:py-4 border-t border-gray-200 bg-gray-50">
          {results ? (
            <>
              <button
                onClick={handleExportResults}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-100 transition-colors"
              >
                <Download size={16} />
                Export Results
              </button>
              <button
                onClick={handleClose}
                className="w-full sm:w-auto px-4 py-2 text-sm font-medium text-white bg-gray-900 rounded-md hover:bg-gray-800 transition-colors"
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                onClick={handleClose}
                disabled={submitting}
                className="w-full sm:w-auto px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-100 disabled:opacity-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmSend}
                disabled={submitting || orders.length === 0 || invalidCount > 0}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2 text-sm font-medium text-white bg-emerald-600 rounded-md hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <Truck size={16} />
                {submitting
                  ? "Sending to Steadfast..."
                  : `Confirm & Send to Steadfast (${orders.length})`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
