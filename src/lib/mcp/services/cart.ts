import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Cart from '@/models/Cart';
import Product from '@/models/Product';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  AddToCartInputSchema,
  UpdateCartItemInputSchema,
  RemoveFromCartInputSchema,
  sanitizeUntrustedCatalogText,
  buildProductUrl,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

interface PopulatedProduct {
  _id: mongoose.Types.ObjectId;
  title: string;
  slug: string;
  price: number;
  inventory: number;
  isPublished: boolean;
  isFreeShipping?: boolean;
  images?: Array<{ url: string; alt?: string }>;
  variants?: Array<{
    _id: mongoose.Types.ObjectId;
    sku?: string;
    price?: number;
    stock: number;
    isActive?: boolean;
    options?: Map<string, string> | Record<string, string>;
  }>;
}

interface CartDoc {
  _id: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  items: Array<{
    product: mongoose.Types.ObjectId | PopulatedProduct;
    variantId?: mongoose.Types.ObjectId | null;
    quantity: number;
    variantOptions?: Map<string, string> | Record<string, string>;
  }>;
  updatedAt?: Date;
}

function buildHydratedCartResponse(cart: CartDoc | null, userId: string) {
  const rawItems = cart?.items ?? [];
  let subtotal = 0;
  let itemCount = 0;
  let hasUnavailableItems = false;

  const items = rawItems
    .filter((entry) => entry.product && typeof entry.product === 'object' && 'title' in entry.product)
    .map((entry) => {
      const product = entry.product as PopulatedProduct;
      const variantIdStr = entry.variantId ? String(entry.variantId) : undefined;
      const variant = variantIdStr
        ? product.variants?.find((v) => String(v._id) === variantIdStr)
        : undefined;

      const unitPrice = Number(variant?.price ?? product.price ?? 0);
      const availableStock = variant
        ? variant.isActive !== false
          ? Math.max(0, Number(variant.stock ?? 0))
          : 0
        : product.variants && product.variants.length > 0
        ? product.variants.reduce((s, v) => (v.isActive !== false ? s + Math.max(0, v.stock) : s), 0)
        : Math.max(0, Number(product.inventory ?? 0));

      const purchasable =
        Boolean(product.isPublished) &&
        availableStock >= entry.quantity &&
        (!variantIdStr || Boolean(variant && variant.isActive !== false));

      if (!purchasable) hasUnavailableItems = true;

      const lineTotal = unitPrice * entry.quantity;
      subtotal += lineTotal;
      itemCount += entry.quantity;

      const options =
        entry.variantOptions instanceof Map
          ? Object.fromEntries(entry.variantOptions.entries())
          : entry.variantOptions;

      return {
        productId: String(product._id),
        title: sanitizeUntrustedCatalogText(product.title, 180),
        slug: product.slug,
        url: buildProductUrl(product.slug),
        variantId: variantIdStr ?? null,
        variantOptions: options,
        quantity: entry.quantity,
        unitPrice,
        lineTotal,
        availableStock,
        purchasable,
        isFreeShipping: Boolean(product.isFreeShipping),
        image: product.images?.[0]?.url ?? null,
      };
    });

  return {
    userId,
    currency: 'BDT',
    itemCount,
    subtotal,
    hasUnavailableItems,
    items,
    updatedAt: cart?.updatedAt ?? null,
  };
}

export async function getMyCartService(principal: McpPrincipal) {
  await dbConnect();
  const userObjectId = new mongoose.Types.ObjectId(principal.userId);
  const cart = (await Cart.findOne({ user: userObjectId })
    .populate(
      'items.product',
      'title slug price inventory isPublished isFreeShipping images variants'
    )
    .lean()) as unknown as CartDoc | null;

  return buildHydratedCartResponse(cart, principal.userId);
}

export async function addToCartService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AddToCartInputSchema>
) {
  await dbConnect();
  const input = AddToCartInputSchema.parse(rawInput);

  const product = (await Product.findById(input.productId)
    .select('title slug price inventory isPublished variants')
    .lean()) as unknown as PopulatedProduct | null;

  if (!product || !product.isPublished) {
    throw new McpDomainError('NOT_FOUND', 'Product not found or currently unavailable.', 404);
  }

  let availableStock = Math.max(0, Number(product.inventory ?? 0));
  if (input.variantId) {
    const variant = product.variants?.find((v) => String(v._id) === input.variantId);
    if (!variant || variant.isActive === false) {
      throw new McpDomainError('NOT_FOUND', 'Requested product variant is unavailable.', 404);
    }
    availableStock = Math.max(0, Number(variant.stock ?? 0));
  } else if (Array.isArray(product.variants) && product.variants.length > 0) {
    availableStock = product.variants.reduce(
      (sum, v) => (v.isActive !== false ? sum + Math.max(0, v.stock) : sum),
      0
    );
  }

  const userObjectId = new mongoose.Types.ObjectId(principal.userId);
  let cartDoc = await Cart.findOne({ user: userObjectId });
  if (!cartDoc) {
    cartDoc = await Cart.create({ user: userObjectId, items: [] });
  }

  const targetProductId = String(product._id);
  const targetVariantId = input.variantId ?? null;

  const existingIdx = cartDoc.items.findIndex(
    (item: { product: mongoose.Types.ObjectId; variantId?: mongoose.Types.ObjectId | null }) =>
      String(item.product) === targetProductId &&
      (item.variantId ? String(item.variantId) : null) === targetVariantId
  );

  const nextQty =
    existingIdx >= 0
      ? Number(cartDoc.items[existingIdx].quantity) + input.quantity
      : input.quantity;

  if (nextQty > 20) {
    throw new McpDomainError('INVALID_INPUT', 'Maximum quantity per item in cart is 20.', 400);
  }
  if (nextQty > availableStock) {
    throw new McpDomainError(
      'INSUFFICIENT_INVENTORY',
      `Only ${availableStock} unit(s) available in stock.`,
      409,
      { availableStock, requestedQuantity: nextQty }
    );
  }

  if (existingIdx >= 0) {
    cartDoc.items[existingIdx].quantity = nextQty;
    if (input.variantOptions) {
      cartDoc.items[existingIdx].variantOptions = input.variantOptions;
    }
  } else {
    cartDoc.items.push({
      product: product._id,
      variantId: targetVariantId ? new mongoose.Types.ObjectId(targetVariantId) : null,
      quantity: nextQty,
      variantOptions: input.variantOptions,
      addedAt: new Date(),
    });
  }

  await cartDoc.save();
  return getMyCartService(principal);
}

export async function updateCartItemService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof UpdateCartItemInputSchema>
) {
  await dbConnect();
  const input = UpdateCartItemInputSchema.parse(rawInput);
  const userObjectId = new mongoose.Types.ObjectId(principal.userId);

  const cartDoc = await Cart.findOne({ user: userObjectId });
  if (!cartDoc) {
    throw new McpDomainError('NOT_FOUND', 'Cart item not found.', 404);
  }

  const targetVariantId = input.variantId ?? null;
  const idx = cartDoc.items.findIndex(
    (item: { product: mongoose.Types.ObjectId; variantId?: mongoose.Types.ObjectId | null }) =>
      String(item.product) === input.productId &&
      (item.variantId ? String(item.variantId) : null) === targetVariantId
  );

  if (idx < 0) {
    throw new McpDomainError('NOT_FOUND', 'Specified item is not in your cart.', 404);
  }

  if (input.quantity === 0) {
    cartDoc.items.splice(idx, 1);
    await cartDoc.save();
    return getMyCartService(principal);
  }

  const product = (await Product.findById(input.productId)
    .select('inventory isPublished variants')
    .lean()) as unknown as PopulatedProduct | null;

  if (!product || !product.isPublished) {
    throw new McpDomainError('NOT_FOUND', 'Product is no longer available.', 404);
  }

  let availableStock = Math.max(0, Number(product.inventory ?? 0));
  if (input.variantId) {
    const variant = product.variants?.find((v) => String(v._id) === input.variantId);
    if (!variant || variant.isActive === false) {
      throw new McpDomainError('NOT_FOUND', 'Variant is no longer available.', 404);
    }
    availableStock = Math.max(0, Number(variant.stock ?? 0));
  }

  if (input.quantity > availableStock) {
    throw new McpDomainError(
      'INSUFFICIENT_INVENTORY',
      `Only ${availableStock} unit(s) available in stock.`,
      409,
      { availableStock }
    );
  }

  cartDoc.items[idx].quantity = input.quantity;
  await cartDoc.save();
  return getMyCartService(principal);
}

export async function removeFromCartService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof RemoveFromCartInputSchema>
) {
  await dbConnect();
  const input = RemoveFromCartInputSchema.parse(rawInput);
  const userObjectId = new mongoose.Types.ObjectId(principal.userId);
  const targetVariantId = input.variantId ?? null;

  await Cart.updateOne(
    { user: userObjectId },
    {
      $pull: {
        items: {
          product: new mongoose.Types.ObjectId(input.productId),
          variantId: targetVariantId ? new mongoose.Types.ObjectId(targetVariantId) : null,
        },
      },
    }
  );

  return getMyCartService(principal);
}

export async function clearMyCartService(principal: McpPrincipal) {
  await dbConnect();
  const userObjectId = new mongoose.Types.ObjectId(principal.userId);
  await Cart.updateOne({ user: userObjectId }, { $set: { items: [] } });
  return getMyCartService(principal);
}

