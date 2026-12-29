"use client";

import React, { Suspense, useState } from "react";
import { useSession, signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import { ShieldAlert, Lock, CheckCircle2, AlertTriangle, Loader2 } from "lucide-react";

function AdminMcpAuthorizeContent() {
  const { data: session, status } = useSession();
  const searchParams = useSearchParams();

  const clientId = searchParams.get("client_id") || "";
  const clientName = searchParams.get("client_name") || "Admin AI Client";
  const redirectUri = searchParams.get("redirect_uri") || "";
  const responseType = searchParams.get("response_type") || "code";
  const codeChallenge = searchParams.get("code_challenge") || "";
  const codeChallengeMethod = searchParams.get("code_challenge_method") || "S256";
  const state = searchParams.get("state") || "";
  const resource = searchParams.get("resource") || "";

  const userRole = (session?.user as { role?: string } | undefined)?.role;
  const isStaffUser = userRole === "admin" || userRole === "manager";

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const handleDecision = async (decision: "approve" | "deny") => {
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/mcp/admin/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          approveAdmin: decision === "approve",
          response_type: responseType,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          state: state || undefined,
          scope:
            "mcp:admin mcp:admin:products mcp:admin:orders mcp:admin:inventory mcp:admin:customers mcp:admin:analytics",
          resource: resource || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.redirectTo) {
        throw new Error(data.error_description || data.error || "Authorization failed");
      }
      window.location.assign(String(data.redirectTo));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authorization request failed");
      setSubmitting(false);
    }
  };

  if (status === "loading") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAF7F2]">
        <Loader2 className="w-7 h-7 animate-spin text-[#5428D8]" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#FAF7F2] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-xl border border-purple-200 p-7 space-y-6">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-purple-100 text-[#5428D8] flex items-center justify-center">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-[#2A1810]">ToyHourse Admin MCP</h1>
            <p className="text-xs text-[#78716C]">Privileged Store Management Access</p>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-stone-50 border border-stone-200/80 text-sm space-y-1">
          <p className="text-[#2A1810] font-semibold">{clientName}</p>
          <p className="text-xs text-[#78716C] break-all">Client ID: {clientId || "—"}</p>
        </div>

        {!session?.user ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl p-3.5">
              <Lock className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Administrator sign-in is required. Ordinary customer accounts cannot authorize the Admin MCP server.
              </span>
            </div>
            <button
              type="button"
              onClick={() => signIn(undefined, { callbackUrl: window.location.href })}
              className="w-full bg-[#5428D8] hover:bg-[#481fbe] text-white font-bold py-3 rounded-full text-sm transition-colors cursor-pointer"
            >
              Admin Sign In to Continue
            </button>
          </div>
        ) : !isStaffUser ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-2xl p-4">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Access Denied: Administrator Account Required</p>
                <p className="mt-1">
                  Signed in as <strong>{session.user.email}</strong> (customer role). Customers cannot connect to ToyHourse Admin MCP. Please use the Customer MCP endpoint instead.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleDecision("deny")}
              className="w-full py-3 rounded-full border border-gray-300 text-sm font-semibold text-gray-700 hover:bg-gray-50 cursor-pointer"
            >
              Return to Client
            </button>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="text-xs text-[#78716C]">
              Verified Administrator:{" "}
              <span className="font-semibold text-[#2A1810]">{session.user.email}</span>
              <span className="ml-2 inline-block px-2 py-0.5 rounded-full bg-[#5428D8]/10 text-[#5428D8] font-semibold uppercase text-[10px]">
                {userRole}
              </span>
            </div>

            <ul className="space-y-2 text-xs text-[#2A1810]">
              <li className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>Manage Products, Categories, Bulk Imports &amp; Cloudinary Images</span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>Fulfill, Ship, Deliver &amp; Cancel Store Orders</span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>Control Inventory, Inspect Customer Profiles &amp; Sales Analytics</span>
              </li>
            </ul>

            {error && (
              <div className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl p-3">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleDecision("deny")}
                className="w-full py-3 rounded-full border border-gray-300 text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors cursor-pointer disabled:opacity-50"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={submitting || !clientId || !redirectUri || !codeChallenge}
                onClick={() => handleDecision("approve")}
                className="w-full py-3 rounded-full bg-[#5428D8] hover:bg-[#481fbe] text-white text-sm font-bold transition-colors cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                Approve Admin Access
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function AdminMcpAuthorizePage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-[#FAF7F2]">
          <Loader2 className="w-7 h-7 animate-spin text-[#5428D8]" />
        </div>
      }
    >
      <AdminMcpAuthorizeContent />
    </Suspense>
  );
}
