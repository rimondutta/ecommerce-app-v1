import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  CheckStockInputSchema,
  AvailableProductsInputSchema,
  LowStockInputSchema,
} from '@/lib/mcp/schemas';
import {
  checkStockService,
  getAvailableProductsService,
  getLowStockProductsService,
} from '@/lib/mcp/services/inventory';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerInventoryTools(server: McpServer, includeAdminTools = false): void {
  server.registerTool(
    'check_stock',
    {
      title: 'Check Real-Time Stock',
      description:
        'Check authoritative real-time inventory in MongoDB for a product or specific variant.',
      inputSchema: CheckStockInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof CheckStockInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await checkStockService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'check_stock');
      }
    }
  );

  server.registerTool(
    'get_available_products',
    {
      title: 'List Available Products',
      description:
        'List currently published and in-stock products available for immediate purchase.',
      inputSchema: AvailableProductsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AvailableProductsInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await getAvailableProductsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_available_products');
      }
    }
  );

  if (includeAdminTools) {
    server.registerTool(
      'get_low_stock_products',
      {
        title: 'Get Low Stock Products (Admin)',
        description:
          'Admin-only tool to inspect products and active variants whose stock is at or below the threshold.',
        inputSchema: LowStockInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args: z.infer<typeof LowStockInputSchema>, ctx: ServerContext) => {
        try {
          requireAdminPrincipal(ctx);
          await enforceContextRateLimit(ctx, 'admin');
          const result = await getLowStockProductsService(args);
          return toToolSuccessResult(result);
        } catch (err) {
          return toToolErrorResult(err, 'get_low_stock_products');
        }
      }
    );
  }
}
