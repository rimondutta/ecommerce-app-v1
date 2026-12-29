import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Product from '@/models/Product';
import Order from '@/models/Order';
import AuditLog from '@/models/AuditLog';
import { restoreOrderInventory } from '@/lib/orderService';
import { invalidateProduct, invalidateProductListings } from '@/lib/cache/invalidation';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  AdminCreateProductInputSchema,
  AdminUpdateProductInputSchema,
  AdminProductIdInputSchema,
  AdminDeleteProductInputSchema,
  AdminListOrdersInputSchema,
  OrderIdInputSchema,
  AdminUpdateOrderStatusInputSchema,
  CancelOrderInputSchema,
  AdminAnalyticsRangeInputSchema,
  AdminTopProductsInputSchema,
  sanitizeUntrustedCatalogText,
  buildProductUrl,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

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

  const created = await Product.create({
    title: input.title,
    slug: input.slug,
    description: input.description,
    longDescription: input.longDescription,
    price: input.price,
    compareAtPrice: input.compareAtPrice,
    category: input.categoryId ? new mongoose.Types.ObjectId(input.categoryId) : undefined,
    inventory: input.inventory,
    isPublished: input.isPublished,
    isFreeShipping: input.isFreeShipping,
    tags: input.tags,
    ageRange: input.ageRange,
    images: input.images,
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

  const previousSnapshot = {
    title: product.title,
    price: product.price,
    isPublished: product.isPublished,
  };

  if (input.title !== undefined) product.title = input.title;
  if (input.description !== undefined) product.description = input.description;
  if (input.longDescription !== undefined) product.longDescription = input.longDescription;
  if (input.price !== undefined) product.price = input.price;
  if (input.compareAtPrice !== undefined) product.compareAtPrice = input.compareAtPrice ?? undefined;
  if (input.categoryId !== undefined) {
    product.category = input.categoryId ? new mongoose.Types.ObjectId(input.categoryId) : undefined;
  }
  if (input.isPublished !== undefined) product.isPublished = input.isPublished;
  if (input.isFreeShipping !== undefined) product.isFreeShipping = input.isFreeShipping;
  if (input.tags !== undefined) product.tags = input.tags;
  if (input.ageRange !== undefined) product.ageRange = input.ageRange;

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
        'invoiceNumber customerName shippingAddress.phone totalAmount paymentStatus paymentMethod fulfillmentStatus courierName trackingId courierStatus createdAt'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    orders: (
      docs as Array<{
        _id: mongoose.Types.ObjectId;
        invoiceNumber?: string;
        customerName?: string;
        shippingAddress?: { phone?: string };
        totalAmount: number;
        paymentStatus: string;
        paymentMethod: string;
        fulfillmentStatus: string;
        courierName?: string;
        trackingId?: string;
        courierStatus?: string;
        createdAt: Date;
      }>
    ).map((o) => ({
      orderId: String(o._id),
      invoiceNumber: o.invoiceNumber || null,
      customerName: o.customerName ? sanitizeUntrustedCatalogText(o.customerName, 80) : null,
      customerPhoneMasked: o.shippingAddress?.phone
        ? `${o.shippingAddress.phone.slice(0, 4)}****${o.shippingAddress.phone.slice(-3)}`
        : null,
      grandTotal: o.totalAmount,
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      fulfillmentStatus: o.fulfillmentStatus,
      courierName: o.courierName || null,
      trackingId: o.trackingId || null,
      courierStatus: o.courierStatus || null,
      createdAt: o.createdAt,
    })),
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

  return {
    orderId: String(order._id),
    invoiceNumber: (order.invoiceNumber as string | undefined) || null,
    customerName: order.customerName,
    customerEmail: order.customerEmail,
    shippingAddress: order.shippingAddress,
    shippingZone: order.shippingZone,
    items: order.items,
    subtotal: order.subtotal,
    discountTotal: order.discountAmount,
    shippingTotal: order.shippingCost,
    grandTotal: order.totalAmount,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    fulfillmentStatus: order.fulfillmentStatus,
    courierName: order.courierName || null,
    trackingId: order.trackingId || null,
    courierStatus: order.courierStatus || null,
    deliveryTimeline: order.deliveryTimeline || [],
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export async function adminUpdateOrderStatusService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUpdateOrderStatusInputSchema>
) {
  await dbConnect();
  const input = AdminUpdateOrderStatusInputSchema.parse(rawInput);

  const existing = (await Order.findById(input.orderId)
    .select('invoiceNumber fulfillmentStatus paymentStatus courierName trackingId courierStatus')
    .lean()) as {
    _id: mongoose.Types.ObjectId;
    invoiceNumber?: string;
    fulfillmentStatus: string;
    paymentStatus: string;
    courierName?: string;
    trackingId?: string;
    courierStatus?: string;
  } | null;

  if (!existing) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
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
  if (input.courierName !== undefined) updateFields.courierName = input.courierName;
  if (input.trackingId !== undefined) updateFields.trackingId = input.trackingId;
  if (input.courierStatus !== undefined) updateFields.courierStatus = input.courierStatus;

  const updateOps: Record<string, unknown> = { $set: updateFields };
  if (input.timelineNote || input.fulfillmentStatus || input.courierStatus) {
    updateOps.$push = {
      deliveryTimeline: {
        status: input.fulfillmentStatus || input.courierStatus || existing.fulfillmentStatus,
        title: input.fulfillmentStatus
          ? `Status updated to ${input.fulfillmentStatus}`
          : 'Courier / Order update',
        timestamp: new Date(),
        description: input.timelineNote || 'Updated by admin via MCP',
      },
    };
  }

  const updated = (await Order.findByIdAndUpdate(input.orderId, updateOps, { new: true }).lean()) as {
    _id: mongoose.Types.ObjectId;
    invoiceNumber?: string;
    fulfillmentStatus: string;
    paymentStatus: string;
    courierName?: string;
    trackingId?: string;
    courierStatus?: string;
  } | null;

  if (!updated) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order update failed.', 404);
  }

  if (existing.fulfillmentStatus !== 'cancelled' && updated.fulfillmentStatus === 'cancelled') {
    await restoreOrderInventory(String(existing._id));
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
    },
    newValue: {
      fulfillmentStatus: updated.fulfillmentStatus,
      paymentStatus: updated.paymentStatus,
      courierName: updated.courierName,
      trackingId: updated.trackingId,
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
    courierName: updated.courierName || null,
    trackingId: updated.trackingId || null,
    courierStatus: updated.courierStatus || null,
  };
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

  const updated = await Order.findOneAndUpdate(
    { _id: orderId, fulfillmentStatus: { $ne: 'cancelled' } },
    {
      $set: { fulfillmentStatus: 'cancelled' },
      $push: {
        deliveryTimeline: {
          status: 'cancelled',
          title: 'Order Cancelled by Admin',
          timestamp: new Date(),
          description: input.reason,
        },
      },
    },
    { new: true }
  ).lean();

  if (!updated) {
    throw new McpDomainError('CONFLICT', 'Order was already cancelled concurrently.', 409);
  }

  await restoreOrderInventory(String(orderId));

  await AuditLog.create({
    category: 'admin_order',
    action: 'admin_cancel_order',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Order',
    targetId: String(orderId),
    previousValue: { fulfillmentStatus: existing.fulfillmentStatus },
    newValue: { fulfillmentStatus: 'cancelled' },
    reason: input.reason,
    source: 'mcp',
  });

  return {
    cancelled: true,
    orderId: String(orderId),
    invoiceNumber: existing.invoiceNumber || null,
    previousStatus: existing.fulfillmentStatus,
    fulfillmentStatus: 'cancelled',
    inventoryRestored: true,
  };
}

export async function adminSalesSummaryService(
  rawInput: z.infer<typeof AdminAnalyticsRangeInputSchema>
) {
  await dbConnect();
  const input = AdminAnalyticsRangeInputSchema.parse(rawInput);
  const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);

  const [agg] = (await Order.aggregate([
    { $match: { createdAt: { $gte: since }, fulfillmentStatus: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        grossRevenue: { $sum: '$totalAmount' },
        paidRevenue: {
          $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$totalAmount', 0] },
        },
        averageOrderValue: { $avg: '$totalAmount' },
        deliveredOrders: {
          $sum: { $cond: [{ $eq: ['$fulfillmentStatus', 'delivered'] }, 1, 0] },
        },
      },
    },
  ])) as Array<{
    totalOrders: number;
    grossRevenue: number;
    paidRevenue: number;
    averageOrderValue: number;
    deliveredOrders: number;
  }>;

  return {
    periodDays: input.days,
    since: since.toISOString(),
    currency: 'BDT',
    totalOrders: agg?.totalOrders ?? 0,
    deliveredOrders: agg?.deliveredOrders ?? 0,
    grossRevenue: Math.round(agg?.grossRevenue ?? 0),
    paidRevenue: Math.round(agg?.paidRevenue ?? 0),
    averageOrderValue: Math.round(agg?.averageOrderValue ?? 0),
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

  const [stats] = (await Product.aggregate([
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
  ])) as Array<Record<string, number>>;

  return {
    currency: 'BDT',
    totalProducts: stats?.totalProducts ?? 0,
    publishedProducts: stats?.publishedProducts ?? 0,
    outOfStockProducts: stats?.outOfStockProducts ?? 0,
    lowStockProducts: stats?.lowStockProducts ?? 0,
    totalUnitsInStock: stats?.totalUnitsInStock ?? 0,
    estimatedStockValue: Math.round(stats?.estimatedStockValue ?? 0),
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
      })
    ),
  };
}
