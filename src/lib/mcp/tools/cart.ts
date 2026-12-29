import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireCustomerPrincipal } from '@/lib/mcp/context';
import {
  AddToCartInputSchema,
  UpdateCartItemInputSchema,
  RemoveFromCartInputSchema,
} from '@/lib/mcp/schemas';
import {
  getMyCartService,
  addToCartService,
  updateCartItemService,
  removeFromCartService,
  clearMyCartService,
} from '@/lib/mcp/services/cart';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerCartTools(server: McpServer): void {
  server.registerTool(
    'get_my_cart',
    {
      title: 'Get My Shopping Cart',
      description:
        'View the authenticated customer persistent cart hydrated with current live MongoDB prices and stock.',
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
        const principal = requireCustomerPrincipal(ctx, 'mcp:cart');
        await enforceContextRateLimit(ctx, 'customer');
        const result = await getMyCartService(principal);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_my_cart');
      }
    }
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Item to Cart',
      description:
        'Add a published product or active variant to the authenticated customer cart after validating real-time inventory.',
      inputSchema: AddToCartInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof AddToCartInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:cart');
        await enforceContextRateLimit(ctx, 'write');
        const result = await addToCartService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'add_to_cart');
      }
    }
  );

  server.registerTool(
    'update_cart_item',
    {
      title: 'Update Cart Item Quantity',
      description:
        'Update quantity of an item in the authenticated customer cart (quantity=0 removes the item).',
      inputSchema: UpdateCartItemInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof UpdateCartItemInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:cart');
        await enforceContextRateLimit(ctx, 'write');
        const result = await updateCartItemService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'update_cart_item');
      }
    }
  );

  server.registerTool(
    'remove_from_cart',
    {
      title: 'Remove Item from Cart',
      description: 'Remove a product or variant from the authenticated customer cart.',
      inputSchema: RemoveFromCartInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof RemoveFromCartInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:cart');
        await enforceContextRateLimit(ctx, 'write');
        const result = await removeFromCartService(principal, args);
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'remove_from_cart');
      }
    }
  );

  server.registerTool(
    'clear_my_cart',
    {
      title: 'Clear My Shopping Cart',
      description: 'Removes all items from the authenticated customer cart.',
      inputSchema: EmptyInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:cart');
        await enforceContextRateLimit(ctx, 'write');
        return toToolSuccessResult(await clearMyCartService(principal));
      } catch (err) {
        return toToolErrorResult(err, 'clear_my_cart');
      }
    }
  );
}

