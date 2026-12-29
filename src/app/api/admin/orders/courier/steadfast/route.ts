import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { z } from 'zod';
import { authOptions } from '@/lib/auth';
import { verifyLiveStaffSession } from '@/lib/admin-auth';
import connectToDatabase from '@/lib/db';
import Order from '@/models/Order';
import { bookOrdersInBulk, resolveSteadfastConfig } from '@/lib/steadfast';
import { checkRateLimit, createRateLimitResponse } from '@/lib/ratelimit';
import { logger } from '@/lib/logger';

const BulkSteadfastSchema = z.object({
  orderIds: z.array(z.string().min(1)).min(1).max(100),
  overrides: z
    .record(
      z.string(),
      z.object({
        codAmount: z.number().min(0).optional(),
        note: z.string().max(250).optional(),
      })
    )
    .optional(),
});

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const staffCheck = await verifyLiveStaffSession(session);
    if (!staffCheck.ok) {
      return staffCheck.response;
    }

    const rateResult = await checkRateLimit(`steadfast:admin:${session.user.email || session.user.id}`, 'ai');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const body = await req.json().catch(() => null);
    const parsed = BulkSteadfastSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request payload', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    await connectToDatabase();

    const orders = await Order.find({ _id: { $in: parsed.data.orderIds } });
    if (orders.length === 0) {
      return NextResponse.json({ error: 'No matching orders found' }, { status: 404 });
    }

    const config = await resolveSteadfastConfig();
    const summary = await bookOrdersInBulk(orders, parsed.data.overrides || {}, {
      concurrency: 4,
      config,
    });

    logger.info('[Steadfast] Bulk booking completed', {
      adminEmail: session.user.email,
      total: summary.total,
      succeeded: summary.succeeded,
      failed: summary.failed,
    });

    return NextResponse.json(summary);
  } catch (error: unknown) {
    logger.error('[Steadfast] Bulk booking error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to process Steadfast courier booking.' },
      { status: 500 }
    );
  }
}
