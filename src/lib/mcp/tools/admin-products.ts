import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminCreateProductInputSchema,
  AdminUpdateProductInputSchema,
  AdminDeleteProductInputSchema,
  AdminProductIdInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminCreateProductService,
  adminUpdateProductService,
  adminDeleteProductService,
  adminSetPublishService,
} from '@/lib/mcp/services/admin';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerAdminProductTools(server: McpServer): void {
  server.registerTool(
    'admin_create_product',
    {
      title: 'Admin: Create Product',
      description: 'Administrator tool to create a new product in the catalog with audit logging.',
      inputSchema: AdminCreateProductInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminCreateProductInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminCreateProductService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_product');
      }
    }
  );

  server.registerTool(
    'admin_update_product',
    {
      title: 'Admin: Update Product',
      description: 'Administrator tool to update product fields and invalidate catalog caches.',
      inputSchema: AdminUpdateProductInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminUpdateProductInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminUpdateProductService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_product');
      }
    }
  );

  server.registerTool(
    'admin_delete_product',
    {
      title: 'Admin: Delete Product',
      description:
        'Destructive administrator tool to permanently delete a product (requires confirm=true).',
      inputSchema: AdminDeleteProductInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminDeleteProductInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminDeleteProductService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_product');
      }
    }
  );

  server.registerTool(
    'admin_publish_product',
    {
      title: 'Admin: Publish Product',
      description: 'Administrator tool to publish a product to the storefront.',
      inputSchema: AdminProductIdInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminProductIdInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminSetPublishService(principal, args, true);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_publish_product');
      }
    }
  );

  server.registerTool(
    'admin_unpublish_product',
    {
      title: 'Admin: Unpublish Product',
      description: 'Administrator tool to unpublish (hide) a product from the storefront.',
      inputSchema: AdminProductIdInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminProductIdInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx);
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminSetPublishService(principal, args, false);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_unpublish_product');
      }
    }
  );
}

