import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import {
  AdminAttachProductImagesInputSchema,
  AdminCreateImageUploadInputSchema,
  AdminProductIdInputSchema,
  AdminRemoveProductImageInputSchema,
  AdminReplaceProductImageInputSchema,
  AdminUploadProductImageInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminAttachProductImagesService,
  adminCreateImageUploadService,
  adminGetProductImagesService,
  adminRemoveProductImageService,
  adminReplaceProductImageService,
  adminUploadProductImageService,
} from '@/lib/mcp/services/images';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerAdminImageTools(server: McpServer): void {
  server.registerTool(
    'admin_create_image_upload',
    {
      title: 'Admin: Create Signed Image Upload',
      description:
        'Generates a short-lived signed Cloudinary direct upload payload (never exposes API secret).',
      inputSchema: AdminCreateImageUploadInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminCreateImageUploadInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminCreateImageUploadService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_image_upload');
      }
    }
  );

  server.registerTool(
    'admin_upload_product_image',
    {
      title: 'Admin: Upload Product Image',
      description:
        'Validates and uploads an image from an SSRF-checked HTTPS URL or base64 payload to Cloudinary and optionally attaches it to a product.',
      inputSchema: AdminUploadProductImageInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminUploadProductImageInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminUploadProductImageService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_upload_product_image');
      }
    }
  );

  server.registerTool(
    'admin_attach_product_images',
    {
      title: 'Admin: Attach Product Images',
      description:
        'Attaches verified HTTPS image URLs to an existing product while preserving current images by default.',
      inputSchema: AdminAttachProductImagesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminAttachProductImagesInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminAttachProductImagesService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_attach_product_images');
      }
    }
  );

  server.registerTool(
    'admin_replace_product_image',
    {
      title: 'Admin: Replace Product Image',
      description:
        'Replaces a specific product image by index or oldUrl and optionally cleans up the old Cloudinary image.',
      inputSchema: AdminReplaceProductImageInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminReplaceProductImageInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminReplaceProductImageService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_replace_product_image');
      }
    }
  );

  server.registerTool(
    'admin_remove_product_image',
    {
      title: 'Admin: Remove Product Image',
      description:
        'Removes a product image by index or URL; requires confirm=true when deleting from Cloudinary storage.',
      inputSchema: AdminRemoveProductImageInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminRemoveProductImageInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminRemoveProductImageService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_remove_product_image');
      }
    }
  );

  server.registerTool(
    'admin_get_product_images',
    {
      title: 'Admin: Get Product Images',
      description: 'Retrieves all product and variant image URLs for a product.',
      inputSchema: AdminProductIdInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AdminProductIdInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:products');
        await enforceContextRateLimit(ctx, 'admin');
        const result = await adminGetProductImagesService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_product_images');
      }
    }
  );
}
