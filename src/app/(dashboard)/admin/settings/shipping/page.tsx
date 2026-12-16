"use client";

import { useState, useEffect } from "react";

interface ShippingConfig {
  insideLabel: string;
  outsideLabel: string;
  insideDhakaRate: number;
  outsideDhakaRate: number;
  freeShippingEnabled: boolean;
  freeShippingMinOrder: number;
  freeShippingZone: "all" | "inside_dhaka" | "outside_dhaka";
}

const DEFAULT_CONFIG: ShippingConfig = {
  insideLabel: "চট্টগ্রামের ভিতরে",
  outsideLabel: "চট্টগ্রামের বাইরে",
  insideDhakaRate: 70,
  outsideDhakaRate: 150,
  freeShippingEnabled: false,
  freeShippingMinOrder: 0,
  freeShippingZone: "all",
};

export default function ShippingSettingsPage() {
  const [config, setConfig] = useState<ShippingConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);

  useEffect(() => {
    fetch("/api/admin/settings/shipping")
      .then((r) => r.json())
      .then((data) => {
        if (data.shipping) {
          setConfig({
            insideLabel: data.shipping.insideLabel || DEFAULT_CONFIG.insideLabel,
            outsideLabel: data.shipping.outsideLabel || DEFAULT_CONFIG.outsideLabel,
            insideDhakaRate: data.shipping.insideDhakaRate ?? DEFAULT_CONFIG.insideDhakaRate,
            outsideDhakaRate: data.shipping.outsideDhakaRate ?? DEFAULT_CONFIG.outsideDhakaRate,
            freeShippingEnabled: Boolean(data.shipping.freeShippingEnabled),
            freeShippingMinOrder: data.shipping.freeShippingMinOrder ?? 0,
            freeShippingZone: data.shipping.freeShippingZone || "all",
          });
        }
      })
      .catch(() => setStatus({ type: "error", message: "Failed to load settings." }))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch("/api/admin/settings/shipping", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      if (data.shipping) {
        setConfig({
          insideLabel: data.shipping.insideLabel || DEFAULT_CONFIG.insideLabel,
          outsideLabel: data.shipping.outsideLabel || DEFAULT_CONFIG.outsideLabel,
          insideDhakaRate: data.shipping.insideDhakaRate ?? DEFAULT_CONFIG.insideDhakaRate,
          outsideDhakaRate: data.shipping.outsideDhakaRate ?? DEFAULT_CONFIG.outsideDhakaRate,
          freeShippingEnabled: Boolean(data.shipping.freeShippingEnabled),
          freeShippingMinOrder: data.shipping.freeShippingMinOrder ?? 0,
          freeShippingZone: data.shipping.freeShippingZone || "all",
        });
      }
      setStatus({ type: "success", message: "Shipping settings saved!" });
    } catch (err: unknown) {
      setStatus({ type: "error", message: err instanceof Error ? err.message : "Failed to save." });
    } finally {
      setSaving(false);
      setTimeout(() => setStatus(null), 4000);
    }
  };

  const preview = (zone: "inside_dhaka" | "outside_dhaka") => {
    const base = zone === "inside_dhaka" ? config.insideDhakaRate : config.outsideDhakaRate;
    if (!config.freeShippingEnabled) return `৳${base}`;
    const qualifies =
      config.freeShippingZone === "all" || config.freeShippingZone === zone;
    if (qualifies && config.freeShippingMinOrder === 0) return "Free 🎉";
    if (qualifies) return `Free when order ≥ ৳${config.freeShippingMinOrder}`;
    return `৳${base}`;
  };

  return (
    <div className="max-w-2xl w-full min-w-0 space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Shipping Settings</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Dynamically control checkout delivery area names, rates, and free shipping rules
        </p>
      </div>

      {loading ? (
        <div className="bg-white border border-gray-200 rounded-xl p-8 flex items-center justify-center">
          <div className="w-6 h-6 border-2 border-gray-300 border-t-gray-700 rounded-full animate-spin" />
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-xl divide-y divide-gray-100">
          {/* Delivery Area Labels & Rates */}
          <div className="p-4 sm:px-6 sm:py-5 space-y-4">
            <p className="text-sm font-semibold text-gray-900">Delivery Areas &amp; Rates</p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Inside Zone */}
              <div className="p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Area 1 Label (Inside)
                  </label>
                  <input
                    type="text"
                    value={config.insideLabel}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, insideLabel: e.target.value }))
                    }
                    placeholder="চট্টগ্রামের ভিতরে"
                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Area 1 Charge (৳)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={config.insideDhakaRate}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, insideDhakaRate: Number(e.target.value) }))
                    }
                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  />
                </div>
              </div>

              {/* Outside Zone */}
              <div className="p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Area 2 Label (Outside)
                  </label>
                  <input
                    type="text"
                    value={config.outsideLabel}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, outsideLabel: e.target.value }))
                    }
                    placeholder="চট্টগ্রামের বাইরে"
                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Area 2 Charge (৳)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={config.outsideDhakaRate}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, outsideDhakaRate: Number(e.target.value) }))
                    }
                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Free Shipping Toggle & Rules */}
          <div className="p-4 sm:px-6 sm:py-5 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-gray-900">Enable Free Shipping Offer</p>
                <p className="text-xs text-gray-500 mt-0.5">
                  Show a free shipping promo to customers at checkout
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={config.freeShippingEnabled}
                onClick={() =>
                  setConfig((p) => ({ ...p, freeShippingEnabled: !p.freeShippingEnabled }))
                }
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 ${
                  config.freeShippingEnabled ? "bg-gray-900" : "bg-gray-200"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ${
                    config.freeShippingEnabled ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {config.freeShippingEnabled && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-gray-100">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Minimum Order Amount (৳, 0 = always free)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={config.freeShippingMinOrder}
                    onChange={(e) =>
                      setConfig((p) => ({
                        ...p,
                        freeShippingMinOrder: Math.max(0, Number(e.target.value)),
                      }))
                    }
                    className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-gray-600">
                    Applies to Delivery Area
                  </label>
                  <select
                    value={config.freeShippingZone}
                    onChange={(e) =>
                      setConfig((p) => ({
                        ...p,
                        freeShippingZone: e.target.value as ShippingConfig["freeShippingZone"],
                      }))
                    }
                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                  >
                    <option value="all">All Areas</option>
                    <option value="inside_dhaka">{config.insideLabel || "Area 1"}</option>
                    <option value="outside_dhaka">{config.outsideLabel || "Area 2"}</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Live Preview */}
          <div className="p-4 sm:px-6 sm:py-5">
            <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-3">
              Live Preview (what customers see)
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(["inside_dhaka", "outside_dhaka"] as const).map((zone) => (
                <div
                  key={zone}
                  className="flex flex-col gap-1 px-4 py-3 bg-gray-50 border border-gray-100 rounded-xl"
                >
                  <span className="text-xs text-gray-500">
                    {zone === "inside_dhaka" ? config.insideLabel : config.outsideLabel}
                  </span>
                  <span className="text-sm font-semibold text-gray-900">
                    {preview(zone)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Save */}
          <div className="p-4 sm:px-6 sm:py-4 flex flex-wrap items-center gap-4">
            <button
              id="save-shipping-settings"
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-2 px-5 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg hover:bg-gray-800 transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? (
                <>
                  <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                  Saving…
                </>
              ) : (
                "Save Settings"
              )}
            </button>

            {status && (
              <p
                className={`text-sm font-medium ${
                  status.type === "success" ? "text-green-600" : "text-red-500"
                }`}
              >
                {status.message}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
