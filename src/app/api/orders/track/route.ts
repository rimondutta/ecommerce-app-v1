import { NextResponse } from 'next/server';
import dbConnect from '@/lib/db';
import Order from '@/models/Order';
import Product from '@/models/Product';
import { getCourierTrackingUrl, getTrackingSteps } from '@/lib/courier';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';
import { sanitizeUntrustedCatalogText } from '@/lib/mcp/schemas';

interface TrackProduct {
  _id?: { toString(): string } | string;
  title?: string;
  image?: string;
  images?: Array<string | { url: string }>;
}

interface TrackOrderItem {
  product?: string | { toString(): string };
  title?: string;
  quantity?: number;
  price?: number;
}

interface TrackOrderDoc {
  _id: { toString(): string };
  shortId?: string;
  invoiceNumber?: string;
  customerName?: string;
  customerEmail?: string;
  shippingAddress?: {
    phone?: string;
    city?: string;
    country?: string;
    addressLine1?: string;
  };
  totalAmount?: number;
  shippingCost?: number;
  paymentStatus?: string;
  paymentMethod?: string;
  fulfillmentStatus?: string;
  courierStatus?: string;
  courier?: {
    name?: string;
    code?: string;
    trackingId?: string | null;
    trackingUrl?: string | null;
  };
  estimatedDeliveryDate?: string | Date | null;
  trackingTimeline?: unknown[];
  items?: TrackOrderItem[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export async function GET(req: Request) {
  try {
    const rateResult = await checkRateLimit(`route:track:${getClientIp(req)}`, 'sensitive');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const { searchParams } = new URL(req.url);
    const orderId =
      searchParams.get('orderId') ||
      searchParams.get('id') ||
      searchParams.get('invoiceNumber');
    const phone = searchParams.get('phone');

    if (!orderId || orderId.trim().length > 64) {
      return NextResponse.json(
        { success: false, error: 'Order ID or Invoice Number is required' },
        { status: 400 }
      );
    }

    const cleanId = orderId.trim();
    const upperId = cleanId.toUpperCase();

    // Exact indexed lookups only — never scan the Order collection
    const orClauses: Array<Record<string, unknown>> = [
      { invoiceNumber: cleanId },
      { invoiceNumber: upperId },
      { shortId: upperId },
    ];

    if (upperId.startsWith('TH-') && upperId.length > 3) {
      orClauses.push({ shortId: upperId.slice(3) });
    }

    if (/^[0-9a-fA-F]{24}$/.test(cleanId)) {
      orClauses.push({ _id: cleanId });
    }

    await dbConnect();

    const order = (await Order.findOne({ $or: orClauses })
      .select(
        '_id shortId invoiceNumber customerName customerEmail shippingAddress totalAmount shippingCost paymentStatus paymentMethod fulfillmentStatus courierStatus courier estimatedDeliveryDate trackingTimeline items createdAt updatedAt'
      )
      .lean()) as TrackOrderDoc | null;

    if (!order) {
      return NextResponse.json(
        { success: false, error: 'Order not found. Please check your Order ID or Invoice Number.' },
        { status: 404 }
      );
    }

    // Phone verification
    let isPhoneVerified = false;
    if (phone) {
      const cleanPhone = phone.replace(/\D/g, '');
      const orderPhone = (order.shippingAddress?.phone || '').replace(/\D/g, '');

      if (
        cleanPhone.length < 8 ||
        !orderPhone ||
        (!orderPhone.endsWith(cleanPhone.slice(-8)) && !cleanPhone.endsWith(orderPhone.slice(-8)))
      ) {
        return NextResponse.json(
          { success: false, error: 'Phone number does not match shipping phone for this order.' },
          { status: 401 }
        );
      }
      isPhoneVerified = true;
    }

    // Fetch minimal product images in a single projected query only when order matched
    const itemProductIds = Array.from(
      new Set(
        (order.items || [])
          .map((item) => (item.product ? String(item.product) : ''))
          .filter(Boolean)
      )
    );
    const productImageMap = new Map<string, TrackProduct>();
    if (itemProductIds.length > 0) {
      const prods = (await Product.find({ _id: { $in: itemProductIds } })
        .select('_id title image images')
        .lean()) as TrackProduct[];
      for (const p of prods) {
        if (p._id) productImageMap.set(String(p._id), p);
      }
    }

    const rawPhone = order.shippingAddress?.phone || '';
    const maskedPhone =
      rawPhone.length > 5 ? `${rawPhone.slice(0, 3)}****${rawPhone.slice(-3)}` : '***';

    const rawEmail = order.customerEmail || '';
    const atIndex = rawEmail.indexOf('@');
    const maskedEmail =
      atIndex > 2 ? `${rawEmail.slice(0, 2)}***${rawEmail.slice(atIndex)}` : rawEmail ? '***' : '';

    const safeShippingAddress = isPhoneVerified
      ? order.shippingAddress
      : {
          city: order.shippingAddress?.city,
          country: order.shippingAddress?.country || 'Bangladesh',
          phone: maskedPhone,
          addressLine1: '*** (Enter matching phone to view full address)',
        };

    let trackingUrl = order.courier?.trackingUrl;
    if (!trackingUrl && order.courier?.name && order.courier?.trackingId) {
      trackingUrl = getCourierTrackingUrl(order.courier.name, order.courier.trackingId);
    }

    const steps = getTrackingSteps(
      order.fulfillmentStatus || 'unfulfilled',
      order.courierStatus,
      order.createdAt,
      order.updatedAt
    );

    return NextResponse.json(
      {
        success: true,
        data: {
          _id: order._id,
          invoiceNumber:
            order.invoiceNumber ||
            (order.shortId ? `TH-${order.shortId}` : `TH-${order._id.toString().slice(-6).toUpperCase()}`),
          customerName: isPhoneVerified
            ? order.customerName
            : order.customerName
            ? `${order.customerName.slice(0, 2)}***`
            : 'Customer',
          customerEmail: isPhoneVerified ? order.customerEmail : maskedEmail,
          shippingAddress: safeShippingAddress,
          totalAmount: order.totalAmount,
          shippingCost: order.shippingCost,
          paymentStatus: order.paymentStatus,
          paymentMethod: order.paymentMethod,
          fulfillmentStatus: order.fulfillmentStatus,
          courierStatus: order.courierStatus || 'pending',
          courier: {
            name: order.courier?.name || 'Standard Courier',
            code: order.courier?.code || 'standard',
            trackingId: order.courier?.trackingId || null,
            trackingUrl: trackingUrl || null,
          },
          estimatedDeliveryDate: order.estimatedDeliveryDate || null,
          steps,
          timeline: order.trackingTimeline || [],
          items: (order.items || []).map((item: TrackOrderItem) => {
            const prodId = item.product ? String(item.product) : null;
            const prod = prodId ? productImageMap.get(prodId) : undefined;
            const firstImg = prod?.images?.[0];
            const imgUrl = typeof firstImg === 'string' ? firstImg : firstImg?.url || prod?.image || null;
            return {
              productId: prodId,
              title: sanitizeUntrustedCatalogText(item.title || prod?.title || 'Toy Product', 180),
              quantity: item.quantity,
              price: item.price,
              image: imgUrl,
            };
          }),
          createdAt: order.createdAt,
          updatedAt: order.updatedAt,
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error: unknown) {
    console.error('Error tracking order:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
