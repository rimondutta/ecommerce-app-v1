import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Product from '@/models/Product';
import Category from '@/models/Category';
import AuditLog from '@/models/AuditLog';
import IdempotencyKey from '@/models/IdempotencyKey';
import { invalidateProduct, invalidateProductListings } from '@/lib/cache/invalidation';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  CheckStockInputSchema,
  AvailableProductsInputSchema,
  LowStockInputSchema,
  AdminUpdateStockInputSchema,
  AdminAdjustInventoryInputSchema,
  AdminProductIdInputSchema,
  AdminOutOfStockInputSchema,
  AdminBulkUpdateStockInputSchema,
  sanitizeUntrustedCatalogText,
  buildProductUrl,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

interface StockVariantDoc {
  _id: mongoose.Types.ObjectId;
  sku?: string;
  price?: number;
  stock: number;
  isActive?: boolean;
  options?: Map<string, string> | Record<string, string>;
}

interface StockProductDoc {
  _id: mongoose.Types.ObjectId;
  title: string;
  slug: string;
  price: number;
  inventory: number;
  isPublished: boolean;
  variants?: StockVariantDoc[];
  updatedAt?: Date;
}

function summarizeVariants(variants?: StockVariantDoc[], fallbackPrice = 0) {
  if (!Array.isArray(variants)) return [];
  return variants.map((v) => ({
    variantId: String(v._id),
    sku: v.sku,
    price: Number(v.price ?? fallbackPrice),
    stock: Math.max(0, Number(v.stock ?? 0)),
    isActive: v.isActive !== false,
    inStock: v.isActive !== false && Number(v.stock ?? 0) > 0,
    options:
      v.options instanceof Map
        ? Object.fromEntries(v.options.entries())
        : v.options
        ? { ...v.options }
        : undefined,
  }));
}

export async function checkStockService(
  rawInput: z.infer<typeof CheckStockInputSchema>
) {
  await dbConnect();
  const input = CheckStockInputSchema.parse(rawInput);

  const query = input.productId
    ? { _id: new mongoose.Types.ObjectId(input.productId), isPublished: true }
    : { slug: input.slug, isPublished: true };

  const product = (await Product.findOne(query)
    .select('title slug price inventory isPublished variants updatedAt')
    .lean()) as unknown as StockProductDoc | null;

  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found or unpublished.', 404);
  }

  const variants = summarizeVariants(product.variants, product.price);
  if (input.variantId) {
    const match = variants.find((v) => v.variantId === input.variantId);
    if (!match) {
      throw new McpDomainError('NOT_FOUND', 'Requested product variant was not found.', 404);
    }
    return {
      productId: String(product._id),
      title: sanitizeUntrustedCatalogText(product.title, 180),
      slug: product.slug,
      url: buildProductUrl(product.slug),
      variantId: match.variantId,
      availableStock: match.isActive ? match.stock : 0,
      inStock: match.inStock,
      variant: match,
      checkedAt: new Date().toISOString(),
    };
  }

  const totalStock =
    variants.length > 0
      ? variants.reduce((sum, v) => (v.isActive ? sum + v.stock : sum), 0)
      : Math.max(0, Number(product.inventory ?? 0));

  return {
    productId: String(product._id),
    title: sanitizeUntrustedCatalogText(product.title, 180),
    slug: product.slug,
    url: buildProductUrl(product.slug),
    availableStock: totalStock,
    inStock: variants.length > 0 ? variants.some((v) => v.inStock) : totalStock > 0,
    variants,
    checkedAt: new Date().toISOString(),
  };
}

export async function getAvailableProductsService(
  rawInput: z.infer<typeof AvailableProductsInputSchema>
) {
  await dbConnect();
  const input = AvailableProductsInputSchema.parse(rawInput);

  const filter: Record<string, unknown> = {
    isPublished: true,
    $or: [
      { inventory: { $gt: 0 } },
      { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $gt: 0 } } } },
    ],
  };

  if (input.category) {
    if (mongoose.Types.ObjectId.isValid(input.category)) {
      filter.category = new mongoose.Types.ObjectId(input.category);
    } else {
      const cat = (await Category.findOne({ slug: input.category.toLowerCase() })
        .select('_id')
        .lean()) as { _id: mongoose.Types.ObjectId } | null;
      if (!cat) {
        return {
          items: [],
          pagination: { page: input.page, limit: input.limit, total: 0, totalPages: 0 },
        };
      }
      filter.category = cat._id;
    }
  }

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select('title slug price compareAtPrice inventory variants isFreeShipping category')
      .populate('category', 'name slug')
      .sort({ salesCount: -1, createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  const items = (docs as unknown as StockProductDoc[]).map((doc) => {
    const variants = summarizeVariants(doc.variants, doc.price);
    const availableStock =
      variants.length > 0
        ? variants.reduce((s, v) => (v.isActive ? s + v.stock : s), 0)
        : Math.max(0, Number(doc.inventory ?? 0));
    return {
      productId: String(doc._id),
      title: sanitizeUntrustedCatalogText(doc.title, 180),
      slug: doc.slug,
      url: buildProductUrl(doc.slug),
      price: doc.price,
      availableStock,
      variantCount: variants.length,
    };
  });

  return {
    items,
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function getLowStockProductsService(
  rawInput: z.infer<typeof LowStockInputSchema>
) {
  await dbConnect();
  const input = LowStockInputSchema.parse(rawInput);

  const filter = {
    $or: [
      { inventory: { $lte: input.threshold } },
      { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $lte: input.threshold } } } },
    ],
  };

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select('title slug price inventory isPublished variants updatedAt')
      .sort({ inventory: 1, updatedAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  return {
    threshold: input.threshold,
    items: (docs as unknown as StockProductDoc[]).map((doc) => ({
      productId: String(doc._id),
      title: sanitizeUntrustedCatalogText(doc.title, 180),
      slug: doc.slug,
      isPublished: doc.isPublished,
      inventory: doc.inventory,
      variants: summarizeVariants(doc.variants, doc.price).filter(
        (v) => v.isActive && v.stock <= input.threshold
      ),
    })),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminGetInventoryService(
  rawInput: z.infer<typeof AdminProductIdInputSchema>
) {
  await dbConnect();
  const input = AdminProductIdInputSchema.parse(rawInput);

  const product = (await Product.findById(input.productId)
    .select('title slug price inventory isPublished variants updatedAt')
    .lean()) as unknown as StockProductDoc | null;

  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  const recentAudit = await AuditLog.find({
    category: 'inventory',
    targetId: String(product._id),
  })
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();

  return {
    productId: String(product._id),
    title: sanitizeUntrustedCatalogText(product.title, 180),
    slug: product.slug,
    isPublished: product.isPublished,
    inventory: product.inventory,
    variants: summarizeVariants(product.variants, product.price),
    recentAuditLogs: recentAudit.map((log) => ({
      action: log.action,
      actorId: log.actorId,
      previousValue: log.previousValue,
      newValue: log.newValue,
      reason: log.reason,
      createdAt: log.createdAt,
    })),
  };
}

async function syncAggregateVariantInventory(productId: mongoose.Types.ObjectId): Promise<number> {
  const doc = (await Product.findById(productId)
    .select('inventory variants')
    .lean()) as { inventory: number; variants?: StockVariantDoc[] } | null;

  if (!doc) return 0;
  if (!Array.isArray(doc.variants) || doc.variants.length === 0) {
    return doc.inventory;
  }

  const total = doc.variants.reduce(
    (sum, v) => (v.isActive !== false ? sum + Math.max(0, Number(v.stock ?? 0)) : sum),
    0
  );
  await Product.updateOne({ _id: productId }, { $set: { inventory: total } });
  return total;
}

export async function adminUpdateStockService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateStockInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateStockInputSchema.parse(rawInput);

  if (input.stock === 0 && !input.confirmZeroStock) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Setting stock to 0 makes the item unavailable. Re-run with confirmZeroStock=true to confirm.',
      400
    );
  }

  const productObjectId = new mongoose.Types.ObjectId(input.productId);
  const existing = (await Product.findById(productObjectId)
    .select('slug inventory variants')
    .lean()) as { slug: string; inventory: number; variants?: StockVariantDoc[] } | null;

  if (!existing) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  let previousStock = existing.inventory;
  let newTotalInventory = input.stock;

  if (input.variantId) {
    const variantObjId = new mongoose.Types.ObjectId(input.variantId);
    const variant = existing.variants?.find((v) => String(v._id) === input.variantId);
    if (!variant) {
      throw new McpDomainError('NOT_FOUND', 'Product variant not found.', 404);
    }
    previousStock = variant.stock;

    const updated = await Product.findOneAndUpdate(
      { _id: productObjectId, 'variants._id': variantObjId },
      { $set: { 'variants.$.stock': input.stock } },
      { new: true }
    ).lean();

    if (!updated) {
      throw new McpDomainError('NOT_FOUND', 'Failed to update variant stock.', 404);
    }
    newTotalInventory = await syncAggregateVariantInventory(productObjectId);
  } else {
    if (Array.isArray(existing.variants) && existing.variants.length > 0) {
      throw new McpDomainError(
        'INVALID_INPUT',
        'This product uses variants. Specify variantId when updating variant stock.',
        400
      );
    }
    await Product.updateOne({ _id: productObjectId }, { $set: { inventory: input.stock } });
  }

  await AuditLog.create({
    category: 'inventory',
    action: 'admin_update_stock',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: input.variantId ? 'ProductVariant' : 'Product',
    targetId: String(productObjectId),
    previousValue: { stock: previousStock, variantId: input.variantId ?? null },
    newValue: { stock: input.stock, totalInventory: newTotalInventory, variantId: input.variantId ?? null },
    reason: input.reason,
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(productObjectId), existing.slug),
    invalidateProductListings(),
  ]);

  return {
    updated: true,
    productId: String(productObjectId),
    variantId: input.variantId ?? null,
    previousStock,
    stock: input.stock,
    totalInventory: newTotalInventory,
  };
}

export async function adminAdjustInventoryService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminAdjustInventoryInputSchema>
) {
  await dbConnect();
  const input = AdminAdjustInventoryInputSchema.parse(rawInput);
  const productObjectId = new mongoose.Types.ObjectId(input.productId);

  const existing = (await Product.findById(productObjectId)
    .select('slug inventory variants')
    .lean()) as { slug: string; inventory: number; variants?: StockVariantDoc[] } | null;

  if (!existing) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  const minRequired = input.delta < 0 ? Math.abs(input.delta) : 0;

  if (input.variantId) {
    const variantObjId = new mongoose.Types.ObjectId(input.variantId);
    const variantBefore = existing.variants?.find((v) => String(v._id) === input.variantId);
    if (!variantBefore) {
      throw new McpDomainError('NOT_FOUND', 'Product variant not found.', 404);
    }

    const updated = (await Product.findOneAndUpdate(
      {
        _id: productObjectId,
        variants: {
          $elemMatch: {
            _id: variantObjId,
            stock: { $gte: minRequired },
          },
        },
      },
      { $inc: { 'variants.$.stock': input.delta } },
      { new: true }
    ).lean()) as unknown as StockProductDoc | null;

    if (!updated) {
      throw new McpDomainError(
        'INSUFFICIENT_INVENTORY',
        `Cannot reduce stock by ${Math.abs(input.delta)}: resulting stock would become negative.`,
        409
      );
    }

    const totalInventory = await syncAggregateVariantInventory(productObjectId);
    const afterVariant = updated.variants?.find((v) => String(v._id) === input.variantId);

    await AuditLog.create({
      category: 'inventory',
      action: 'admin_adjust_inventory',
      actorId: principal.userId,
      actorRole: principal.role,
      targetType: 'ProductVariant',
      targetId: String(productObjectId),
      previousValue: { stock: variantBefore.stock, variantId: input.variantId },
      newValue: { stock: afterVariant?.stock ?? null, delta: input.delta, totalInventory },
      reason: input.reason,
      source: 'mcp',
    });

    await Promise.all([
      invalidateProduct(String(productObjectId), existing.slug),
      invalidateProductListings(),
    ]);

    return {
      adjusted: true,
      productId: String(productObjectId),
      variantId: input.variantId,
      delta: input.delta,
      previousStock: variantBefore.stock,
      newStock: afterVariant?.stock ?? 0,
      totalInventory,
    };
  }

  if (Array.isArray(existing.variants) && existing.variants.length > 0) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'This product uses variants. Specify variantId when adjusting variant inventory.',
      400
    );
  }

  const updated = (await Product.findOneAndUpdate(
    { _id: productObjectId, inventory: { $gte: minRequired } },
    { $inc: { inventory: input.delta } },
    { new: true }
  ).lean()) as unknown as StockProductDoc | null;

  if (!updated) {
    throw new McpDomainError(
      'INSUFFICIENT_INVENTORY',
      `Cannot reduce inventory by ${Math.abs(input.delta)}: resulting stock would become negative.`,
      409
    );
  }

  await AuditLog.create({
    category: 'inventory',
    action: 'admin_adjust_inventory',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(productObjectId),
    previousValue: { stock: existing.inventory },
    newValue: { stock: updated.inventory, delta: input.delta },
    reason: input.reason,
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(productObjectId), existing.slug),
    invalidateProductListings(),
  ]);

  return {
    adjusted: true,
    productId: String(productObjectId),
    variantId: null,
    delta: input.delta,
    previousStock: existing.inventory,
    newStock: updated.inventory,
    totalInventory: updated.inventory,
  };
}

export async function adminGetOutOfStockProductsService(
  rawInput: z.infer<typeof AdminOutOfStockInputSchema>
) {
  await dbConnect();
  const input = AdminOutOfStockInputSchema.parse(rawInput);

  const filter: Record<string, unknown> = {
    $or: [
      { inventory: { $lte: 0 } },
      { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $lte: 0 } } } },
    ],
  };
  if (!input.includeUnpublished) {
    filter.isPublished = true;
  }

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select('title slug price inventory isPublished variants updatedAt')
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  return {
    items: (docs as unknown as StockProductDoc[]).map((doc) => ({
      productId: String(doc._id),
      title: sanitizeUntrustedCatalogText(doc.title, 180),
      slug: doc.slug,
      isPublished: doc.isPublished,
      inventory: Math.max(0, Number(doc.inventory ?? 0)),
      outOfStockVariants: summarizeVariants(doc.variants, doc.price).filter(
        (v) => v.isActive && v.stock <= 0
      ),
    })),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminInventoryReportService(threshold = 5) {
  await dbConnect();

  const [outOfStock, lowStock, totalProducts, publishedProducts] = await Promise.all([
    Product.find({ inventory: { $lte: 0 } })
      .select('title slug price inventory isPublished')
      .limit(25)
      .lean(),
    Product.find({ inventory: { $gt: 0, $lte: threshold } })
      .select('title slug price inventory isPublished')
      .sort({ inventory: 1 })
      .limit(25)
      .lean(),
    Product.countDocuments({}),
    Product.countDocuments({ isPublished: true }),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    lowStockThreshold: threshold,
    summary: {
      totalProducts,
      publishedProducts,
      outOfStockCount: outOfStock.length,
      lowStockCount: lowStock.length,
    },
    outOfStockItems: (outOfStock as unknown as StockProductDoc[]).map((p) => ({
      productId: String(p._id),
      title: sanitizeUntrustedCatalogText(p.title, 180),
      slug: p.slug,
      inventory: p.inventory,
      suggestedRestockQty: 20,
    })),
    lowStockItems: (lowStock as unknown as StockProductDoc[]).map((p) => ({
      productId: String(p._id),
      title: sanitizeUntrustedCatalogText(p.title, 180),
      slug: p.slug,
      inventory: p.inventory,
      suggestedRestockQty: Math.max(10, threshold * 3 - Number(p.inventory ?? 0)),
    })),
  };
}

export async function adminBulkUpdateStockService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminBulkUpdateStockInputSchema>
) {
  await dbConnect();
  const input = AdminBulkUpdateStockInputSchema.parse(rawInput);

  if (input.idempotencyKey) {
    const scopeKey = `admin_bulk_update_stock:${principal.userId}:${input.idempotencyKey}`;
    const existing = (await IdempotencyKey.findOne({ scopeKey }).lean()) as {
      status?: string;
      responseData?: Record<string, unknown>;
    } | null;
    if (existing?.status === 'completed' && existing.responseData) {
      return { ...existing.responseData, idempotentReplay: true };
    }
  }

  const results: Array<{
    productId: string;
    variantId?: string | null;
    success: boolean;
    newStock?: number;
    error?: string;
  }> = [];

  for (const item of input.updates) {
    try {
      if (item.stock !== undefined) {
        const res = await adminUpdateStockService(principal, {
          productId: item.productId,
          variantId: item.variantId,
          stock: item.stock,
          reason: item.reason || 'Bulk stock update via MCP',
          confirmZeroStock: true,
        });
        results.push({
          productId: item.productId,
          variantId: item.variantId || null,
          success: true,
          newStock: res.stock,
        });
      } else if (item.delta !== undefined) {
        const res = await adminAdjustInventoryService(principal, {
          productId: item.productId,
          variantId: item.variantId,
          delta: item.delta,
          reason: item.reason || 'Bulk stock delta adjustment via MCP',
        });
        results.push({
          productId: item.productId,
          variantId: item.variantId || null,
          success: true,
          newStock: res.newStock,
        });
      }
    } catch (err) {
      results.push({
        productId: item.productId,
        variantId: item.variantId || null,
        success: false,
        error: err instanceof Error ? err.message : 'Stock update failed',
      });
    }
  }

  const payload = {
    totalRequested: results.length,
    succeededCount: results.filter((r) => r.success).length,
    failedCount: results.filter((r) => !r.success).length,
    results,
  };

  if (input.idempotencyKey) {
    const scopeKey = `admin_bulk_update_stock:${principal.userId}:${input.idempotencyKey}`;
    await IdempotencyKey.findOneAndUpdate(
      { scopeKey },
      {
        $set: {
          scopeKey,
          operation: 'admin_bulk_update_stock',
          actorId: principal.userId,
          requestHash: 'bulk_stock',
          status: 'completed',
          responseData: payload,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      },
      { upsert: true, new: true }
    );
  }

  return { ...payload, idempotentReplay: false };
}
