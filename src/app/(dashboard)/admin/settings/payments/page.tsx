"use client";

import { useState, useEffect } from "react";
import { CreditCard } from "lucide-react";

interface PaymentMethodEntry {
  enabled: boolean;
  label: string;
  description: string;
}

interface PaymentMethodsConfig {
  cod: PaymentMethodEntry;
  bkash: PaymentMethodEntry;
  card: PaymentMethodEntry;
}

const DEFAULT_CONFIG: PaymentMethodsConfig = {
  cod: {
    enabled: true,
    label: "Cash on Delivery",
    description: "Pay when your order arrives",
  },
  bkash: {
    enabled: false,
    label: "bKash",
    description: "Instant mobile transfer",
  },
  card: {
    enabled: true,
    label: "Credit / Debit Card",
    description: "Visa, Mastercard, Amex",
  },
};

const METHOD_META: Array<{
  key: keyof PaymentMethodsConfig;
  title: string;
  icon: string;
}> = [
  { key: "cod", title: "Cash on Delivery (COD)", icon: "💵" },
  { key: "bkash", title: "bKash", icon: "📱" },
  { key: "card", title: "Credit / Debit Card", icon: "💳" },
];

export default function PaymentSettingsPage() {
  const [config, setConfig] = useState<PaymentMethodsConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);

  useEffect(() => {
    fetch("/api/admin/settings/payments")
      .then((r) => r.json())
      .then((data) => {
        if (data.paymentMethods) setConfig(data.paymentMethods);
      })
      .catch(() => setStatus({ type: "error", message: "Failed to load payment settings." }))
      .finally(() => setLoading(false));
  }, []);

  const updateMethod = (
    key: keyof PaymentMethodsConfig,
    patch: Partial<PaymentMethodEntry>
  ) => {
    setConfig((prev) => ({
      ...prev,
      [key]: { ...prev[key], ...patch },
    }));
  };

  const handleSave = async () => {
    if (!config.cod.enabled && !config.bkash.enabled && !config.card.enabled) {
      setStatus({ type: "error", message: "Enable at least one payment method." });
      return;
    }

    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch("/api/admin/settings/payments", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethods: config }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      if (data.paymentMethods) setConfig(data.paymentMethods);
      setStatus({ type: "success", message: "Payment settings saved!" });
    } catch (err: unknown) {
      setStatus({
        type: "error",
        message: err instanceof Error ? err.message : "Failed to save.",
      });
    } finally {
      setSaving(false);
      setTimeout(() => setStatus(null), 4000);
    }
  };

  const enabledList = METHOD_META.filter((m) => config[m.key].enabled);

  return (
    <div className="max-w-2xl w-full min-w-0 space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-gray-900 flex items-center gap-2">
          <CreditCard size={22} className="text-gray-700" />
          Payment Settings
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Turn checkout payment methods ON or OFF and customize their labels
        </p>
      </div>

      {loading ? (
        <div className="bg-white border border-gray-200 rounded-xl p-8 flex items-center justify-center">
          <div className="w-6 h-6 border-2 border-gray-300 border-t-gray-700 rounded-full animate-spin" />
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-xl divide-y divide-gray-100">
          {METHOD_META.map(({ key, title, icon }) => {
            const entry = config[key];
            return (
              <div key={key} className="p-4 sm:px-6 sm:py-5 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <span className="text-2xl">{icon}</span>
                    <div>
                      <p className="text-sm font-semibold text-gray-900">{title}</p>
                      <p className="text-xs text-gray-500">
                        {entry.enabled ? "Visible on checkout" : "Hidden from checkout"}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={entry.enabled}
                    onClick={() => updateMethod(key, { enabled: !entry.enabled })}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 ${
                      entry.enabled ? "bg-emerald-600" : "bg-gray-200"
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ${
                        entry.enabled ? "translate-x-5" : "translate-x-0"
                      }`}
                    />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">
                      Display Title
                    </label>
                    <input
                      type="text"
                      value={entry.label}
                      onChange={(e) => updateMethod(key, { label: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">
                      Subtitle / Description
                    </label>
                    <input
                      type="text"
                      value={entry.description}
                      onChange={(e) => updateMethod(key, { description: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900"
                    />
                  </div>
                </div>
              </div>
            );
          })}

          {/* Live Checkout Preview */}
          <div className="p-4 sm:px-6 sm:py-5 space-y-3">
            <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">
              Live Checkout Preview (Pay With)
            </p>
            <div className="space-y-2">
              {enabledList.map(({ key, icon }, idx) => (
                <div
                  key={key}
                  className={`flex items-center gap-3 px-4 py-3 rounded-xl border ${
                    idx === 0
                      ? "border-amber-400 bg-amber-50"
                      : "border-gray-200 bg-gray-50"
                  }`}
                >
                  <span className="text-xl">{icon}</span>
                  <div>
                    <p className="text-sm font-semibold text-gray-900">
                      {config[key].label}
                    </p>
                    <p className="text-xs text-gray-500">{config[key].description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Save */}
          <div className="p-4 sm:px-6 sm:py-4 flex flex-wrap items-center gap-4">
            <button
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-2 px-5 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg hover:bg-gray-800 transition disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save Payment Settings"}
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
