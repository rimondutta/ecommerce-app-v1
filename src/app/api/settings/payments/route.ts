import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import Settings from '@/models/Settings';

export const dynamic = 'force-dynamic';

const DEFAULTS = {
  cod: {
    enabled: true,
    label: 'Cash on Delivery',
    description: 'Pay when your order arrives',
  },
  bkash: {
    enabled: false,
    label: 'bKash',
    description: 'Instant mobile transfer',
  },
  card: {
    enabled: true,
    label: 'Credit / Debit Card',
    description: 'Visa, Mastercard, Amex',
  },
};

export async function GET() {
  try {
    await connectToDatabase();
    const settings = await Settings.findOne({ key: 'global' }).lean();
    const pm =
      (settings as unknown as { paymentMethods?: Record<string, { enabled?: boolean; label?: string; description?: string }> })
        ?.paymentMethods ?? {};

    const paymentMethods = {
      cod: {
        enabled: pm.cod?.enabled ?? DEFAULTS.cod.enabled,
        label: pm.cod?.label || DEFAULTS.cod.label,
        description: pm.cod?.description ?? DEFAULTS.cod.description,
      },
      bkash: {
        enabled: pm.bkash?.enabled ?? DEFAULTS.bkash.enabled,
        label: pm.bkash?.label || DEFAULTS.bkash.label,
        description: pm.bkash?.description ?? DEFAULTS.bkash.description,
      },
      card: {
        enabled: pm.card?.enabled ?? DEFAULTS.card.enabled,
        label: pm.card?.label || DEFAULTS.card.label,
        description: pm.card?.description ?? DEFAULTS.card.description,
      },
    };

    return NextResponse.json({ paymentMethods });
  } catch {
    return NextResponse.json({ paymentMethods: DEFAULTS });
  }
}
