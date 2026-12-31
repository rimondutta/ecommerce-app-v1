import { McpServer, createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { logger } from '@/lib/logger';
import type { McpPrincipal } from '@/lib/mcp/context';
import { registerAdminProductTools } from '@/lib/mcp/tools/admin-products';
import { registerAdminImageTools } from '@/lib/mcp/tools/admin-images';
import { registerAdminInventoryTools } from '@/lib/mcp/tools/admin-inventory';
import { registerAdminOrderTools } from '@/lib/mcp/tools/admin-orders';
import { registerAdminCustomerTools } from '@/lib/mcp/tools/admin-customers';
import { registerAnalyticsTools } from '@/lib/mcp/tools/analytics';
import { registerAdminDashboardTools } from '@/lib/mcp/tools/admin-dashboard';
import { registerStoreResources } from '@/lib/mcp/resources/store';
import { registerCategoryResources } from '@/lib/mcp/resources/categories';

export const ADMIN_MCP_SERVER_INFO = {
  name: 'toyhourse-admin-mcp',
  version: '2.0.0',
} as const;

export const ADMIN_MCP_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export function isVerifiedAdminServerAuthInfo(authInfo?: AuthInfo): boolean {
  const principal = authInfo?.extra?.principal as McpPrincipal | undefined;
  if (!principal || !principal.userId || !principal.email) {
    return false;
  }
  if (principal.serverTarget === 'customer') {
    return false;
  }
  const isStaff = principal.role === 'admin' || principal.role === 'manager';
  const hasAdminScope = principal.scopes.some((s) => s.startsWith('mcp:admin'));
  return isStaff && hasAdminScope;
}

/**
 * Independent Store Management ADMIN MCP Server (`https://toyhourse.shop/api/mcp/admin`).
 * Registers exclusively Administrator store management tools (Products, Images, Orders, Inventory, Customers, Analytics).
 * Unauthenticated or non-admin callers receive an empty/challenge-gated surface.
 */
export function createToyHourseAdminMcpServer(authInfo?: AuthInfo): McpServer {
  const server = new McpServer(
    {
      name: ADMIN_MCP_SERVER_INFO.name,
      version: ADMIN_MCP_SERVER_INFO.version,
    },
    {
      instructions:
        'ToyHourse Store Management Admin MCP Server (https://toyhourse.shop/api/mcp/admin). Full Admin Dashboard control for verified ToyHourse administrators: products, Cloudinary images, orders & Steadfast courier dispatch/sync, inventory, customers, analytics, categories, variations, coupons, reviews, blogs, navigation menu, shipping/payment/pixel/AI settings, staff access, and audit logs.',
    }
  );

  if (isVerifiedAdminServerAuthInfo(authInfo)) {
    registerAdminProductTools(server);
    registerAdminImageTools(server);
    registerAdminInventoryTools(server);
    registerAdminOrderTools(server);
    registerAdminCustomerTools(server);
    registerAnalyticsTools(server);
    registerAdminDashboardTools(server);
    registerStoreResources(server);
    registerCategoryResources(server);
  }

  return server;
}

export const toyHourseAdminMcpHandler = createMcpHandler(
  (ctx) => createToyHourseAdminMcpServer(ctx?.authInfo),
  {
    legacy: 'stateless',
    responseMode: 'auto',
    maxRequestBodySize: ADMIN_MCP_MAX_BODY_BYTES,
    onerror: (error) => {
      logger.error('[Admin MCP HTTP Handler Error]', error);
    },
  }
);
