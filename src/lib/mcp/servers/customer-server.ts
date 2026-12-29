import { McpServer, createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { logger } from '@/lib/logger';
import type { McpPrincipal } from '@/lib/mcp/context';
import { registerProductTools } from '@/lib/mcp/tools/products';
import { registerCategoryTools } from '@/lib/mcp/tools/categories';
import { registerInventoryTools } from '@/lib/mcp/tools/inventory';
import {
  registerCustomerAuthTools,
  registerCustomerTools,
} from '@/lib/mcp/tools/customer';
import { registerCartTools } from '@/lib/mcp/tools/cart';
import { registerOrderTools } from '@/lib/mcp/tools/orders';
import { registerStoreResources } from '@/lib/mcp/resources/store';
import { registerPolicyResources } from '@/lib/mcp/resources/policies';
import { registerCategoryResources } from '@/lib/mcp/resources/categories';
import { registerShoppingPrompts } from '@/lib/mcp/prompts/shopping';
import { registerProductComparisonPrompts } from '@/lib/mcp/prompts/product-comparison';
import { registerCustomerSupportPrompts } from '@/lib/mcp/prompts/customer-support';

export const CUSTOMER_MCP_SERVER_INFO = {
  name: 'toyhourse-customer-mcp',
  version: '2.0.0',
} as const;

export const CUSTOMER_MCP_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export const CUSTOMER_PROTECTED_TOOLS = new Set<string>([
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
]);

export function isVerifiedCustomerServerAuthInfo(authInfo?: AuthInfo): boolean {
  const principal = authInfo?.extra?.principal as McpPrincipal | undefined;
  if (!principal || !principal.userId || !principal.email) {
    return false;
  }
  return principal.serverTarget !== 'admin';
}

/**
 * Independent Shopping Assistant CUSTOMER MCP Server (`https://toyhourse.shop/api/mcp/customer`).
 * STRICT SECURITY INVARIANT: Never registers any Admin tools, product mutation tools,
 * image management tools, or admin authorization paths.
 */
export function createToyHourseCustomerMcpServer(authInfo?: AuthInfo): McpServer {
  const isAuthenticated = isVerifiedCustomerServerAuthInfo(authInfo);

  const server = new McpServer(
    {
      name: CUSTOMER_MCP_SERVER_INFO.name,
      version: CUSTOMER_MCP_SERVER_INFO.version,
    },
    {
      instructions:
        'ToyHourse Customer Shopping Assistant MCP Server (https://toyhourse.shop/api/mcp/customer). Helps shoppers register/verify customer accounts, discover products, manage their shopping cart, preview checkout totals, and place confirmed Cash on Delivery orders.',
    }
  );

  // Public product discovery + customer registration / login onboarding + tracking
  registerCustomerAuthTools(server);
  registerProductTools(server);
  registerCategoryTools(server);
  registerInventoryTools(server, false); // Strict: NEVER register admin low-stock tool
  registerOrderTools(server, isAuthenticated);

  // Authenticated customer profile & persistent cart tools
  if (isAuthenticated) {
    registerCustomerTools(server);
    registerCartTools(server);
  }

  // Store Policies, Catalog Resources & Shopping Prompts
  registerStoreResources(server);
  registerPolicyResources(server);
  registerCategoryResources(server);
  registerShoppingPrompts(server);
  registerProductComparisonPrompts(server);
  registerCustomerSupportPrompts(server);

  return server;
}

export const toyHourseCustomerMcpHandler = createMcpHandler(
  (ctx) => createToyHourseCustomerMcpServer(ctx?.authInfo),
  {
    legacy: 'stateless',
    responseMode: 'auto',
    maxRequestBodySize: CUSTOMER_MCP_MAX_BODY_BYTES,
    onerror: (error) => {
      logger.error('[Customer MCP HTTP Handler Error]', error);
    },
  }
);
