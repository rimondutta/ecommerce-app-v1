import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminAnalyticsRangeInputSchema,
  AdminTopProductsInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminSalesSummaryService,
  adminTopProductsService,
  adminInventorySummaryService,
  adminOrderStatisticsService,
  adminRevenueReportService,
} from '@/lib/mcp/services/admin';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerAnalyticsTools(server: McpServer): void {
  server.registerTool(
    'admin_sales_summary',
    {
      title: 'Admin: Sales Summary',
      description: 'Administrator KPI summary of orders, gross/paid revenue, and average order value.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminSalesSummaryService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_sales_summary');
      }
    }
  );

  server.registerTool(
    'admin_top_products',
    {
      title: 'Admin: Top Selling Products',
      description: 'Administrator analytics of top selling products by units and revenue.',
      inputSchema: AdminTopProductsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminTopProductsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminTopProductsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_top_products');
      }
    }
  );

  server.registerTool(
    'admin_inventory_summary',
    {
      title: 'Admin: Inventory Summary',
      description:
        'Administrator overview of catalog size, out-of-stock count, low-stock count, and stock valuation.',
      inputSchema: EmptyInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminInventorySummaryService();
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_inventory_summary');
      }
    }
  );

  server.registerTool(
    'admin_order_statistics',
    {
      title: 'Admin: Order Statistics',
      description: 'Administrator breakdown of orders grouped by fulfillment status and payment method.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminOrderStatisticsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_order_statistics');
      }
    }
  );

  server.registerTool(
    'admin_revenue_report',
    {
      title: 'Admin: Daily Revenue Report',
      description: 'Administrator daily revenue, shipping, and discount breakdown over the selected period.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminRevenueReportService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_revenue_report');
      }
    }
  );
}

