import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminUpdateStockInputSchema,
  AdminAdjustInventoryInputSchema,
  AdminProductIdInputSchema,
  LowStockInputSchema,
  AdminOutOfStockInputSchema,
  AdminBulkUpdateStockInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminUpdateStockService,
  adminAdjustInventoryService,
  adminGetInventoryService,
  getLowStockProductsService,
  adminGetOutOfStockProductsService,
  adminInventoryReportService,
  adminBulkUpdateStockService,
} from '@/lib/mcp/services/inventory';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const InventoryReportInputSchema = z.object({
  threshold: z.number().int().min(1).max(100).default(5),
});

export function registerAdminInventoryTools(server: McpServer): void {
  server.registerTool(
    'admin_get_inventory',
    {
      title: 'Admin: Get Product Inventory',
      description:
        'Administrator tool to inspect product/variant stock levels and recent inventory audit logs.',
      inputSchema: AdminProductIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminProductIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetInventoryService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_inventory');
      }
    }
  );

  server.registerTool(
    'admin_get_low_stock_products',
    {
      title: 'Admin: Get Low Stock Products',
      description: 'Lists products and variants with stock at or below threshold.',
      inputSchema: LowStockInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof LowStockInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await getLowStockProductsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_low_stock_products');
      }
    }
  );

  server.registerTool(
    'admin_get_out_of_stock_products',
    {
      title: 'Admin: Get Out of Stock Products',
      description: 'Lists products and active variants currently at 0 stock.',
      inputSchema: AdminOutOfStockInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminOutOfStockInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetOutOfStockProductsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_out_of_stock_products');
      }
    }
  );

  server.registerTool(
    'admin_inventory_report',
    {
      title: 'Admin: Restocking & Inventory Report',
      description:
        'Generates a restocking report listing out-of-stock and low-stock products with suggested restock quantities.',
      inputSchema: InventoryReportInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof InventoryReportInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminInventoryReportService(args.threshold));
      } catch (err) {
        return toToolErrorResult(err, 'admin_inventory_report');
      }
    }
  );

  server.registerTool(
    'admin_update_stock',
    {
      title: 'Admin: Set Exact Stock',
      description:
        'Administrator tool to set exact stock count for a product or variant with audit logging.',
      inputSchema: AdminUpdateStockInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateStockInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateStockService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_stock');
      }
    }
  );

  server.registerTool(
    'admin_adjust_inventory',
    {
      title: 'Admin: Adjust Inventory Delta',
      description:
        'Administrator tool to atomically increment or decrement stock safely without allowing negative inventory.',
      inputSchema: AdminAdjustInventoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminAdjustInventoryInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminAdjustInventoryService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_adjust_inventory');
      }
    }
  );

  server.registerTool(
    'admin_bulk_update_stock',
    {
      title: 'Admin: Bulk Update Stock',
      description:
        'Updates stock across multiple products/variants atomically with per-item success/failure results.',
      inputSchema: AdminBulkUpdateStockInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminBulkUpdateStockInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:inventory');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminBulkUpdateStockService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_bulk_update_stock');
      }
    }
  );
}
