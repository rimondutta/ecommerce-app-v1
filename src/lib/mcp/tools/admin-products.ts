import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminCreateProductInputSchema,
  AdminUpdateProductInputSchema,
  AdminDeleteProductInputSchema,
  AdminProductIdInputSchema,
  AdminGetProductInputSchema,
  AdminListProductsInputSchema,
  AdminSearchProductsInputSchema,
  AdminBulkUpdateProductsInputSchema,
  AdminImportProductsInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminCreateProductService,
  adminUpdateProductService,
  adminDeleteProductService,
  adminSetPublishService,
  adminGetProductService,
  adminListProductsService,
  adminSearchProductsService,
  adminBulkUpdateProductsService,
  adminImportProductsService,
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
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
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
      description: 'Administrator tool to update product fields while preserving existing images.',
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
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminUpdateProductService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_product');
      }
    }
  );

  server.registerTool(
    'admin_get_product',
    {
      title: 'Admin: Get Product Details',
      description:
        'Administrator tool to inspect complete product details (including unpublished drafts and variants) by productId or slug.',
      inputSchema: AdminGetProductInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminGetProductInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminGetProductService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_product');
      }
    }
  );

  server.registerTool(
    'admin_list_products',
    {
      title: 'Admin: List All Products',
      description:
        'Administrator paginated listing of all products (published and unpublished) with optional category and stock filters.',
      inputSchema: AdminListProductsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminListProductsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminListProductsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_products');
      }
    }
  );

  server.registerTool(
    'admin_search_products',
    {
      title: 'Admin: Search Catalog Products',
      description:
        'Administrator search across published and unpublished products by keyword, slug, or tag.',
      inputSchema: AdminSearchProductsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminSearchProductsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminSearchProductsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_search_products');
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
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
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
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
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
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminSetPublishService(principal, args, false);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_unpublish_product');
      }
    }
  );

  server.registerTool(
    'admin_bulk_update_products',
    {
      title: 'Admin: Bulk Update Products',
      description:
        'Administrator tool to batch update prices, publish status, tags, or badges with per-item reporting.',
      inputSchema: AdminBulkUpdateProductsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminBulkUpdateProductsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminBulkUpdateProductsService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_bulk_update_products');
      }
    }
  );

  server.registerTool(
    'admin_import_products',
    {
      title: 'Admin: Bulk Import Products',
      description:
        'Administrator tool to import multiple validated products with slug collision handling and per-item results.',
      inputSchema: AdminImportProductsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminImportProductsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminImportProductsService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_import_products');
      }
    }
  );
}
