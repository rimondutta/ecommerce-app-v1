import dbConnect from '@/lib/db';
import Settings from '@/models/Settings';
import { withCache } from '@/lib/cache';
import { getCachedSettings } from '@/lib/cache/settings';
import { getCategoriesService } from '@/lib/mcp/services/catalog';
import { getStoreBaseUrl } from '@/lib/mcp/schemas';

interface StoreSettingsShape {
  shipping?: {
    insideLabel?: string;
    outsideLabel?: string;
    insideDhakaRate?: number;
    outsideDhakaRate?: number;
    freeShippingEnabled?: boolean;
    freeShippingMinOrder?: number;
    freeShippingZone?: 'all' | 'inside_dhaka' | 'outside_dhaka';
  };
  paymentMethods?: {
    cod?: { enabled?: boolean; label?: string; description?: string };
    bkash?: { enabled?: boolean; label?: string; description?: string };
    card?: { enabled?: boolean; label?: string; description?: string };
  };
}

async function getNormalizedSettings(): Promise<StoreSettingsShape> {
  await dbConnect();
  const settings = (await getCachedSettings(() =>
    Settings.findOne().lean()
  )) as StoreSettingsShape | null;
  return settings || {};
}

export async function getStoreInformationService(): Promise<{
  storeName: string;
  website: string;
  currency: string;
  contactEmail: string;
  contactPhone: string;
  address: string;
  trackOrderUrl: string;
}> {
  return withCache('mcp:resource:store:info', 300, async () => {
    const baseUrl = getStoreBaseUrl();
    return {
      storeName: process.env.COMPANY_NAME || 'ToyHourse',
      website: baseUrl,
      currency: 'BDT',
      contactEmail: process.env.COMPANY_EMAIL || 'support@toyhourse.shop',
      contactPhone: process.env.COMPANY_PHONE || '+8801616921965',
      address: process.env.COMPANY_ADDRESS || 'Chattogram & Dhaka Delivery Network, Bangladesh',
      trackOrderUrl: `${baseUrl}/orders/track`,
    };
  });
}

export async function getShippingPolicyService(): Promise<{
  currency: string;
  zones: Array<{ code: string; label: string; rate: number }>;
  freeShipping: {
    enabled: boolean;
    minOrderAmount: number;
    zone: string;
  };
  notes: string[];
}> {
  return withCache('mcp:resource:store:shipping', 300, async () => {
    const s = await getNormalizedSettings();
    const shipping = s.shipping || {};
    return {
      currency: 'BDT',
      zones: [
        {
          code: 'inside_dhaka',
          label: shipping.insideLabel || 'চট্টগ্রামের ভিতরে',
          rate: Number(shipping.insideDhakaRate ?? 70),
        },
        {
          code: 'outside_dhaka',
          label: shipping.outsideLabel || 'চট্টগ্রামের বাইরে',
          rate: Number(shipping.outsideDhakaRate ?? 150),
        },
      ],
      freeShipping: {
        enabled: Boolean(shipping.freeShippingEnabled),
        minOrderAmount: Number(shipping.freeShippingMinOrder ?? 0),
        zone: shipping.freeShippingZone || 'all',
      },
      notes: [
        'Shipping charges are calculated server-side from live store Settings during checkout.',
        'Products marked with free shipping waive delivery charges automatically where applicable.',
      ],
    };
  });
}

export async function getReturnPolicyService() {
  const baseUrl = getStoreBaseUrl();
  return {
    policyUrl: `${baseUrl}/returns`,
    termsUrl: `${baseUrl}/terms`,
    privacyUrl: `${baseUrl}/privacy`,
    rules: [
      'Cancellations are permitted while an order is in "unfulfilled" or "processing" status before dispatch.',
      'Once an order is marked "shipped" or "delivered", please contact customer support with the invoice number for return eligibility.',
      'Items eligible for return must remain unused and in original packaging with all accessories intact.',
    ],
  };
}

export async function getPaymentMethodsService(): Promise<{
  currency: string;
  methods: Array<{
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    supportedViaMcpCreateOrder: boolean;
    note?: string;
  }>;
}> {
  return withCache('mcp:resource:store:payments', 300, async () => {
    const s = await getNormalizedSettings();
    const pm = s.paymentMethods || {};

    const codEnabled = pm.cod?.enabled ?? true;
    const bkashEnabled = pm.bkash?.enabled ?? false;
    const cardEnabled = pm.card?.enabled ?? true;

    return {
      currency: 'BDT',
      methods: [
        {
          id: 'cod',
          name: pm.cod?.label || 'Cash on Delivery',
          description: pm.cod?.description || 'Pay when your order arrives',
          enabled: Boolean(codEnabled),
          supportedViaMcpCreateOrder: Boolean(codEnabled),
        },
        {
          id: 'bkash',
          name: pm.bkash?.label || 'bKash',
          description: pm.bkash?.description || 'Instant mobile transfer',
          enabled: Boolean(bkashEnabled),
          supportedViaMcpCreateOrder: false,
          note: 'Requires interactive storefront payment confirmation.',
        },
        {
          id: 'card',
          name: pm.card?.label || 'Credit / Debit Card',
          description: pm.card?.description || 'Visa, Mastercard, Amex',
          enabled: Boolean(cardEnabled),
          supportedViaMcpCreateOrder: false,
          note: 'Requires interactive storefront payment confirmation.',
        },
      ],
    };
  });
}

export async function getStoreCategoriesResourceService() {
  return getCategoriesService();
}

export async function getCustomerSupportService() {
  const info = await getStoreInformationService();
  const baseUrl = getStoreBaseUrl();
  return {
    storeName: info.storeName,
    supportPhone: info.contactPhone,
    supportEmail: info.contactEmail,
    contactPageUrl: `${baseUrl}/contact`,
    orderTrackingUrl: info.trackOrderUrl,
    returnsPageUrl: `${baseUrl}/returns`,
  };
}
