import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import Settings from '@/models/Settings';

export const dynamic = 'force-dynamic';

const DEFAULTS = {
  insideLabel: 'চট্টগ্রামের ভিতরে',
  outsideLabel: 'চট্টগ্রামের বাইরে',
  insideDhakaRate: 70,
  outsideDhakaRate: 150,
  freeShippingEnabled: false,
  freeShippingMinOrder: 0,
  freeShippingZone: 'all',
};

export async function GET() {
  try {
    await connectToDatabase();
    const settings = await Settings.findOne({ key: 'global' }).lean();

    if (!settings) {
      return NextResponse.json(DEFAULTS);
    }

    const shipping = (settings as unknown as { shipping?: Record<string, unknown> }).shipping ?? {};

    return NextResponse.json({
      insideLabel: (shipping.insideLabel as string) || DEFAULTS.insideLabel,
      outsideLabel: (shipping.outsideLabel as string) || DEFAULTS.outsideLabel,
      insideDhakaRate: shipping.insideDhakaRate ?? DEFAULTS.insideDhakaRate,
      outsideDhakaRate: shipping.outsideDhakaRate ?? DEFAULTS.outsideDhakaRate,
      freeShippingEnabled: shipping.freeShippingEnabled ?? DEFAULTS.freeShippingEnabled,
      freeShippingMinOrder: shipping.freeShippingMinOrder ?? DEFAULTS.freeShippingMinOrder,
      freeShippingZone: shipping.freeShippingZone ?? DEFAULTS.freeShippingZone,
    });
  } catch {
    // Fail gracefully — never break the checkout
    return NextResponse.json(DEFAULTS);
  }
}
