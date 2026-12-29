import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminListCustomersInputSchema,
  AdminSearchCustomersInputSchema,
  AdminCustomerIdInputSchema,
  AdminCustomerOrdersInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminListCustomersService,
  adminSearchCustomersService,
  adminGetCustomerService,
  adminGetCustomerOrdersService,
  adminGetCustomerStatisticsService,
} from '@/lib/mcp/services/admin';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerAdminCustomerTools(server: McpServer): void {
  server.registerTool(
    'admin_list_customers',
    {
      title: 'Admin: List Customers',
      description:
        'Lists sanitized customer profiles with pagination (never exposes password hashes or tokens).',
      inputSchema: AdminListCustomersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListCustomersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:customers');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListCustomersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_customers');
      }
    }
  );

  server.registerTool(
    'admin_search_customers',
    {
      title: 'Admin: Search Customers',
      description: 'Searches sanitized customer accounts by name or email.',
      inputSchema: AdminSearchCustomersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminSearchCustomersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:customers');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminSearchCustomersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_search_customers');
      }
    }
  );

  server.registerTool(
    'admin_get_customer',
    {
      title: 'Admin: Get Customer Profile',
      description: 'Gets a sanitized customer profile summary and order count.',
      inputSchema: AdminCustomerIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCustomerIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:customers');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetCustomerService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_customer');
      }
    }
  );

  server.registerTool(
    'admin_get_customer_orders',
    {
      title: 'Admin: Get Customer Orders',
      description: 'Lists orders placed by a specific customer account.',
      inputSchema: AdminCustomerOrdersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCustomerOrdersInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:customers');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetCustomerOrdersService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_customer_orders');
      }
    }
  );

  server.registerTool(
    'admin_get_customer_statistics',
    {
      title: 'Admin: Customer Statistics',
      description: 'Returns customer growth metrics and top customers by delivered spend.',
      inputSchema: EmptyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:customers');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetCustomerStatisticsService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_customer_statistics');
      }
    }
  );
}
