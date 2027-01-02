"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import {
  Activity,
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Plug,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";

type ClientTab = "claude" | "chatgpt" | "cursor" | "claudecode" | "curl";

interface DiscoveryCheckResult {
  name: string;
  url: string;
  ok: boolean;
  status: number;
  detail: string;
}

interface MintedTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
  jti: string;
}

interface ScopeEntry {
  scope: string;
  purpose: string;
}

interface ToolGroup {
  group: string;
  scope: string;
  tools: string[];
}

const ADMIN_SCOPES: readonly ScopeEntry[] = [
  { scope: "mcp:admin", purpose: "Full Admin MCP root access across all admin tools & resources" },
  { scope: "mcp:admin:products", purpose: "Create, edit, publish, unpublish, bulk-update & image upload tools" },
  { scope: "mcp:admin:orders", purpose: "Order inspection, status transitions, cancellation & Steadfast dispatch" },
  { scope: "mcp:admin:inventory", purpose: "Live stock checks, adjustments, bulk stock updates & alerts" },
  { scope: "mcp:admin:customers", purpose: "Customer directory, search, order history & statistics" },
  { scope: "mcp:admin:analytics", purpose: "Sales summaries, daily/monthly reports, top products & revenue" },
  { scope: "mcp:admin:marketing", purpose: "Coupons, reviews moderation & blog content management" },
  { scope: "mcp:admin:settings", purpose: "Navigation menu, shipping zones, payment methods, Pixel & AI settings" },
  { scope: "mcp:admin:staff", purpose: "Staff roles overview, access updates & system audit logs" },
];

const ADMIN_TOOL_GROUPS: readonly ToolGroup[] = [
  {
    group: "Products",
    scope: "mcp:admin:products",
    tools: [
      "admin_create_product",
      "admin_update_product",
      "admin_get_product",
      "admin_list_products",
      "admin_search_products",
      "admin_delete_product",
      "admin_publish_product",
      "admin_unpublish_product",
      "admin_bulk_update_products",
      "admin_import_products",
    ],
  },
  {
    group: "Product Images (Cloudinary)",
    scope: "mcp:admin:products",
    tools: [
      "admin_create_image_upload",
      "admin_upload_product_image",
      "admin_attach_product_images",
      "admin_replace_product_image",
      "admin_remove_product_image",
      "admin_get_product_images",
    ],
  },
  {
    group: "Inventory",
    scope: "mcp:admin:inventory",
    tools: [
      "admin_get_inventory",
      "admin_get_low_stock_products",
      "admin_get_out_of_stock_products",
      "admin_inventory_report",
      "admin_update_stock",
      "admin_adjust_inventory",
      "admin_bulk_update_stock",
    ],
  },
  {
    group: "Orders & Steadfast Courier",
    scope: "mcp:admin:orders",
    tools: [
      "admin_list_orders",
      "admin_search_orders",
      "admin_get_pending_orders",
      "admin_get_order",
      "admin_get_order_details",
      "admin_get_order_history",
      "admin_get_order_statistics",
      "admin_update_order_status",
      "admin_confirm_order",
      "admin_process_order",
      "admin_ship_order",
      "admin_deliver_order",
      "admin_cancel_order",
      "admin_dispatch_steadfast_orders",
      "admin_sync_steadfast_order",
    ],
  },
  {
    group: "Customers",
    scope: "mcp:admin:customers",
    tools: [
      "admin_list_customers",
      "admin_search_customers",
      "admin_get_customer",
      "admin_get_customer_orders",
      "admin_get_customer_statistics",
    ],
  },
  {
    group: "Analytics & Reports",
    scope: "mcp:admin:analytics",
    tools: [
      "admin_sales_summary",
      "admin_daily_sales",
      "admin_monthly_sales",
      "admin_top_products",
      "admin_inventory_summary",
      "admin_order_statistics",
      "admin_revenue_report",
      "admin_pending_orders_report",
    ],
  },
  {
    group: "Catalog Taxonomy & Variations",
    scope: "mcp:admin:products",
    tools: [
      "admin_list_categories",
      "admin_create_category",
      "admin_update_category",
      "admin_delete_category",
      "admin_list_variations",
      "admin_create_variation_type",
      "admin_create_variation_value",
      "admin_delete_variation_type",
      "admin_delete_variation_value",
    ],
  },
  {
    group: "Marketing, Reviews & Blogs",
    scope: "mcp:admin:marketing",
    tools: [
      "admin_list_coupons",
      "admin_create_coupon",
      "admin_update_coupon",
      "admin_delete_coupon",
      "admin_list_reviews",
      "admin_moderate_review",
      "admin_delete_review",
      "admin_list_blogs",
      "admin_get_blog",
      "admin_create_blog",
      "admin_update_blog",
      "admin_delete_blog",
    ],
  },
  {
    group: "Store Settings, Menu & Staff",
    scope: "mcp:admin:settings / mcp:admin:staff",
    tools: [
      "admin_list_menu",
      "admin_upsert_menu_item",
      "admin_reorder_menu",
      "admin_delete_menu_item",
      "admin_get_store_settings",
      "admin_update_shipping_settings",
      "admin_update_payment_settings",
      "admin_update_pixel_settings",
      "admin_update_ai_settings",
      "admin_list_staff",
      "admin_update_staff_access",
      "admin_get_audit_logs",
    ],
  },
];

const DEFAULT_PROD_ORIGIN = "https://toyhourse.shop";
const emptySubscribe = () => () => {};
const getClientOrigin = () =>
  typeof window !== "undefined" && window.location.origin
    ? window.location.origin
    : DEFAULT_PROD_ORIGIN;
const getServerOrigin = () => DEFAULT_PROD_ORIGIN;

function CopyButton({
  value,
  label = "Copy",
  small = false,
}: {
  value: string;
  label?: string;
  small?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white font-medium text-gray-700 hover:bg-gray-50 hover:text-gray-900 transition-colors shrink-0 ${
        small ? "px-2 py-1 text-xs" : "px-3 py-1.5 text-xs"
      }`}
    >
      {copied ? (
        <>
          <Check size={14} className="text-green-600" />
          <span className="text-green-700">Copied</span>
        </>
      ) : (
        <>
          <Copy size={14} />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}

export default function AdminMcpDocsClient() {
  const [originMode, setOriginMode] = useState<"production" | "current">("production");
  const browserOrigin = useSyncExternalStore(emptySubscribe, getClientOrigin, getServerOrigin);
  const [activeTab, setActiveTab] = useState<ClientTab>("claude");
  const [toolSearch, setToolSearch] = useState("");

  // Discovery live check state
  const [checkingDiscovery, setCheckingDiscovery] = useState(false);
  const [discoveryResults, setDiscoveryResults] = useState<DiscoveryCheckResult[] | null>(null);

  // Direct Admin Bearer token minting state
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["mcp:admin"]);
  const [ttlSeconds, setTtlSeconds] = useState<number>(900);
  const [clientName, setClientName] = useState<string>("admin-console");
  const [minting, setMinting] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [mintedToken, setMintedToken] = useState<MintedTokenResponse | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: "ok" | "err"; text: string } | null>(
    null
  );

  const baseOrigin = originMode === "production" ? DEFAULT_PROD_ORIGIN : browserOrigin;
  const adminMcpUrl = `${baseOrigin}/api/mcp/admin`;
  const customerMcpUrl = `${baseOrigin}/api/mcp/customer`;

  const oauthEndpoints = useMemo(
    () => [
      {
        label: "Admin MCP Endpoint (Streamable HTTP)",
        method: "POST / GET / DELETE",
        url: adminMcpUrl,
      },
      {
        label: "OAuth Protected Resource Metadata",
        method: "GET",
        url: `${baseOrigin}/.well-known/oauth-protected-resource/api/mcp/admin`,
      },
      {
        label: "OAuth Authorization Server Metadata",
        method: "GET",
        url: `${baseOrigin}/.well-known/oauth-authorization-server/api/mcp/admin`,
      },
      {
        label: "OIDC Discovery Alias",
        method: "GET",
        url: `${baseOrigin}/.well-known/openid-configuration/api/mcp/admin`,
      },
      {
        label: "Authorization Consent UI",
        method: "GET",
        url: `${baseOrigin}/mcp/admin/authorize`,
      },
      {
        label: "Authorization Endpoint",
        method: "GET / POST",
        url: `${baseOrigin}/api/mcp/admin/oauth/authorize`,
      },
      {
        label: "Dynamic Client Registration (DCR)",
        method: "POST",
        url: `${baseOrigin}/api/mcp/admin/oauth/register`,
      },
      {
        label: "OAuth Token Exchange / Refresh",
        method: "POST",
        url: `${baseOrigin}/api/mcp/admin/oauth/token`,
      },
      {
        label: "Token Revocation",
        method: "POST",
        url: `${baseOrigin}/api/mcp/admin/oauth/revoke`,
      },
      {
        label: "Admin Session Token Mint / Revoke All",
        method: "POST / DELETE",
        url: `${baseOrigin}/api/admin/mcp/token`,
      },
    ],
    [adminMcpUrl, baseOrigin]
  );

  const filteredToolGroups = useMemo(() => {
    const q = toolSearch.trim().toLowerCase();
    if (!q) return ADMIN_TOOL_GROUPS;
    return ADMIN_TOOL_GROUPS.map((g) => ({
      ...g,
      tools: g.tools.filter(
        (t) =>
          t.toLowerCase().includes(q) ||
          g.group.toLowerCase().includes(q) ||
          g.scope.toLowerCase().includes(q)
      ),
    })).filter((g) => g.tools.length > 0);
  }, [toolSearch]);

  const totalToolCount = useMemo(
    () => ADMIN_TOOL_GROUPS.reduce((sum, group) => sum + group.tools.length, 0),
    []
  );

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) => {
      if (scope === "mcp:admin") {
        return prev.includes("mcp:admin") ? prev.filter((s) => s !== "mcp:admin") : ["mcp:admin"];
      }
      const withoutRoot = prev.filter((s) => s !== "mcp:admin");
      if (withoutRoot.includes(scope)) {
        const next = withoutRoot.filter((s) => s !== scope);
        return next.length > 0 ? next : ["mcp:admin"];
      }
      return [...withoutRoot, scope];
    });
  };

  const handleRunDiscoveryCheck = async () => {
    setCheckingDiscovery(true);
    setDiscoveryResults(null);
    const targetOrigin = typeof window !== "undefined" ? window.location.origin : baseOrigin;
    const endpoints = [
      {
        name: "Protected Resource Metadata",
        url: `${targetOrigin}/.well-known/oauth-protected-resource/api/mcp/admin`,
      },
      {
        name: "Authorization Server Metadata",
        url: `${targetOrigin}/.well-known/oauth-authorization-server/api/mcp/admin`,
      },
      {
        name: "Admin MCP Challenge (expects 401 + WWW-Authenticate)",
        url: `${targetOrigin}/api/mcp/admin`,
      },
    ];

    const results: DiscoveryCheckResult[] = [];
    for (const item of endpoints) {
      try {
        const isPostChallenge = item.url.endsWith("/api/mcp/admin");
        const res = await fetch(item.url, {
          method: isPostChallenge ? "POST" : "GET",
          headers: isPostChallenge ? { "Content-Type": "application/json" } : undefined,
          body: isPostChallenge ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) : undefined,
        });

        if (isPostChallenge) {
          const wwwAuth = res.headers.get("www-authenticate") || "";
          const ok = res.status === 401 && wwwAuth.includes("resource_metadata");
          results.push({
            name: item.name,
            url: item.url,
            ok,
            status: res.status,
            detail: ok
              ? "Returned HTTP 401 with OAuth WWW-Authenticate challenge header"
              : `Status ${res.status} (WWW-Authenticate: ${wwwAuth || "missing"})`,
          });
        } else {
          const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          const ok = res.ok && !!json;
          const summary =
            ok && json
              ? `issuer=${String(json.issuer || json.resource || "ok")}`
              : "Failed to parse metadata JSON";
          results.push({
            name: item.name,
            url: item.url,
            ok,
            status: res.status,
            detail: summary,
          });
        }
      } catch (err) {
        results.push({
          name: item.name,
          url: item.url,
          ok: false,
          status: 0,
          detail: err instanceof Error ? err.message : "Network error",
        });
      }
    }

    setDiscoveryResults(results);
    setCheckingDiscovery(false);
  };

  const handleMintToken = async () => {
    setMinting(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/admin/mcp/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ttlSeconds,
          scopes: selectedScopes.length ? selectedScopes : ["mcp:admin"],
          clientName: clientName.trim() || "admin-console",
          serverTarget: "admin",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMessage({ type: "err", text: data.error || "Failed to generate token." });
      } else {
        setMintedToken(data as MintedTokenResponse);
        setShowToken(false);
        setStatusMessage({
          type: "ok",
          text: `Short-lived Admin MCP token minted (expires in ${data.expires_in}s).`,
        });
      }
    } catch {
      setStatusMessage({ type: "err", text: "Network error while generating Admin MCP token." });
    } finally {
      setMinting(false);
    }
  };

  const handleRevokeAllTokens = async () => {
    setRevoking(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/admin/mcp/token", { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        setStatusMessage({ type: "err", text: data.error || "Failed to revoke tokens." });
      } else {
        setMintedToken(null);
        setStatusMessage({
          type: "ok",
          text: "All previously issued MCP tokens for your account have been revoked.",
        });
      }
    } catch {
      setStatusMessage({ type: "err", text: "Network error while revoking tokens." });
    } finally {
      setRevoking(false);
    }
  };

  const tokenPlaceholder = mintedToken?.access_token || "<YOUR_ADMIN_MCP_BEARER_TOKEN>";

  const cursorSnippet = JSON.stringify(
    {
      mcpServers: {
        "toyhourse-admin": {
          url: adminMcpUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2
  );

  const claudeCodeCommand = `claude mcp add --transport http toyhourse-admin ${adminMcpUrl} --header "Authorization: Bearer ${tokenPlaceholder}"`;

  const claudeDesktopOAuthSnippet = JSON.stringify(
    {
      mcpServers: {
        "toyhourse-admin": {
          command: "npx",
          args: ["-y", "mcp-remote", adminMcpUrl],
        },
      },
    },
    null,
    2
  );

  const curlInitSnippet = `curl -sS -X POST "${adminMcpUrl}" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -H "Authorization: Bearer ${tokenPlaceholder}" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0.0"}}}'`;

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-12">
      {/* Header */}
      <div className="bg-white border border-gray-200 rounded-xl p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-gray-900 text-white flex items-center justify-center shrink-0">
              <Plug size={18} />
            </div>
            <div>
              <h1 className="text-xl font-semibold text-gray-900">
                Admin MCP Connect Documentation
              </h1>
              <p className="text-sm text-gray-500">
                Connect Claude, ChatGPT, Cursor, or CLI tools to the isolated ToyHourse Store
                Management Admin MCP server.
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-1 text-xs font-medium">
            <button
              type="button"
              onClick={() => setOriginMode("production")}
              className={`px-3 py-1.5 rounded-md transition-colors ${
                originMode === "production"
                  ? "bg-white text-gray-900 shadow-xs border border-gray-200"
                  : "text-gray-600 hover:text-gray-900"
              }`}
            >
              Production URL
            </button>
            <button
              type="button"
              onClick={() => setOriginMode("current")}
              className={`px-3 py-1.5 rounded-md transition-colors ${
                originMode === "current"
                  ? "bg-white text-gray-900 shadow-xs border border-gray-200"
                  : "text-gray-600 hover:text-gray-900"
              }`}
            >
              Current Host
            </button>
          </div>
        </div>
      </div>

      {/* Quick Connection Cards + Security Callout */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-white border border-gray-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Server size={18} className="text-gray-700" />
              <h2 className="text-sm font-semibold text-gray-900">Primary Admin MCP Endpoint</h2>
            </div>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
              <ShieldCheck size={13} />
              OAuth 2.1 + PKCE S256
            </span>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
            <code className="text-sm font-mono text-gray-900 break-all">{adminMcpUrl}</code>
            <CopyButton value={adminMcpUrl} label="Copy URL" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div className="rounded-lg border border-gray-200 p-3 bg-white">
              <p className="text-gray-500 font-medium">Server Name &amp; Tools</p>
              <p className="text-gray-900 font-semibold mt-1">
                toyhourse-admin-mcp ({totalToolCount} tools)
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3 bg-white">
              <p className="text-gray-500 font-medium">Allowed Accounts</p>
              <p className="text-gray-900 font-semibold mt-1">
                Verified Admin &amp; Manager only
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3 bg-white">
              <p className="text-gray-500 font-medium">Customer MCP (Separate)</p>
              <p className="text-gray-700 font-mono truncate mt-1" title={customerMcpUrl}>
                /api/mcp/customer
              </p>
            </div>
          </div>
        </div>

        <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-5 space-y-2.5">
          <div className="flex items-center gap-2 text-amber-900 font-semibold text-sm">
            <Lock size={17} />
            <span>Strict Security Isolation</span>
          </div>
          <ul className="space-y-1.5 text-xs text-amber-900/90 leading-relaxed">
            <li>
              • Public customer signups can <strong>never</strong> obtain{" "}
              <code className="font-mono bg-amber-100 px-1 rounded">mcp:admin</code> scopes.
            </li>
            <li>
              • Every tool execution re-checks live MongoDB user role,{" "}
              <code className="font-mono bg-amber-100 px-1 rounded">isDisabled</code>, and{" "}
              <code className="font-mono bg-amber-100 px-1 rounded">mcpTokenVersion</code>.
            </li>
            <li>
              • Do <strong>not</strong> connect Customer MCP URL when you want store administration
              tools; Admin tools are strictly isolated to{" "}
              <code className="font-mono bg-amber-100 px-1 rounded">/api/mcp/admin</code>.
            </li>
          </ul>
        </div>
      </div>

      {/* Client Setup Guides */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="border-b border-gray-200 px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <BookOpen size={18} className="text-gray-700" />
            <h2 className="text-base font-semibold text-gray-900">
              How to Connect Supported Clients
            </h2>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: "claude", label: "Claude Web / Desktop" },
                { id: "chatgpt", label: "ChatGPT Connector" },
                { id: "cursor", label: "Cursor / VS Code" },
                { id: "claudecode", label: "Claude Code CLI" },
                { id: "curl", label: "cURL / API Test" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  activeTab === tab.id
                    ? "bg-gray-900 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="p-5 sm:p-6 space-y-4">
          {activeTab === "claude" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-lg border border-gray-200 p-4 space-y-2.5">
                  <h3 className="text-sm font-semibold text-gray-900">
                    Option A: Claude Custom Connector (Recommended OAuth 2.1)
                  </h3>
                  <ol className="text-xs text-gray-600 space-y-2 list-decimal list-inside leading-relaxed">
                    <li>
                      Open <strong>Claude</strong> → <strong>Settings</strong> →{" "}
                      <strong>Connectors</strong> → <strong>Add custom connector</strong>.
                    </li>
                    <li>
                      Name: <code className="font-mono bg-gray-100 px-1.5 py-0.5 rounded">ToyHourse Admin MCP</code>
                    </li>
                    <li>
                      Remote MCP server URL:{" "}
                      <code className="font-mono bg-gray-100 px-1.5 py-0.5 rounded break-all">
                        {adminMcpUrl}
                      </code>
                    </li>
                    <li>
                      Click <strong>Connect</strong>. Claude will open{" "}
                      <code className="font-mono bg-gray-100 px-1 rounded">/mcp/admin/authorize</code>.
                    </li>
                    <li>
                      Sign in with your verified ToyHourse <strong>admin</strong> or{" "}
                      <strong>manager</strong> account and approve the requested admin scopes.
                    </li>
                  </ol>
                </div>

                <div className="rounded-lg border border-gray-200 p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-gray-900">
                      Option B: Claude Desktop JSON (`mcp-remote` OAuth Bridge)
                    </h3>
                    <CopyButton value={claudeDesktopOAuthSnippet} small />
                  </div>
                  <p className="text-xs text-gray-500">
                    Add to <code className="font-mono">claude_desktop_config.json</code> if connecting
                    via local OAuth bridge:
                  </p>
                  <pre className="rounded-lg bg-gray-900 text-gray-100 p-3 text-xs font-mono overflow-x-auto">
                    {claudeDesktopOAuthSnippet}
                  </pre>
                </div>
              </div>
            </div>
          )}

          {activeTab === "chatgpt" && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-gray-900">
                ChatGPT Custom MCP Connector Setup (OAuth 2.1 + CIMD + PKCE S256)
              </h3>
              <ol className="text-xs text-gray-600 space-y-2 list-decimal list-inside leading-relaxed">
                <li>
                  In ChatGPT, enable Developer Mode and go to{" "}
                  <strong>Connectors → Create / Add Custom Connector</strong>.
                </li>
                <li>
                  Connector Name:{" "}
                  <code className="font-mono bg-gray-100 px-1.5 py-0.5 rounded">
                    ToyHourse Admin MCP
                  </code>
                </li>
                <li>
                  Connector URL:{" "}
                  <code className="font-mono bg-gray-100 px-1.5 py-0.5 rounded break-all">
                    {adminMcpUrl}
                  </code>
                </li>
                <li>
                  Authentication: <strong>OAuth</strong> (leave Client ID / Secret blank so ChatGPT
                  uses Client ID Metadata Document &amp; Dynamic Client Registration automatically).
                </li>
                <li>
                  Complete sign-in using an active ToyHourse <strong>admin</strong> or{" "}
                  <strong>manager</strong> account (customer accounts will receive HTTP 403).
                </li>
              </ol>
            </div>
          )}

          {activeTab === "cursor" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  Cursor / VS Code `.mcp.json` Configuration
                </h3>
                <CopyButton value={cursorSnippet} />
              </div>
              <p className="text-xs text-gray-600">
                Generate a short-lived Admin Bearer token below, then paste this configuration into
                your project&apos;s <code className="font-mono">.cursor/mcp.json</code> or{" "}
                <code className="font-mono">.vscode/mcp.json</code>.
              </p>
              <pre className="rounded-lg bg-gray-900 text-gray-100 p-4 text-xs font-mono overflow-x-auto">
                {cursorSnippet}
              </pre>
            </div>
          )}

          {activeTab === "claudecode" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  Claude Code CLI HTTP Transport
                </h3>
                <CopyButton value={claudeCodeCommand} />
              </div>
              <p className="text-xs text-gray-600">
                Mint a short-lived token in the generator below and run this command in your
                terminal:
              </p>
              <pre className="rounded-lg bg-gray-900 text-gray-100 p-4 text-xs font-mono overflow-x-auto">
                {claudeCodeCommand}
              </pre>
            </div>
          )}

          {activeTab === "curl" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  Verify MCP Handshake via cURL (`initialize`)
                </h3>
                <CopyButton value={curlInitSnippet} />
              </div>
              <p className="text-xs text-gray-600">
                Tests Streamable HTTP initialization directly against{" "}
                <code className="font-mono">{adminMcpUrl}</code> with your short-lived Admin JWT:
              </p>
              <pre className="rounded-lg bg-gray-900 text-gray-100 p-4 text-xs font-mono overflow-x-auto">
                {curlInitSnippet}
              </pre>
            </div>
          )}
        </div>
      </div>

      {/* Live Token Generator + Discovery Health Check */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Short-lived Token Minting & Revocation */}
        <div className="bg-white border border-gray-200 rounded-xl p-5 sm:p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <KeyRound size={18} className="text-gray-700" />
                <span>Direct Admin Bearer Token (CLI / IDE Testing)</span>
              </h2>
              <p className="text-xs text-gray-500 mt-1">
                Uses <code className="font-mono">POST /api/admin/mcp/token</code> to mint a
                short-lived JWT (60s–900s) for your currently signed-in admin session.
              </p>
            </div>
          </div>

          {statusMessage && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 text-xs ${
                statusMessage.type === "ok"
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                  : "bg-red-50 border-red-200 text-red-800"
              }`}
            >
              {statusMessage.type === "ok" ? (
                <CheckCircle2 size={15} className="shrink-0 mt-0.5" />
              ) : (
                <AlertCircle size={15} className="shrink-0 mt-0.5" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Client Label</label>
              <input
                type="text"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                maxLength={80}
                placeholder="admin-console"
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-xs text-gray-900 focus:border-gray-900 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                Token Lifetime (Max 900s / 15m)
              </label>
              <select
                value={ttlSeconds}
                onChange={(e) => setTtlSeconds(Number(e.target.value))}
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-xs text-gray-900 focus:border-gray-900 focus:outline-none"
              >
                <option value={300}>5 minutes (300s)</option>
                <option value={600}>10 minutes (600s)</option>
                <option value={900}>15 minutes (900s)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">
              Requested Admin Scopes
            </label>
            <div className="flex flex-wrap gap-1.5">
              {ADMIN_SCOPES.map((item) => {
                const checked = selectedScopes.includes(item.scope);
                return (
                  <button
                    key={item.scope}
                    type="button"
                    onClick={() => toggleScope(item.scope)}
                    className={`px-2.5 py-1 rounded-md text-xs font-mono border transition-colors ${
                      checked
                        ? "bg-gray-900 text-white border-gray-900"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {item.scope}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleMintToken}
              disabled={minting}
              className="inline-flex items-center gap-2 rounded-md bg-gray-900 px-4 py-2 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50 transition-colors"
            >
              <Terminal size={14} />
              <span>{minting ? "Minting..." : "Generate Admin Token"}</span>
            </button>

            <button
              type="button"
              onClick={handleRevokeAllTokens}
              disabled={revoking}
              className="inline-flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50 transition-colors"
            >
              <Trash2 size={14} />
              <span>{revoking ? "Revoking..." : "Revoke All My MCP Tokens"}</span>
            </button>
          </div>

          {mintedToken && (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-gray-800">
                  Minted Bearer Token (JTI: {mintedToken.jti.slice(0, 12)}...)
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    className="inline-flex items-center gap-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-100"
                  >
                    {showToken ? <EyeOff size={13} /> : <Eye size={13} />}
                    <span>{showToken ? "Hide" : "Reveal"}</span>
                  </button>
                  <CopyButton value={mintedToken.access_token} label="Copy Token" small />
                </div>
              </div>
              <div className="rounded bg-gray-900 text-gray-100 px-3 py-2 text-xs font-mono break-all">
                {showToken
                  ? mintedToken.access_token
                  : `${mintedToken.access_token.slice(0, 24)}••••••••••••••••••••${mintedToken.access_token.slice(-12)}`}
              </div>
              <p className="text-[11px] text-gray-500">
                Scope: <code className="font-mono">{mintedToken.scope}</code> • Expires in{" "}
                {mintedToken.expires_in}s
              </p>
            </div>
          )}
        </div>

        {/* Live Discovery & Endpoint Verification */}
        <div className="bg-white border border-gray-200 rounded-xl p-5 sm:p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <Activity size={18} className="text-gray-700" />
                <span>OAuth Discovery &amp; Gateway Diagnostics</span>
              </h2>
              <p className="text-xs text-gray-500 mt-1">
                Probes well-known metadata documents and verifies unauthenticated HTTP 401
                <code className="font-mono"> WWW-Authenticate</code> challenge on this host.
              </p>
            </div>

            <button
              type="button"
              onClick={handleRunDiscoveryCheck}
              disabled={checkingDiscovery}
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 shrink-0"
            >
              <RefreshCw size={13} className={checkingDiscovery ? "animate-spin" : ""} />
              <span>{checkingDiscovery ? "Checking..." : "Run Check"}</span>
            </button>
          </div>

          {discoveryResults ? (
            <div className="space-y-2.5">
              {discoveryResults.map((res) => (
                <div
                  key={res.url}
                  className={`rounded-lg border p-3 text-xs space-y-1 ${
                    res.ok
                      ? "border-emerald-200 bg-emerald-50/50"
                      : "border-red-200 bg-red-50/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-gray-900 flex items-center gap-1.5">
                      {res.ok ? (
                        <CheckCircle2 size={14} className="text-emerald-600" />
                      ) : (
                        <ShieldAlert size={14} className="text-red-600" />
                      )}
                      {res.name}
                    </span>
                    <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-white border border-gray-200">
                      HTTP {res.status}
                    </span>
                  </div>
                  <p className="text-gray-600 break-all font-mono text-[11px]">{res.url}</p>
                  <p className="text-gray-700">{res.detail}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-gray-200 p-4 text-xs text-gray-500">
              Click <strong>Run Check</strong> to validate{" "}
              <code className="font-mono">/.well-known/oauth-protected-resource/api/mcp/admin</code>,{" "}
              <code className="font-mono">/.well-known/oauth-authorization-server/api/mcp/admin</code>,
              and <code className="font-mono">POST /api/mcp/admin</code> on this host.
            </div>
          )}

          {/* Required Environment Variables */}
          <div className="pt-2 border-t border-gray-100 space-y-2">
            <h3 className="text-xs font-semibold text-gray-900">
              Required Production Environment Variables
            </h3>
            <div className="grid grid-cols-1 gap-1.5 text-xs font-mono text-gray-700 bg-gray-50 border border-gray-200 rounded-lg p-3">
              <div>NEXT_PUBLIC_SITE_URL=https://toyhourse.shop</div>
              <div>NEXTAUTH_URL=https://toyhourse.shop</div>
              <div>MCP_ISSUER_URL=https://toyhourse.shop</div>
              <div>MCP_ALLOWED_HOSTS=toyhourse.shop,www.toyhourse.shop</div>
              <div className="text-gray-500">
                # Optional dedicated signing keys (defaults to HKDF from NEXTAUTH/JWT secret):
              </div>
              <div>MCP_ADMIN_JWT_SECRET=&lt;32+ char secret&gt;</div>
            </div>
          </div>
        </div>
      </div>

      {/* OAuth 2.1 Endpoints Reference Table */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="border-b border-gray-200 px-5 py-4">
          <h2 className="text-base font-semibold text-gray-900">
            Admin MCP Endpoints &amp; OAuth 2.1 Discovery URLs
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-gray-50 border-b border-gray-200 text-gray-600">
              <tr>
                <th className="px-4 py-3 font-medium">Purpose</th>
                <th className="px-4 py-3 font-medium">Methods</th>
                <th className="px-4 py-3 font-medium">URL</th>
                <th className="px-4 py-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {oauthEndpoints.map((ep) => (
                <tr key={ep.label} className="hover:bg-gray-50/70">
                  <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">
                    {ep.label}
                  </td>
                  <td className="px-4 py-3 font-mono text-gray-600 whitespace-nowrap">
                    {ep.method}
                  </td>
                  <td className="px-4 py-3 font-mono text-gray-800 break-all">{ep.url}</td>
                  <td className="px-4 py-3 text-right">
                    <CopyButton value={ep.url} small />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Scopes Matrix */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="border-b border-gray-200 px-5 py-4">
          <h2 className="text-base font-semibold text-gray-900">Admin MCP OAuth Scopes</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            Supported auth methods: <code className="font-mono">none</code> (PKCE S256),{" "}
            <code className="font-mono">client_secret_post</code>,{" "}
            <code className="font-mono">client_secret_basic</code>, and{" "}
            <code className="font-mono">private_key_jwt</code> (CIMD).
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 p-5">
          {ADMIN_SCOPES.map((item) => (
            <div key={item.scope} className="rounded-lg border border-gray-200 p-3 space-y-1">
              <code className="text-xs font-mono font-semibold text-gray-900">{item.scope}</code>
              <p className="text-xs text-gray-600 leading-relaxed">{item.purpose}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Registered Tools Catalog */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="border-b border-gray-200 px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900">
              Available Admin MCP Tools ({totalToolCount})
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Every tool registered on <code className="font-mono">toyhourse-admin-mcp</code> with
              its required OAuth scope.
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search
              size={15}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
            />
            <input
              type="text"
              value={toolSearch}
              onChange={(e) => setToolSearch(e.target.value)}
              placeholder="Filter tools (e.g. steadfast, stock)..."
              className="w-full rounded-md border border-gray-300 bg-white pl-9 pr-3 py-1.5 text-xs text-gray-900 focus:border-gray-900 focus:outline-none"
            />
          </div>
        </div>

        <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredToolGroups.map((group) => (
            <div key={group.group} className="rounded-lg border border-gray-200 p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">{group.group}</h3>
                <span className="text-[11px] font-mono bg-gray-100 text-gray-700 px-2 py-0.5 rounded">
                  {group.scope}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {group.tools.map((tool) => (
                  <code
                    key={tool}
                    className="text-[11px] font-mono bg-gray-50 border border-gray-200 text-gray-800 px-2 py-0.5 rounded"
                  >
                    {tool}
                  </code>
                ))}
              </div>
            </div>
          ))}
        </div>

        {filteredToolGroups.length === 0 && (
          <div className="px-5 pb-6 text-xs text-gray-500">
            No Admin MCP tools matched &ldquo;{toolSearch}&rdquo;.
          </div>
        )}
      </div>

      {/* Troubleshooting */}
      <div className="bg-white border border-gray-200 rounded-xl p-5 sm:p-6 space-y-3">
        <h2 className="text-base font-semibold text-gray-900">Troubleshooting Quick Reference</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-gray-600">
          <div className="rounded-lg border border-gray-200 p-3.5 space-y-1">
            <p className="font-semibold text-gray-900">
              Client shows &ldquo;Signed in, then refused request&rdquo;
            </p>
            <p>
              Verify <code className="font-mono">MCP_ALLOWED_HOSTS</code> includes both apex and
              www domains (<code className="font-mono">toyhourse.shop,www.toyhourse.shop</code>), and
              ensure the connector URL uses canonical{" "}
              <code className="font-mono">https://toyhourse.shop/api/mcp/admin</code> without cross-host
              redirects that strip <code className="font-mono">Authorization</code> headers.
            </p>
          </div>
          <div className="rounded-lg border border-gray-200 p-3.5 space-y-1">
            <p className="font-semibold text-gray-900">HTTP 403 Forbidden during OAuth / Tool Call</p>
            <p>
              Confirm your logged-in ToyHourse user has <code className="font-mono">role: &quot;admin&quot;</code>{" "}
              or <code className="font-mono">role: &quot;manager&quot;</code> in MongoDB and{" "}
              <code className="font-mono">isDisabled</code> is false. Tokens from{" "}
              <code className="font-mono">/api/mcp/customer</code> are rejected by Admin MCP.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
