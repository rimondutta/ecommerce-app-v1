import * as z from 'zod/v4';
import mongoose from 'mongoose';

/**
 * Common validated primitives to protect against ReDoS, NoSQL injection, and oversized inputs.
 */
export const ObjectIdStringSchema = z
  .string()
  .trim()
  .refine((v) => mongoose.Types.ObjectId.isValid(v), {
    message: 'Must be a valid 24-character ObjectId.',
  });

export const SlugStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(140)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Slug may only contain letters, numbers, hyphens, and underscores.');

export const SafeTextSchema = (max = 200, min = 0) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .transform((s) => s.replace(/[\u0000-\u001F\u007F]/g, ' ').trim());

export const PaginationInputSchema = {
  page: z.number().int().min(1).max(500).default(1),
  limit: z.number().int().min(1).max(50).default(20),
};

export const BDPhoneSchema = z
  .string()
  .trim()
  .min(10)
  .max(20)
  .refine((raw) => /^(?:\+?88)?01[3-9]\d{8}$/.test(raw.replace(/[\s-]/g, '')), {
    message: 'Must be a valid Bangladeshi mobile number (e.g. 017XXXXXXXX or +88017XXXXXXXX).',
  });

/**
 * Escapes untrusted database strings when embedding inside prompts or summaries
 * so prompt-injection attempts inside product descriptions or reviews cannot pose as instructions.
 */
export function sanitizeUntrustedCatalogText(text: unknown, maxLen = 600): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/```/g, "'''")
    .trim()
    .slice(0, maxLen);
}

/** Canonical storefront URL builder for public product pages. */
export function getStoreBaseUrl(): string {
  const raw =
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    process.env.NEXTAUTH_URL?.trim() ||
    'https://toyhourse.shop';
  return raw.replace(/\/+$/, '');
}

export function buildProductUrl(slug: string): string {
  return `${getStoreBaseUrl()}/products/${encodeURIComponent(slug)}`;
}

/**
 * Shared Tool Input Schemas
 */
export const SearchProductsInputSchema = z.object({
  query: SafeTextSchema(120).optional().describe('Search keyword matching product title, description, or tags'),
  category: SafeTextSchema(80).optional().describe('Category slug or MongoDB ObjectId'),
  minPrice: z.number().min(0).max(1_000_000).optional().describe('Minimum price in BDT'),
  maxPrice: z.number().min(0).max(1_000_000).optional().describe('Maximum price in BDT'),
  availableOnly: z.boolean().default(false).describe('If true, only return currently in-stock products'),
  sort: z.enum(['newest', 'price-asc', 'price-desc', 'popular']).default('newest'),
  ...PaginationInputSchema,
});

export const GetProductInputSchema = z
  .object({
    slug: SlugStringSchema.optional().describe('Product URL slug'),
    productId: ObjectIdStringSchema.optional().describe('Product MongoDB ObjectId'),
  })
  .refine((data) => Boolean(data.slug || data.productId), {
    message: 'Either slug or productId is required.',
  });

export const GetRecommendationsInputSchema = z.object({
  preferences: SafeTextSchema(200).optional().describe('Customer preferences, age group, or toy interests'),
  category: SafeTextSchema(80).optional().describe('Preferred category slug or ObjectId'),
  relatedProductId: ObjectIdStringSchema.optional().describe('Base product ID for finding similar items'),
  minPrice: z.number().min(0).max(1_000_000).optional(),
  maxPrice: z.number().min(0).max(1_000_000).optional(),
  limit: z.number().int().min(1).max(20).default(6),
});

export const CheckStockInputSchema = z
  .object({
    productId: ObjectIdStringSchema.optional(),
    slug: SlugStringSchema.optional(),
    variantId: ObjectIdStringSchema.optional(),
  })
  .refine((d) => Boolean(d.productId || d.slug), {
    message: 'Either productId or slug is required.',
  });

export const AvailableProductsInputSchema = z.object({
  category: SafeTextSchema(80).optional(),
  ...PaginationInputSchema,
});

export const LowStockInputSchema = z.object({
  threshold: z.number().int().min(0).max(500).default(5),
  ...PaginationInputSchema,
});

export const AdminUpdateStockInputSchema = z.object({
  productId: ObjectIdStringSchema,
  variantId: ObjectIdStringSchema.optional(),
  stock: z.number().int().min(0).max(100_000),
  reason: SafeTextSchema(200).default('Admin stock update via MCP'),
  confirmZeroStock: z.boolean().optional().default(false),
});

export const AdminAdjustInventoryInputSchema = z.object({
  productId: ObjectIdStringSchema,
  variantId: ObjectIdStringSchema.optional(),
  delta: z.number().int().min(-10_000).max(10_000).refine((v) => v !== 0, {
    message: 'Adjustment delta must be non-zero.',
  }),
  reason: SafeTextSchema(200, 3),
});

export const CustomerOrdersListInputSchema = z.object({
  ...PaginationInputSchema,
  fulfillmentStatus: z
    .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
    .optional(),
});

export const OrderIdInputSchema = z.object({
  orderId: ObjectIdStringSchema,
});

export const AddToCartInputSchema = z.object({
  productId: ObjectIdStringSchema,
  variantId: ObjectIdStringSchema.optional(),
  quantity: z.number().int().min(1).max(20).default(1),
  variantOptions: z.record(z.string().max(50), z.string().max(80)).optional(),
});

export const UpdateCartItemInputSchema = z.object({
  productId: ObjectIdStringSchema,
  variantId: ObjectIdStringSchema.optional(),
  quantity: z.number().int().min(0).max(20),
});

export const RemoveFromCartInputSchema = z.object({
  productId: ObjectIdStringSchema,
  variantId: ObjectIdStringSchema.optional(),
});

export const CreateOrderInputSchema = z.object({
  idempotencyKey: z
    .string()
    .trim()
    .min(8)
    .max(128)
    .regex(/^[a-zA-Z0-9_.:-]+$/, 'idempotencyKey may only contain alphanumeric, underscore, dot, colon, or hyphen characters.'),
  useCart: z.boolean().default(false).describe('If true, creates the order from the authenticated user cart'),
  items: z
    .array(
      z.object({
        productId: ObjectIdStringSchema,
        variantId: ObjectIdStringSchema.optional(),
        quantity: z.number().int().min(1).max(20),
        variantOptions: z.record(z.string().max(50), z.string().max(80)).optional(),
      })
    )
    .max(30)
    .optional(),
  shippingAddress: z.object({
    name: SafeTextSchema(100).optional(),
    phone: BDPhoneSchema,
    addressLine1: SafeTextSchema(250, 5),
    city: SafeTextSchema(80, 2),
    postcode: SafeTextSchema(20).optional(),
    country: SafeTextSchema(60).default('Bangladesh'),
  }),
  shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).default('inside_dhaka'),
  paymentMethod: z.enum(['cod', 'card', 'bkash']).default('cod'),
  couponCode: SafeTextSchema(40).optional(),
  notes: SafeTextSchema(500).optional(),
});

export const TrackOrderInputSchema = z.object({
  orderIdentifier: SafeTextSchema(64, 4).describe('Order ID or Invoice Number (e.g. INV-...)'),
  phone: SafeTextSchema(20).optional().describe('Customer phone number for guest tracking verification'),
});

export const CancelOrderInputSchema = z.object({
  orderId: ObjectIdStringSchema,
  reason: SafeTextSchema(250, 3),
  confirm: z.boolean().describe('Must be true to confirm cancellation'),
});

export const AdminCreateProductInputSchema = z.object({
  title: SafeTextSchema(160, 2),
  slug: SlugStringSchema,
  description: SafeTextSchema(2000).optional().default(''),
  longDescription: SafeTextSchema(8000).optional().default(''),
  price: z.number().min(0).max(1_000_000),
  compareAtPrice: z.number().min(0).max(1_000_000).optional(),
  categoryId: ObjectIdStringSchema.optional(),
  inventory: z.number().int().min(0).max(100_000).default(0),
  isPublished: z.boolean().default(true),
  isFreeShipping: z.boolean().default(false),
  tags: z.array(SafeTextSchema(50)).max(20).optional().default([]),
  ageRange: SafeTextSchema(40).optional(),
  images: z
    .array(
      z.object({
        url: z.string().url().refine((u) => u.startsWith('https://'), 'Image URL must use HTTPS'),
        alt: SafeTextSchema(120).optional(),
      })
    )
    .max(10)
    .optional()
    .default([]),
});

export const AdminUpdateProductInputSchema = z.object({
  productId: ObjectIdStringSchema,
  title: SafeTextSchema(160, 2).optional(),
  description: SafeTextSchema(2000).optional(),
  longDescription: SafeTextSchema(8000).optional(),
  price: z.number().min(0).max(1_000_000).optional(),
  compareAtPrice: z.number().min(0).max(1_000_000).nullable().optional(),
  categoryId: ObjectIdStringSchema.nullable().optional(),
  isPublished: z.boolean().optional(),
  isFreeShipping: z.boolean().optional(),
  tags: z.array(SafeTextSchema(50)).max(20).optional(),
  ageRange: SafeTextSchema(40).optional(),
});

export const AdminProductIdInputSchema = z.object({
  productId: ObjectIdStringSchema,
});

export const AdminDeleteProductInputSchema = z.object({
  productId: ObjectIdStringSchema,
  confirm: z.boolean().describe('Must be true to permanently delete the product'),
  reason: SafeTextSchema(200).optional().default('Deleted via Admin MCP'),
});

export const AdminListOrdersInputSchema = z.object({
  fulfillmentStatus: z
    .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
    .optional(),
  paymentStatus: z.enum(['pending', 'paid', 'failed']).optional(),
  courierStatus: SafeTextSchema(40).optional(),
  ...PaginationInputSchema,
});

export const AdminUpdateOrderStatusInputSchema = z.object({
  orderId: ObjectIdStringSchema,
  fulfillmentStatus: z
    .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
    .optional(),
  paymentStatus: z.enum(['pending', 'paid', 'failed']).optional(),
  courierName: SafeTextSchema(60).optional(),
  trackingId: SafeTextSchema(80).optional(),
  courierStatus: SafeTextSchema(40).optional(),
  timelineNote: SafeTextSchema(250).optional(),
  confirmDestructive: z.boolean().optional().default(false),
});

export const AdminAnalyticsRangeInputSchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
});

export const AdminTopProductsInputSchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
  limit: z.number().int().min(1).max(25).default(10),
});
