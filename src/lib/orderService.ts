import mongoose from 'mongoose';
import connectToDatabase, { runMongoTransaction } from '@/lib/db';
import Order from '@/models/Order';
import Product from '@/models/Product';
import Coupon from '@/models/Coupon';
import Settings from '@/models/Settings';
import { calculateOrderPricing, type CheckoutInputItem } from '@/lib/pricing';
import { logger } from '@/lib/logger';
import crypto from 'crypto';

export interface CreateOrderParams {
  customerName: string;
  customerEmail?: string;
  items: CheckoutInputItem[];
  shippingAddress: {
    name?: string;
    email?: string;
    phone: string;
    addressLine1: string;
    city?: string;
    postcode?: string;
    country?: string;
  };
  paymentMethod?: 'cod' | 'bkash' | 'card';
  shippingZone?: 'inside_dhaka' | 'outside_dhaka' | string;
  notes?: string;
  couponCode?: string;
  source?: 'web' | 'ai_agent' | 'mobile';
}

export interface CreateOrderResult {
  orderId: string;
  guestAccessToken: string;
  totalAmount: number;
  subtotal: number;
  shippingCost: number;
  discountAmount: number;
  items: Array<{
    product: string;
    title: string;
    price: number;
    quantity: number;
    variantId?: string;
    image?: string;
  }>;
}

/**
 * Restores inventory for cancelled or failed orders atomically inside a MongoDB
 * transaction when supported, preventing double-restoration and partial item drift.
 * Safe to call idempotently and concurrently.
 */
export async function restoreOrderInventory(
  orderId: string,
  externalSession: mongoose.ClientSession | null = null
): Promise<boolean> {
  try {
    await connectToDatabase();

    const executeRestore = async (txSession: mongoose.ClientSession | null): Promise<boolean> => {
      const sessionOpt = txSession ? { session: txSession } : undefined;
      const order = await Order.findOneAndUpdate(
        { _id: orderId, inventoryRestored: { $ne: true } },
        { $set: { inventoryRestored: true } },
        { new: false, ...(sessionOpt || {}) }
      );
      if (!order) {
        return false;
      }

      const restoredItems: Array<{ product: unknown; variantId?: unknown; quantity: number }> = [];
      try {
        for (const item of order.items) {
          if (item.variantId) {
            await Product.updateOne(
              { _id: item.product, 'variants._id': item.variantId },
              {
                $inc: {
                  'variants.$.stock': item.quantity,
                  inventory: item.quantity,
                  soldCount: -item.quantity,
                },
              },
              sessionOpt
            );
          } else {
            await Product.updateOne(
              { _id: item.product },
              {
                $inc: {
                  inventory: item.quantity,
                  soldCount: -item.quantity,
                },
              },
              sessionOpt
            );
          }
          if (!txSession) {
            restoredItems.push({
              product: item.product,
              variantId: item.variantId,
              quantity: item.quantity,
            });
          }
        }

        logger.info('Inventory restored for order', { orderId });
        return true;
      } catch (innerErr) {
        if (!txSession) {
          for (const done of restoredItems) {
            if (done.variantId) {
              await Product.updateOne(
                { _id: done.product, 'variants._id': done.variantId },
                { $inc: { 'variants.$.stock': -done.quantity, inventory: -done.quantity, soldCount: done.quantity } }
              ).catch(() => undefined);
            } else {
              await Product.updateOne(
                { _id: done.product },
                { $inc: { inventory: -done.quantity, soldCount: done.quantity } }
              ).catch(() => undefined);
            }
          }
          await Order.updateOne({ _id: orderId }, { $set: { inventoryRestored: false } }).catch(
            () => undefined
          );
        }
        throw innerErr;
      }
    };

    if (externalSession) {
      return await executeRestore(externalSession);
    }

    return await runMongoTransaction(executeRestore);
  } catch (error) {
    logger.error('Failed to restore order inventory', error, { orderId });
    throw error;
  }
}

/**
 * Shared, authoritative order creation service with atomic concurrency controls.
 * Used by web checkout, API endpoints, and the AI Order Agent.
 *
 * Security & Integrity Guarantees:
 * 1. Authoritative server pricing and catalog validation.
 * 2. Atomic stock reservation with conditional matching ({ stock: { $gte: qty } }).
 * 3. Automatic compensation / rollback if any item fails or order persistence fails.
 * 4. Zero negative stock or overselling under high concurrency.
 * 5. Cryptographic guest access tokens with SHA-256 hashed lookups.
 * 6. Structured audit logging.
 */
export async function createStoreOrder(params: CreateOrderParams): Promise<CreateOrderResult> {
  const {
    customerName,
    customerEmail,
    items,
    shippingAddress,
    paymentMethod = 'cod',
    shippingZone,
    notes,
    couponCode,
    source = 'web',
  } = params;

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new Error('Missing required order details: items list is empty.');
  }

  // Basic email normalization
  let normalizedEmail: string | undefined = undefined;
  if (customerEmail && typeof customerEmail === 'string' && customerEmail.trim()) {
    normalizedEmail = customerEmail.trim().toLowerCase();
  }

  await connectToDatabase();

  // ── 0. Enforce Admin-Configured Payment Method Availability ──
  const settingsDoc = (await Settings.findOne({ key: 'global' }).lean()) as {
    paymentMethods?: Record<string, { enabled?: boolean }>;
  } | null;
  const pmSettings = settingsDoc?.paymentMethods;
  const defaultEnabled: Record<string, boolean> = {
    cod: true,
    bkash: false,
    card: true,
  };
  const isMethodEnabled =
    pmSettings?.[paymentMethod]?.enabled ?? defaultEnabled[paymentMethod] ?? false;

  if (!isMethodEnabled) {
    throw new Error('Selected payment method is currently unavailable.');
  }

  // ── 1. Authoritative Server-Side Price & Inventory Verification ──
  const pricing = await calculateOrderPricing({
    items,
    shippingZone,
    couponCode,
  });

    // ── 2. Atomic Stock Reservation with Conditional Concurrency Check (Transaction-Backed when Supported) ──
    // Ensures simultaneous orders cannot drive inventory negative.
  const reservedItems: Array<{
    productId: string;
    variantId?: string;
    quantity: number;
  }> = [];

  const session =
    typeof mongoose.startSession === 'function'
      ? await mongoose.startSession().catch(() => null)
      : null;
  let useTransaction = Boolean(session);

  if (session && useTransaction) {
    try {
      session.startTransaction();
    } catch {
      useTransaction = false;
      await session.endSession().catch(() => undefined);
    }
  }

  const rollbackReservedStock = async () => {
    for (const reserved of reservedItems) {
      if (reserved.variantId) {
        await Product.updateOne(
          { _id: reserved.productId, 'variants._id': reserved.variantId },
          {
            $inc: {
              'variants.$.stock': reserved.quantity,
              inventory: reserved.quantity,
              soldCount: -reserved.quantity,
            },
          }
        ).catch((err) => logger.error('Rollback failure for variant', err, reserved));
      } else {
        await Product.updateOne(
          { _id: reserved.productId },
          {
            $inc: {
              inventory: reserved.quantity,
              soldCount: -reserved.quantity,
            },
          }
        ).catch((err) => logger.error('Rollback failure for product', err, reserved));
      }
    }
  };

  const reserveAndPersist = async (txSession: mongoose.ClientSession | null) => {
    const sessionOpt = txSession ? { session: txSession } : undefined;

    for (const item of pricing.items) {
      let reservationResult;

      if (item.variantId) {
        reservationResult = await Product.updateOne(
          {
            _id: item.product,
            variants: {
              $elemMatch: {
                _id: item.variantId,
                stock: { $gte: item.quantity },
              },
            },
          },
          {
            $inc: {
              'variants.$.stock': -item.quantity,
              inventory: -item.quantity,
              soldCount: item.quantity,
            },
          },
          sessionOpt
        );
      } else {
        reservationResult = await Product.updateOne(
          {
            _id: item.product,
            inventory: { $gte: item.quantity },
          },
          {
            $inc: {
              inventory: -item.quantity,
              soldCount: item.quantity,
            },
          },
          sessionOpt
        );
      }

      if (!reservationResult || reservationResult.modifiedCount === 0) {
        logger.warn('Stock reservation failed due to race condition or exhaustion', {
          productId: item.product.toString(),
          variantId: item.variantId?.toString(),
          requestedQty: item.quantity,
        });
        throw new Error(`Insufficient stock for "${item.title}". It may have just sold out.`);
      }

      if (!txSession) {
        reservedItems.push({
          productId: item.product.toString(),
          variantId: item.variantId ? item.variantId.toString() : undefined,
          quantity: item.quantity,
        });
      }
    }

    if (pricing.couponCode) {
      const couponUpdate = await Coupon.updateOne(
        {
          code: pricing.couponCode,
          isActive: true,
          $or: [
            { maxUses: null },
            { maxUses: { $exists: false } },
            { $expr: { $lt: ['$usedCount', '$maxUses'] } },
          ],
        },
        { $inc: { usedCount: 1 } },
        sessionOpt
      );
      if (couponUpdate.matchedCount === 0) {
        throw new Error('Coupon usage limit reached or coupon became inactive.');
      }
    }

    const rawGuestAccessToken = crypto.randomBytes(32).toString('hex');
    const guestAccessTokenHash = crypto.createHash('sha256').update(rawGuestAccessToken).digest('hex');
    const shortId = crypto.randomBytes(4).toString('hex').toUpperCase();

    const orderData: Record<string, unknown> = {
      customerName: String(customerName || '').trim(),
      items: pricing.items,
      subtotal: pricing.subtotal,
      shippingCost: pricing.shippingCost,
      discountAmount: pricing.discountAmount,
      couponCode: pricing.couponCode,
      totalAmount: pricing.totalAmount,
      shippingZone: pricing.shippingZone,
      notes: notes ? String(notes).trim().slice(0, 500) : undefined,
      shippingAddress: {
        name: String(shippingAddress?.name || customerName || '').trim(),
        email: normalizedEmail,
        phone: String(shippingAddress?.phone || '').trim(),
        addressLine1: String(shippingAddress?.addressLine1 || '').trim(),
        city: String(shippingAddress?.city || 'Dhaka').trim(),
        postcode: String(shippingAddress?.postcode || '').trim(),
        country: shippingAddress?.country || 'Bangladesh',
      },
      paymentMethod,
      paymentStatus: 'pending',
      fulfillmentStatus: 'unfulfilled',
      guestAccessToken: rawGuestAccessToken,
      guestAccessTokenHash,
      shortId,
      source,
    };

    if (normalizedEmail) {
      orderData.customerEmail = normalizedEmail;
    }

    const createdDocs = txSession
      ? await Order.create([orderData], { session: txSession })
      : await Order.create([orderData]);
    const order = Array.isArray(createdDocs) ? createdDocs[0] : createdDocs;

    return { order, rawGuestAccessToken };
  };

  let persistedResult: { order: { _id: { toString(): string }; customerName?: string; customerEmail?: string; shippingAddress?: Record<string, unknown>; paymentMethod?: string }; rawGuestAccessToken: string };

  try {
    if (useTransaction && session) {
      try {
        persistedResult = await reserveAndPersist(session);
        await session.commitTransaction();
      } catch (txErr: unknown) {
        await session.abortTransaction().catch(() => undefined);
        const msg = txErr instanceof Error ? txErr.message : String(txErr);
        // Standalone MongoDB or in-memory test driver without replica set: retry safely with atomic compensation rollback
        if (
          msg.includes('Transaction numbers are only allowed') ||
          msg.includes('replica set') ||
          msg.includes('ClientSession')
        ) {
          persistedResult = await reserveAndPersist(null);
        } else {
          throw txErr;
        }
      } finally {
        await session.endSession().catch(() => undefined);
      }
    } else {
      persistedResult = await reserveAndPersist(null);
    }

    const { order, rawGuestAccessToken } = persistedResult;

    logger.info('Order created with verified stock and pricing', {
      orderId: order._id.toString(),
      totalAmount: pricing.totalAmount,
      itemCount: pricing.items.length,
      source,
    });

    // ── 5. Asynchronous Background Side Effects ──
    const notificationPayload = {
      orderId: order._id.toString(),
      customerName: order.customerName || customerName || 'Customer',
      customerEmail: order.customerEmail || normalizedEmail || '',
      totalAmount: pricing.totalAmount,
      items: pricing.items.map((i) => ({
        title: i.title,
        price: i.price,
        quantity: i.quantity,
      })),
      shippingAddress: {
        name: String(order.shippingAddress?.name || order.customerName || customerName || 'Customer'),
        phone: String(order.shippingAddress?.phone || shippingAddress?.phone || ''),
        addressLine1: String(order.shippingAddress?.addressLine1 || shippingAddress?.addressLine1 || ''),
        city: String(order.shippingAddress?.city || shippingAddress?.city || 'Dhaka'),
        postcode: String(order.shippingAddress?.postcode || shippingAddress?.postcode || ''),
        country: String(order.shippingAddress?.country || shippingAddress?.country || 'Bangladesh'),
      },
      paymentMethod: order.paymentMethod || paymentMethod,
      shippingCost: pricing.shippingCost,
    };

    Promise.allSettled([
      import('@/lib/invoice/generateInvoicePdf').then(({ generateInvoiceForOrder }) =>
        generateInvoiceForOrder(order._id.toString())
      ),
      normalizedEmail
        ? import('@/lib/nodemailer').then(({ sendOrderConfirmationEmail }) =>
            sendOrderConfirmationEmail(notificationPayload)
          )
        : Promise.resolve(),
      import('@/lib/telegram').then(({ sendTelegramNotification }) =>
        sendTelegramNotification(notificationPayload)
      ),
      import('@/lib/googleSheets').then(({ appendOrderToSheet }) =>
        appendOrderToSheet({
          orderId: order._id.toString(),
          customerName: order.customerName || '',
          customerEmail: order.customerEmail,
          phone: (order.shippingAddress?.phone as string | undefined),
          addressLine1: (order.shippingAddress?.addressLine1 as string | undefined),
          city: (order.shippingAddress?.city as string | undefined),
          paymentMethod: order.paymentMethod,
          items: pricing.items.map((i) => ({
            title: i.title,
            quantity: i.quantity,
            price: i.price,
          })),
          shippingCost: pricing.shippingCost,
          totalAmount: pricing.totalAmount,
          fulfillmentStatus: 'unfulfilled',
        })
      ),
    ]).catch((err) => logger.error('Background notification tasks error', err));

    return {
      orderId: order._id.toString(),
      guestAccessToken: rawGuestAccessToken,
      totalAmount: pricing.totalAmount,
      subtotal: pricing.subtotal,
      shippingCost: pricing.shippingCost,
      discountAmount: pricing.discountAmount,
      items: pricing.items.map((item) => ({
        product: item.productId,
        title: item.title,
        price: item.price,
        quantity: item.quantity,
        variantId: item.variantId ? item.variantId.toString() : undefined,
        image: item.image,
      })),
    };
  } catch (error) {
    if (reservedItems.length > 0) {
      await rollbackReservedStock();
    }
    throw error;
  }
}
