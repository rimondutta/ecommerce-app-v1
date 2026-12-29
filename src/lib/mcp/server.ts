import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { logger } from '@/lib/logger';
import { registerProductTools } from '@/lib/mcp/tools/products';
import { registerCategoryTools } from '@/lib/mcp/tools/categories';
import { registerInventoryTools } from '@/lib/mcp/tools/inventory';
import { registerCustomerTools } from '@/lib/mcp/tools/customer';
import { registerCartTools } from '@/lib/mcp/tools/cart';
import { registerOrderTools } from '@/lib/mcp/tools/orders';
import { registerAdminProductTools } from '@/lib/mcp/tools/admin-products';
import { registerAdminInventoryTools } from '@/lib/mcp/tools/admin-inventory';
import { registerAdminOrderTools } from '@/lib/mcp/tools/admin-orders';
import { registerAnalyticsTools } from '@/lib/mcp/tools/analytics';
import { registerStoreResources } from '@/lib/mcp/resources/store';
import { registerPolicyResources } from '@/lib/mcp/resources/policies';
import { registerCategoryResources } from '@/lib/mcp/resources/categories';
import { registerShoppingPrompts } from '@/lib/mcp/prompts/shopping';
import { registerProductComparisonPrompts } from '@/lib/mcp/prompts/product-comparison';
import { registerCustomerSupportPrompts } from '@/lib/mcp/prompts/customer-support';

export const MCP_SERVER_INFO = {
  name: 'toyhourse-ecommerce-mcp',
  version: '1.0.0',
} as const;

export const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB

/**
 * Tools that strictly require an authenticated Bearer JWT on HTTP requests.
 * Unauthenticated HTTP calls to these tools trigger an RFC 9728 OAuth 2.1 challenge.
 */
export const PROTECTED_MCP_TOOLS = new Set<string>([
  'get_my_profile',
  'get_my_orders',
  'get_my_order',
  'get_my_cart',
  'add_to_cart',
  'update_cart_item',
  'remove_from_cart',
  'create_order',
  'get_order_status',
  'get_order_details',
  'cancel_order',
  'get_low_stock_products',
  'admin_get_inventory',
  'admin_update_stock',
  'admin_adjust_inventory',
  'admin_create_product',
  'admin_update_product',
  'admin_delete_product',
  'admin_publish_product',
  'admin_unpublish_product',
  'admin_list_orders',
  'admin_get_order',
  'admin_update_order_status',
  'admin_cancel_order',
  'admin_sales_summary',
  'admin_top_products',
  'admin_inventory_summary',
  'admin_order_statistics',
  'admin_revenue_report',
]);

/**
 * Constructs a fresh stateless McpServer instance with all ToyHourse tools, resources, and prompts.
 */
export function createToyHourseMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
    },
    {
      instructions:
        'ToyHourse E-Commerce MCP Server (https://toyhourse.shop). Use catalog tools for live prices and availability, store:// resources for official shipping/return/payment policies, and authenticated OAuth 2.1 tokens for customer cart/order operations.',
    }
  );

  // Public & Admin-guarded Tools
  registerProductTools(server);
  registerCategoryTools(server);
  registerInventoryTools(server);
  registerCustomerTools(server);
  registerCartTools(server);
  registerOrderTools(server);
  registerAdminProductTools(server);
  registerAdminInventoryTools(server);
  registerAdminOrderTools(server);
  registerAnalyticsTools(server);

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
 * Stateless Streamable HTTP handler optimized for Vercel Serverless Functions.
 */
export const toyHourseMcpHandler = createMcpHandler(
  () => createToyHourseMcpServer(),
  {
    legacy: 'stateless',
    responseMode: 'auto',
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: (error) => {
      logger.error('[MCP HTTP Handler Error]', error);
    },
  }
);

