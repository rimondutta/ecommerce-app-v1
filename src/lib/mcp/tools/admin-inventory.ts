import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminUpdateStockInputSchema,
  AdminAdjustInventoryInputSchema,
  AdminProductIdInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminUpdateStockService,
  adminAdjustInventoryService,
  adminGetInventoryService,
} from '@/lib/mcp/services/inventory';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerAdminInventoryTools(server: McpServer): void {
  server.registerTool(
    'admin_get_inventory',
    {
      title: 'Admin: Get Product Inventory',
      description:
        'Administrator tool to inspect product/variant stock levels and recent inventory audit logs.',
      inputSchema: AdminProductIdInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminProductIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminGetInventoryService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_inventory');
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
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminUpdateStockInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminUpdateStockService(principal, args);
        return toToolSuccessResult(result);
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
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminAdjustInventoryInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminAdjustInventoryService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_adjust_inventory');
      }
    }
  );
}

