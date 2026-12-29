import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminListOrdersInputSchema,
  AdminSearchOrdersInputSchema,
  AdminGetPendingOrdersInputSchema,
  OrderIdInputSchema,
  AdminUpdateOrderStatusInputSchema,
  AdminOrderTransitionInputSchema,
  AdminShipOrderInputSchema,
  AdminDeliverOrderInputSchema,
  AdminAnalyticsRangeInputSchema,
  CancelOrderInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminListOrdersService,
  adminSearchOrdersService,
  adminGetPendingOrdersService,
  adminGetOrderService,
  adminGetOrderHistoryService,
  adminUpdateOrderStatusService,
  adminConfirmOrderService,
  adminProcessOrderService,
  adminShipOrderService,
  adminDeliverOrderService,
  adminCancelOrderService,
  adminOrderStatisticsService,
} from '@/lib/mcp/services/admin';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerAdminOrderTools(server: McpServer): void {
  server.registerTool(
    'admin_list_orders',
    {
      title: 'Admin: List Orders',
      description:
        'Administrator tool to list orders with filters for fulfillment, payment, and courier status.',
      inputSchema: AdminListOrdersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListOrdersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListOrdersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_orders');
      }
    }
  );

  server.registerTool(
    'admin_search_orders',
    {
      title: 'Admin: Search Orders',
      description:
        'Search orders by Order ID, Invoice Number (e.g. TH-1005 / INV-...), short ID, tracking ID, customer name, email, or phone.',
      inputSchema: AdminSearchOrdersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminSearchOrdersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminSearchOrdersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_search_orders');
      }
    }
  );

  server.registerTool(
    'admin_get_pending_orders',
    {
      title: 'Admin: Get Pending Orders',
      description: 'List unfulfilled and processing orders requiring fulfillment action.',
      inputSchema: AdminGetPendingOrdersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminGetPendingOrdersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetPendingOrdersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_pending_orders');
      }
    }
  );

  server.registerTool(
    'admin_get_order',
    {
      title: 'Admin: Get Order',
      description:
        'Administrator tool to inspect order details, shipping address, courier details, and tracking timeline.',
      inputSchema: OrderIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetOrderService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_order');
      }
    }
  );

  server.registerTool(
    'admin_get_order_details',
    {
      title: 'Admin: Get Order Details',
      description: 'Detailed view of ordered items, totals, customer shipping details, and courier state.',
      inputSchema: OrderIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetOrderService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_order_details');
      }
    }
  );

  server.registerTool(
    'admin_get_order_history',
    {
      title: 'Admin: Get Order History',
      description: 'Returns tracking timeline checkpoints and server audit logs for a specific order.',
      inputSchema: OrderIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetOrderHistoryService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_order_history');
      }
    }
  );

  server.registerTool(
    'admin_get_order_statistics',
    {
      title: 'Admin: Get Order Statistics',
      description: 'Returns order counts and totals grouped by fulfillment status and payment method.',
      inputSchema: AdminAnalyticsRangeInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminAnalyticsRangeInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminOrderStatisticsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_order_statistics');
      }
    }
  );

  server.registerTool(
    'admin_update_order_status',
    {
      title: 'Admin: Update Order Status',
      description:
        'Administrator tool to update fulfillment status, payment status, or courier tracking information following lifecycle transition rules.',
      inputSchema: AdminUpdateOrderStatusInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateOrderStatusInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateOrderStatusService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_order_status');
      }
    }
  );

  server.registerTool(
    'admin_confirm_order',
    {
      title: 'Admin: Confirm Order',
      description: 'Confirms a new order and moves fulfillment status to processing.',
      inputSchema: AdminOrderTransitionInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminOrderTransitionInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminConfirmOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_confirm_order');
      }
    }
  );

  server.registerTool(
    'admin_process_order',
    {
      title: 'Admin: Process Order',
      description: 'Moves an unfulfilled order into processing status.',
      inputSchema: AdminOrderTransitionInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminOrderTransitionInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminProcessOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_process_order');
      }
    }
  );

  server.registerTool(
    'admin_ship_order',
    {
      title: 'Admin: Ship Order',
      description: 'Marks an order as shipped and records courier name, tracking ID, and timeline event.',
      inputSchema: AdminShipOrderInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminShipOrderInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminShipOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_ship_order');
      }
    }
  );

  server.registerTool(
    'admin_deliver_order',
    {
      title: 'Admin: Deliver Order',
      description:
        'Marks a processing/shipped order as delivered (requires valid prior workflow status).',
      inputSchema: AdminDeliverOrderInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeliverOrderInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeliverOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_deliver_order');
      }
    }
  );

  server.registerTool(
    'admin_cancel_order',
    {
      title: 'Admin: Cancel Order',
      description:
        'Destructive administrator tool to cancel an order (requires confirm=true) and restore inventory atomically.',
      inputSchema: CancelOrderInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof CancelOrderInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCancelOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_cancel_order');
      }
    }
  );
}
