import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit } from '@/lib/mcp/context';
import {
  SearchProductsInputSchema,
  GetProductInputSchema,
  GetRecommendationsInputSchema,
} from '@/lib/mcp/schemas';
import {
  searchProductsService,
  getProductDetailsService,
  getRecommendationsService,
} from '@/lib/mcp/services/catalog';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

export function registerProductTools(server: McpServer): void {
  server.registerTool(
    'search_products',
    {
      title: 'Search Store Products',
      description:
        'Search published ToyHourse products by keyword, category, price range, and availability with pagination.',
      inputSchema: SearchProductsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof SearchProductsInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await searchProductsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'search_products');
      }
    }
  );

  server.registerTool(
    'get_product',
    {
      title: 'Get Product Details',
      description:
        'Retrieve detailed public product information (price, discount, images, variants, stock, URL) by slug or productId.',
      inputSchema: GetProductInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof GetProductInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await getProductDetailsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_product');
      }
    }
  );

  server.registerTool(
    'get_recommendations',
    {
      title: 'Get Toy Recommendations',
      description:
        'Recommend currently in-stock ToyHourse products filtered by customer preferences, category, price range, or related product ID.',
      inputSchema: GetRecommendationsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof GetRecommendationsInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await getRecommendationsService(args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_recommendations');
      }
    }
  );
}

