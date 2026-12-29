import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireCustomerPrincipal } from '@/lib/mcp/context';
import { CustomerOrdersListInputSchema, OrderIdInputSchema } from '@/lib/mcp/schemas';
import {
  getMyProfileService,
  getMyOrdersService,
  getMyOrderService,
} from '@/lib/mcp/services/orders';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerCustomerTools(server: McpServer): void {
  server.registerTool(
    'get_my_profile',
    {
      title: 'Get Authenticated Customer Profile',
      description:
        'Get the verified authenticated customer profile (never exposes password hashes or sensitive tokens).',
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
        const principal = requireCustomerPrincipal(ctx, 'mcp:read');
        await enforceContextRateLimit(ctx, 'customer');
        const result = await getMyProfileService(principal);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_my_profile');
      }
    }
  );

  server.registerTool(
    'get_my_orders',
    {
      title: 'List My Orders',
      description:
        'List orders placed by the authenticated customer with optional fulfillment status filtering and pagination.',
      inputSchema: CustomerOrdersListInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof CustomerOrdersListInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:orders');
        await enforceContextRateLimit(ctx, 'customer');
        const result = await getMyOrdersService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_my_orders');
      }
    }
  );

  server.registerTool(
    'get_my_order',
    {
      title: 'Get My Order',
      description:
        'Retrieve full order summary for a specific order owned by the authenticated customer.',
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
        const result = await getMyOrderService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_my_order');
      }
    }
  );
}

