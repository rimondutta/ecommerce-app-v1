import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import Settings from '@/models/Settings';
import { invalidateSettings } from '@/lib/cache/invalidation';

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();
    const settings = await Settings.findOneAndUpdate(
      { key: 'global' },
      { $setOnInsert: { key: 'global' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return NextResponse.json({ shipping: settings.shipping });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? (error as Error).message : String(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const {
      insideLabel,
      outsideLabel,
      insideDhakaRate,
      outsideDhakaRate,
      freeShippingEnabled,
      freeShippingMinOrder,
      freeShippingZone,
    } = body;

    const parsedInsideRate = Number(insideDhakaRate);
    const parsedOutsideRate = Number(outsideDhakaRate);
    const parsedMinOrder = Number(freeShippingMinOrder);

    await connectToDatabase();
    const settings = await Settings.findOneAndUpdate(
      { key: 'global' },
      {
        $set: {
          'shipping.insideLabel':
            typeof insideLabel === 'string' && insideLabel.trim()
              ? insideLabel.trim()
              : 'চট্টগ্রামের ভিতরে',
          'shipping.outsideLabel':
            typeof outsideLabel === 'string' && outsideLabel.trim()
              ? outsideLabel.trim()
              : 'চট্টগ্রামের বাইরে',
          'shipping.insideDhakaRate': Number.isFinite(parsedInsideRate)
            ? Math.max(0, parsedInsideRate)
            : 70,
          'shipping.outsideDhakaRate': Number.isFinite(parsedOutsideRate)
            ? Math.max(0, parsedOutsideRate)
            : 150,
          'shipping.freeShippingEnabled': Boolean(freeShippingEnabled),
          'shipping.freeShippingMinOrder': Number.isFinite(parsedMinOrder)
            ? Math.max(0, parsedMinOrder)
            : 0,
          'shipping.freeShippingZone': ['all', 'inside_dhaka', 'outside_dhaka'].includes(
            freeShippingZone
          )
            ? freeShippingZone
            : 'all',
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await invalidateSettings();
    return NextResponse.json({ shipping: settings.shipping });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? (error as Error).message : String(error) }, { status: 500 });
  }
}
