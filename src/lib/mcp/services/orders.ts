import crypto from 'node:crypto';
import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect, { runMongoTransaction } from '@/lib/db';
import Order from '@/models/Order';
import Cart from '@/models/Cart';
import User from '@/models/User';
import Settings from '@/models/Settings';
import IdempotencyKey from '@/models/IdempotencyKey';
import AuditLog from '@/models/AuditLog';
import { createStoreOrder, restoreOrderInventory } from '@/lib/orderService';
import { calculateOrderPricing } from '@/lib/pricing';
import { getCourierTrackingUrl, getTrackingSteps } from '@/lib/courier';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  CreateOrderInputSchema,
  PreviewOrderInputSchema,
  CustomerOrdersListInputSchema,
  OrderIdInputSchema,
  TrackOrderInputSchema,
  CancelOrderInputSchema,
  sanitizeUntrustedCatalogText,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

interface OrderSummaryDoc {
  _id: mongoose.Types.ObjectId;
  invoiceNumber?: string;
  customerEmail?: string;
  customerName?: string;
  items: Array<{
    product?: mongoose.Types.ObjectId;
    title?: string;
    quantity: number;
    price: number;
    variantId?: mongoose.Types.ObjectId;
    variantOptions?: Record<string, string>;
  }>;
  subtotal?: number;
  discountAmount?: number;
  shippingCost?: number;
  totalAmount: number;
  couponCode?: string;
  paymentStatus: 'pending' | 'paid' | 'failed';
  paymentMethod: 'cod' | 'card' | 'bkash';
  fulfillmentStatus: 'unfulfilled' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
  shippingAddress?: {
    name?: string;
    phone?: string;
    addressLine1?: string;
    city?: string;
    postcode?: string;
    country?: string;
  };
  shippingZone?: string;
  courierName?: string;
  trackingId?: string;
  courierStatus?: string;
  estimatedDelivery?: Date;
  createdAt: Date;
  updatedAt: Date;
}

function serializeCustomerOrder(doc: OrderSummaryDoc, includeAddress = false) {
  const courierTrackingUrl =
    doc.courierName && doc.trackingId
      ? getCourierTrackingUrl(doc.courierName, doc.trackingId)
      : null;

  return {
    orderId: String(doc._id),
    invoiceNumber: doc.invoiceNumber || null,
    fulfillmentStatus: doc.fulfillmentStatus,
    paymentStatus: doc.paymentStatus,
    paymentMethod: doc.paymentMethod,
    currency: 'BDT',
    subtotal: Number(doc.subtotal ?? 0),
    discountTotal: Number(doc.discountAmount ?? 0),
    shippingTotal: Number(doc.shippingCost ?? 0),
    grandTotal: Number(doc.totalAmount ?? 0),
    couponCode: doc.couponCode || null,
    items: (doc.items || []).map((item) => ({
      productId: item.product ? String(item.product) : null,
      title: sanitizeUntrustedCatalogText(item.title, 180),
      quantity: item.quantity,
      unitPrice: item.price,
      variantOptions:
        item.variantOptions instanceof Map
          ? Object.fromEntries((item.variantOptions as Map<string, string>).entries())
          : item.variantOptions,
    })),
    courier: doc.courierName
      ? {
          name: doc.courierName,
          trackingId: doc.trackingId || null,
          status: doc.courierStatus || null,
          trackingUrl: courierTrackingUrl,
          estimatedDelivery: doc.estimatedDelivery || null,
        }
      : null,
    ...(includeAddress && doc.shippingAddress
      ? {
          shippingAddress: {
            city: doc.shippingAddress.city,
            country: doc.shippingAddress.country,
            shippingZone: doc.shippingZone,
          },
        }
      : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function hashPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function getMyProfileService(principal: McpPrincipal) {
  await dbConnect();
  const user = (await User.findById(principal.userId)
    .select('name email phone role isVerified addresses createdAt')
    .lean()) as {
    _id: mongoose.Types.ObjectId;
    name?: string;
    email: string;
    phone?: string;
    role: string;
    isVerified?: boolean;
    addresses?: Array<{
      label?: string;
      name?: string;
      phone?: string;
      city?: string;
      isDefault?: boolean;
    }>;
    createdAt?: Date;
  } | null;

  if (!user) {
    throw new McpDomainError('NOT_FOUND', 'User profile not found.', 404);
  }

  return {
    userId: String(user._id),
    name: user.name ? sanitizeUntrustedCatalogText(user.name, 100) : '',
    email: user.email,
    phone: user.phone || null,
    role: user.role,
    isVerified: Boolean(user.isVerified),
    savedAddressesCount: Array.isArray(user.addresses) ? user.addresses.length : 0,
    savedCities: Array.isArray(user.addresses)
      ? user.addresses.slice(0, 5).map((a) => ({
          label: a.label,
          city: a.city,
          isDefault: Boolean(a.isDefault),
        }))
      : [],
    memberSince: user.createdAt || null,
  };
}

export async function getMyOrdersService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof CustomerOrdersListInputSchema>
) {
  await dbConnect();
  const input = CustomerOrdersListInputSchema.parse(rawInput);

  const emailVariants = Array.from(new Set([principal.email.trim(), principal.email.trim().toLowerCase()]));
  const filter: Record<string, unknown> = {
    customerEmail: { $in: emailVariants },
  };
  if (input.fulfillmentStatus) {
    filter.fulfillmentStatus = input.fulfillmentStatus;
  }

  const skip = (input.page - 1) * input.limit;
  const [docs, total] = await Promise.all([
    Order.find(filter)
      .select('-deliveryTimeline -steadfastWebhookLogs')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    orders: (docs as unknown as OrderSummaryDoc[]).map((d) => serializeCustomerOrder(d, false)),
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit),
    },
  };
}

async function findOwnedOrderOrThrow(
  principal: McpPrincipal,
  orderId: string
): Promise<OrderSummaryDoc> {
  const emailVariants = Array.from(new Set([principal.email.trim(), principal.email.trim().toLowerCase()]));
  const order = (await Order.findOne({
    _id: new mongoose.Types.ObjectId(orderId),
    customerEmail: { $in: emailVariants },
  }).lean()) as unknown as OrderSummaryDoc | null;

  if (!order) {
    throw new McpDomainError(
      'ORDER_NOT_FOUND',
      'Order not found or you do not have permission to view it.',
      404
    );
  }
  return order;
}

export async function getMyOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  await dbConnect();
  const input = OrderIdInputSchema.parse(rawInput);
  const order = await findOwnedOrderOrThrow(principal, input.orderId);
  return serializeCustomerOrder(order, true);
}

export async function getOrderStatusService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  await dbConnect();
  const input = OrderIdInputSchema.parse(rawInput);
  const order = await findOwnedOrderOrThrow(principal, input.orderId);

  return {
    orderId: String(order._id),
    invoiceNumber: order.invoiceNumber || null,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    courierName: order.courierName || null,
    courierStatus: order.courierStatus || null,
    trackingId: order.trackingId || null,
    estimatedDelivery: order.estimatedDelivery || null,
    updatedAt: order.updatedAt,
  };
}

export async function getOrderDetailsService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof OrderIdInputSchema>
) {
  return getMyOrderService(principal, rawInput);
}

export async function trackOrderService(
  principal: McpPrincipal | null,
  rawInput: z.infer<typeof TrackOrderInputSchema>
) {
  await dbConnect();
  const input = TrackOrderInputSchema.parse(rawInput);
  const identifier = input.orderIdentifier.trim();

  const orClauses: Record<string, unknown>[] = [{ invoiceNumber: identifier.toUpperCase() }];
  if (mongoose.Types.ObjectId.isValid(identifier)) {
    orClauses.push({ _id: new mongoose.Types.ObjectId(identifier) });
  }

  const order = (await Order.findOne({ $or: orClauses }).lean()) as unknown as OrderSummaryDoc | null;
  if (!order) {
    throw new McpDomainError('ORDER_NOT_FOUND', 'Order not found.', 404);
  }

  const isOwner =
    principal &&
    order.customerEmail &&
    order.customerEmail.toLowerCase() === principal.email.toLowerCase();
  const isAdmin =
    principal &&
    (principal.role === 'admin' || principal.role === 'manager') &&
    principal.scopes.includes('mcp:admin');

  if (!isOwner && !isAdmin) {
    const cleanInputPhone = (input.phone || '').replace(/[\s-]/g, '').slice(-8);
    const cleanOrderPhone = (order.shippingAddress?.phone || '').replace(/[\s-]/g, '').slice(-8);
    if (!cleanInputPhone || cleanInputPhone.length < 8 || cleanInputPhone !== cleanOrderPhone) {
      throw new McpDomainError(
        'FORBIDDEN',
        'To track this order, sign in as the order owner or provide the matching phone number.',
        403
      );
    }
  }

  const steps = getTrackingSteps(
    order.fulfillmentStatus,
    order.courierStatus,
    order.createdAt,
    order.updatedAt
  );

  return {
    orderId: String(order._id),
    invoiceNumber: order.invoiceNumber || null,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    courierName: order.courierName || null,
    trackingId: order.trackingId || null,
    trackingUrl:
      order.courierName && order.trackingId
        ? getCourierTrackingUrl(order.courierName, order.trackingId)
        : null,
    courierStatus: order.courierStatus || null,
    estimatedDelivery: order.estimatedDelivery || null,
    steps,
  };
}

export async function previewOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof PreviewOrderInputSchema>
) {
  await dbConnect();
  const input = PreviewOrderInputSchema.parse(rawInput);

  let resolvedItems = input.items ?? [];
  if (input.useCart) {
    const cart = (await Cart.findOne({
      user: new mongoose.Types.ObjectId(principal.userId),
    }).lean()) as {
      items?: Array<{
        product: mongoose.Types.ObjectId;
        variantId?: mongoose.Types.ObjectId | null;
        quantity: number;
        variantOptions?: Map<string, string> | Record<string, string>;
      }>;
    } | null;

    if (!cart || !cart.items || cart.items.length === 0) {
      throw new McpDomainError('INVALID_INPUT', 'Your cart is empty.', 400);
    }
    resolvedItems = cart.items.map((item) => ({
      productId: String(item.product),
      variantId: item.variantId ? String(item.variantId) : undefined,
      quantity: item.quantity,
      variantOptions:
        item.variantOptions instanceof Map
          ? Object.fromEntries((item.variantOptions as Map<string, string>).entries())
          : item.variantOptions,
    }));
  }

  if (resolvedItems.length === 0) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'Provide either items[] or set useCart=true to preview an order.',
      400
    );
  }

  const [pricing, settingsDoc] = await Promise.all([
    calculateOrderPricing({
      items: resolvedItems,
      shippingZone: input.shippingZone,
      couponCode: input.couponCode,
    }),
    Settings.findOne({ key: 'global' }).select('paymentMethods').lean() as Promise<{
      paymentMethods?: Record<string, { enabled?: boolean; label?: string }>;
    } | null>,
  ]);

  const pmSettings = settingsDoc?.paymentMethods;
  const codEnabled = pmSettings?.cod?.enabled ?? true;
  const bkashEnabled = pmSettings?.bkash?.enabled ?? false;
  const enabledPaymentMethods = [
    ...(codEnabled ? ['cod'] : []),
    ...(bkashEnabled ? ['bkash'] : []),
  ];

  if (
    (input.paymentMethod === 'cod' && !codEnabled) ||
    (input.paymentMethod === 'bkash' && !bkashEnabled)
  ) {
    throw new McpDomainError(
      'PAYMENT_VERIFICATION_FAILED',
      `Payment method "${input.paymentMethod}" is currently disabled. Available methods: ${enabledPaymentMethods.join(', ') || 'none'}.`,
      400
    );
  }

  return {
    previewOnly: true,
    orderPlaced: false,
    requiresConfirmation: true,
    currency: 'BDT',
    items: pricing.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId ? String(item.variantId) : null,
      title: sanitizeUntrustedCatalogText(item.title, 180),
      quantity: item.quantity,
      unitPrice: item.price,
      lineTotal: item.price * item.quantity,
    })),
    shippingZone: pricing.shippingZone,
    deliveryDetails: input.shippingAddress || null,
    paymentMethod: input.paymentMethod,
    enabledPaymentMethods,
    couponCode: pricing.couponCode || null,
    subtotal: pricing.subtotal,
    discountTotal: pricing.discountAmount,
    shippingTotal: pricing.shippingCost,
    grandTotal: pricing.totalAmount,
    confirmationPrompt:
      'Review items, quantities, delivery details, total price, and payment method above. Call create_order with confirmOrder=true and an idempotencyKey only after the customer explicitly confirms.',
  };
}

export async function createMcpOrderService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof CreateOrderInputSchema>
) {
  await dbConnect();
  const input = CreateOrderInputSchema.parse(rawInput);

  if (!input.confirmOrder) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Explicit customer confirmation is required before placing an order. Show the preview_order summary first and call create_order with confirmOrder=true only after the customer confirms.',
      400
    );
  }

  if (input.paymentMethod === 'bkash') {
    throw new McpDomainError(
      'PAYMENT_VERIFICATION_FAILED',
      'bKash payment requires interactive payment confirmation on the ToyHourse checkout page. MCP orders currently support Cash on Delivery ("cod").',
      402
    );
  }

  const scopeKey = `mcp_order:${principal.userId}:${input.idempotencyKey}`;
  const requestHash = hashPayload({
    useCart: input.useCart,
    items: input.items,
    shippingAddress: input.shippingAddress,
    shippingZone: input.shippingZone,
    paymentMethod: input.paymentMethod,
    couponCode: input.couponCode,
  });

  const existingIdem = (await IdempotencyKey.findOne({ scopeKey }).lean()) as {
    status: string;
    requestHash: string;
    responseData?: Record<string, unknown>;
  } | null;

  if (existingIdem) {
    if (existingIdem.requestHash !== requestHash) {
      throw new McpDomainError(
        'DUPLICATE_ORDER',
        'Idempotency key was already used with different order parameters.',
        409
      );
    }
    if (existingIdem.status === 'completed' && existingIdem.responseData) {
      return {
        ...existingIdem.responseData,
        idempotentReplay: true,
      };
    }
    if (existingIdem.status === 'in_progress') {
      throw new McpDomainError(
        'DUPLICATE_ORDER',
        'An order with this idempotencyKey is currently being processed.',
        409
      );
    }
  }

  let resolvedItems = input.items ?? [];
  if (input.useCart) {
    const cart = (await Cart.findOne({
      user: new mongoose.Types.ObjectId(principal.userId),
    }).lean()) as {
      items?: Array<{
        product: mongoose.Types.ObjectId;
        variantId?: mongoose.Types.ObjectId | null;
        quantity: number;
        variantOptions?: Map<string, string> | Record<string, string>;
      }>;
    } | null;

    if (!cart || !cart.items || cart.items.length === 0) {
      throw new McpDomainError('INVALID_INPUT', 'Your cart is empty.', 400);
    }
    resolvedItems = cart.items.map((item) => ({
      productId: String(item.product),
      variantId: item.variantId ? String(item.variantId) : undefined,
      quantity: item.quantity,
      variantOptions:
        item.variantOptions instanceof Map
          ? Object.fromEntries((item.variantOptions as Map<string, string>).entries())
          : item.variantOptions,
    }));
  }

  if (resolvedItems.length === 0) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'Provide either items[] or set useCart=true with items in your cart.',
      400
    );
  }

  try {
    // Atomic unique-index insert guarantees only one concurrent request claims this idempotency key
    await IdempotencyKey.create({
      scopeKey,
      operation: 'create_order',
      actorId: principal.userId,
      requestHash,
      status: 'in_progress',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
  } catch (dupErr: unknown) {
    if ((dupErr as { code?: number })?.code === 11000) {
      const concurrent = (await IdempotencyKey.findOne({ scopeKey }).lean()) as {
        status?: string;
        requestHash?: string;
        responseData?: Record<string, unknown>;
      } | null;
      if (concurrent && concurrent.requestHash !== requestHash) {
        throw new McpDomainError(
          'DUPLICATE_ORDER',
          'Idempotency key was already used with different order parameters.',
          409
        );
      }
      if (concurrent?.status === 'completed' && concurrent.responseData) {
        return { ...concurrent.responseData, idempotentReplay: true };
      }
      throw new McpDomainError(
        'DUPLICATE_ORDER',
        'Concurrent duplicate order request rejected.',
        409
      );
    }
    throw dupErr;
  }

  try {
    const created = await createStoreOrder({
      customerEmail: principal.email,
      customerName: input.shippingAddress.name || principal.name || 'Customer',
      items: resolvedItems,
      shippingAddress: {
        name: input.shippingAddress.name || principal.name || 'Customer',
        email: principal.email,
        phone: input.shippingAddress.phone,
        addressLine1: input.shippingAddress.addressLine1,
        city: input.shippingAddress.city,
        postcode: input.shippingAddress.postcode || '',
        country: input.shippingAddress.country,
      },
      shippingZone: input.shippingZone,
      paymentMethod: input.paymentMethod,
      couponCode: input.couponCode,
      notes: input.notes,
      source: 'ai_agent',
    });

    if (input.useCart) {
      await Cart.updateOne(
        { user: new mongoose.Types.ObjectId(principal.userId) },
        { $set: { items: [] } }
      );
    }

    const persistedOrder = (await Order.findById(created.orderId)
      .select('invoiceNumber paymentStatus paymentMethod fulfillmentStatus')
      .lean()) as {
      invoiceNumber?: string;
      paymentStatus?: string;
      paymentMethod?: string;
      fulfillmentStatus?: string;
    } | null;

    const confirmation = {
      orderId: created.orderId,
      invoiceNumber: persistedOrder?.invoiceNumber || null,
      fulfillmentStatus: persistedOrder?.fulfillmentStatus || 'unfulfilled',
      paymentStatus: persistedOrder?.paymentStatus || 'pending',
      paymentMethod: persistedOrder?.paymentMethod || input.paymentMethod,
      currency: 'BDT',
      subtotal: created.subtotal,
      discountTotal: created.discountAmount,
      shippingTotal: created.shippingCost,
      grandTotal: created.totalAmount,
      itemCount: resolvedItems.reduce((sum, i) => sum + i.quantity, 0),
      idempotentReplay: false,
      createdAt: new Date().toISOString(),
    };

    await IdempotencyKey.updateOne(
      { scopeKey },
      { $set: { status: 'completed', responseData: confirmation } }
    );

    await AuditLog.create({
      category: 'order',
      action: 'customer_create_order',
      actorId: principal.userId,
      actorRole: principal.role,
      targetType: 'Order',
      targetId: created.orderId,
      newValue: {
        invoiceNumber: confirmation.invoiceNumber,
        grandTotal: created.totalAmount,
        paymentMethod: confirmation.paymentMethod,
      },
      reason: 'Order created via MCP',
      source: 'mcp',
    });

    return confirmation;
  } catch (err: unknown) {
    await IdempotencyKey.deleteOne({ scopeKey }).catch(() => undefined);
    throw err;
  }
}

export async function cancelCustomerOrderService(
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

  const emailVariants = Array.from(new Set([principal.email.trim(), principal.email.trim().toLowerCase()]));
  const orderId = new mongoose.Types.ObjectId(input.orderId);
  const existing = (await Order.findOne({
    _id: orderId,
    customerEmail: { $in: emailVariants },
  }).lean()) as unknown as OrderSummaryDoc | null;

  if (!existing) {
    throw new McpDomainError(
      'ORDER_NOT_FOUND',
      'Order not found or you do not have permission to cancel it.',
      404
    );
  }

  if (existing.fulfillmentStatus === 'cancelled') {
    throw new McpDomainError('CONFLICT', 'Order is already cancelled.', 409);
  }

  if (existing.fulfillmentStatus === 'shipped' || existing.fulfillmentStatus === 'delivered') {
    throw new McpDomainError(
      'CONFLICT',
      `Cannot cancel order in "${existing.fulfillmentStatus}" status. Please contact customer support for returns.`,
      409
    );
  }

  let previousStatus: 'unfulfilled' | 'processing' | 'shipped' | 'delivered' | 'cancelled' | undefined;
  let invoiceNumber: string | null = null;

  await runMongoTransaction(async (txSession) => {
    const sessionOpt = txSession ? { session: txSession } : undefined;
    const updated = (await Order.findOneAndUpdate(
      {
        _id: orderId,
        customerEmail: { $in: emailVariants },
        fulfillmentStatus: { $in: ['unfulfilled', 'processing'] },
      },
      {
        $set: { fulfillmentStatus: 'cancelled' },
        $push: {
          deliveryTimeline: {
            status: 'cancelled',
            title: 'Order Cancelled by Customer',
            timestamp: new Date(),
            description: input.reason,
          },
        },
      },
      { new: false, ...(sessionOpt || {}) }
    ).lean()) as unknown as OrderSummaryDoc | null;

    if (!updated) {
      throw new McpDomainError(
        'CONFLICT',
        'Order status changed concurrently and could not be cancelled.',
        409
      );
    }

    previousStatus = updated.fulfillmentStatus;
    invoiceNumber = updated.invoiceNumber || null;

    try {
      await restoreOrderInventory(String(orderId), txSession);
    } catch (restoreErr) {
      if (!txSession) {
        // Standalone fallback compensation if stock restore threw outside transaction
        await Order.updateOne(
          { _id: orderId },
          { $set: { fulfillmentStatus: updated.fulfillmentStatus } }
        ).catch(() => undefined);
      }
      throw restoreErr;
    }
  });

  await AuditLog.create({
    category: 'order',
    action: 'customer_cancel_order',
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
    invoiceNumber,
    previousStatus: previousStatus || existing.fulfillmentStatus,
    fulfillmentStatus: 'cancelled',
    inventoryRestored: true,
  };
}
