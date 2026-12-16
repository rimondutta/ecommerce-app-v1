import { NextResponse } from 'next/server';
import { z } from 'zod';
import connectToDatabase from '@/lib/db';
import Order from '@/models/Order';
import { computeSteadfastEstimatedDelivery, resolveSteadfastConfig, verifySteadfastWebhook } from '@/lib/steadfast';
import { mapSteadfastStatus } from '@/lib/courier';
import { checkRateLimit, createRateLimitResponse } from '@/lib/ratelimit';
import { logger } from '@/lib/logger';

const SteadfastWebhookSchema = z.object({
  consignment_id: z.union([z.number(), z.string()]).optional(),
  invoice: z.string().optional(),
  tracking_code: z.string().optional(),
  status: z.string().min(1),
  tracking_message: z.string().optional(),
  updated_at: z.string().optional(),
  notification_type: z.string().optional(),
});

export async function POST(req: Request) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const rateResult = await checkRateLimit(`steadfast:webhook:${ip}`, 'global');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const rawBody = await req.text();
    const authHeader = req.headers.get('authorization');
    const signatureHeader = req.headers.get('x-signature');

    await connectToDatabase();
    const config = await resolveSteadfastConfig();

    const verification = verifySteadfastWebhook({
      authHeader,
      signatureHeader,
      rawBody,
      config,
    });

    if (!verification.valid) {
      logger.warn('[Steadfast Webhook] Unauthorized request', {
        reason: verification.reason,
        ip,
      });
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let json: unknown;
    try {
      json = JSON.parse(rawBody || '{}');
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    const parsed = SteadfastWebhookSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
    }

    const { consignment_id, invoice, tracking_code, status, tracking_message, updated_at } = parsed.data;
    if (consignment_id === undefined && !invoice && !tracking_code) {
      return NextResponse.json(
        { error: 'consignment_id, invoice, or tracking_code is required' },
        { status: 400 }
      );
    }

    const queryConditions: Array<Record<string, unknown>> = [];
    if (consignment_id !== undefined) {
      queryConditions.push({ 'courier.consignmentId': String(consignment_id) });
    }
    if (invoice) {
      queryConditions.push({ invoiceNumber: invoice });
      queryConditions.push({ 'courier.apiResponseRef.invoice': invoice });
    }
    if (tracking_code) {
      queryConditions.push({ 'courier.trackingCode': tracking_code });
      queryConditions.push({ 'courier.trackingId': tracking_code });
    }

    const order = await Order.findOne({ $or: queryConditions });
    if (!order) {
      return NextResponse.json({ received: true, matched: false });
    }

    const mapped = mapSteadfastStatus(status);
    const lastEntry = order.trackingTimeline?.[order.trackingTimeline.length - 1];
    const isDuplicateEvent =
      order.courierStatus === mapped.courierStatus &&
      lastEntry?.status === mapped.courierStatus;

    order.courierStatus = mapped.courierStatus;
    if (mapped.fulfillmentStatus && order.fulfillmentStatus !== 'delivered') {
      order.fulfillmentStatus = mapped.fulfillmentStatus;
    }

    if (!order.estimatedDeliveryDate) {
      order.estimatedDeliveryDate = computeSteadfastEstimatedDelivery(
        order,
        order.courier?.bookedAt || order.createdAt
      );
    }

    const existingCourier =
      typeof order.courier?.toObject === 'function'
        ? order.courier.toObject()
        : (order.courier || {});

    order.courier = {
      ...existingCourier,
      lastTrackingUpdate: updated_at ? new Date(updated_at) : new Date(),
    };

    if (!isDuplicateEvent) {
      order.trackingTimeline = [
        ...(order.trackingTimeline || []),
        {
          status: mapped.courierStatus,
          title: mapped.title,
          description: tracking_message || mapped.description,
          timestamp: updated_at ? new Date(updated_at) : new Date(),
        },
      ];
    }

    await order.save();

    logger.info('[Steadfast Webhook] Order status synchronized', {
      orderId: order._id.toString(),
      courierStatus: order.courierStatus,
      fulfillmentStatus: order.fulfillmentStatus,
    });

    return NextResponse.json({
      received: true,
      matched: true,
      orderId: order._id.toString(),
      courierStatus: order.courierStatus,
    });
  } catch (error: unknown) {
    logger.error('[Steadfast Webhook] Processing error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
