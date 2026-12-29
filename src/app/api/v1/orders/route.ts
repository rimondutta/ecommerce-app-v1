import { NextResponse } from 'next/server';
import { z } from 'zod';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';
import { createStoreOrder } from '@/lib/orderService';
import { resolveUserSession } from '@/lib/resolve-user-session';

const V1OrderItemSchema = z.object({
  productId: z.string().trim().min(1, 'Product ID is required'),
  variantId: z.string().trim().optional(),
  quantity: z.number().int().min(1).max(99),
  variantOptions: z.record(z.string(), z.string()).optional(),
  // Optional display metadata from legacy clients; authoritative values come from MongoDB
  title: z.string().optional(),
  image: z.string().optional(),
});

const V1OrderSchema = z.object({
  customerName: z.string().trim().min(1, 'Name is required').max(120),
  customerEmail: z.string().trim().email('Invalid email address').optional(),
  items: z.array(V1OrderItemSchema).min(1, 'At least one item is required').max(50),
  // Accepted as optional legacy fields so old clients do not fail schema validation,
  // but NEVER trusted — createStoreOrder recalculates pricing & shipping from MongoDB.
  totalAmount: z.number().min(0).optional(),
  shippingCost: z.number().min(0).optional(),
  shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).optional(),
  couponCode: z.string().trim().max(50).optional(),
  notes: z.string().trim().max(500).optional(),
  paymentMethod: z.enum(['cod', 'bkash', 'card']).default('cod'),
  shippingAddress: z.object({
    name: z.string().trim().optional(),
    addressLine1: z.string().trim().min(1, 'Address is required').max(300),
    city: z.string().trim().min(1, 'City is required').max(100),
    postcode: z.string().trim().max(30).default(''),
    country: z.string().trim().max(80).default('Bangladesh'),
    phone: z.string().trim().min(5, 'Phone is required').max(30),
  }),
});

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rateResult = await checkRateLimit(`route:v1_order:${ip}`, 'order');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const body = await req.json();
    const parsed = V1OrderSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { data: null, error: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const orderData = parsed.data;
    const session = await resolveUserSession(req).catch(() => null);
    const authoritativeEmail =
      orderData.customerEmail?.toLowerCase().trim() ||
      session?.email?.toLowerCase().trim() ||
      undefined;

    try {
      const result = await createStoreOrder({
        customerName: orderData.customerName,
        customerEmail: authoritativeEmail,
        items: orderData.items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          variantOptions: item.variantOptions,
        })),
        shippingAddress: {
          name: orderData.shippingAddress.name || orderData.customerName,
          email: authoritativeEmail,
          phone: orderData.shippingAddress.phone,
          addressLine1: orderData.shippingAddress.addressLine1,
          city: orderData.shippingAddress.city,
          postcode: orderData.shippingAddress.postcode,
          country: orderData.shippingAddress.country,
        },
        paymentMethod: orderData.paymentMethod,
        shippingZone: orderData.shippingZone,
        notes: orderData.notes,
        couponCode: orderData.couponCode,
        source: session ? 'mobile' : 'web',
      });

      return NextResponse.json({
        data: {
          orderId: result.orderId,
          guestAccessToken: result.guestAccessToken,
          subtotal: result.subtotal,
          shippingCost: result.shippingCost,
          discountAmount: result.discountAmount,
          totalAmount: result.totalAmount,
          message: 'Order created successfully',
        },
        error: null,
      });
    } catch (orderError: unknown) {
      const msg = orderError instanceof Error ? orderError.message : 'Order validation failed';
      return NextResponse.json({ data: null, error: msg }, { status: 400 });
    }
  } catch (err: unknown) {
    console.error('Order Creation error:', err);
    return NextResponse.json(
      { data: null, error: 'Failed to create order. Please try again.' },
      { status: 500 }
    );
  }
}
