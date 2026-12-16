import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import Settings from '@/models/Settings';
import { invalidateSettings } from '@/lib/cache/invalidation';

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

function normalizePaymentMethods(raw?: Record<string, { enabled?: boolean; label?: string; description?: string }>) {
  return {
    cod: {
      enabled: raw?.cod?.enabled ?? DEFAULTS.cod.enabled,
      label: (raw?.cod?.label || DEFAULTS.cod.label).trim(),
      description: (raw?.cod?.description ?? DEFAULTS.cod.description).trim(),
    },
    bkash: {
      enabled: raw?.bkash?.enabled ?? DEFAULTS.bkash.enabled,
      label: (raw?.bkash?.label || DEFAULTS.bkash.label).trim(),
      description: (raw?.bkash?.description ?? DEFAULTS.bkash.description).trim(),
    },
    card: {
      enabled: raw?.card?.enabled ?? DEFAULTS.card.enabled,
      label: (raw?.card?.label || DEFAULTS.card.label).trim(),
      description: (raw?.card?.description ?? DEFAULTS.card.description).trim(),
    },
  };
}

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

    return NextResponse.json({
      paymentMethods: normalizePaymentMethods(settings.paymentMethods),
    });
  } catch (error: unknown) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const normalized = normalizePaymentMethods(body?.paymentMethods || body);

    if (!normalized.cod.enabled && !normalized.bkash.enabled && !normalized.card.enabled) {
      return NextResponse.json(
        { error: 'At least one payment method must remain enabled.' },
        { status: 400 }
      );
    }

    await connectToDatabase();
    const settings = await Settings.findOneAndUpdate(
      { key: 'global' },
      { $set: { paymentMethods: normalized } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await invalidateSettings();

    return NextResponse.json({
      paymentMethods: normalizePaymentMethods(settings.paymentMethods),
    });
  } catch (error: unknown) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
