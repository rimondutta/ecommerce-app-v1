import { McpServer, createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { logger } from '@/lib/logger';
import type { McpPrincipal } from '@/lib/mcp/context';
import { registerProductTools } from '@/lib/mcp/tools/products';
import { registerCategoryTools } from '@/lib/mcp/tools/categories';
import { registerInventoryTools } from '@/lib/mcp/tools/inventory';
import { registerCustomerTools } from '@/lib/mcp/tools/customer';
import { registerCartTools } from '@/lib/mcp/tools/cart';
import { registerOrderTools } from '@/lib/mcp/tools/orders';
import { registerAdminProductTools } from '@/lib/mcp/tools/admin-products';
import { registerAdminImageTools } from '@/lib/mcp/tools/admin-images';
import { registerAdminInventoryTools } from '@/lib/mcp/tools/admin-inventory';
import { registerAdminOrderTools } from '@/lib/mcp/tools/admin-orders';
import { registerAdminCustomerTools } from '@/lib/mcp/tools/admin-customers';
import { registerAnalyticsTools } from '@/lib/mcp/tools/analytics';
import { registerStoreResources } from '@/lib/mcp/resources/store';
import { registerPolicyResources } from '@/lib/mcp/resources/policies';
import { registerCategoryResources } from '@/lib/mcp/resources/categories';
import { registerShoppingPrompts } from '@/lib/mcp/prompts/shopping';
import { registerProductComparisonPrompts } from '@/lib/mcp/prompts/product-comparison';
import { registerCustomerSupportPrompts } from '@/lib/mcp/prompts/customer-support';

export const MCP_SERVER_INFO = {
  name: 'toyhourse-ecommerce-mcp',
  version: '1.1.0',
} as const;

export const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB

/**
 * Tools that strictly require an authenticated Bearer JWT on HTTP requests.
 * Any tool starting with `admin_` or listed here triggers an RFC 9728 OAuth 2.1 challenge.
 */
export const PROTECTED_MCP_TOOLS = new Set<string>([
  'get_my_profile',
  'update_my_profile',
  'get_my_orders',
  'get_my_order',
  'get_my_cart',
  'add_to_cart',
  'update_cart_item',
  'remove_from_cart',
  'clear_my_cart',
  'preview_order',
  'create_order',
  'get_order_status',
  'get_order_details',
  'cancel_order',
  'get_low_stock_products',
]);

export function isAdminMcpTool(toolName: string): boolean {
  return toolName.startsWith('admin_') || toolName === 'get_low_stock_products';
}

export function isProtectedMcpTool(toolName: string): boolean {
  return isAdminMcpTool(toolName) || PROTECTED_MCP_TOOLS.has(toolName);
}

/**
 * Returns true strictly when AuthInfo carries a server-verified DB admin/manager principal
 * holding the `mcp:admin` scope.
 */
export function isVerifiedAdminAuthInfo(authInfo?: AuthInfo): boolean {
  const principal = authInfo?.extra?.principal as McpPrincipal | undefined;
  if (!principal || !principal.userId || !principal.email) {
    return false;
  }
  const isStaffRole = principal.role === 'admin' || principal.role === 'manager';
  return isStaffRole && principal.scopes.includes('mcp:admin');
}

export function isVerifiedCustomerAuthInfo(authInfo?: AuthInfo): boolean {
  const principal = authInfo?.extra?.principal as McpPrincipal | undefined;
  return Boolean(principal?.userId && principal?.email);
}

/**
 * Constructs a fresh stateless McpServer instance scoped cleanly to the verified caller's privileges.
 * Admin tools are NEVER registered or exposed in `tools/list` to unauthenticated or customer-only sessions.
 */
export function createToyHourseMcpServer(authInfo?: AuthInfo): McpServer {
  const allowAdminTools = isVerifiedAdminAuthInfo(authInfo);
  const allowCustomerTools = isVerifiedCustomerAuthInfo(authInfo);

  const server = new McpServer(
    {
      name: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
    },
    {
      instructions:
        'ToyHourse E-Commerce MCP Server (https://toyhourse.shop). Use catalog tools for live prices and availability, store:// resources for official policies, and authenticated OAuth 2.1 tokens for customer or admin operations.',
    }
  );

  // Public Catalog Tools (available to all sessions)
  registerProductTools(server);
  registerCategoryTools(server);
  registerInventoryTools(server, allowAdminTools);

  // Order tools (`track_order` public; order preview/create/cancel only when authenticated)
  registerOrderTools(server, allowCustomerTools);

  if (allowCustomerTools) {
    registerCustomerTools(server);
    registerCartTools(server);
  }

  // Strictly Admin Tools: NEVER exposed to unauthenticated or customer-only sessions
  if (allowAdminTools) {
    registerAdminProductTools(server);
    registerAdminImageTools(server);
    registerAdminInventoryTools(server);
    registerAdminOrderTools(server);
    registerAdminCustomerTools(server);
    registerAnalyticsTools(server);
  }

  // Store Resources & Prompts
  registerStoreResources(server);
  registerPolicyResources(server);
  registerCategoryResources(server);
  registerShoppingPrompts(server);
  registerProductComparisonPrompts(server);
  registerCustomerSupportPrompts(server);

  return server;
}

/**
 * Stateless Streamable HTTP handler scoped per-request to `ctx.authInfo`.
 */
export const toyHourseMcpHandler = createMcpHandler(
  (ctx) => createToyHourseMcpServer(ctx?.authInfo),
  {
    legacy: 'stateless',
    responseMode: 'auto',
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: (error) => {
      logger.error('[MCP HTTP Handler Error]', error);
    },
  }
);
