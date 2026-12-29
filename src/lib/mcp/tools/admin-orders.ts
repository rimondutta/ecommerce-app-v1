import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminListOrdersInputSchema,
  OrderIdInputSchema,
  AdminUpdateOrderStatusInputSchema,
  CancelOrderInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminListOrdersService,
  adminGetOrderService,
  adminUpdateOrderStatusService,
  adminCancelOrderService,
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminListOrdersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminListOrdersService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_orders');
      }
    }
  );

  server.registerTool(
    'admin_get_order',
    {
      title: 'Admin: Get Order Details',
      description:
        'Administrator tool to inspect complete order details, shipping address, and delivery timeline.',
      inputSchema: OrderIdInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminGetOrderService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_order');
      }
    }
  );

  server.registerTool(
    'admin_update_order_status',
    {
      title: 'Admin: Update Order Status',
      description:
        'Administrator tool to update fulfillment status, payment status, or courier tracking information with audit logging.',
      inputSchema: AdminUpdateOrderStatusInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminUpdateOrderStatusInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminUpdateOrderStatusService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_order_status');
      }
    }
  );

  server.registerTool(
    'admin_cancel_order',
    {
      title: 'Admin: Cancel Order',
      description:
        'Destructive administrator tool to cancel an order (requires confirm=true) and restore inventory safely.',
      inputSchema: CancelOrderInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof CancelOrderInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminCancelOrderService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_cancel_order');
      }
    }
  );
}

