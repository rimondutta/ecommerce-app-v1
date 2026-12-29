import crypto from 'node:crypto';
import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect, { runMongoTransaction } from '@/lib/db';
import Product from '@/models/Product';
import Category from '@/models/Category';
import Order from '@/models/Order';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import IdempotencyKey from '@/models/IdempotencyKey';
import { getCourierTrackingUrl, getTrackingSteps } from '@/lib/courier';
import { restoreOrderInventory } from '@/lib/orderService';
import { invalidateProduct, invalidateProductListings } from '@/lib/cache/invalidation';
import { assertSafeRemoteImageUrl } from '@/lib/mcp/services/images';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  AdminAnalyticsRangeInputSchema,
  AdminBulkUpdateProductsInputSchema,
  AdminCustomerIdInputSchema,
  AdminCustomerOrdersInputSchema,
  AdminDailySalesInputSchema,
  AdminDeliverOrderInputSchema,
  AdminGetPendingOrdersInputSchema,
  AdminGetProductInputSchema,
  AdminImportProductsInputSchema,
  AdminListCustomersInputSchema,
  AdminListOrdersInputSchema,
  AdminListProductsInputSchema,
  AdminMonthlySalesInputSchema,
  AdminOrderTransitionInputSchema,
  AdminProductIdInputSchema,
  AdminCreateProductInputSchema,
  AdminDeleteProductInputSchema,
  AdminSearchCustomersInputSchema,
  AdminSearchOrdersInputSchema,
  AdminSearchProductsInputSchema,
  AdminShipOrderInputSchema,
  AdminTopProductsInputSchema,
  AdminUpdateOrderStatusInputSchema,
  AdminUpdateProductInputSchema,
  CancelOrderInputSchema,
  OrderIdInputSchema,
  buildProductUrl,
  sanitizeUntrustedCatalogText,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

type FulfillmentStatus = 'unfulfilled' | 'processing' | 'shipped' | 'delivered' | 'cancelled';

const PERMITTED_FULFILLMENT_TRANSITIONS: Record<FulfillmentStatus, Set<FulfillmentStatus>> = {
  unfulfilled: new Set(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled']),
  processing: new Set(['processing', 'shipped', 'delivered', 'cancelled']),
  shipped: new Set(['shipped', 'delivered', 'cancelled']),
  delivered: new Set(['delivered']),
  cancelled: new Set(['cancelled']),
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function serializeAdminOrderSummary(o: Record<string, unknown>) {
  const courier = (o.courier as Record<string, unknown> | undefined) || {};
  const addr = (o.shippingAddress as Record<string, unknown> | undefined) || {};
  const phone = typeof addr.phone === 'string' ? addr.phone : '';
  const courierName =
    (typeof courier.name === 'string' && courier.name) ||
    (typeof o.courierName === 'string' ? o.courierName : null);
  const trackingId =
    (typeof courier.trackingId === 'string' && courier.trackingId) ||
    (typeof o.trackingId === 'string' ? o.trackingId : null);

  return {
    orderId: String(o._id),
    invoiceNumber: (o.invoiceNumber as string | undefined) || null,
    shortId: (o.shortId as string | undefined) || null,
    customerName: o.customerName ? sanitizeUntrustedCatalogText(o.customerName, 80) : null,
    customerPhoneMasked: phone ? `${phone.slice(0, 4)}****${phone.slice(-3)}` : null,
    grandTotal: Number(o.totalAmount ?? 0),
    paymentStatus: String(o.paymentStatus || 'pending'),
    paymentMethod: String(o.paymentMethod || 'cod'),
    fulfillmentStatus: String(o.fulfillmentStatus || 'unfulfilled'),
    courierName,
    trackingId,
    courierStatus: (o.courierStatus as string | undefined) || null,
    createdAt: o.createdAt,
  };
}

function serializeAdminProductSummary(p: Record<string, unknown>) {
  const categoryObj =
    p.category && typeof p.category === 'object' && 'name' in (p.category as object)
      ? {
          id: String((p.category as { _id: unknown })._id),
          name: sanitizeUntrustedCatalogText((p.category as { name?: string }).name, 80),
        }
      : p.category
      ? { id: String(p.category) }
      : null;

  const images = Array.isArray(p.images) ? p.images : [];
  return {
    productId: String(p._id),
    title: sanitizeUntrustedCatalogText(p.title, 180),
    slug: String(p.slug || ''),
    url: buildProductUrl(String(p.slug || '')),
    price: Number(p.price ?? 0),
    compareAtPrice: p.compareAtPrice != null ? Number(p.compareAtPrice) : null,
    inventory: Math.max(0, Number(p.inventory ?? 0)),
    isPublished: Boolean(p.isPublished),
    isFreeShipping: Boolean(p.isFreeShipping),
    badge: p.badge ? sanitizeUntrustedCatalogText(p.badge, 60) : null,
    category: categoryObj,
    tags: Array.isArray(p.tags) ? p.tags.map((t) => sanitizeUntrustedCatalogText(t, 50)) : [],
    hasVariations: Boolean(p.hasVariations),
    variantCount: Array.isArray(p.variants) ? p.variants.length : 0,
    imageCount: images.length,
    thumbnailUrl: (images[0] as { url?: string } | undefined)?.url || null,
    updatedAt: p.updatedAt,
  };
}

async function runIdempotentAdminOperation<T>(
  operation: string,
  actorId: string,
  idempotencyKey: string | undefined,
  requestPayload: unknown,
  work: () => Promise<T>
): Promise<{ result: T; idempotentReplay: boolean }> {
  if (!idempotencyKey) {
    return { result: await work(), idempotentReplay: false };
  }

  const scopeKey = `${operation}:${actorId}:${idempotencyKey}`;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(requestPayload))
    .digest('hex');

  const existing = (await IdempotencyKey.findOne({ scopeKey }).lean()) as {
    requestHash: string;
    status: string;
    responseData: T;
  } | null;

  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new McpDomainError(
        'CONFLICT',
        'Idempotency key was already used with a different payload.',
        409
      );
    }
    if (existing.status === 'completed' && existing.responseData) {
      return { result: existing.responseData, idempotentReplay: true };
    }
    if (existing.status === 'in_progress') {
      throw new McpDomainError('CONFLICT', 'Identical request is already in progress.', 409);
    }
  }

  try {
    await IdempotencyKey.create({
      scopeKey,
      operation,
      actorId,
      requestHash,
      status: 'in_progress',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
  } catch (dupErr: unknown) {
    if ((dupErr as { code?: number })?.code === 11000) {
      throw new McpDomainError('CONFLICT', 'Identical request is already in progress.', 409);
    }
    throw dupErr;
  }

  try {
    const result = await work();
    await IdempotencyKey.updateOne(
      { scopeKey },
      { $set: { status: 'completed', responseData: result } }
    );
    return { result, idempotentReplay: false };
  } catch (err) {
    await IdempotencyKey.updateOne({ scopeKey }, { $set: { status: 'failed' } }).catch(() => undefined);
    throw err;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRODUCT MANAGEMENT SERVICES
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminCreateProductService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateProductInputSchema>
) {
  await dbConnect();
  const input = AdminCreateProductInputSchema.parse(rawInput);

  const existingSlug = await Product.findOne({ slug: input.slug }).select('_id').lean();
  if (existingSlug) {
    throw new McpDomainError('CONFLICT', `A product with slug "${input.slug}" already exists.`, 409);
  }

  for (const img of input.images) {
    await assertSafeRemoteImageUrl(img.url, { verifyDns: false });
  }

  const created = await Product.create({
    title: input.title,
    slug: input.slug,
    description: input.description,
    longDescription: input.longDescription,
    descriptionHeading: input.descriptionHeading || '',
    keyFeatures: input.keyFeatures || [],
    specifications: input.specifications || [],
    price: input.price,
    compareAtPrice: input.compareAtPrice,
    category: input.categoryId ? new mongoose.Types.ObjectId(input.categoryId) : undefined,
    badge: input.badge,
    inventory: input.inventory,
    isPublished: input.isPublished,
    isFreeShipping: input.isFreeShipping,
    shippingRate: input.shippingRate ?? null,
    tags: input.tags,
    ageRange: input.ageRange,
    images: input.images,
    hasVariations: Boolean(input.hasVariations && input.variants?.length),
    variants: input.variants || [],
  });

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_product',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(created._id),
    newValue: {
      title: created.title,
      slug: created.slug,
      price: created.price,
      inventory: created.inventory,
      isPublished: created.isPublished,
    },
    reason: 'Created via Admin MCP',
    source: 'mcp',
  });

  await invalidateProductListings();

  return {
    created: true,
    productId: String(created._id),
    title: sanitizeUntrustedCatalogText(created.title, 180),
    slug: created.slug,
    url: buildProductUrl(created.slug),
    price: created.price,
    inventory: created.inventory,
    isPublished: created.isPublished,
  };
}

export async function adminUpdateProductService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateProductInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateProductInputSchema.parse(rawInput);

  const product = await Product.findById(input.productId);
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  if (input.slug !== undefined && input.slug !== product.slug) {
    const slugConflict = await Product.findOne({
      slug: input.slug,
      _id: { $ne: product._id },
    })
      .select('_id')
      .lean();
    if (slugConflict) {
      throw new McpDomainError('CONFLICT', `A product with slug "${input.slug}" already exists.`, 409);
    }
    product.slug = input.slug;
  }

  const previousSnapshot = {
    title: product.title,
    slug: product.slug,
    price: product.price,
    isPublished: product.isPublished,
  };

  if (input.title !== undefined) product.title = input.title;
  if (input.description !== undefined) product.description = input.description;
  if (input.longDescription !== undefined) product.longDescription = input.longDescription;
  if (input.descriptionHeading !== undefined) product.descriptionHeading = input.descriptionHeading;
  if (input.keyFeatures !== undefined) product.keyFeatures = input.keyFeatures;
  if (input.specifications !== undefined) product.specifications = input.specifications;
  if (input.price !== undefined) product.price = input.price;
  if (input.compareAtPrice !== undefined) product.compareAtPrice = input.compareAtPrice ?? undefined;
  if (input.categoryId !== undefined) {
    product.category = input.categoryId ? new mongoose.Types.ObjectId(input.categoryId) : undefined;
  }
  if (input.badge !== undefined) product.badge = input.badge ?? undefined;
  if (input.isPublished !== undefined) product.isPublished = input.isPublished;
  if (input.isFreeShipping !== undefined) product.isFreeShipping = input.isFreeShipping;
  if (input.shippingRate !== undefined) product.shippingRate = input.shippingRate ?? null;
  if (input.tags !== undefined) product.tags = input.tags;
  if (input.ageRange !== undefined) product.ageRange = input.ageRange;

  // Existing product.images are preserved untouched
  await product.save();

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_update_product',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(product._id),
    previousValue: previousSnapshot,
    newValue: {
      title: product.title,
      slug: product.slug,
      price: product.price,
      isPublished: product.isPublished,
    },
    reason: 'Updated via Admin MCP',
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(product._id), product.slug),
    invalidateProductListings(),
  ]);

  return {
    updated: true,
    productId: String(product._id),
    title: sanitizeUntrustedCatalogText(product.title, 180),
    slug: product.slug,
    url: buildProductUrl(product.slug),
    price: product.price,
    isPublished: product.isPublished,
    imageCount: Array.isArray(product.images) ? product.images.length : 0,
  };
}

export async function adminGetProductService(
  rawInput: z.infer<typeof AdminGetProductInputSchema>
) {
  await dbConnect();
  const input = AdminGetProductInputSchema.parse(rawInput);

  const filter = input.productId
    ? { _id: new mongoose.Types.ObjectId(input.productId) }
    : { slug: input.slug };

  const product = (await Product.findOne(filter)
    .populate('category', 'name slug')
    .lean()) as Record<string, unknown> | null;

  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  return {
    ...serializeAdminProductSummary(product),
    description: sanitizeUntrustedCatalogText(product.description, 2000),
    longDescription: sanitizeUntrustedCatalogText(product.longDescription, 4000),
    descriptionHeading: sanitizeUntrustedCatalogText(product.descriptionHeading, 200),
    keyFeatures: Array.isArray(product.keyFeatures)
      ? product.keyFeatures.map((k) => sanitizeUntrustedCatalogText(k, 200))
      : [],
    specifications: Array.isArray(product.specifications) ? product.specifications : [],
    ageRange: product.ageRange || null,
    shippingRate: product.shippingRate ?? null,
    images: Array.isArray(product.images) ? product.images : [],
    variants: Array.isArray(product.variants) ? product.variants : [],
    soldCount: Number(product.soldCount ?? 0),
    rating: Number(product.rating ?? 0),
    reviewCount: Number(product.reviewCount ?? 0),
    createdAt: product.createdAt,
  };
}

export async function adminListProductsService(
  rawInput: z.infer<typeof AdminListProductsInputSchema>
) {
  await dbConnect();
  const input = AdminListProductsInputSchema.parse(rawInput);

  const filter: Record<string, unknown> = {};
  if (input.isPublished !== undefined) filter.isPublished = input.isPublished;
  if (input.categoryId) filter.category = new mongoose.Types.ObjectId(input.categoryId);
  if (input.outOfStockOnly) filter.inventory = { $lte: 0 };

  const sortMap: Record<string, Record<string, 1 | -1>> = {
    newest: { createdAt: -1 },
    'price-asc': { price: 1 },
    'price-desc': { price: -1 },
    'inventory-asc': { inventory: 1 },
  };

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select('title slug price compareAtPrice inventory isPublished isFreeShipping badge category tags hasVariations variants images updatedAt')
      .populate('category', 'name slug')
      .sort(sortMap[input.sort] || { createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  return {
    products: (docs as Array<Record<string, unknown>>).map(serializeAdminProductSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminSearchProductsService(
  rawInput: z.infer<typeof AdminSearchProductsInputSchema>
) {
  await dbConnect();
  const input = AdminSearchProductsInputSchema.parse(rawInput);
  const rx = new RegExp(escapeRegex(input.query), 'i');

  const filter: Record<string, unknown> = {
    $or: [{ title: rx }, { slug: rx }, { tags: rx }, { description: rx }],
  };
  if (input.isPublished !== undefined) filter.isPublished = input.isPublished;
  if (input.categoryId) filter.category = new mongoose.Types.ObjectId(input.categoryId);
  if (input.minPrice !== undefined || input.maxPrice !== undefined) {
    filter.price = {
      ...(input.minPrice !== undefined ? { $gte: input.minPrice } : {}),
      ...(input.maxPrice !== undefined ? { $lte: input.maxPrice } : {}),
    };
  }

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select('title slug price compareAtPrice inventory isPublished isFreeShipping badge category tags hasVariations variants images updatedAt')
      .populate('category', 'name slug')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  return {
    query: input.query,
    products: (docs as Array<Record<string, unknown>>).map(serializeAdminProductSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminSetPublishService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminProductIdInputSchema>,
  isPublished: boolean
) {
  await dbConnect();
  const input = AdminProductIdInputSchema.parse(rawInput);

  const product = (await Product.findByIdAndUpdate(
    input.productId,
    { $set: { isPublished } },
    { new: true }
  ).lean()) as { _id: mongoose.Types.ObjectId; slug: string; title: string; isPublished: boolean } | null;

  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  await AuditLog.create({
    category: 'admin_product',
    action: isPublished ? 'admin_publish_product' : 'admin_unpublish_product',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(product._id),
    newValue: { isPublished },
    reason: isPublished ? 'Published via Admin MCP' : 'Unpublished via Admin MCP',
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(product._id), product.slug),
    invalidateProductListings(),
  ]);

  return {
    productId: String(product._id),
    title: sanitizeUntrustedCatalogText(product.title, 180),
    slug: product.slug,
    isPublished: product.isPublished,
  };
}

export async function adminDeleteProductService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteProductInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteProductInputSchema.parse(rawInput);

  if (!input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Deleting a product is destructive. Re-run with confirm=true to proceed.',
      400
    );
  }

  const deleted = (await Product.findByIdAndDelete(input.productId).lean()) as {
    _id: mongoose.Types.ObjectId;
    title: string;
    slug: string;
  } | null;

  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_product',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(deleted._id),
    previousValue: { title: deleted.title, slug: deleted.slug },
    reason: input.reason,
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(deleted._id), deleted.slug),
    invalidateProductListings(),
  ]);

  return {
    deleted: true,
    productId: String(deleted._id),
    slug: deleted.slug,
  };
}

export async function adminBulkUpdateProductsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminBulkUpdateProductsInputSchema>
) {
  await dbConnect();
  const input = AdminBulkUpdateProductsInputSchema.parse(rawInput);

  const hasBulkUnpublish = input.updates.filter((u) => u.isPublished === false).length > 1;
  if ((input.updates.length > 10 || hasBulkUnpublish) && !input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Bulk product updates affecting >10 items or unpublishing multiple items require confirm=true.',
      400
    );
  }

  const { result, idempotentReplay } = await runIdempotentAdminOperation(
    'admin_bulk_update_products',
    principal.userId,
    input.idempotencyKey,
    input.updates,
    async () => {
      const results: Array<{
        productId: string;
        success: boolean;
        error?: string;
      }> = [];

      for (const item of input.updates) {
        try {
          const patch: Record<string, unknown> = {};
          if (item.price !== undefined) patch.price = item.price;
          if (item.compareAtPrice !== undefined) patch.compareAtPrice = item.compareAtPrice ?? undefined;
          if (item.isPublished !== undefined) patch.isPublished = item.isPublished;
          if (item.isFreeShipping !== undefined) patch.isFreeShipping = item.isFreeShipping;
          if (item.badge !== undefined) patch.badge = item.badge ?? undefined;
          if (item.tags !== undefined) patch.tags = item.tags;

          const updated = (await Product.findByIdAndUpdate(
            item.productId,
            { $set: patch },
            { new: true }
          ).lean()) as { _id: mongoose.Types.ObjectId; slug: string } | null;

          if (!updated) {
            results.push({ productId: item.productId, success: false, error: 'Product not found' });
            continue;
          }

          await invalidateProduct(String(updated._id), updated.slug);
          results.push({ productId: item.productId, success: true });
        } catch (err) {
          results.push({
            productId: item.productId,
            success: false,
            error: err instanceof Error ? err.message : 'Update failed',
          });
        }
      }

      const succeededCount = results.filter((r) => r.success).length;
      const failedCount = results.length - succeededCount;

      await AuditLog.create({
        category: 'admin_product',
        action: 'admin_bulk_update_products',
        actorId: principal.userId,
        actorRole: principal.role,
        targetType: 'ProductBatch',
        targetId: String(principal.userId),
        newValue: { total: results.length, succeededCount, failedCount },
        reason: 'Bulk product update via Admin MCP',
        source: 'mcp',
      });

      await invalidateProductListings();

      return {
        totalRequested: results.length,
        succeededCount,
        failedCount,
        results,
      };
    }
  );

  return { ...result, idempotentReplay };
}

export async function adminImportProductsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminImportProductsInputSchema>
) {
  await dbConnect();
  const input = AdminImportProductsInputSchema.parse(rawInput);

  const { result, idempotentReplay } = await runIdempotentAdminOperation(
    'admin_import_products',
    principal.userId,
    input.idempotencyKey,
    { count: input.products.length, slugs: input.products.map((p) => p.slug) },
    async () => {
      const results: Array<{
        slug: string;
        action: 'created' | 'updated' | 'failed';
        productId?: string;
        error?: string;
      }> = [];

      for (const item of input.products) {
        try {
          for (const img of item.images) {
            await assertSafeRemoteImageUrl(img.url, { verifyDns: false });
          }

          const existing = (await Product.findOne({ slug: item.slug })
            .select('_id')
            .lean()) as { _id: mongoose.Types.ObjectId } | null;

          if (existing && !input.updateIfSlugExists) {
            results.push({
              slug: item.slug,
              action: 'failed',
              error: 'Slug already exists (set updateIfSlugExists=true to update)',
            });
            continue;
          }

          if (existing) {
            await Product.findByIdAndUpdate(
              existing._id,
              {
                $set: {
                  title: item.title,
                  description: item.description,
                  longDescription: item.longDescription,
                  price: item.price,
                  compareAtPrice: item.compareAtPrice,
                  isPublished: item.isPublished,
                  isFreeShipping: item.isFreeShipping,
                  tags: item.tags,
                  badge: item.badge,
                  ageRange: item.ageRange,
                  ...(item.images.length > 0 ? { images: item.images } : {}),
                },
              },
              { new: true }
            );
            results.push({
              slug: item.slug,
              action: 'updated',
              productId: String(existing._id),
            });
          } else {
            const created = await Product.create({
              title: item.title,
              slug: item.slug,
              description: item.description,
              longDescription: item.longDescription,
              descriptionHeading: item.descriptionHeading || '',
              keyFeatures: item.keyFeatures || [],
              specifications: item.specifications || [],
              price: item.price,
              compareAtPrice: item.compareAtPrice,
              category: item.categoryId ? new mongoose.Types.ObjectId(item.categoryId) : undefined,
              badge: item.badge,
              inventory: item.inventory,
              isPublished: item.isPublished,
              isFreeShipping: item.isFreeShipping,
              shippingRate: item.shippingRate ?? null,
              tags: item.tags,
              ageRange: item.ageRange,
              images: item.images,
              hasVariations: Boolean(item.hasVariations && item.variants?.length),
              variants: item.variants || [],
            });
            results.push({
              slug: item.slug,
              action: 'created',
              productId: String(created._id),
            });
          }
        } catch (err) {
          results.push({
            slug: item.slug,
            action: 'failed',
            error: err instanceof Error ? err.message : 'Import item failed',
          });
        }
      }

      const createdCount = results.filter((r) => r.action === 'created').length;
      const updatedCount = results.filter((r) => r.action === 'updated').length;
      const failedCount = results.filter((r) => r.action === 'failed').length;

      await AuditLog.create({
        category: 'admin_product',
        action: 'admin_import_products',
        actorId: principal.userId,
        actorRole: principal.role,
        targetType: 'ProductBatch',
        targetId: String(principal.userId),
        newValue: { createdCount, updatedCount, failedCount },
        reason: 'Imported products via Admin MCP',
        source: 'mcp',
      });

      await invalidateProductListings();

      return {
        totalProcessed: results.length,
        createdCount,
        updatedCount,
        failedCount,
        results,
      };
    }
  );

  return { ...result, idempotentReplay };
}

// ═══════════════════════════════════════════════════════════════════════════════
// ORDER LIFECYCLE MANAGEMENT SERVICES
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListOrdersService(
  rawInput: z.infer<typeof AdminListOrdersInputSchema>
) {
  await dbConnect();
  const input = AdminListOrdersInputSchema.parse(rawInput);

  const filter: Record<string, unknown> = {};
  if (input.fulfillmentStatus) filter.fulfillmentStatus = input.fulfillmentStatus;
  if (input.paymentStatus) filter.paymentStatus = input.paymentStatus;
  if (input.courierStatus) filter.courierStatus = input.courierStatus;

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Order.find(filter)
      .select(
        'invoiceNumber shortId customerName shippingAddress.phone totalAmount paymentStatus paymentMethod fulfillmentStatus courier courierStatus createdAt'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    orders: (docs as Array<Record<string, unknown>>).map(serializeAdminOrderSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminSearchOrdersService(
  rawInput: z.infer<typeof AdminSearchOrdersInputSchema>
) {
  await dbConnect();
  const input = AdminSearchOrdersInputSchema.parse(rawInput);
  const q = input.query.trim();
  const rx = new RegExp(escapeRegex(q), 'i');

  const orClauses: Record<string, unknown>[] = [
    { invoiceNumber: rx },
    { shortId: rx },
    { customerName: rx },
    { customerEmail: rx },
    { 'shippingAddress.phone': rx },
    { 'courier.trackingId': rx },
    { 'courier.consignmentId': rx },
  ];
  if (mongoose.Types.ObjectId.isValid(q)) {
    orClauses.push({ _id: new mongoose.Types.ObjectId(q) });
  }

  const filter: Record<string, unknown> = { $or: orClauses };
  if (input.fulfillmentStatus) filter.fulfillmentStatus = input.fulfillmentStatus;
  if (input.paymentStatus) filter.paymentStatus = input.paymentStatus;

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Order.find(filter)
      .select(
        'invoiceNumber shortId customerName shippingAddress.phone totalAmount paymentStatus paymentMethod fulfillmentStatus courier courierStatus createdAt'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    query: input.query,
    orders: (docs as Array<Record<string, unknown>>).map(serializeAdminOrderSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminGetPendingOrdersService(
  rawInput: z.infer<typeof AdminGetPendingOrdersInputSchema>
) {
  await dbConnect();
  const input = AdminGetPendingOrdersInputSchema.parse(rawInput);

  const statuses = input.includeProcessing ? ['unfulfilled', 'processing'] : ['unfulfilled'];
  const filter = { fulfillmentStatus: { $in: statuses } };

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Order.find(filter)
      .select(
        'invoiceNumber shortId customerName shippingAddress.phone totalAmount paymentStatus paymentMethod fulfillmentStatus courier courierStatus createdAt'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    statuses,
    orders: (docs as Array<Record<string, unknown>>).map(serializeAdminOrderSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminGetOrderService(
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  await dbConnect();
  const input = OrderIdInputSchema.parse(rawInput);

  const order = (await Order.findById(input.orderId).lean()) as Record<string, unknown> | null;
  if (!order) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }

  const courier = (order.courier as Record<string, unknown> | undefined) || {};
  return {
    orderId: String(order._id),
    invoiceNumber: (order.invoiceNumber as string | undefined) || null,
    shortId: (order.shortId as string | undefined) || null,
    customerName: order.customerName,
    customerEmail: order.customerEmail,
    shippingAddress: order.shippingAddress,
    shippingZone: order.shippingZone,
    items: order.items,
    subtotal: order.subtotal,
    discountTotal: order.discountAmount,
    couponCode: order.couponCode || null,
    shippingTotal: order.shippingCost,
    grandTotal: order.totalAmount,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    fulfillmentStatus: order.fulfillmentStatus,
    courier: courier.name || courier.trackingId ? courier : null,
    courierName: (courier.name as string | undefined) || null,
    trackingId: (courier.trackingId as string | undefined) || null,
    courierStatus: (order.courierStatus as string | undefined) || null,
    estimatedDeliveryDate: order.estimatedDeliveryDate || null,
    trackingTimeline: order.trackingTimeline || [],
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export async function adminGetOrderHistoryService(
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  await dbConnect();
  const input = OrderIdInputSchema.parse(rawInput);

  const [order, auditLogs] = await Promise.all([
    Order.findById(input.orderId)
      .select('invoiceNumber fulfillmentStatus paymentStatus courier courierStatus trackingTimeline createdAt updatedAt')
      .lean() as Promise<Record<string, unknown> | null>,
    AuditLog.find({ targetType: 'Order', targetId: input.orderId })
      .sort({ createdAt: -1 })
      .limit(25)
      .lean(),
  ]);

  if (!order) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }

  return {
    orderId: String(order._id),
    invoiceNumber: (order.invoiceNumber as string | undefined) || null,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    courierStatus: order.courierStatus || null,
    trackingTimeline: order.trackingTimeline || [],
    auditHistory: auditLogs.map((a) => ({
      action: a.action,
      actorId: a.actorId,
      actorRole: a.actorRole,
      previousValue: a.previousValue,
      newValue: a.newValue,
      reason: a.reason,
      createdAt: a.createdAt,
    })),
  };
}

export async function adminUpdateOrderStatusService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateOrderStatusInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateOrderStatusInputSchema.parse(rawInput);

  const existing = (await Order.findById(input.orderId)
    .select('invoiceNumber fulfillmentStatus paymentStatus courier courierStatus')
    .lean()) as {
    _id: mongoose.Types.ObjectId;
    invoiceNumber?: string;
    fulfillmentStatus: FulfillmentStatus;
    paymentStatus: string;
    courier?: Record<string, unknown>;
    courierStatus?: string;
  } | null;

  if (!existing) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }

  if (input.fulfillmentStatus) {
    const allowed = PERMITTED_FULFILLMENT_TRANSITIONS[existing.fulfillmentStatus];
    if (!allowed?.has(input.fulfillmentStatus)) {
      throw new McpDomainError(
        'CONFLICT',
        `Transition from "${existing.fulfillmentStatus}" to "${input.fulfillmentStatus}" is not permitted.`,
        409
      );
    }
  }

  if (input.fulfillmentStatus === 'cancelled' && !input.confirmDestructive) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Cancelling an order is destructive. Set confirmDestructive=true to confirm.',
      400
    );
  }

  const updateFields: Record<string, unknown> = {};
  if (input.fulfillmentStatus) updateFields.fulfillmentStatus = input.fulfillmentStatus;
  if (input.paymentStatus) updateFields.paymentStatus = input.paymentStatus;
  if (input.courierStatus !== undefined) updateFields.courierStatus = input.courierStatus;
  if (input.estimatedDeliveryDate) {
    const parsedDate = new Date(input.estimatedDeliveryDate);
    if (!Number.isNaN(parsedDate.getTime())) {
      updateFields.estimatedDeliveryDate = parsedDate;
    }
  }

  if (input.courierName !== undefined || input.trackingId !== undefined) {
    const courierName =
      input.courierName || (existing.courier?.name as string | undefined) || 'Steadfast';
    const trackingId =
      input.trackingId || (existing.courier?.trackingId as string | undefined) || '';
    updateFields.courier = {
      ...(existing.courier || {}),
      name: courierName,
      code: courierName.toLowerCase().replace(/\s+/g, '-'),
      trackingId,
      trackingUrl: getCourierTrackingUrl(courierName, trackingId),
    };
  }

  const updateOps: Record<string, unknown> = { $set: updateFields };
  if (input.timelineNote || input.fulfillmentStatus || input.courierStatus) {
    const nextFulfillment = input.fulfillmentStatus || existing.fulfillmentStatus;
    const nextCourierStatus = input.courierStatus || existing.courierStatus;
    const steps = getTrackingSteps(nextFulfillment, nextCourierStatus);
    const activeStep = steps.find((s) => s.active) || steps[0];

    updateOps.$push = {
      trackingTimeline: {
        status: input.courierStatus || input.fulfillmentStatus || existing.fulfillmentStatus,
        title: input.fulfillmentStatus
          ? `Order ${input.fulfillmentStatus}`
          : activeStep?.title || 'Tracking Update',
        timestamp: new Date(),
        description:
          input.timelineNote || activeStep?.description || 'Updated by admin via MCP',
      },
    };
  }

  type AdminUpdatedOrderDoc = {
    _id: mongoose.Types.ObjectId;
    invoiceNumber?: string;
    fulfillmentStatus: string;
    paymentStatus: string;
    courier?: { name?: string; trackingId?: string; trackingUrl?: string };
    courierStatus?: string;
  };

  const updated = await runMongoTransaction<AdminUpdatedOrderDoc | null>(async (txSession) => {
    const sessionOpt = txSession ? { session: txSession } : undefined;
    const nextOrder = (await Order.findOneAndUpdate(
      {
        _id: input.orderId,
        fulfillmentStatus: existing.fulfillmentStatus,
      },
      updateOps,
      { new: true, ...(sessionOpt || {}) }
    ).lean()) as AdminUpdatedOrderDoc | null;

    if (!nextOrder) {
      throw new McpDomainError(
        'CONFLICT',
        'Order update conflict: fulfillment status changed concurrently.',
        409
      );
    }

    if (existing.fulfillmentStatus !== 'cancelled' && nextOrder.fulfillmentStatus === 'cancelled') {
      await restoreOrderInventory(String(existing._id), txSession);
    }
    return nextOrder;
  });

  if (!updated) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order update failed.', 404);
  }

  await AuditLog.create({
    category: 'admin_order',
    action: 'admin_update_order_status',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Order',
    targetId: String(existing._id),
    previousValue: {
      fulfillmentStatus: existing.fulfillmentStatus,
      paymentStatus: existing.paymentStatus,
      courier: existing.courier,
    },
    newValue: {
      fulfillmentStatus: updated.fulfillmentStatus,
      paymentStatus: updated.paymentStatus,
      courier: updated.courier,
    },
    reason: input.timelineNote || 'Admin update via MCP',
    source: 'mcp',
  });

  return {
    updated: true,
    orderId: String(updated._id),
    invoiceNumber: updated.invoiceNumber || null,
    fulfillmentStatus: updated.fulfillmentStatus,
    paymentStatus: updated.paymentStatus,
    courierName: updated.courier?.name || null,
    trackingId: updated.courier?.trackingId || null,
    courierStatus: updated.courierStatus || null,
  };
}

export async function adminConfirmOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminOrderTransitionInputSchema>
) {
  const input = AdminOrderTransitionInputSchema.parse(rawInput);
  return adminUpdateOrderStatusService(principal, {
    orderId: input.orderId,
    fulfillmentStatus: 'processing',
    timelineNote: input.note || 'Order confirmed and queued for processing via MCP',
    confirmDestructive: false,
  });
}

export async function adminProcessOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminOrderTransitionInputSchema>
) {
  const input = AdminOrderTransitionInputSchema.parse(rawInput);
  return adminUpdateOrderStatusService(principal, {
    orderId: input.orderId,
    fulfillmentStatus: 'processing',
    timelineNote: input.note || 'Order moved to processing via MCP',
    confirmDestructive: false,
  });
}

export async function adminShipOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminShipOrderInputSchema>
) {
  const input = AdminShipOrderInputSchema.parse(rawInput);
  return adminUpdateOrderStatusService(principal, {
    orderId: input.orderId,
    fulfillmentStatus: 'shipped',
    courierName: input.courierName,
    trackingId: input.trackingId,
    courierStatus: 'in_transit',
    estimatedDeliveryDate: input.estimatedDeliveryDate,
    timelineNote: input.note || `Handed over to ${input.courierName || 'courier'} via MCP`,
    confirmDestructive: false,
  });
}

export async function adminDeliverOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeliverOrderInputSchema>
) {
  await dbConnect();
  const input = AdminDeliverOrderInputSchema.parse(rawInput);
  const current = (await Order.findById(input.orderId)
    .select('fulfillmentStatus paymentMethod paymentStatus')
    .lean()) as {
    fulfillmentStatus: FulfillmentStatus;
    paymentMethod: string;
    paymentStatus: string;
  } | null;

  if (!current) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }
  if (current.fulfillmentStatus === 'unfulfilled' || current.fulfillmentStatus === 'cancelled') {
    throw new McpDomainError(
      'CONFLICT',
      `Cannot mark order delivered while status is "${current.fulfillmentStatus}". Confirm/process or ship first.`,
      409
    );
  }

  return adminUpdateOrderStatusService(principal, {
    orderId: input.orderId,
    fulfillmentStatus: 'delivered',
    courierStatus: 'delivered',
    ...(input.markCodPaid && current.paymentMethod === 'cod' ? { paymentStatus: 'paid' as const } : {}),
    timelineNote: input.note || 'Delivered to customer (updated via MCP)',
    confirmDestructive: false,
  });
}

export async function adminCancelOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof CancelOrderInputSchema>
) {
  await dbConnect();
  const input = CancelOrderInputSchema.parse(rawInput);

  if (!input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Order cancellation requires confirm=true.',
      400
    );
  }

  const orderId = new mongoose.Types.ObjectId(input.orderId);
  const existing = (await Order.findById(orderId).select('invoiceNumber fulfillmentStatus').lean()) as {
    _id: mongoose.Types.ObjectId;
    invoiceNumber?: string;
    fulfillmentStatus: string;
  } | null;

  if (!existing) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }
  if (existing.fulfillmentStatus === 'cancelled') {
    throw new McpDomainError('CONFLICT', 'Order is already cancelled.', 409);
  }
  if (existing.fulfillmentStatus === 'delivered') {
    throw new McpDomainError('CONFLICT', 'Delivered orders cannot be cancelled.', 409);
  }

  let previousStatus = '';

  await runMongoTransaction(async (txSession) => {
    const sessionOpt = txSession ? { session: txSession } : undefined;
    const prev = (await Order.findOneAndUpdate(
      { _id: orderId, fulfillmentStatus: { $nin: ['cancelled', 'delivered'] } },
      {
        $set: { fulfillmentStatus: 'cancelled', courierStatus: 'cancelled' },
        $push: {
          trackingTimeline: {
            status: 'cancelled',
            title: 'Order Cancelled by Admin',
            timestamp: new Date(),
            description: input.reason,
          },
        },
      },
      { new: false, ...(sessionOpt || {}) }
    ).lean()) as { fulfillmentStatus?: string } | null;

    if (!prev) {
      throw new McpDomainError('CONFLICT', 'Order was already cancelled or delivered concurrently.', 409);
    }
    previousStatus = prev.fulfillmentStatus || existing.fulfillmentStatus;

    try {
      await restoreOrderInventory(String(orderId), txSession);
    } catch (restoreErr) {
      if (!txSession) {
        await Order.updateOne(
          { _id: orderId },
          { $set: { fulfillmentStatus: previousStatus } }
        ).catch(() => undefined);
      }
      throw restoreErr;
    }
  });

  await AuditLog.create({
    category: 'admin_order',
    action: 'admin_cancel_order',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Order',
    targetId: String(orderId),
    previousValue: { fulfillmentStatus: previousStatus || existing.fulfillmentStatus },
    newValue: { fulfillmentStatus: 'cancelled' },
    reason: input.reason,
    source: 'mcp',
  });

  return {
    cancelled: true,
    orderId: String(orderId),
    invoiceNumber: existing.invoiceNumber || null,
    previousStatus: previousStatus || existing.fulfillmentStatus,
    fulfillmentStatus: 'cancelled',
    inventoryRestored: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// CUSTOMER MANAGEMENT SERVICES
// ═══════════════════════════════════════════════════════════════════════════════

function sanitizeAdminCustomerRecord(u: Record<string, unknown>) {
  return {
    customerId: String(u._id),
    name: sanitizeUntrustedCatalogText(u.name, 100),
    email: String(u.email || ''),
    role: String(u.role || 'customer'),
    savedAddressCount: Array.isArray(u.addresses) ? u.addresses.length : 0,
    createdAt: u.createdAt,
  };
}

export async function adminListCustomersService(
  rawInput: z.infer<typeof AdminListCustomersInputSchema>
) {
  await dbConnect();
  const input = AdminListCustomersInputSchema.parse(rawInput);

  const filter = { role: 'customer' };
  const skip = (input.page - 1) * input.limit;

  const [docs, total] = await Promise.all([
    User.find(filter)
      .select('name email role addresses createdAt')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    User.countDocuments(filter),
  ]);

  return {
    customers: (docs as Array<Record<string, unknown>>).map(sanitizeAdminCustomerRecord),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminSearchCustomersService(
  rawInput: z.infer<typeof AdminSearchCustomersInputSchema>
) {
  await dbConnect();
  const input = AdminSearchCustomersInputSchema.parse(rawInput);
  const rx = new RegExp(escapeRegex(input.query), 'i');

  const filter = {
    role: 'customer',
    $or: [{ name: rx }, { email: rx }],
  };
  const skip = (input.page - 1) * input.limit;

  const [docs, total] = await Promise.all([
    User.find(filter)
      .select('name email role addresses createdAt')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    User.countDocuments(filter),
  ]);

  return {
    query: input.query,
    customers: (docs as Array<Record<string, unknown>>).map(sanitizeAdminCustomerRecord),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminGetCustomerService(
  rawInput: z.infer<typeof AdminCustomerIdInputSchema>
) {
  await dbConnect();
  const input = AdminCustomerIdInputSchema.parse(rawInput);

  const user = (await User.findById(input.customerId)
    .select('name email role addresses createdAt')
    .lean()) as Record<string, unknown> | null;

  if (!user) {
    throw new McpDomainError('NOT_FOUND', 'Customer not found.', 404);
  }

  const orderCount = await Order.countDocuments({ customerEmail: user.email });
  return {
    ...sanitizeAdminCustomerRecord(user),
    orderCount,
    addresses: Array.isArray(user.addresses)
      ? user.addresses.map((a: Record<string, unknown>) => ({
          label: sanitizeUntrustedCatalogText(a.label, 40),
          city: sanitizeUntrustedCatalogText(a.city, 60),
          state: sanitizeUntrustedCatalogText(a.state, 60),
        }))
      : [],
  };
}

export async function adminGetCustomerOrdersService(
  rawInput: z.infer<typeof AdminCustomerOrdersInputSchema>
) {
  await dbConnect();
  const input = AdminCustomerOrdersInputSchema.parse(rawInput);

  const user = (await User.findById(input.customerId).select('email name').lean()) as {
    email?: string;
    name?: string;
  } | null;

  if (!user || !user.email) {
    throw new McpDomainError('NOT_FOUND', 'Customer not found.', 404);
  }

  const skip = (input.page - 1) * input.limit;
  const filter = { customerEmail: user.email };

  const [docs, total] = await Promise.all([
    Order.find(filter)
      .select(
        'invoiceNumber shortId customerName shippingAddress.phone totalAmount paymentStatus paymentMethod fulfillmentStatus courier courierStatus createdAt'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    customerId: input.customerId,
    customerName: sanitizeUntrustedCatalogText(user.name, 100),
    customerEmail: user.email,
    orders: (docs as Array<Record<string, unknown>>).map(serializeAdminOrderSummary),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function adminGetCustomerStatisticsService() {
  await dbConnect();
  const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [totalCustomers, newCustomers30d, topSpenders] = await Promise.all([
    User.countDocuments({ role: 'customer' }),
    User.countDocuments({ role: 'customer', createdAt: { $gte: since30d } }),
    Order.aggregate([
      { $match: { fulfillmentStatus: 'delivered' } },
      {
        $group: {
          _id: '$customerEmail',
          orders: { $sum: 1 },
          totalSpent: { $sum: '$totalAmount' },
        },
      },
      { $sort: { totalSpent: -1 } },
      { $limit: 5 },
    ]),
  ]);

  return {
    totalCustomers,
    newCustomersLast30Days: newCustomers30d,
    topCustomersByDeliveredSpend: (
      topSpenders as Array<{ _id: string; orders: number; totalSpent: number }>
    ).map((r) => ({
      email: r._id || 'guest',
      orders: r.orders,
      totalSpentBdt: Math.round(r.totalSpent),
    })),
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// BUSINESS ANALYTICS SERVICES
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminSalesSummaryService(
  rawInput: z.infer<typeof AdminAnalyticsRangeInputSchema>
) {
  await dbConnect();
  const input = AdminAnalyticsRangeInputSchema.parse(rawInput);
  const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);

  const [activeAgg] = (await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        grossRevenue: { $sum: '$totalAmount' },
        discountTotal: { $sum: '$discountAmount' },
        shippingTotal: { $sum: '$shippingCost' },
        paidRevenue: {
          $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$totalAmount', 0] },
        },
        averageOrderValue: { $avg: '$totalAmount' },
        deliveredOrders: {
          $sum: { $cond: [{ $eq: ['$fulfillmentStatus', 'delivered'] }, 1, 0] },
        },
      },
    },
  ])) as Array<Record<string, number>>;

  const [cancelledAgg] = (await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: 'cancelled' } },
    {
      $group: {
        _id: null,
        cancelledOrders: { $sum: 1 },
        cancelledTotal: { $sum: '$totalAmount' },
      },
    },
  ])) as Array<Record<string, number>>;

  const grossRevenue = Math.round(activeAgg?.grossRevenue ?? 0);
  const discountTotal = Math.round(activeAgg?.discountTotal ?? 0);
  const refundedAmount = 0; // Store uses COD / manual bKash; no automated payment gateway refunds

  return {
    periodDays: input.days,
    since: since.toISOString(),
    currency: 'BDT',
    totalOrders: activeAgg?.totalOrders ?? 0,
    deliveredOrders: activeAgg?.deliveredOrders ?? 0,
    cancelledOrders: cancelledAgg?.cancelledOrders ?? 0,
    cancelledTotal: Math.round(cancelledAgg?.cancelledTotal ?? 0),
    grossRevenue,
    discountTotal,
    shippingTotal: Math.round(activeAgg?.shippingTotal ?? 0),
    refundedAmount,
    netRevenue: Math.max(0, grossRevenue - refundedAmount),
    paidRevenue: Math.round(activeAgg?.paidRevenue ?? 0),
    averageOrderValue: Math.round(activeAgg?.averageOrderValue ?? 0),
  };
}

export async function adminDailySalesService(
  rawInput: z.infer<typeof AdminDailySalesInputSchema>
) {
  const input = AdminDailySalesInputSchema.parse(rawInput);
  return adminRevenueReportService({ days: input.days });
}

export async function adminMonthlySalesService(
  rawInput: z.infer<typeof AdminMonthlySalesInputSchema>
) {
  await dbConnect();
  const input = AdminMonthlySalesInputSchema.parse(rawInput);
  const since = new Date();
  since.setMonth(since.getMonth() - input.months);

  const daily = (await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        orders: { $sum: 1 },
        grossRevenue: { $sum: '$totalAmount' },
        discountTotal: { $sum: '$discountAmount' },
        shippingTotal: { $sum: '$shippingCost' },
      },
    },
    { $sort: { _id: 1 } },
  ])) as Array<{
    _id: string;
    orders: number;
    grossRevenue: number;
    discountTotal: number;
    shippingTotal: number;
  }>;

  const monthlyMap = new Map<
    string,
    { orders: number; grossRevenue: number; discountTotal: number; shippingTotal: number }
  >();

  for (const row of daily) {
    const monthKey = String(row._id).slice(0, 7);
    const cur = monthlyMap.get(monthKey) || {
      orders: 0,
      grossRevenue: 0,
      discountTotal: 0,
      shippingTotal: 0,
    };
    cur.orders += row.orders;
    cur.grossRevenue += row.grossRevenue;
    cur.discountTotal += row.discountTotal;
    cur.shippingTotal += row.shippingTotal;
    monthlyMap.set(monthKey, cur);
  }

  return {
    monthsRequested: input.months,
    currency: 'BDT',
    monthlyBreakdown: Array.from(monthlyMap.entries()).map(([month, v]) => ({
      month,
      orders: v.orders,
      grossRevenue: Math.round(v.grossRevenue),
      discountTotal: Math.round(v.discountTotal),
      shippingTotal: Math.round(v.shippingTotal),
      refundedAmount: 0,
      netRevenue: Math.round(v.grossRevenue),
    })),
  };
}

export async function adminTopProductsService(
  rawInput: z.infer<typeof AdminTopProductsInputSchema>
) {
  await dbConnect();
  const input = AdminTopProductsInputSchema.parse(rawInput);
  const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);

  const rows = await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: { $ne: 'cancelled' } } },
    { $unwind: '$items' },
    {
      $group: {
        _id: '$items.product',
        title: { $first: '$items.title' },
        unitsSold: { $sum: '$items.quantity' },
        revenue: { $sum: { $multiply: ['$items.quantity', '$items.price'] } },
      },
    },
    { $sort: { unitsSold: -1, revenue: -1 } },
    { $limit: input.limit },
  ]);

  return {
    periodDays: input.days,
    topProducts: (rows as Array<{ _id: unknown; title: string; unitsSold: number; revenue: number }>).map(
      (r) => ({
        productId: r._id ? String(r._id) : null,
        title: sanitizeUntrustedCatalogText(r.title, 180),
        unitsSold: r.unitsSold,
        revenue: Math.round(r.revenue),
      })
    ),
  };
}

export async function adminInventorySummaryService() {
  await dbConnect();

  const [stats, categoryCount] = await Promise.all([
    Product.aggregate([
      {
        $group: {
          _id: null,
          totalProducts: { $sum: 1 },
          publishedProducts: { $sum: { $cond: ['$isPublished', 1, 0] } },
          outOfStockProducts: { $sum: { $cond: [{ $lte: ['$inventory', 0] }, 1, 0] } },
          lowStockProducts: {
            $sum: {
              $cond: [{ $and: [{ $gt: ['$inventory', 0] }, { $lte: ['$inventory', 5] }] }, 1, 0],
            },
          },
          totalUnitsInStock: { $sum: { $max: ['$inventory', 0] } },
          estimatedStockValue: {
            $sum: { $multiply: [{ $max: ['$inventory', 0] }, '$price'] },
          },
        },
      },
    ]) as Promise<Array<Record<string, number>>>,
    Category.countDocuments({ isActive: true }),
  ]);

  const row = stats?.[0];
  return {
    currency: 'BDT',
    activeCategories: categoryCount,
    totalProducts: row?.totalProducts ?? 0,
    publishedProducts: row?.publishedProducts ?? 0,
    outOfStockProducts: row?.outOfStockProducts ?? 0,
    lowStockProducts: row?.lowStockProducts ?? 0,
    totalUnitsInStock: row?.totalUnitsInStock ?? 0,
    estimatedStockValue: Math.round(row?.estimatedStockValue ?? 0),
  };
}

export async function adminOrderStatisticsService(
  rawInput: z.infer<typeof AdminAnalyticsRangeInputSchema>
) {
  await dbConnect();
  const input = AdminAnalyticsRangeInputSchema.parse(rawInput);
  const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);

  const [byFulfillment, byPaymentMethod] = await Promise.all([
    Order.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$fulfillmentStatus', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
    ]),
    Order.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$paymentMethod', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
    ]),
  ]);

  return {
    periodDays: input.days,
    byFulfillmentStatus: byFulfillment.map((r: { _id: string; count: number; total: number }) => ({
      status: r._id,
      count: r.count,
      total: Math.round(r.total),
    })),
    byPaymentMethod: byPaymentMethod.map((r: { _id: string; count: number; total: number }) => ({
      method: r._id,
      count: r.count,
      total: Math.round(r.total),
    })),
  };
}

export async function adminRevenueReportService(
  rawInput: z.infer<typeof AdminAnalyticsRangeInputSchema>
) {
  await dbConnect();
  const input = AdminAnalyticsRangeInputSchema.parse(rawInput);
  const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);

  const daily = await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        orders: { $sum: 1 },
        grossRevenue: { $sum: '$totalAmount' },
        shippingTotal: { $sum: '$shippingCost' },
        discountTotal: { $sum: '$discountAmount' },
      },
    },
    { $sort: { _id: 1 } },
    { $limit: 90 },
  ]);

  return {
    periodDays: input.days,
    currency: 'BDT',
    refundedAmount: 0,
    dailyBreakdown: daily.map(
      (d: {
        _id: string;
        orders: number;
        grossRevenue: number;
        shippingTotal: number;
        discountTotal: number;
      }) => ({
        date: d._id,
        orders: d.orders,
        grossRevenue: Math.round(d.grossRevenue),
        shippingTotal: Math.round(d.shippingTotal),
        discountTotal: Math.round(d.discountTotal),
        refundedAmount: 0,
        netRevenue: Math.round(d.grossRevenue),
      })
    ),
  };
}

export async function adminPendingOrdersReportService() {
  await dbConnect();

  const [unfulfilledCount, processingCount, oldestUnfulfilled] = await Promise.all([
    Order.countDocuments({ fulfillmentStatus: 'unfulfilled' }),
    Order.countDocuments({ fulfillmentStatus: 'processing' }),
    Order.find({ fulfillmentStatus: { $in: ['unfulfilled', 'processing'] } })
      .select('invoiceNumber customerName totalAmount fulfillmentStatus paymentMethod createdAt')
      .sort({ createdAt: 1 })
      .limit(15)
      .lean(),
  ]);

  return {
    unfulfilledCount,
    processingCount,
    totalPendingCount: unfulfilledCount + processingCount,
    oldestPendingOrders: (oldestUnfulfilled as Array<Record<string, unknown>>).map((o) => ({
      orderId: String(o._id),
      invoiceNumber: (o.invoiceNumber as string | undefined) || null,
      customerName: sanitizeUntrustedCatalogText(o.customerName, 80),
      grandTotal: Number(o.totalAmount ?? 0),
      fulfillmentStatus: String(o.fulfillmentStatus || ''),
      paymentMethod: String(o.paymentMethod || ''),
      createdAt: o.createdAt,
    })),
  };
}
