import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminAnalyticsRangeInputSchema,
  AdminDailySalesInputSchema,
  AdminMonthlySalesInputSchema,
  AdminTopProductsInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminSalesSummaryService,
  adminDailySalesService,
  adminMonthlySalesService,
  adminTopProductsService,
  adminInventorySummaryService,
  adminOrderStatisticsService,
  adminRevenueReportService,
  adminPendingOrdersReportService,
} from '@/lib/mcp/services/admin';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerAnalyticsTools(server: McpServer): void {
  server.registerTool(
    'admin_sales_summary',
    {
      title: 'Admin: Sales Summary',
      description:
        'Administrator KPI summary distinguishing gross revenue, discounts, cancelled orders, shipping, and net revenue.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminSalesSummaryService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_sales_summary');
      }
    }
  );

  server.registerTool(
    'admin_daily_sales',
    {
      title: 'Admin: Daily Sales',
      description: 'Daily order count, gross revenue, discounts, shipping, and net revenue breakdown.',
      inputSchema: AdminDailySalesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDailySalesInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDailySalesService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_daily_sales');
      }
    }
  );

  server.registerTool(
    'admin_monthly_sales',
    {
      title: 'Admin: Monthly Sales',
      description: 'Monthly rolled-up sales, discounts, shipping, and net revenue metrics.',
      inputSchema: AdminMonthlySalesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminMonthlySalesInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminMonthlySalesService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_monthly_sales');
      }
    }
  );

  server.registerTool(
    'admin_top_products',
    {
      title: 'Admin: Top Selling Products',
      description: 'Administrator analytics of top selling products by units and revenue.',
      inputSchema: AdminTopProductsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminTopProductsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminTopProductsService(args));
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminInventorySummaryService());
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminOrderStatisticsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_order_statistics');
      }
    }
  );

  server.registerTool(
    'admin_revenue_report',
    {
      title: 'Admin: Revenue Report',
      description: 'Administrator daily revenue, shipping, and discount breakdown over the selected period.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminRevenueReportService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_revenue_report');
      }
    }
  );

  server.registerTool(
    'admin_pending_orders_report',
    {
      title: 'Admin: Pending Orders Report',
      description: 'Summary of unfulfilled and processing orders plus oldest pending orders queue.',
      inputSchema: EmptyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:analytics');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminPendingOrdersReportService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_pending_orders_report');
      }
    }
  );
}
