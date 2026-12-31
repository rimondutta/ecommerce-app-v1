import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Category from '@/models/Category';
import Product from '@/models/Product';
import Coupon from '@/models/Coupon';
import BlogPost from '@/models/BlogPost';
import MenuItem from '@/models/MenuItem';
import Settings from '@/models/Settings';
import AiSettings from '@/models/AiSettings';
import VariationType from '@/models/VariationType';
import VariationValue from '@/models/VariationValue';
import Order from '@/models/Order';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { invalidateCache } from '@/lib/cache';
import {
  invalidateCategory,
  invalidateFilterMetadata,
  invalidateSettings,
} from '@/lib/cache/invalidation';
import { sanitizeEditorialHtml } from '@/lib/sanitizeHtml';
import { bookOrdersInBulk, resolveSteadfastConfig, syncOrderWithSteadfast } from '@/lib/steadfast';
import { revokeAllUserMcpTokens } from '@/lib/mcp/oauth';
import { assertSafeRemoteImageUrl } from '@/lib/mcp/services/images';
import { McpDomainError } from '@/lib/mcp/errors';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  AdminCreateBlogInputSchema,
  AdminCreateCategoryInputSchema,
  AdminCreateCouponInputSchema,
  AdminCreateVariationTypeInputSchema,
  AdminCreateVariationValueInputSchema,
  AdminDeleteBlogInputSchema,
  AdminDeleteCategoryInputSchema,
  AdminDeleteCouponInputSchema,
  AdminDeleteMenuItemInputSchema,
  AdminDeleteReviewInputSchema,
  AdminDeleteVariationTypeInputSchema,
  AdminDeleteVariationValueInputSchema,
  AdminDispatchSteadfastInputSchema,
  AdminGetAuditLogsInputSchema,
  AdminGetBlogInputSchema,
  AdminListBlogsInputSchema,
  AdminListCategoriesInputSchema,
  AdminListCouponsInputSchema,
  AdminListReviewsInputSchema,
  AdminModerateReviewInputSchema,
  AdminReorderMenuInputSchema,
  AdminUpdateAiSettingsInputSchema,
  AdminUpdateBlogInputSchema,
  AdminUpdateCategoryInputSchema,
  AdminUpdateCouponInputSchema,
  AdminUpdatePaymentSettingsInputSchema,
  AdminUpdatePixelSettingsInputSchema,
  AdminUpdateShippingSettingsInputSchema,
  AdminUpdateStaffAccessInputSchema,
  AdminUpsertMenuItemInputSchema,
  OrderIdInputSchema,
  sanitizeUntrustedCatalogText,
} from '@/lib/mcp/schemas';

function maskSecretLast4(raw?: string): string {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return '';
  return '••••••••(encrypted)';
}

function slugifySafe(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. CATEGORIES
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListCategoriesService(
  rawInput: z.infer<typeof AdminListCategoriesInputSchema>
) {
  await dbConnect();
  const input = AdminListCategoriesInputSchema.parse(rawInput);
  const filter = input.includeInactive ? {} : { isActive: true };
  const [cats, productCounts] = await Promise.all([
    Category.find(filter).sort({ createdAt: -1 }).lean() as Promise<Array<Record<string, unknown>>>,
    Product.aggregate([{ $group: { _id: '$category', count: { $sum: 1 } } }]) as Promise<
      Array<{ _id: unknown; count: number }>
    >,
  ]);
  const countMap = new Map<string, number>();
  for (const row of productCounts) {
    if (row._id) countMap.set(String(row._id), Number(row.count ?? 0));
  }

  return {
    total: cats.length,
    categories: cats.map((c) => ({
      categoryId: String(c._id),
      name: sanitizeUntrustedCatalogText(c.name, 80),
      slug: String(c.slug || ''),
      description: c.description ? sanitizeUntrustedCatalogText(c.description, 300) : null,
      image: (c.image as string | undefined) || null,
      isActive: c.isActive !== false,
      productCount: countMap.get(String(c._id)) ?? 0,
    })),
  };
}

export async function adminCreateCategoryService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateCategoryInputSchema>
) {
  await dbConnect();
  const input = AdminCreateCategoryInputSchema.parse(rawInput);
  if (input.image) {
    await assertSafeRemoteImageUrl(input.image, { verifyDns: false });
  }
  const dup = await Category.findOne({
    $or: [{ slug: input.slug }, { name: input.name }],
  })
    .select('_id')
    .lean();
  if (dup) {
    throw new McpDomainError('CONFLICT', 'Category with this name or slug already exists.', 409);
  }
  const created = await Category.create({
    name: input.name,
    slug: input.slug,
    description: input.description,
    image: input.image,
    isActive: input.isActive,
  });
  await invalidateCategory(String(created._id), created.slug).catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_category',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Category',
    targetId: String(created._id),
    newValue: { name: created.name, slug: created.slug, isActive: created.isActive },
    source: 'mcp',
  });
  return {
    created: true,
    categoryId: String(created._id),
    name: created.name,
    slug: created.slug,
    isActive: created.isActive !== false,
  };
}

export async function adminUpdateCategoryService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateCategoryInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateCategoryInputSchema.parse(rawInput);
  if (input.image) {
    await assertSafeRemoteImageUrl(input.image, { verifyDns: false });
  }
  const updates: Record<string, unknown> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.slug !== undefined) updates.slug = input.slug;
  if (input.description !== undefined) updates.description = input.description;
  if (input.image !== undefined) updates.image = input.image;
  if (input.isActive !== undefined) updates.isActive = input.isActive;

  const updated = (await Category.findByIdAndUpdate(
    input.categoryId,
    { $set: updates },
    { new: true }
  ).lean()) as Record<string, unknown> | null;
  if (!updated) {
    throw new McpDomainError('NOT_FOUND', 'Category not found.', 404);
  }
  await invalidateCategory(input.categoryId, String(updated.slug || '')).catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_update_category',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Category',
    targetId: input.categoryId,
    newValue: updates,
    source: 'mcp',
  });
  return {
    updated: true,
    categoryId: String(updated._id),
    name: updated.name,
    slug: updated.slug,
    isActive: updated.isActive !== false,
  };
}

export async function adminDeleteCategoryService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteCategoryInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteCategoryInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Pass confirm: true to permanently delete this category.',
      400
    );
  }
  const inUseCount = await Product.countDocuments({ category: input.categoryId });
  if (inUseCount > 0) {
    throw new McpDomainError(
      'CONFLICT',
      `Cannot delete category while ${inUseCount} product(s) still reference it.`,
      409
    );
  }
  const deleted = (await Category.findByIdAndDelete(input.categoryId).lean()) as Record<
    string,
    unknown
  > | null;
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Category not found.', 404);
  }
  await invalidateCategory(input.categoryId, String(deleted.slug || '')).catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_category',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Category',
    targetId: input.categoryId,
    previousValue: { name: deleted.name, slug: deleted.slug },
    source: 'mcp',
  });
  return { deleted: true, categoryId: input.categoryId, name: deleted.name };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. VARIATIONS
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListVariationsService() {
  await dbConnect();
  const [types, values] = await Promise.all([
    VariationType.find({}).sort({ name: 1 }).lean() as Promise<Array<Record<string, unknown>>>,
    VariationValue.find({}).sort({ sortOrder: 1, value: 1 }).lean() as Promise<
      Array<Record<string, unknown>>
    >,
  ]);
  const byType = new Map<string, Array<Record<string, unknown>>>();
  for (const v of values) {
    const typeKey = String(v.variationType);
    const list = byType.get(typeKey) || [];
    list.push({
      variationValueId: String(v._id),
      value: sanitizeUntrustedCatalogText(v.value, 60),
      slug: String(v.slug || ''),
      colorHex: v.colorHex || null,
      sortOrder: Number(v.sortOrder ?? 0),
    });
    byType.set(typeKey, list);
  }

  return {
    totalTypes: types.length,
    variationTypes: types.map((t) => ({
      variationTypeId: String(t._id),
      name: sanitizeUntrustedCatalogText(t.name, 60),
      slug: String(t.slug || ''),
      displayType: String(t.displayType || 'button'),
      values: byType.get(String(t._id)) || [],
    })),
  };
}

export async function adminCreateVariationTypeService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateVariationTypeInputSchema>
) {
  await dbConnect();
  const input = AdminCreateVariationTypeInputSchema.parse(rawInput);
  const slug = slugifySafe(input.name);
  const dup = await VariationType.findOne({ $or: [{ slug }, { name: input.name }] })
    .select('_id')
    .lean();
  if (dup) {
    throw new McpDomainError('CONFLICT', 'A variation type with this name already exists.', 409);
  }
  const created = await VariationType.create({
    name: input.name,
    slug,
    displayType: input.displayType,
  });
  await invalidateFilterMetadata().catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_variation_type',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'VariationType',
    targetId: String(created._id),
    newValue: { name: created.name, displayType: created.displayType },
    source: 'mcp',
  });
  return {
    created: true,
    variationTypeId: String(created._id),
    name: created.name,
    slug: created.slug,
    displayType: created.displayType,
  };
}

export async function adminCreateVariationValueService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateVariationValueInputSchema>
) {
  await dbConnect();
  const input = AdminCreateVariationValueInputSchema.parse(rawInput);
  const typeDoc = await VariationType.findById(input.variationTypeId).select('_id').lean();
  if (!typeDoc) {
    throw new McpDomainError('NOT_FOUND', 'Variation type not found.', 404);
  }
  const slug = slugifySafe(input.value);
  const dup = await VariationValue.findOne({ variationType: input.variationTypeId, slug })
    .select('_id')
    .lean();
  if (dup) {
    throw new McpDomainError('CONFLICT', 'This value already exists for this variation type.', 409);
  }
  const created = await VariationValue.create({
    variationType: new mongoose.Types.ObjectId(input.variationTypeId),
    value: input.value,
    slug,
    colorHex: input.colorHex ?? null,
    sortOrder: input.sortOrder,
  });
  await invalidateFilterMetadata().catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_variation_value',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'VariationValue',
    targetId: String(created._id),
    newValue: { variationTypeId: input.variationTypeId, value: created.value },
    source: 'mcp',
  });
  return {
    created: true,
    variationValueId: String(created._id),
    variationTypeId: input.variationTypeId,
    value: created.value,
    slug: created.slug,
  };
}

export async function adminDeleteVariationTypeService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteVariationTypeInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteVariationTypeInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete variation type.', 400);
  }
  const productCount = await Product.countDocuments({
    'variants.combination.variationType': input.variationTypeId,
  });
  if (productCount > 0) {
    throw new McpDomainError(
      'CONFLICT',
      `Cannot delete variation type used by ${productCount} product(s).`,
      409
    );
  }
  const deleted = (await VariationType.findByIdAndDelete(input.variationTypeId).lean()) as Record<
    string,
    unknown
  > | null;
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Variation type not found.', 404);
  }
  await VariationValue.deleteMany({ variationType: input.variationTypeId });
  await invalidateFilterMetadata().catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_variation_type',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'VariationType',
    targetId: input.variationTypeId,
    previousValue: { name: deleted.name },
    source: 'mcp',
  });
  return { deleted: true, variationTypeId: input.variationTypeId };
}

export async function adminDeleteVariationValueService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteVariationValueInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteVariationValueInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete variation value.', 400);
  }
  const productCount = await Product.countDocuments({
    'variants.combination.variationValue': input.variationValueId,
  });
  if (productCount > 0) {
    throw new McpDomainError(
      'CONFLICT',
      `Cannot delete variation value used by ${productCount} product(s).`,
      409
    );
  }
  const deleted = await VariationValue.findByIdAndDelete(input.variationValueId).lean();
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Variation value not found.', 404);
  }
  await invalidateFilterMetadata().catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_variation_value',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'VariationValue',
    targetId: input.variationValueId,
    source: 'mcp',
  });
  return { deleted: true, variationValueId: input.variationValueId };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. COUPONS
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListCouponsService(
  rawInput: z.infer<typeof AdminListCouponsInputSchema>
) {
  await dbConnect();
  const input = AdminListCouponsInputSchema.parse(rawInput);
  const filter = input.activeOnly ? { isActive: true } : {};
  const coupons = (await Coupon.find(filter).sort({ createdAt: -1 }).lean()) as Array<
    Record<string, unknown>
  >;
  return {
    total: coupons.length,
    coupons: coupons.map((c) => ({
      couponId: String(c._id),
      code: String(c.code),
      discountType: String(c.discountType || 'percentage'),
      discountValue: Number(c.discountValue ?? 0),
      minOrderAmount: Number(c.minOrderAmount ?? 0),
      maxUses: Number(c.maxUses ?? 0),
      usedCount: Number(c.usedCount ?? 0),
      isActive: c.isActive !== false,
      expiresAt: c.expiresAt || null,
    })),
  };
}

export async function adminCreateCouponService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateCouponInputSchema>
) {
  await dbConnect();
  const input = AdminCreateCouponInputSchema.parse(rawInput);
  if (input.discountType === 'percentage' && input.discountValue > 100) {
    throw new McpDomainError('INVALID_INPUT', 'Percentage discount cannot exceed 100%.', 400);
  }
  const dup = await Coupon.findOne({ code: input.code }).select('_id').lean();
  if (dup) {
    throw new McpDomainError('CONFLICT', `Coupon "${input.code}" already exists.`, 409);
  }
  const expiresDate = input.expiresAt ? new Date(input.expiresAt) : null;
  if (expiresDate && Number.isNaN(expiresDate.getTime())) {
    throw new McpDomainError('INVALID_INPUT', 'Invalid expiresAt date.', 400);
  }
  const created = await Coupon.create({
    code: input.code,
    discountType: input.discountType,
    discountValue: input.discountValue,
    minOrderAmount: input.minOrderAmount,
    maxUses: input.maxUses,
    isActive: input.isActive,
    expiresAt: expiresDate,
  });
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_coupon',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Coupon',
    targetId: String(created._id),
    newValue: { code: created.code, discountType: created.discountType, discountValue: created.discountValue },
    source: 'mcp',
  });
  return {
    created: true,
    couponId: String(created._id),
    code: created.code,
    discountType: created.discountType,
    discountValue: created.discountValue,
    isActive: created.isActive,
  };
}

export async function adminUpdateCouponService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateCouponInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateCouponInputSchema.parse(rawInput);
  if (input.discountType === 'percentage' && input.discountValue && input.discountValue > 100) {
    throw new McpDomainError('INVALID_INPUT', 'Percentage discount cannot exceed 100%.', 400);
  }
  const updates: Record<string, unknown> = {};
  if (input.discountType !== undefined) updates.discountType = input.discountType;
  if (input.discountValue !== undefined) updates.discountValue = input.discountValue;
  if (input.minOrderAmount !== undefined) updates.minOrderAmount = input.minOrderAmount;
  if (input.maxUses !== undefined) updates.maxUses = input.maxUses;
  if (input.isActive !== undefined) updates.isActive = input.isActive;
  if (input.expiresAt !== undefined) {
    updates.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  }

  const updated = (await Coupon.findByIdAndUpdate(
    input.couponId,
    { $set: updates },
    { new: true }
  ).lean()) as Record<string, unknown> | null;
  if (!updated) {
    throw new McpDomainError('NOT_FOUND', 'Coupon not found.', 404);
  }
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_update_coupon',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Coupon',
    targetId: input.couponId,
    newValue: updates,
    source: 'mcp',
  });
  return {
    updated: true,
    couponId: String(updated._id),
    code: updated.code,
    isActive: updated.isActive !== false,
    discountValue: updated.discountValue,
  };
}

export async function adminDeleteCouponService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteCouponInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteCouponInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete this coupon.', 400);
  }
  const deleted = (await Coupon.findByIdAndDelete(input.couponId).lean()) as Record<
    string,
    unknown
  > | null;
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Coupon not found.', 404);
  }
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_coupon',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Coupon',
    targetId: input.couponId,
    previousValue: { code: deleted.code },
    source: 'mcp',
  });
  return { deleted: true, couponId: input.couponId, code: deleted.code };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 4. REVIEWS MODERATION
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListReviewsService(
  rawInput: z.infer<typeof AdminListReviewsInputSchema>
) {
  await dbConnect();
  const input = AdminListReviewsInputSchema.parse(rawInput);
  const query: Record<string, unknown> = { 'reviews.0': { $exists: true } };
  if (input.productId) {
    query._id = new mongoose.Types.ObjectId(input.productId);
  }
  const products = (await Product.find(query).select('title slug reviews').lean()) as Array<{
    _id: unknown;
    title: string;
    slug: string;
    reviews?: Array<{
      _id?: unknown;
      name?: string;
      rating?: number;
      text?: string;
      status?: string;
      date?: Date | string;
    }>;
  }>;

  const flattened: Array<Record<string, unknown>> = [];
  for (const p of products) {
    for (const r of p.reviews || []) {
      const status = r.status === 'pending' ? 'pending' : 'published';
      if (input.status !== 'all' && status !== input.status) continue;
      flattened.push({
        reviewId: String(r._id || ''),
        productId: String(p._id),
        productTitle: sanitizeUntrustedCatalogText(p.title, 120),
        customerName: sanitizeUntrustedCatalogText(r.name, 80),
        rating: Number(r.rating ?? 0),
        comment: sanitizeUntrustedCatalogText(r.text, 500),
        status,
        createdAt: r.date || null,
      });
    }
  }

  flattened.sort((a, b) => {
    const at = a.createdAt ? new Date(String(a.createdAt)).getTime() : 0;
    const bt = b.createdAt ? new Date(String(b.createdAt)).getTime() : 0;
    return bt - at;
  });

  const skip = (input.page - 1) * input.limit;
  return {
    total: flattened.length,
    page: input.page,
    limit: input.limit,
    reviews: flattened.slice(skip, skip + input.limit),
  };
}

export async function adminModerateReviewService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminModerateReviewInputSchema>
) {
  await dbConnect();
  const input = AdminModerateReviewInputSchema.parse(rawInput);
  const product = (await Product.findById(input.productId).lean()) as {
    _id: unknown;
    slug?: string;
    reviews?: Array<{ _id?: unknown; rating?: number; status?: string }>;
  } | null;
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }
  const reviews = [...(product.reviews || [])];
  const target = reviews.find((r) => String(r._id) === input.reviewId);
  if (!target) {
    throw new McpDomainError('NOT_FOUND', 'Review not found on this product.', 404);
  }
  target.status = input.status;
  const published = reviews.filter((r) => r.status !== 'pending');
  const reviewCount = published.length;
  const rating =
    reviewCount > 0
      ? Number(
          (published.reduce((sum, r) => sum + Number(r.rating ?? 0), 0) / reviewCount).toFixed(1)
        )
      : 0;

  await Product.updateOne(
    { _id: input.productId },
    { $set: { reviews, rating, reviewCount } }
  );
  await invalidateCache('products:*', 'home:*').catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_moderate_review',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'ProductReview',
    targetId: input.reviewId,
    newValue: { productId: input.productId, status: input.status, rating, reviewCount },
    source: 'mcp',
  });
  return {
    updated: true,
    productId: input.productId,
    reviewId: input.reviewId,
    status: input.status,
    rating,
    reviewCount,
  };
}

export async function adminDeleteReviewService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteReviewInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteReviewInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete review.', 400);
  }
  const product = (await Product.findById(input.productId).lean()) as {
    _id: unknown;
    reviews?: Array<{ _id?: unknown; rating?: number; status?: string }>;
  } | null;
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }
  const beforeLen = (product.reviews || []).length;
  const remaining = (product.reviews || []).filter((r) => String(r._id) !== input.reviewId);
  if (remaining.length === beforeLen) {
    throw new McpDomainError('NOT_FOUND', 'Review not found on this product.', 404);
  }
  const published = remaining.filter((r) => r.status !== 'pending');
  const reviewCount = published.length;
  const rating =
    reviewCount > 0
      ? Number(
          (published.reduce((sum, r) => sum + Number(r.rating ?? 0), 0) / reviewCount).toFixed(1)
        )
      : 0;

  await Product.updateOne(
    { _id: input.productId },
    { $set: { reviews: remaining, rating, reviewCount } }
  );
  await invalidateCache('products:*', 'home:*').catch(() => undefined);
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_review',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'ProductReview',
    targetId: input.reviewId,
    newValue: { productId: input.productId, rating, reviewCount },
    source: 'mcp',
  });
  return { deleted: true, productId: input.productId, reviewId: input.reviewId, rating, reviewCount };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 5. BLOG / EDITORIAL MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListBlogsService(rawInput: z.infer<typeof AdminListBlogsInputSchema>) {
  await dbConnect();
  const input = AdminListBlogsInputSchema.parse(rawInput);
  const filter: Record<string, unknown> = {};
  if (input.status === 'published') filter.isPublished = true;
  if (input.status === 'draft') filter.isPublished = false;

  const skip = (input.page - 1) * input.limit;
  const [blogs, total] = await Promise.all([
    BlogPost.find(filter)
      .select('_id title slug excerpt category isPublished publishedAt createdAt featuredImage')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean() as Promise<Array<Record<string, unknown>>>,
    BlogPost.countDocuments(filter),
  ]);

  return {
    total,
    page: input.page,
    limit: input.limit,
    blogs: blogs.map((b) => ({
      blogId: String(b._id),
      title: sanitizeUntrustedCatalogText(b.title, 200),
      slug: String(b.slug || ''),
      category: sanitizeUntrustedCatalogText(b.category, 60),
      excerpt: sanitizeUntrustedCatalogText(b.excerpt, 200),
      isPublished: b.isPublished !== false,
      publishedAt: b.publishedAt || null,
    })),
  };
}

export async function adminGetBlogService(rawInput: z.infer<typeof AdminGetBlogInputSchema>) {
  await dbConnect();
  const input = AdminGetBlogInputSchema.parse(rawInput);
  const filter = input.blogId ? { _id: input.blogId } : { slug: input.slug };
  const post = (await BlogPost.findOne(filter).lean()) as Record<string, unknown> | null;
  if (!post) {
    throw new McpDomainError('NOT_FOUND', 'Blog post not found.', 404);
  }
  return {
    blogId: String(post._id),
    title: sanitizeUntrustedCatalogText(post.title, 200),
    slug: String(post.slug || ''),
    excerpt: sanitizeUntrustedCatalogText(post.excerpt, 500),
    content: String(post.content || ''),
    featuredImage: post.featuredImage || null,
    category: sanitizeUntrustedCatalogText(post.category, 60),
    tags: Array.isArray(post.tags) ? post.tags : [],
    readingTime: post.readingTime || null,
    isPublished: post.isPublished !== false,
    publishedAt: post.publishedAt || null,
  };
}

export async function adminCreateBlogService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateBlogInputSchema>
) {
  await dbConnect();
  const input = AdminCreateBlogInputSchema.parse(rawInput);
  await assertSafeRemoteImageUrl(input.featuredImage.url, { verifyDns: false });

  const baseSlug = input.slug || slugifySafe(input.title) || 'post';
  let uniqueSlug = baseSlug;
  let counter = 1;
  while (await BlogPost.findOne({ slug: uniqueSlug }).select('_id').lean()) {
    uniqueSlug = `${baseSlug}-${counter++}`;
  }

  const cleanContent = sanitizeEditorialHtml(input.content);
  const excerpt =
    input.excerpt && input.excerpt.trim()
      ? input.excerpt.trim()
      : sanitizeUntrustedCatalogText(cleanContent.replace(/<[^>]+>/g, ' '), 150);

  const created = await BlogPost.create({
    title: input.title,
    slug: uniqueSlug,
    excerpt,
    content: cleanContent,
    featuredImage: input.featuredImage,
    category: input.category,
    tags: input.tags,
    readingTime: input.readingTime,
    isPublished: input.isPublished,
    publishedAt: input.isPublished ? new Date() : undefined,
  });

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_blog',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'BlogPost',
    targetId: String(created._id),
    newValue: { title: created.title, slug: created.slug, isPublished: created.isPublished },
    source: 'mcp',
  });

  return {
    created: true,
    blogId: String(created._id),
    title: created.title,
    slug: created.slug,
    isPublished: created.isPublished,
  };
}

export async function adminUpdateBlogService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateBlogInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateBlogInputSchema.parse(rawInput);
  if (input.featuredImage?.url) {
    await assertSafeRemoteImageUrl(input.featuredImage.url, { verifyDns: false });
  }
  const updates: Record<string, unknown> = {};
  if (input.title !== undefined) updates.title = input.title;
  if (input.excerpt !== undefined) updates.excerpt = input.excerpt;
  if (input.content !== undefined) updates.content = sanitizeEditorialHtml(input.content);
  if (input.featuredImage !== undefined) updates.featuredImage = input.featuredImage;
  if (input.category !== undefined) updates.category = input.category;
  if (input.tags !== undefined) updates.tags = input.tags;
  if (input.readingTime !== undefined) updates.readingTime = input.readingTime;
  if (input.isPublished !== undefined) {
    updates.isPublished = input.isPublished;
    if (input.isPublished) updates.publishedAt = new Date();
  }

  const updated = (await BlogPost.findByIdAndUpdate(
    input.blogId,
    { $set: updates },
    { new: true }
  ).lean()) as Record<string, unknown> | null;
  if (!updated) {
    throw new McpDomainError('NOT_FOUND', 'Blog post not found.', 404);
  }
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_update_blog',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'BlogPost',
    targetId: input.blogId,
    newValue: { isPublished: updated.isPublished, title: updated.title },
    source: 'mcp',
  });
  return {
    updated: true,
    blogId: String(updated._id),
    slug: updated.slug,
    isPublished: updated.isPublished !== false,
  };
}

export async function adminDeleteBlogService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteBlogInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteBlogInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete blog post.', 400);
  }
  const deleted = (await BlogPost.findByIdAndDelete(input.blogId).lean()) as Record<
    string,
    unknown
  > | null;
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Blog post not found.', 404);
  }
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_delete_blog',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'BlogPost',
    targetId: input.blogId,
    previousValue: { title: deleted.title, slug: deleted.slug },
    source: 'mcp',
  });
  return { deleted: true, blogId: input.blogId, title: deleted.title };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 6. STORE NAVIGATION MENU
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListMenuService() {
  await dbConnect();
  const items = (await MenuItem.find({}).sort({ order: 1 }).lean()) as Array<
    Record<string, unknown>
  >;
  return {
    total: items.length,
    items: items.map((m) => ({
      menuItemId: String(m._id),
      label: sanitizeUntrustedCatalogText(m.label, 60),
      url: String(m.url || ''),
      icon: m.icon || '',
      badge: m.badge || '',
      openInNewTab: Boolean(m.openInNewTab),
      isActive: m.isActive !== false,
      order: Number(m.order ?? 0),
      children: Array.isArray(m.children) ? m.children : [],
    })),
  };
}

export async function adminUpsertMenuItemService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpsertMenuItemInputSchema>
) {
  await dbConnect();
  const input = AdminUpsertMenuItemInputSchema.parse(rawInput);
  if (input.menuItemId) {
    const updates: Record<string, unknown> = {
      label: input.label,
      url: input.url,
      icon: input.icon,
      badge: input.badge,
      openInNewTab: input.openInNewTab,
      isActive: input.isActive,
    };
    if (input.order !== undefined) updates.order = input.order;
    if (input.children !== undefined) updates.children = input.children;
    const updated = (await MenuItem.findByIdAndUpdate(
      input.menuItemId,
      { $set: updates },
      { new: true }
    ).lean()) as Record<string, unknown> | null;
    if (!updated) {
      throw new McpDomainError('NOT_FOUND', 'Menu item not found.', 404);
    }
    await invalidateCache('menu:*').catch(() => undefined);
    await AuditLog.create({
      category: 'mcp',
      action: 'admin_update_menu_item',
      actorId: principal.userId,
      actorRole: principal.role,
      targetType: 'MenuItem',
      targetId: input.menuItemId,
      newValue: { label: input.label, url: input.url, isActive: input.isActive },
      source: 'mcp',
    });
    return { updated: true, menuItemId: String(updated._id), label: updated.label };
  }

  let order = input.order;
  if (order === undefined) {
    const highest = (await MenuItem.findOne({}).sort({ order: -1 }).select('order').lean()) as {
      order?: number;
    } | null;
    order = (highest?.order ?? -1) + 1;
  }
  const created = await MenuItem.create({
    label: input.label,
    url: input.url,
    icon: input.icon,
    badge: input.badge,
    openInNewTab: input.openInNewTab,
    isActive: input.isActive,
    order,
    children: input.children || [],
  });
  await invalidateCache('menu:*').catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_create_menu_item',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'MenuItem',
    targetId: String(created._id),
    newValue: { label: created.label, url: created.url, order },
    source: 'mcp',
  });
  return { created: true, menuItemId: String(created._id), label: created.label, order };
}

export async function adminReorderMenuService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminReorderMenuInputSchema>
) {
  await dbConnect();
  const input = AdminReorderMenuInputSchema.parse(rawInput);
  await MenuItem.bulkWrite(
    input.items.map((item) => ({
      updateOne: {
        filter: { _id: item.menuItemId },
        update: { $set: { order: item.order } },
      },
    }))
  );
  await invalidateCache('menu:*').catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_reorder_menu',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'MenuItem',
    targetId: 'navigation',
    newValue: { count: input.items.length },
    source: 'mcp',
  });
  return { reordered: true, count: input.items.length };
}

export async function adminDeleteMenuItemService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDeleteMenuItemInputSchema>
) {
  await dbConnect();
  const input = AdminDeleteMenuItemInputSchema.parse(rawInput);
  if (!input.confirm) {
    throw new McpDomainError('CONFIRMATION_REQUIRED', 'Pass confirm: true to delete menu item.', 400);
  }
  const deleted = await MenuItem.findByIdAndDelete(input.menuItemId).lean();
  if (!deleted) {
    throw new McpDomainError('NOT_FOUND', 'Menu item not found.', 404);
  }
  await invalidateCache('menu:*').catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_delete_menu_item',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'MenuItem',
    targetId: input.menuItemId,
    source: 'mcp',
  });
  return { deleted: true, menuItemId: input.menuItemId };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 7. STEADFAST COURIER DISPATCH & LIVE SYNC
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminDispatchSteadfastService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminDispatchSteadfastInputSchema>
) {
  await dbConnect();
  const input = AdminDispatchSteadfastInputSchema.parse(rawInput);
  const orders = await Order.find({ _id: { $in: input.orderIds } });
  if (!orders.length) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'No matching orders found for Steadfast dispatch.', 404);
  }
  const config = await resolveSteadfastConfig();
  const summary = await bookOrdersInBulk(orders, input.overrides || {}, {
    concurrency: 4,
    config,
  });
  await AuditLog.create({
    category: 'admin_order',
    action: 'admin_dispatch_steadfast_orders',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Order',
    targetId: input.orderIds[0],
    newValue: {
      total: summary.total,
      succeeded: summary.succeeded,
      failed: summary.failed,
    },
    source: 'mcp',
  });
  return summary;
}

export async function adminSyncSteadfastOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  await dbConnect();
  const input = OrderIdInputSchema.parse(rawInput);
  const order = await Order.findById(input.orderId);
  if (!order) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }
  const config = await resolveSteadfastConfig();
  const result = await syncOrderWithSteadfast(order, { config });
  if (!result.ok) {
    throw new McpDomainError('CONFLICT', result.error || 'Steadfast status sync failed.', 409);
  }
  await AuditLog.create({
    category: 'admin_order',
    action: 'admin_sync_steadfast_order',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Order',
    targetId: input.orderId,
    newValue: {
      courierStatus: result.courierStatus,
      estimatedDeliveryDate: result.estimatedDeliveryDate,
    },
    source: 'mcp',
  });
  return {
    synced: true,
    orderId: input.orderId,
    courierStatus: result.courierStatus,
    estimatedDeliveryDate: result.estimatedDeliveryDate,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 8. STORE SETTINGS (SHIPPING, PAYMENTS, PIXEL, COURIERS MASKED, AI SETTINGS MASKED)
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminGetStoreSettingsService() {
  await dbConnect();
  const [settings, aiSettings] = await Promise.all([
    Settings.findOneAndUpdate(
      { key: 'global' },
      { $setOnInsert: { key: 'global' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean() as Promise<Record<string, unknown> | null>,
    AiSettings.findOne({ key: 'global' }).lean() as Promise<Record<string, unknown> | null>,
  ]);

  const rawCouriers = Array.isArray(settings?.couriers)
    ? (settings?.couriers as Array<Record<string, unknown>>)
    : [];

  return {
    shipping: settings?.shipping || null,
    paymentMethods: settings?.paymentMethods || null,
    facebookPixel: settings?.facebookPixel || null,
    couriers: rawCouriers.map((c) => ({
      name: String(c.name || ''),
      code: String(c.code || ''),
      enabled: Boolean(c.enabled),
      trackingUrlPattern: String(c.trackingUrlPattern || ''),
      notes: sanitizeUntrustedCatalogText(c.notes, 200),
      hasApiKey: Boolean(c.apiKey),
      hasApiSecret: Boolean(c.apiSecret),
      hasWebhookSecret: Boolean(c.webhookSecret),
      apiKeyMasked: maskSecretLast4(c.apiKey as string | undefined),
    })),
    ai: aiSettings
      ? {
          isChatbotEnabled: aiSettings.isChatbotEnabled !== false,
          isOrderAgentEnabled: Boolean(aiSettings.isOrderAgentEnabled),
          isSuggestionsEnabled: Boolean(aiSettings.isSuggestionsEnabled),
          activeProvider: aiSettings.activeProvider || 'gemini',
          fallbackProvider: aiSettings.fallbackProvider || 'none',
          storeName: aiSettings.storeName || 'Toy Hourse',
          globalTemperature: Number(aiSettings.globalTemperature ?? 0.15),
          strictLanguage: aiSettings.strictLanguage !== false,
          orderAgent: aiSettings.orderAgent || null,
          chatbot: aiSettings.chatbot || null,
        }
      : null,
  };
}

export async function adminUpdateShippingSettingsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateShippingSettingsInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateShippingSettingsInputSchema.parse(rawInput);
  const updated = (await Settings.findOneAndUpdate(
    { key: 'global' },
    {
      $set: {
        'shipping.insideLabel': input.insideLabel,
        'shipping.outsideLabel': input.outsideLabel,
        'shipping.insideDhakaRate': input.insideDhakaRate,
        'shipping.outsideDhakaRate': input.outsideDhakaRate,
        'shipping.freeShippingEnabled': input.freeShippingEnabled,
        'shipping.freeShippingMinOrder': input.freeShippingMinOrder,
        'shipping.freeShippingZone': input.freeShippingZone,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean()) as { shipping?: unknown } | null;

  await invalidateSettings().catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_update_shipping_settings',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Settings',
    targetId: 'global:shipping',
    newValue: input,
    source: 'mcp',
  });
  return { updated: true, shipping: updated?.shipping || input };
}

export async function adminUpdatePaymentSettingsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdatePaymentSettingsInputSchema>
) {
  await dbConnect();
  const input = AdminUpdatePaymentSettingsInputSchema.parse(rawInput);
  const existing = (await Settings.findOne({ key: 'global' })
    .select('paymentMethods')
    .lean()) as {
    paymentMethods?: Record<string, { enabled?: boolean; label?: string; description?: string }>;
  } | null;

  const current = existing?.paymentMethods || {};
  const merged = {
    cod: {
      enabled: input.cod?.enabled ?? current.cod?.enabled ?? true,
      label: input.cod?.label ?? current.cod?.label ?? 'Cash on Delivery',
      description: input.cod?.description ?? current.cod?.description ?? 'Pay when your order arrives',
    },
    bkash: {
      enabled: input.bkash?.enabled ?? current.bkash?.enabled ?? false,
      label: input.bkash?.label ?? current.bkash?.label ?? 'bKash',
      description: input.bkash?.description ?? current.bkash?.description ?? 'Instant mobile transfer',
    },
    card: {
      enabled: input.card?.enabled ?? current.card?.enabled ?? true,
      label: input.card?.label ?? current.card?.label ?? 'Credit / Debit Card',
      description: input.card?.description ?? current.card?.description ?? 'Visa, Mastercard, Amex',
    },
  };

  if (!merged.cod.enabled && !merged.bkash.enabled && !merged.card.enabled) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'At least one payment method must remain enabled.',
      400
    );
  }

  await Settings.findOneAndUpdate(
    { key: 'global' },
    { $set: { paymentMethods: merged } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await invalidateSettings().catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_update_payment_settings',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Settings',
    targetId: 'global:paymentMethods',
    newValue: merged,
    source: 'mcp',
  });
  return { updated: true, paymentMethods: merged };
}

export async function adminUpdatePixelSettingsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdatePixelSettingsInputSchema>
) {
  await dbConnect();
  const input = AdminUpdatePixelSettingsInputSchema.parse(rawInput);
  await Settings.findOneAndUpdate(
    { key: 'global' },
    {
      $set: {
        'facebookPixel.pixelId': input.pixelId,
        'facebookPixel.enabled': input.enabled,
        'facebookPixel.testEventCode': input.testEventCode,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await invalidateSettings().catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_update_pixel_settings',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Settings',
    targetId: 'global:facebookPixel',
    newValue: { pixelId: input.pixelId, enabled: input.enabled },
    source: 'mcp',
  });
  return { updated: true, facebookPixel: input };
}

export async function adminUpdateAiSettingsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateAiSettingsInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateAiSettingsInputSchema.parse(rawInput);
  const $set: Record<string, unknown> = {};
  if (input.isChatbotEnabled !== undefined) $set.isChatbotEnabled = input.isChatbotEnabled;
  if (input.isOrderAgentEnabled !== undefined) $set.isOrderAgentEnabled = input.isOrderAgentEnabled;
  if (input.isSuggestionsEnabled !== undefined) $set.isSuggestionsEnabled = input.isSuggestionsEnabled;
  if (input.activeProvider !== undefined) $set.activeProvider = input.activeProvider;
  if (input.fallbackProvider !== undefined) $set.fallbackProvider = input.fallbackProvider;
  if (input.storeName !== undefined) $set.storeName = input.storeName;
  if (input.systemPromptExtra !== undefined) $set.systemPromptExtra = input.systemPromptExtra;
  if (input.globalTemperature !== undefined) $set.globalTemperature = input.globalTemperature;
  if (input.strictLanguage !== undefined) $set.strictLanguage = input.strictLanguage;

  if (input.orderAgent) {
    for (const [k, v] of Object.entries(input.orderAgent)) {
      if (v !== undefined) $set[`orderAgent.${k}`] = v;
    }
  }
  if (input.chatbot) {
    for (const [k, v] of Object.entries(input.chatbot)) {
      if (v !== undefined) $set[`chatbot.${k}`] = v;
    }
  }

  await AiSettings.findOneAndUpdate(
    { key: 'global' },
    { $set },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await invalidateCache('ai:settings').catch(() => undefined);
  await AuditLog.create({
    category: 'mcp',
    action: 'admin_update_ai_settings',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'AiSettings',
    targetId: 'global',
    newValue: $set,
    source: 'mcp',
  });
  return { updated: true, updatedFields: Object.keys($set) };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 9. STAFF SECURITY & AUDIT LOGS
// ═══════════════════════════════════════════════════════════════════════════════

export async function adminListStaffService() {
  await dbConnect();
  const staff = (await User.find({ role: { $in: ['admin', 'manager'] } })
    .select('_id name email role isDisabled createdAt')
    .sort({ createdAt: -1 })
    .lean()) as Array<Record<string, unknown>>;
  return {
    total: staff.length,
    staff: staff.map((s) => ({
      userId: String(s._id),
      name: sanitizeUntrustedCatalogText(s.name, 80),
      email: String(s.email || ''),
      role: String(s.role || 'manager'),
      isDisabled: Boolean(s.isDisabled),
      createdAt: s.createdAt || null,
    })),
  };
}

export async function adminUpdateStaffAccessService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateStaffAccessInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateStaffAccessInputSchema.parse(rawInput);

  // Strict RBAC parity with /api/admin/users: ONLY full admins can manage staff accounts!
  if (principal.role !== 'admin') {
    throw new McpDomainError(
      'FORBIDDEN',
      'Only full administrators can modify staff roles or disable staff accounts.',
      403
    );
  }
  if (!input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Pass confirm: true to modify staff role or disable/enable access.',
      400
    );
  }
  if (input.userId === principal.userId) {
    throw new McpDomainError(
      'CONFLICT',
      'You cannot modify your own administrator privileges or disable your own account.',
      409
    );
  }

  const target = (await User.findById(input.userId).select('role email isDisabled').lean()) as {
    role?: string;
    email?: string;
    isDisabled?: boolean;
  } | null;
  if (!target) {
    throw new McpDomainError('NOT_FOUND', 'Target user not found.', 404);
  }

  const $set: Record<string, unknown> = {};
  if (input.role !== undefined) $set.role = input.role;
  if (input.isDisabled !== undefined) {
    $set.isDisabled = input.isDisabled;
    $set.disabledAt = input.isDisabled ? new Date() : null;
  }

  if (Object.keys($set).length > 0) {
    await User.updateOne({ _id: input.userId }, { $set });
  }

  if (input.revokeMcpTokens || input.isDisabled === true || input.role === 'manager') {
    await revokeAllUserMcpTokens(input.userId, principal.userId);
  }

  await AuditLog.create({
    category: 'auth',
    action: 'admin_update_staff_access',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'User',
    targetId: input.userId,
    previousValue: { role: target.role, isDisabled: Boolean(target.isDisabled) },
    newValue: $set,
    source: 'mcp',
  });

  return {
    updated: true,
    userId: input.userId,
    role: input.role ?? target.role,
    isDisabled: input.isDisabled ?? Boolean(target.isDisabled),
  };
}

export async function adminGetAuditLogsService(
  rawInput: z.infer<typeof AdminGetAuditLogsInputSchema>
) {
  await dbConnect();
  const input = AdminGetAuditLogsInputSchema.parse(rawInput);
  const filter: Record<string, unknown> = {};
  if (input.category) filter.category = input.category;
  if (input.action) filter.action = input.action;
  if (input.targetType) filter.targetType = input.targetType;

  const skip = (input.page - 1) * input.limit;
  const [logs, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(input.limit).lean() as Promise<
      Array<Record<string, unknown>>
    >,
    AuditLog.countDocuments(filter),
  ]);

  return {
    total,
    page: input.page,
    limit: input.limit,
    logs: logs.map((l) => ({
      logId: String(l._id),
      category: String(l.category || ''),
      action: String(l.action || ''),
      actorId: String(l.actorId || ''),
      actorRole: String(l.actorRole || ''),
      targetType: String(l.targetType || ''),
      targetId: String(l.targetId || ''),
      reason: l.reason ? sanitizeUntrustedCatalogText(l.reason, 200) : '',
      source: String(l.source || ''),
      createdAt: l.createdAt,
    })),
  };
}
