"use client";

import React, { Suspense, useState } from "react";
import { useSession, signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import { ShieldCheck, ShieldAlert, Lock, CheckCircle2, AlertTriangle, Loader2 } from "lucide-react";

const SCOPE_LABELS: Record<string, string> = {
  "mcp:read": "Browse ToyHourse catalog, stock availability, and public store policies",
  "mcp:cart": "View and manage items in your shopping cart",
  "mcp:orders": "Place orders, view your order history, track shipments, and cancel eligible orders",
};

function McpAuthorizeContent() {
  const { data: session, status } = useSession();
  const searchParams = useSearchParams();

  const clientId = searchParams.get("client_id") || "";
  const clientName = searchParams.get("client_name") || "External AI Assistant";
  const redirectUri = searchParams.get("redirect_uri") || "";
  const responseType = searchParams.get("response_type") || "code";
  const codeChallenge = searchParams.get("code_challenge") || "";
  const codeChallengeMethod = searchParams.get("code_challenge_method") || "S256";
  const state = searchParams.get("state") || "";
  const resource = searchParams.get("resource") || "";
  const rawScope = searchParams.get("scope") || "mcp:read mcp:cart mcp:orders";

  const userRole = (session?.user as { role?: string } | undefined)?.role;
  const isStaffUser = userRole === "admin" || userRole === "manager";

  const requestedScopes = rawScope
    .split(/\s+/)
    .filter((s) => s !== "mcp:admin" && Object.hasOwn(SCOPE_LABELS, s));

  const effectiveCustomerScopes =
    requestedScopes.length > 0 ? requestedScopes : ["mcp:read", "mcp:cart", "mcp:orders"];

  const clientRequestedAdmin = rawScope.split(/\s+/).includes("mcp:admin");
  const [approveAdmin, setApproveAdmin] = useState(Boolean(isStaffUser && clientRequestedAdmin));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const handleDecision = async (decision: "approve" | "deny") => {
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/mcp/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          approveAdmin: Boolean(isStaffUser && approveAdmin),
          response_type: responseType,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          state: state || undefined,
          scope: effectiveCustomerScopes.join(" "),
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
      <div className="w-full max-w-md bg-white rounded-3xl shadow-xl border border-[#F4ECE6] p-7 space-y-6">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-[#5428D8]/10 text-[#5428D8] flex items-center justify-center">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-[#2A1810]">Authorize AI Assistant</h1>
            <p className="text-xs text-[#78716C]">ToyHourse OAuth 2.1 MCP Access</p>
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
              <span>Please sign in to your ToyHourse account to review and approve permissions.</span>
            </div>
            <button
              type="button"
              onClick={() => signIn(undefined, { callbackUrl: window.location.href })}
              className="w-full bg-[#5428D8] hover:bg-[#481fbe] text-white font-bold py-3 rounded-full text-sm transition-colors cursor-pointer"
            >
              Sign In to Continue
            </button>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="text-xs text-[#78716C]">
              Signed in as <span className="font-semibold text-[#2A1810]">{session.user.email}</span>
              {isStaffUser && (
                <span className="ml-2 inline-block px-2 py-0.5 rounded-full bg-[#5428D8]/10 text-[#5428D8] font-semibold uppercase text-[10px]">
                  {userRole}
                </span>
              )}
            </div>

            <div className="space-y-2.5">
              <p className="text-xs font-bold uppercase tracking-wider text-[#78716C]">
                Customer &amp; Shopping Permissions
              </p>
              <ul className="space-y-2">
                {effectiveCustomerScopes.map((scope) => (
                  <li key={scope} className="flex items-start gap-2 text-xs text-[#2A1810]">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>{SCOPE_LABELS[scope]}</span>
                  </li>
                ))}
              </ul>
            </div>

            {!isStaffUser && clientRequestedAdmin && (
              <div className="flex items-start gap-2.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl p-3">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <span>
                  Admin store management access (<code>mcp:admin</code>) is restricted to existing verified ToyHourse administrators and cannot be granted to customer accounts.
                </span>
              </div>
            )}

            {isStaffUser && (
              <label className="flex items-start gap-2.5 p-3.5 rounded-2xl bg-purple-50 border border-purple-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={approveAdmin}
                  onChange={(e) => setApproveAdmin(e.target.checked)}
                  className="mt-0.5 accent-[#5428D8]"
                />
                <div className="text-xs space-y-1">
                  <div className="font-bold text-purple-950 flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 text-[#5428D8]" />
                    Grant Store Management Admin Access (mcp:admin)
                  </div>
                  <p className="text-purple-800/90">
                    Allows this AI assistant to manage ToyHourse products, upload images, update stock, fulfill orders, and view sales analytics.
                  </p>
                </div>
              </label>
            )}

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
                Approve
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function McpAuthorizePage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-[#FAF7F2]">
          <Loader2 className="w-7 h-7 animate-spin text-[#5428D8]" />
        </div>
      }
    >
      <McpAuthorizeContent />
    </Suspense>
  );
}
