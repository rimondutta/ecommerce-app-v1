import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  enforceContextRateLimit,
  getPrincipalFromServerContext,
  requireCustomerPrincipal,
} from '@/lib/mcp/context';
import {
  CreateOrderInputSchema,
  OrderIdInputSchema,
  TrackOrderInputSchema,
  CancelOrderInputSchema,
} from '@/lib/mcp/schemas';
import {
  createMcpOrderService,
  getOrderStatusService,
  getOrderDetailsService,
  trackOrderService,
  cancelCustomerOrderService,
} from '@/lib/mcp/services/orders';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerOrderTools(server: McpServer): void {
  server.registerTool(
    'create_order',
    {
      title: 'Create Customer Order',
      description:
        'Create an order for the authenticated customer using an idempotencyKey, recalculating all prices/shipping server-side and reserving MongoDB stock atomically.',
      inputSchema: CreateOrderInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof CreateOrderInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:orders');
        await enforceContextRateLimit(ctx, 'order');
        const result = await createMcpOrderService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'create_order');
      }
    }
  );

  server.registerTool(
    'get_order_status',
    {
      title: 'Get My Order Status',
      description:
        'Get the current fulfillment, payment, and courier status for an order owned by the authenticated customer.',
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
        const principal = requireCustomerPrincipal(ctx, 'mcp:orders');
        await enforceContextRateLimit(ctx, 'customer');
        const result = await getOrderStatusService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_order_status');
      }
    }
  );

  server.registerTool(
    'get_order_details',
    {
      title: 'Get My Order Details',
      description:
        'Retrieve line items, totals, payment status, and courier details for an order owned by the authenticated customer.',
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
        const principal = requireCustomerPrincipal(ctx, 'mcp:orders');
        await enforceContextRateLimit(ctx, 'customer');
        const result = await getOrderDetailsService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_order_details');
      }
    }
  );

  server.registerTool(
    'track_order',
    {
      title: 'Track Order Shipment',
      description:
        'Track order fulfillment and courier timeline by Order ID or Invoice Number (requires ownership or matching customer phone number).',
      inputSchema: TrackOrderInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof TrackOrderInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'customer');
        const principal = getPrincipalFromServerContext(ctx);
        const result = await trackOrderService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'track_order');
      }
    }
  );

  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel My Order',
      description:
        'Cancel an unfulfilled or processing order owned by the authenticated customer and safely restore product inventory.',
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
        const principal = requireCustomerPrincipal(ctx, 'mcp:orders');
        await enforceContextRateLimit(ctx, 'write');
        const result = await cancelCustomerOrderService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'cancel_order');
      }
    }
  );
}

