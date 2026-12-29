import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Product from '@/models/Product';
import Category from '@/models/Category';
import { withCache } from '@/lib/cache';
import { getCachedCategories } from '@/lib/cache/categories';
import {
  SearchProductsInputSchema,
  GetProductInputSchema,
  GetRecommendationsInputSchema,
  sanitizeUntrustedCatalogText,
  buildProductUrl,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface RawVariantDoc {
  _id?: mongoose.Types.ObjectId | string;
  sku?: string;
  price?: number;
  stock?: number;
  isActive?: boolean;
  options?: Map<string, string> | Record<string, string>;
}

interface RawCategoryRef {
  _id?: mongoose.Types.ObjectId | string;
  name?: string;
  slug?: string;
}

interface RawProductDoc {
  _id: mongoose.Types.ObjectId | string;
  title: string;
  slug: string;
  description?: string;
  longDescription?: string;
  price: number;
  compareAtPrice?: number;
  inventory?: number;
  isPublished?: boolean;
  isFreeShipping?: boolean;
  tags?: string[];
  ageRange?: string;
  images?: Array<{ url: string; alt?: string }>;
  variants?: RawVariantDoc[];
  category?: RawCategoryRef | mongoose.Types.ObjectId | null;
  rating?: number;
  reviewCount?: number;
  salesCount?: number;
  updatedAt?: Date;
}

function normalizeOptions(
  opts?: Map<string, string> | Record<string, string>
): Record<string, string> | undefined {
  if (!opts) return undefined;
  if (opts instanceof Map) {
    return Object.fromEntries(opts.entries());
  }
  return { ...opts };
}

function computeEffectiveStock(doc: RawProductDoc): {
  totalStock: number;
  inStock: boolean;
  variants: Array<{
    variantId: string;
    sku?: string;
    price: number;
    stock: number;
    isActive: boolean;
    inStock: boolean;
    options?: Record<string, string>;
  }>;
} {
  const rawVariants = Array.isArray(doc.variants) ? doc.variants : [];
  if (rawVariants.length > 0) {
    const variants = rawVariants.map((v) => {
      const stock = Math.max(0, Number(v.stock ?? 0));
      const isActive = v.isActive !== false;
      return {
        variantId: String(v._id ?? ''),
        sku: v.sku,
        price: Number(v.price ?? doc.price ?? 0),
        stock,
        isActive,
        inStock: isActive && stock > 0,
        options: normalizeOptions(v.options),
      };
    });
    const totalStock = variants.reduce(
      (sum, v) => (v.isActive ? sum + v.stock : sum),
      0
    );
    return {
      totalStock,
      inStock: variants.some((v) => v.isActive && v.stock > 0),
      variants,
    };
  }

  const totalStock = Math.max(0, Number(doc.inventory ?? 0));
  return {
    totalStock,
    inStock: totalStock > 0,
    variants: [],
  };
}

function serializePublicProduct(doc: RawProductDoc, includeLong = false) {
  const { totalStock, inStock, variants } = computeEffectiveStock(doc);
  const price = Number(doc.price ?? 0);
  const compareAtPrice =
    typeof doc.compareAtPrice === 'number' && doc.compareAtPrice > price
      ? doc.compareAtPrice
      : undefined;
  const discountPercentage = compareAtPrice
    ? Math.round(((compareAtPrice - price) / compareAtPrice) * 100)
    : 0;

  const categoryObj =
    doc.category && typeof doc.category === 'object' && 'name' in doc.category
      ? {
          id: String(doc.category._id ?? ''),
          name: sanitizeUntrustedCatalogText(doc.category.name, 100),
          slug: String(doc.category.slug ?? ''),
        }
      : doc.category
      ? { id: String(doc.category) }
      : null;

  return {
    id: String(doc._id),
    title: sanitizeUntrustedCatalogText(doc.title, 180),
    slug: doc.slug,
    url: buildProductUrl(doc.slug),
    description: sanitizeUntrustedCatalogText(doc.description, 500),
    ...(includeLong
      ? {
          longDescription: sanitizeUntrustedCatalogText(doc.longDescription, 1500),
        }
      : {}),
    price,
    compareAtPrice,
    discountPercentage,
    currency: 'BDT',
    category: categoryObj,
    inStock,
    availability: inStock ? 'in_stock' : 'out_of_stock',
    availableStock: totalStock,
    isFreeShipping: Boolean(doc.isFreeShipping),
    ageRange: doc.ageRange ? sanitizeUntrustedCatalogText(doc.ageRange, 50) : undefined,
    tags: Array.isArray(doc.tags)
      ? doc.tags.slice(0, 12).map((t) => sanitizeUntrustedCatalogText(t, 40))
      : [],
    images: Array.isArray(doc.images)
      ? doc.images.slice(0, 6).map((img) => ({
          url: img.url,
          alt: sanitizeUntrustedCatalogText(img.alt || doc.title, 120),
        }))
      : [],
    variants: variants.slice(0, 20),
    rating: typeof doc.rating === 'number' ? doc.rating : undefined,
    reviewCount: typeof doc.reviewCount === 'number' ? doc.reviewCount : undefined,
  };
}

async function resolveCategoryObjectId(categoryInput?: string): Promise<mongoose.Types.ObjectId | null> {
  if (!categoryInput) return null;
  const trimmed = categoryInput.trim();
  if (mongoose.Types.ObjectId.isValid(trimmed)) {
    return new mongoose.Types.ObjectId(trimmed);
  }
  const cat = (await Category.findOne({
    $or: [
      { slug: trimmed.toLowerCase() },
      { name: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') },
    ],
  })
    .select('_id')
    .lean()) as { _id: mongoose.Types.ObjectId } | null;

  return cat ? cat._id : null;
}

export async function searchProductsService(
  rawInput: z.infer<typeof SearchProductsInputSchema>
) {
  await dbConnect();
  const input = SearchProductsInputSchema.parse(rawInput);

  const filter: Record<string, unknown> = { isPublished: true };

  if (input.category) {
    const catId = await resolveCategoryObjectId(input.category);
    if (!catId) {
      return {
        items: [],
        pagination: {
          page: input.page,
          limit: input.limit,
          total: 0,
          totalPages: 0,
        },
      };
    }
    filter.category = catId;
  }

  if (typeof input.minPrice === 'number' || typeof input.maxPrice === 'number') {
    const priceCond: Record<string, number> = {};
    if (typeof input.minPrice === 'number') priceCond.$gte = input.minPrice;
    if (typeof input.maxPrice === 'number') priceCond.$lte = input.maxPrice;
    filter.price = priceCond;
  }

  if (input.availableOnly) {
    filter.$or = [
      { inventory: { $gt: 0 } },
      { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $gt: 0 } } } },
    ];
  }

  if (input.query && input.query.length > 0) {
    const regex = new RegExp(escapeRegex(input.query), 'i');
    const searchClause = [
      { title: regex },
      { description: regex },
      { tags: regex },
      { slug: regex },
    ];
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchClause }];
      delete filter.$or;
    } else {
      filter.$or = searchClause;
    }
  }

  const sortMap: Record<string, Record<string, 1 | -1>> = {
    newest: { createdAt: -1 },
    'price-asc': { price: 1 },
    'price-desc': { price: -1 },
    popular: { salesCount: -1, createdAt: -1 },
  };
  const sortOrder = sortMap[input.sort] || { createdAt: -1 };
  const skip = (input.page - 1) * input.limit;

  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select(
        'title slug description price compareAtPrice inventory isPublished isFreeShipping tags ageRange images variants category rating reviewCount'
      )
      .populate('category', 'name slug')
      .sort(sortOrder)
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  return {
    items: (docs as unknown as RawProductDoc[]).map((doc) => serializePublicProduct(doc, false)),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

export async function getProductDetailsService(
  rawInput: z.infer<typeof GetProductInputSchema>
) {
  await dbConnect();
  const input = GetProductInputSchema.parse(rawInput);

  const query = input.productId
    ? { _id: new mongoose.Types.ObjectId(input.productId), isPublished: true }
    : { slug: input.slug, isPublished: true };

  const doc = (await Product.findOne(query)
    .select(
      'title slug description longDescription price compareAtPrice inventory isPublished isFreeShipping tags ageRange images variants category rating reviewCount salesCount'
    )
    .populate('category', 'name slug')
    .lean()) as unknown as RawProductDoc | null;

  if (!doc) {
    throw new McpDomainError('NOT_FOUND', 'Product not found or currently unpublished.', 404);
  }

  return serializePublicProduct(doc, true);
}

export async function getCategoriesService(): Promise<{
  categories: Array<{
    id: string;
    name: string;
    slug: string;
    totalProducts: number;
    inStockProducts: number;
  }>;
  total: number;
}> {
  await dbConnect();

  return withCache(
    'mcp:categories:counts',
    180,
    async () => {
      const [categories, productCounts] = await Promise.all([
        getCachedCategories(() => Category.find().select('name slug parent').sort({ name: 1 }).lean()),
        Product.aggregate([
          { $match: { isPublished: true } },
          {
            $group: {
              _id: '$category',
              totalProducts: { $sum: 1 },
              inStockProducts: {
                $sum: {
                  $cond: [{ $gt: ['$inventory', 0] }, 1, 0],
                },
              },
            },
          },
        ]),
      ]);

      const countMap = new Map<string, { totalProducts: number; inStockProducts: number }>();
      for (const row of productCounts as Array<{
        _id?: mongoose.Types.ObjectId;
        totalProducts: number;
        inStockProducts: number;
      }>) {
        if (row._id) {
          countMap.set(String(row._id), {
            totalProducts: row.totalProducts,
            inStockProducts: row.inStockProducts,
          });
        }
      }

      const items = (categories as Array<{ _id: string; name: string; slug: string; parent?: unknown }>).map(
        (cat) => {
          const stats = countMap.get(String(cat._id)) ?? {
            totalProducts: 0,
            inStockProducts: 0,
          };
          return {
            id: String(cat._id),
            name: sanitizeUntrustedCatalogText(cat.name, 100),
            slug: cat.slug,
            totalProducts: stats.totalProducts,
            inStockProducts: stats.inStockProducts,
          };
        }
      );

      return {
        categories: items,
        total: items.length,
      };
    }
  );
}

export async function getRecommendationsService(
  rawInput: z.infer<typeof GetRecommendationsInputSchema>
) {
  await dbConnect();
  const input = GetRecommendationsInputSchema.parse(rawInput);

  // Never recommend unavailable products as purchasable
  const filter: Record<string, unknown> = {
    isPublished: true,
    $or: [
      { inventory: { $gt: 0 } },
      { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $gt: 0 } } } },
    ],
  };

  let baseCategoryId: mongoose.Types.ObjectId | null = null;
  let baseTags: string[] = [];

  if (input.relatedProductId) {
    const baseProduct = (await Product.findById(input.relatedProductId)
      .select('category tags price')
      .lean()) as {
      category?: mongoose.Types.ObjectId;
      tags?: string[];
      price?: number;
    } | null;

    if (baseProduct) {
      filter._id = { $ne: new mongoose.Types.ObjectId(input.relatedProductId) };
      if (baseProduct.category) baseCategoryId = baseProduct.category;
      if (Array.isArray(baseProduct.tags)) baseTags = baseProduct.tags;
    }
  }

  if (input.category) {
    const explicitCat = await resolveCategoryObjectId(input.category);
    if (explicitCat) {
      baseCategoryId = explicitCat;
    }
  }

  if (baseCategoryId) {
    filter.category = baseCategoryId;
  }

  if (typeof input.minPrice === 'number' || typeof input.maxPrice === 'number') {
    const priceCond: Record<string, number> = {};
    if (typeof input.minPrice === 'number') priceCond.$gte = input.minPrice;
    if (typeof input.maxPrice === 'number') priceCond.$lte = input.maxPrice;
    filter.price = priceCond;
  }

  if (input.preferences) {
    const tokens = input.preferences
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
      .slice(0, 5);
    if (tokens.length > 0) {
      const regex = new RegExp(tokens.map(escapeRegex).join('|'), 'i');
      filter.$and = [
        { $or: filter.$or as unknown[] },
        {
          $or: [
            { title: regex },
            { description: regex },
            { tags: regex },
            { ageRange: regex },
          ],
        },
      ];
      delete filter.$or;
    }
  } else if (baseTags.length > 0 && !baseCategoryId) {
    filter.tags = { $in: baseTags.slice(0, 6) };
  }

  let docs = (await Product.find(filter)
    .select(
      'title slug description price compareAtPrice inventory isPublished isFreeShipping tags ageRange images variants category rating reviewCount salesCount'
    )
    .populate('category', 'name slug')
    .sort({ salesCount: -1, rating: -1, createdAt: -1 })
    .limit(input.limit)
    .lean()) as unknown as RawProductDoc[];

  // Fallback to top in-stock products if narrow filter returned 0
  if (docs.length === 0) {
    const fallbackFilter: Record<string, unknown> = {
      isPublished: true,
      $or: [
        { inventory: { $gt: 0 } },
        { variants: { $elemMatch: { isActive: { $ne: false }, stock: { $gt: 0 } } } },
      ],
    };
    if (input.relatedProductId) {
      fallbackFilter._id = { $ne: new mongoose.Types.ObjectId(input.relatedProductId) };
    }
    docs = (await Product.find(fallbackFilter)
      .select(
        'title slug description price compareAtPrice inventory isPublished isFreeShipping tags ageRange images variants category rating reviewCount salesCount'
      )
      .populate('category', 'name slug')
      .sort({ salesCount: -1, createdAt: -1 })
      .limit(input.limit)
      .lean()) as unknown as RawProductDoc[];
  }

  return {
    recommendations: docs
      .map((doc) => serializePublicProduct(doc, false))
      .filter((p) => p.inStock),
    count: docs.length,
    note: 'All recommendations are currently published and verified in-stock in MongoDB.',
  };
}
