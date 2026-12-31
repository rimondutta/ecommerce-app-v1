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

export const AddToCartInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    variantId: ObjectIdStringSchema.optional(),
    quantity: z.number().int().min(1).max(20).default(1),
    variantOptions: z.record(z.string().max(50), z.string().max(80)).optional(),
  })
  .strict();

export const UpdateCartItemInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    variantId: ObjectIdStringSchema.optional(),
    quantity: z.number().int().min(0).max(20),
  })
  .strict();

export const RemoveFromCartInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    variantId: ObjectIdStringSchema.optional(),
  })
  .strict();

export const CreateOrderInputSchema = z
  .object({
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[a-zA-Z0-9_.:-]+$/, 'idempotencyKey may only contain alphanumeric, underscore, dot, colon, or hyphen characters.'),
    confirmOrder: z
      .boolean()
      .default(false)
      .describe('Explicit customer confirmation MUST be true after reviewing preview_order summary'),
    useCart: z.boolean().default(false).describe('If true, creates the order from the authenticated user cart'),
    items: z
      .array(
        z
          .object({
            productId: ObjectIdStringSchema,
            variantId: ObjectIdStringSchema.optional(),
            quantity: z.number().int().min(1).max(20),
            variantOptions: z.record(z.string().max(50), z.string().max(80)).optional(),
          })
          .strict()
      )
      .max(30)
      .optional(),
    shippingAddress: z
      .object({
        name: SafeTextSchema(100).optional(),
        phone: BDPhoneSchema,
        addressLine1: SafeTextSchema(250, 5),
        city: SafeTextSchema(80, 2),
        postcode: SafeTextSchema(20).optional(),
        country: SafeTextSchema(60).default('Bangladesh'),
      })
      .strict(),
    shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).default('inside_dhaka'),
    paymentMethod: z.enum(['cod', 'bkash']).default('cod'),
    couponCode: SafeTextSchema(40).optional(),
    notes: SafeTextSchema(500).optional(),
  })
  .strict();

export const PreviewOrderInputSchema = z
  .object({
    useCart: z.boolean().default(false),
    items: z
      .array(
        z
          .object({
            productId: ObjectIdStringSchema,
            variantId: ObjectIdStringSchema.optional(),
            quantity: z.number().int().min(1).max(20),
            variantOptions: z.record(z.string().max(50), z.string().max(80)).optional(),
          })
          .strict()
      )
      .max(30)
      .optional(),
    shippingAddress: z
      .object({
        name: SafeTextSchema(100).optional(),
        phone: BDPhoneSchema.optional(),
        addressLine1: SafeTextSchema(250).optional(),
        city: SafeTextSchema(80).optional(),
        postcode: SafeTextSchema(20).optional(),
        country: SafeTextSchema(60).default('Bangladesh'),
      })
      .strict()
      .optional(),
    shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).default('inside_dhaka'),
    paymentMethod: z.enum(['cod', 'bkash']).default('cod'),
    couponCode: SafeTextSchema(40).optional(),
  })
  .strict();

// ── Customer Self-Registration, Verification, Auth & Profile Schemas ──
export const CustomerEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Valid email address is required.')
  .max(254);

export const CustomerOtpSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Verification code must be a 6-digit number.');

export const StartCustomerRegistrationInputSchema = z
  .object({
    name: SafeTextSchema(100, 2),
    email: CustomerEmailSchema,
    password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
    phone: BDPhoneSchema.optional(),
  })
  .strict();

export const VerifyCustomerRegistrationInputSchema = z
  .object({
    email: CustomerEmailSchema,
    otp: CustomerOtpSchema,
  })
  .strict();

export const CustomerEmailOnlyInputSchema = z
  .object({
    email: CustomerEmailSchema,
  })
  .strict();

export const StartCustomerLoginInputSchema = z
  .object({
    email: CustomerEmailSchema,
    password: z.string().min(1).max(128).optional(),
    mode: z.enum(['password', 'otp']).optional(),
  })
  .strict();

export const VerifyCustomerLoginInputSchema = z
  .object({
    email: CustomerEmailSchema,
    otp: CustomerOtpSchema,
  })
  .strict();

export const UpdateMyProfileInputSchema = z
  .object({
    name: SafeTextSchema(100, 2).optional(),
    phone: BDPhoneSchema.optional(),
    image: z.string().url().max(500).optional(),
  })
  .strict();

export const TrackOrderInputSchema = z
  .object({
    orderIdentifier: SafeTextSchema(64, 4).describe('Order ID or Invoice Number (e.g. INV-...)'),
    phone: SafeTextSchema(20).optional().describe('Customer phone number for guest tracking verification'),
  })
  .strict();

export const CancelOrderInputSchema = z
  .object({
    orderId: ObjectIdStringSchema,
    reason: SafeTextSchema(250, 3),
    confirm: z.boolean().describe('Must be true to confirm cancellation'),
  })
  .strict();

export const AdminCreateProductInputSchema = z.object({
  title: SafeTextSchema(160, 2),
  slug: SlugStringSchema,
  description: SafeTextSchema(2000).optional().default(''),
  longDescription: SafeTextSchema(8000).optional().default(''),
  descriptionHeading: SafeTextSchema(200).optional(),
  keyFeatures: z.array(SafeTextSchema(200)).max(20).optional(),
  specifications: z
    .array(
      z.object({
        name: SafeTextSchema(80, 1),
        value: SafeTextSchema(200, 1),
      })
    )
    .max(30)
    .optional(),
  price: z.number().min(0).max(1_000_000),
  compareAtPrice: z.number().min(0).max(1_000_000).optional(),
  categoryId: ObjectIdStringSchema.optional(),
  badge: SafeTextSchema(60).optional(),
  inventory: z.number().int().min(0).max(100_000).default(0),
  isPublished: z.boolean().default(true),
  isFreeShipping: z.boolean().default(false),
  shippingRate: z.number().min(0).max(10_000).nullable().optional(),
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
  hasVariations: z.boolean().optional().default(false),
  variants: z
    .array(
      z.object({
        sku: SafeTextSchema(80).optional().default(''),
        combinationLabel: SafeTextSchema(120).optional(),
        price: z.number().min(0).max(1_000_000),
        comparePrice: z.number().min(0).max(1_000_000).nullable().optional(),
        stock: z.number().int().min(0).max(100_000).default(0),
        images: z
          .array(z.string().url().refine((u) => u.startsWith('https://'), 'Variant image must use HTTPS'))
          .max(6)
          .optional()
          .default([]),
        isActive: z.boolean().optional().default(true),
      })
    )
    .max(50)
    .optional(),
});

export const AdminUpdateProductInputSchema = z.object({
  productId: ObjectIdStringSchema,
  title: SafeTextSchema(160, 2).optional(),
  slug: SlugStringSchema.optional(),
  description: SafeTextSchema(2000).optional(),
  longDescription: SafeTextSchema(8000).optional(),
  descriptionHeading: SafeTextSchema(200).optional(),
  keyFeatures: z.array(SafeTextSchema(200)).max(20).optional(),
  specifications: z
    .array(
      z.object({
        name: SafeTextSchema(80, 1),
        value: SafeTextSchema(200, 1),
      })
    )
    .max(30)
    .optional(),
  price: z.number().min(0).max(1_000_000).optional(),
  compareAtPrice: z.number().min(0).max(1_000_000).nullable().optional(),
  categoryId: ObjectIdStringSchema.nullable().optional(),
  badge: SafeTextSchema(60).nullable().optional(),
  isPublished: z.boolean().optional(),
  isFreeShipping: z.boolean().optional(),
  shippingRate: z.number().min(0).max(10_000).nullable().optional(),
  tags: z.array(SafeTextSchema(50)).max(20).optional(),
  ageRange: SafeTextSchema(40).optional(),
});

export const AdminGetProductInputSchema = z
  .object({
    productId: ObjectIdStringSchema.optional(),
    slug: SlugStringSchema.optional(),
  })
  .refine((d) => Boolean(d.productId || d.slug), {
    message: 'Either productId or slug is required.',
  });

export const AdminListProductsInputSchema = z.object({
  isPublished: z.boolean().optional(),
  categoryId: ObjectIdStringSchema.optional(),
  outOfStockOnly: z.boolean().optional().default(false),
  sort: z.enum(['newest', 'price-asc', 'price-desc', 'inventory-asc']).default('newest'),
  ...PaginationInputSchema,
});

export const AdminSearchProductsInputSchema = z.object({
  query: SafeTextSchema(120, 1),
  isPublished: z.boolean().optional(),
  categoryId: ObjectIdStringSchema.optional(),
  minPrice: z.number().min(0).max(1_000_000).optional(),
  maxPrice: z.number().min(0).max(1_000_000).optional(),
  ...PaginationInputSchema,
});

export const AdminBulkUpdateProductsInputSchema = z.object({
  idempotencyKey: SafeTextSchema(128).optional(),
  updates: z
    .array(
      z.object({
        productId: ObjectIdStringSchema,
        price: z.number().min(0).max(1_000_000).optional(),
        compareAtPrice: z.number().min(0).max(1_000_000).nullable().optional(),
        isPublished: z.boolean().optional(),
        isFreeShipping: z.boolean().optional(),
        badge: SafeTextSchema(60).nullable().optional(),
        tags: z.array(SafeTextSchema(50)).max(20).optional(),
      })
    )
    .min(1)
    .max(50),
  confirm: z.boolean().optional().default(false),
});

export const AdminImportProductsInputSchema = z.object({
  idempotencyKey: SafeTextSchema(128).optional(),
  products: z.array(AdminCreateProductInputSchema).min(1).max(25),
  updateIfSlugExists: z.boolean().optional().default(false),
});

export const AdminProductIdInputSchema = z.object({
  productId: ObjectIdStringSchema,
});

export const AdminDeleteProductInputSchema = z.object({
  productId: ObjectIdStringSchema,
  confirm: z.boolean().describe('Must be true to permanently delete the product'),
  reason: SafeTextSchema(200).optional().default('Deleted via Admin MCP'),
});

// ── Product Image Management Schemas ──
export const AdminCreateImageUploadInputSchema = z.object({
  filename: SafeTextSchema(120, 1).default('product-image.webp'),
  folder: z.enum(['products', 'categories', 'banners']).default('products'),
  productId: ObjectIdStringSchema.optional(),
});

export const AdminUploadProductImageInputSchema = z
  .object({
    productId: ObjectIdStringSchema.optional(),
    imageUrl: z
      .string()
      .url()
      .max(1000)
      .optional()
      .describe('Public HTTPS image URL to validate via magic bytes and import to Cloudinary'),
    imageBase64: z
      .string()
      .max(7_000_000)
      .optional()
      .describe('Optional base64-encoded JPEG/PNG/WebP/AVIF binary image (max 5 MB decoded)'),
    filename: SafeTextSchema(120).optional().default('upload.jpg'),
    alt: SafeTextSchema(120).optional(),
    attachPosition: z.enum(['append', 'prepend']).optional().default('append'),
  })
  .refine((d) => Boolean(d.imageUrl || d.imageBase64), {
    message: 'Either imageUrl or imageBase64 is required.',
  });

export const AdminAttachProductImagesInputSchema = z.object({
  productId: ObjectIdStringSchema,
  images: z
    .array(
      z.object({
        url: z.string().url().max(1000),
        alt: SafeTextSchema(120).optional(),
      })
    )
    .min(1)
    .max(10),
  replaceAll: z.boolean().optional().default(false),
  confirmReplaceAll: z.boolean().optional().default(false),
});

export const AdminReplaceProductImageInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    oldUrl: z.string().url().max(1000).optional(),
    index: z.number().int().min(0).max(20).optional(),
    newUrl: z.string().url().max(1000),
    newAlt: SafeTextSchema(120).optional(),
    deleteOldFromStorage: z.boolean().optional().default(false),
  })
  .refine((d) => Boolean(d.oldUrl !== undefined || d.index !== undefined), {
    message: 'Either oldUrl or index is required to identify which image to replace.',
  });

export const AdminRemoveProductImageInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    url: z.string().url().max(1000).optional(),
    index: z.number().int().min(0).max(20).optional(),
    deleteFromStorage: z.boolean().optional().default(false),
    confirm: z.boolean().optional().default(false),
  })
  .refine((d) => Boolean(d.url !== undefined || d.index !== undefined), {
    message: 'Either url or index is required to remove an image.',
  });

// ── Admin Orders Lifecycle Schemas ──
export const AdminListOrdersInputSchema = z.object({
  fulfillmentStatus: z
    .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
    .optional(),
  paymentStatus: z.enum(['pending', 'paid', 'failed']).optional(),
  courierStatus: SafeTextSchema(40).optional(),
  ...PaginationInputSchema,
});

export const AdminSearchOrdersInputSchema = z.object({
  query: SafeTextSchema(120, 1).describe('Search by orderId, invoiceNumber, shortId, phone, email, or customer name'),
  fulfillmentStatus: z
    .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
    .optional(),
  paymentStatus: z.enum(['pending', 'paid', 'failed']).optional(),
  ...PaginationInputSchema,
});

export const AdminGetPendingOrdersInputSchema = z.object({
  includeProcessing: z.boolean().optional().default(true),
  ...PaginationInputSchema,
});

export const AdminUpdateOrderStatusInputSchema = z
  .object({
    orderId: ObjectIdStringSchema,
    fulfillmentStatus: z
      .enum(['unfulfilled', 'processing', 'shipped', 'delivered', 'cancelled'])
      .optional(),
    paymentStatus: z.enum(['pending', 'paid', 'failed']).optional(),
    courierName: SafeTextSchema(60).optional(),
    trackingId: SafeTextSchema(80).optional(),
    courierStatus: SafeTextSchema(40).optional(),
    estimatedDeliveryDate: SafeTextSchema(40).optional(),
    timelineNote: SafeTextSchema(250).optional(),
    confirmDestructive: z.boolean().optional().default(false),
  })
  .strict();

export const AdminOrderTransitionInputSchema = z.object({
  orderId: ObjectIdStringSchema,
  note: SafeTextSchema(250).optional(),
});

export const AdminShipOrderInputSchema = z.object({
  orderId: ObjectIdStringSchema,
  courierName: SafeTextSchema(60).optional().default('Steadfast'),
  trackingId: SafeTextSchema(80).optional(),
  trackingUrl: z.string().url().max(500).optional(),
  estimatedDeliveryDate: SafeTextSchema(40).optional(),
  note: SafeTextSchema(250).optional(),
});

export const AdminDeliverOrderInputSchema = z.object({
  orderId: ObjectIdStringSchema,
  markCodPaid: z.boolean().optional().default(false),
  note: SafeTextSchema(250).optional(),
});

// ── Admin Inventory Bulk & Reporting Schemas ──
export const AdminOutOfStockInputSchema = z.object({
  includeUnpublished: z.boolean().optional().default(true),
  ...PaginationInputSchema,
});

export const AdminBulkUpdateStockInputSchema = z.object({
  idempotencyKey: SafeTextSchema(128).optional(),
  updates: z
    .array(
      z
        .object({
          productId: ObjectIdStringSchema,
          variantId: ObjectIdStringSchema.optional(),
          stock: z.number().int().min(0).max(100_000).optional(),
          delta: z.number().int().min(-10_000).max(10_000).optional(),
          reason: SafeTextSchema(200).optional(),
        })
        .refine((item) => item.stock !== undefined || (item.delta !== undefined && item.delta !== 0), {
          message: 'Each item requires either exact stock or non-zero delta.',
        })
    )
    .min(1)
    .max(50),
});

// ── Admin Customer Schemas ──
export const AdminListCustomersInputSchema = z.object({
  ...PaginationInputSchema,
});

export const AdminSearchCustomersInputSchema = z.object({
  query: SafeTextSchema(100, 1).describe('Search by customer name or email'),
  ...PaginationInputSchema,
});

export const AdminCustomerIdInputSchema = z.object({
  customerId: ObjectIdStringSchema,
});

export const AdminCustomerOrdersInputSchema = z.object({
  customerId: ObjectIdStringSchema,
  ...PaginationInputSchema,
});

// ── Admin Analytics Schemas ──
export const AdminAnalyticsRangeInputSchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
});

export const AdminDailySalesInputSchema = z.object({
  days: z.number().int().min(1).max(90).default(14),
});

export const AdminMonthlySalesInputSchema = z.object({
  months: z.number().int().min(1).max(24).default(12),
});

export const AdminTopProductsInputSchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
  limit: z.number().int().min(1).max(25).default(10),
});

// ── Admin Dashboard: Categories, Variations, Coupons, Reviews, Blogs, Menu, Couriers, Settings & Staff ──
export const AdminListCategoriesInputSchema = z.object({
  includeInactive: z.boolean().optional().default(true),
});

export const AdminCreateCategoryInputSchema = z
  .object({
    name: SafeTextSchema(80, 1),
    slug: SlugStringSchema,
    description: SafeTextSchema(500).optional(),
    image: z.string().url().max(1000).optional(),
    isActive: z.boolean().optional().default(true),
  })
  .strict();

export const AdminUpdateCategoryInputSchema = z
  .object({
    categoryId: ObjectIdStringSchema,
    name: SafeTextSchema(80, 1).optional(),
    slug: SlugStringSchema.optional(),
    description: SafeTextSchema(500).optional(),
    image: z.string().url().max(1000).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const AdminDeleteCategoryInputSchema = z
  .object({
    categoryId: ObjectIdStringSchema,
    confirm: z.boolean().describe('Must be true to delete a category'),
  })
  .strict();

export const AdminListVariationsInputSchema = z.object({});

export const AdminCreateVariationTypeInputSchema = z
  .object({
    name: SafeTextSchema(60, 1),
    displayType: z.enum(['swatch', 'button', 'dropdown', 'cards', 'pcs']).default('button'),
  })
  .strict();

export const AdminCreateVariationValueInputSchema = z
  .object({
    variationTypeId: ObjectIdStringSchema,
    value: SafeTextSchema(60, 1),
    colorHex: z
      .string()
      .trim()
      .regex(/^#[0-9a-fA-F]{6}$/, 'colorHex must be a 6-digit hex color like #FF0000')
      .nullable()
      .optional(),
    sortOrder: z.number().int().min(0).max(1000).optional().default(0),
  })
  .strict();

export const AdminDeleteVariationTypeInputSchema = z
  .object({
    variationTypeId: ObjectIdStringSchema,
    confirm: z.boolean(),
  })
  .strict();

export const AdminDeleteVariationValueInputSchema = z
  .object({
    variationValueId: ObjectIdStringSchema,
    confirm: z.boolean(),
  })
  .strict();

export const AdminListCouponsInputSchema = z.object({
  activeOnly: z.boolean().optional().default(false),
});

export const AdminCreateCouponInputSchema = z
  .object({
    code: SafeTextSchema(40, 2).transform((c) => c.toUpperCase()),
    discountType: z.enum(['percentage', 'fixed']).default('percentage'),
    discountValue: z.number().min(0.01).max(1_000_000),
    minOrderAmount: z.number().min(0).max(1_000_000).optional().default(0),
    maxUses: z.number().int().min(0).max(1_000_000).optional().default(0),
    isActive: z.boolean().optional().default(true),
    expiresAt: SafeTextSchema(50).nullable().optional(),
  })
  .strict();

export const AdminUpdateCouponInputSchema = z
  .object({
    couponId: ObjectIdStringSchema,
    discountType: z.enum(['percentage', 'fixed']).optional(),
    discountValue: z.number().min(0.01).max(1_000_000).optional(),
    minOrderAmount: z.number().min(0).max(1_000_000).optional(),
    maxUses: z.number().int().min(0).max(1_000_000).optional(),
    isActive: z.boolean().optional(),
    expiresAt: SafeTextSchema(50).nullable().optional(),
  })
  .strict();

export const AdminDeleteCouponInputSchema = z
  .object({
    couponId: ObjectIdStringSchema,
    confirm: z.boolean(),
  })
  .strict();

export const AdminListReviewsInputSchema = z.object({
  status: z.enum(['all', 'pending', 'published']).optional().default('all'),
  productId: ObjectIdStringSchema.optional(),
  ...PaginationInputSchema,
});

export const AdminModerateReviewInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    reviewId: SafeTextSchema(64, 1),
    status: z.enum(['pending', 'published']),
  })
  .strict();

export const AdminDeleteReviewInputSchema = z
  .object({
    productId: ObjectIdStringSchema,
    reviewId: SafeTextSchema(64, 1),
    confirm: z.boolean(),
  })
  .strict();

export const AdminListBlogsInputSchema = z.object({
  status: z.enum(['all', 'published', 'draft']).optional().default('all'),
  ...PaginationInputSchema,
});

export const AdminGetBlogInputSchema = z
  .object({
    blogId: ObjectIdStringSchema.optional(),
    slug: SlugStringSchema.optional(),
  })
  .refine((d) => Boolean(d.blogId || d.slug), {
    message: 'Either blogId or slug is required.',
  });

export const AdminCreateBlogInputSchema = z
  .object({
    title: SafeTextSchema(200, 3),
    slug: SlugStringSchema.optional(),
    excerpt: SafeTextSchema(500).optional(),
    content: z.string().trim().min(10).max(100_000),
    featuredImage: z
      .object({
        url: z.string().url().max(1000),
        alt: SafeTextSchema(120).optional(),
      })
      .strict(),
    category: SafeTextSchema(60).optional().default('Editorial'),
    tags: z.array(SafeTextSchema(40, 1)).max(20).optional().default([]),
    readingTime: SafeTextSchema(40).optional(),
    isPublished: z.boolean().optional().default(true),
  })
  .strict();

export const AdminUpdateBlogInputSchema = z
  .object({
    blogId: ObjectIdStringSchema,
    title: SafeTextSchema(200, 3).optional(),
    excerpt: SafeTextSchema(500).optional(),
    content: z.string().trim().min(10).max(100_000).optional(),
    featuredImage: z
      .object({
        url: z.string().url().max(1000),
        alt: SafeTextSchema(120).optional(),
      })
      .strict()
      .optional(),
    category: SafeTextSchema(60).optional(),
    tags: z.array(SafeTextSchema(40, 1)).max(20).optional(),
    readingTime: SafeTextSchema(40).optional(),
    isPublished: z.boolean().optional(),
  })
  .strict();

export const AdminDeleteBlogInputSchema = z
  .object({
    blogId: ObjectIdStringSchema,
    confirm: z.boolean(),
  })
  .strict();

export const AdminListMenuInputSchema = z.object({});

const MenuChildInputSchema = z
  .object({
    label: SafeTextSchema(60, 1),
    url: SafeTextSchema(300, 1),
    openInNewTab: z.boolean().optional().default(false),
    order: z.number().int().min(0).max(1000).optional().default(0),
  })
  .strict();

export const AdminUpsertMenuItemInputSchema = z
  .object({
    menuItemId: ObjectIdStringSchema.optional(),
    label: SafeTextSchema(60, 1),
    url: SafeTextSchema(300, 1),
    icon: SafeTextSchema(60).optional().default(''),
    badge: SafeTextSchema(30).optional().default(''),
    openInNewTab: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
    order: z.number().int().min(0).max(1000).optional(),
    children: z.array(MenuChildInputSchema).max(30).optional(),
  })
  .strict();

export const AdminReorderMenuInputSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            menuItemId: ObjectIdStringSchema,
            order: z.number().int().min(0).max(1000),
          })
          .strict()
      )
      .min(1)
      .max(100),
  })
  .strict();

export const AdminDeleteMenuItemInputSchema = z
  .object({
    menuItemId: ObjectIdStringSchema,
    confirm: z.boolean(),
  })
  .strict();

export const AdminDispatchSteadfastInputSchema = z
  .object({
    orderIds: z.array(ObjectIdStringSchema).min(1).max(50),
    overrides: z
      .record(
        ObjectIdStringSchema,
        z
          .object({
            codAmount: z.number().min(0).max(10_000_000).optional(),
            note: SafeTextSchema(250).optional(),
          })
          .strict()
      )
      .optional(),
  })
  .strict();

export const AdminGetStoreSettingsInputSchema = z.object({});

export const AdminUpdateShippingSettingsInputSchema = z
  .object({
    insideLabel: SafeTextSchema(80, 1),
    outsideLabel: SafeTextSchema(80, 1),
    insideDhakaRate: z.number().min(0).max(50_000),
    outsideDhakaRate: z.number().min(0).max(50_000),
    freeShippingEnabled: z.boolean().optional().default(false),
    freeShippingMinOrder: z.number().min(0).max(1_000_000).optional().default(0),
    freeShippingZone: z.enum(['all', 'inside_dhaka', 'outside_dhaka']).optional().default('all'),
  })
  .strict();

const PaymentMethodPatchSchema = z
  .object({
    enabled: z.boolean(),
    label: SafeTextSchema(80, 1).optional(),
    description: SafeTextSchema(160).optional(),
  })
  .strict();

export const AdminUpdatePaymentSettingsInputSchema = z
  .object({
    cod: PaymentMethodPatchSchema.optional(),
    bkash: PaymentMethodPatchSchema.optional(),
    card: PaymentMethodPatchSchema.optional(),
  })
  .strict();

export const AdminUpdatePixelSettingsInputSchema = z
  .object({
    pixelId: z
      .string()
      .trim()
      .max(30)
      .refine((v) => v === '' || /^\d+$/.test(v), {
        message: 'pixelId must contain digits only.',
      }),
    enabled: z.boolean(),
    testEventCode: SafeTextSchema(60).optional().default(''),
  })
  .strict();

export const AdminUpdateAiSettingsInputSchema = z
  .object({
    isChatbotEnabled: z.boolean().optional(),
    isOrderAgentEnabled: z.boolean().optional(),
    isSuggestionsEnabled: z.boolean().optional(),
    activeProvider: z.enum(['gemini', 'openrouter', 'custom']).optional(),
    fallbackProvider: z.enum(['none', 'gemini', 'openrouter', 'custom']).optional(),
    storeName: SafeTextSchema(80).optional(),
    systemPromptExtra: SafeTextSchema(2000).optional(),
    globalTemperature: z.number().min(0).max(1.5).optional(),
    strictLanguage: z.boolean().optional(),
    orderAgent: z
      .object({
        buttonText: SafeTextSchema(60).optional(),
        agentName: SafeTextSchema(80).optional(),
        agentTone: SafeTextSchema(40).optional(),
        promptExtra: SafeTextSchema(2000).optional(),
        deliveryNote: SafeTextSchema(400).optional(),
        autoCreateOrder: z.boolean().optional(),
      })
      .strict()
      .optional(),
    chatbot: z
      .object({
        botName: SafeTextSchema(80).optional(),
        welcomeMessage: SafeTextSchema(400).optional(),
        placeholder: SafeTextSchema(120).optional(),
        supportPhone: SafeTextSchema(30).optional(),
        deliveryInsideDhaka: z.number().min(0).max(50_000).optional(),
        deliveryOutsideDhaka: z.number().min(0).max(50_000).optional(),
        deliveryTime: SafeTextSchema(200).optional(),
        returnPolicy: SafeTextSchema(400).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const AdminListStaffInputSchema = z.object({});

export const AdminUpdateStaffAccessInputSchema = z
  .object({
    userId: ObjectIdStringSchema,
    role: z.enum(['admin', 'manager']).optional(),
    isDisabled: z.boolean().optional(),
    revokeMcpTokens: z.boolean().optional().default(true),
    confirm: z.boolean().describe('Must be true to modify staff privileges or disable/enable access'),
  })
  .strict();

export const AdminGetAuditLogsInputSchema = z.object({
  category: z
    .enum(['inventory', 'order', 'admin_product', 'admin_order', 'auth', 'mcp'])
    .optional(),
  action: SafeTextSchema(80).optional(),
  targetType: SafeTextSchema(80).optional(),
  ...PaginationInputSchema,
});
