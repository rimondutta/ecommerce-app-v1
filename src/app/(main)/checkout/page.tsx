import connectToDatabase from "@/lib/db";
import Settings from "@/models/Settings";
import { withCache } from "@/lib/cache";
import CheckoutClient, {
  type CheckoutShippingConfig,
  type CheckoutPaymentMethodsConfig,
} from "@/components/checkout/CheckoutClient";

export const revalidate = 60;

const DEFAULT_SHIPPING: CheckoutShippingConfig = {
  insideLabel: "চট্টগ্রামের ভিতরে",
  outsideLabel: "চট্টগ্রামের বাইরে",
  insideDhakaRate: 70,
  outsideDhakaRate: 150,
  freeShippingEnabled: false,
  freeShippingMinOrder: 0,
  freeShippingZone: "all",
};

const DEFAULT_PAYMENTS: CheckoutPaymentMethodsConfig = {
  cod: {
    enabled: true,
    label: "Cash on Delivery",
    description: "Pay when your order arrives",
  },
  bkash: {
    enabled: false,
    label: "bKash",
    description: "Instant mobile transfer",
  },
  card: {
    enabled: true,
    label: "Credit / Debit Card",
    description: "Visa, Mastercard, Amex",
  },
};

export default async function CheckoutPage() {
  let shippingConfig = DEFAULT_SHIPPING;
  let paymentMethods = DEFAULT_PAYMENTS;

  try {
    const cached = await withCache("checkout:settings:v1", 300, async () => {
      await connectToDatabase();
      const doc = (await Settings.findOne({ key: "global" })
        .select("shipping paymentMethods")
        .lean()) as {
        shipping?: Partial<CheckoutShippingConfig>;
        paymentMethods?: Partial<CheckoutPaymentMethodsConfig>;
      } | null;

      return {
        shipping: {
          insideLabel: doc?.shipping?.insideLabel || DEFAULT_SHIPPING.insideLabel,
          outsideLabel: doc?.shipping?.outsideLabel || DEFAULT_SHIPPING.outsideLabel,
          insideDhakaRate: doc?.shipping?.insideDhakaRate ?? DEFAULT_SHIPPING.insideDhakaRate,
          outsideDhakaRate: doc?.shipping?.outsideDhakaRate ?? DEFAULT_SHIPPING.outsideDhakaRate,
          freeShippingEnabled:
            doc?.shipping?.freeShippingEnabled ?? DEFAULT_SHIPPING.freeShippingEnabled,
          freeShippingMinOrder:
            doc?.shipping?.freeShippingMinOrder ?? DEFAULT_SHIPPING.freeShippingMinOrder,
          freeShippingZone:
            (doc?.shipping?.freeShippingZone as CheckoutShippingConfig["freeShippingZone"]) ||
            DEFAULT_SHIPPING.freeShippingZone,
        },
        paymentMethods: {
          cod: {
            enabled: doc?.paymentMethods?.cod?.enabled ?? DEFAULT_PAYMENTS.cod.enabled,
            label: doc?.paymentMethods?.cod?.label || DEFAULT_PAYMENTS.cod.label,
            description:
              doc?.paymentMethods?.cod?.description ?? DEFAULT_PAYMENTS.cod.description,
          },
          bkash: {
            enabled: doc?.paymentMethods?.bkash?.enabled ?? DEFAULT_PAYMENTS.bkash.enabled,
            label: doc?.paymentMethods?.bkash?.label || DEFAULT_PAYMENTS.bkash.label,
            description:
              doc?.paymentMethods?.bkash?.description ?? DEFAULT_PAYMENTS.bkash.description,
          },
          card: {
            enabled: doc?.paymentMethods?.card?.enabled ?? DEFAULT_PAYMENTS.card.enabled,
            label: doc?.paymentMethods?.card?.label || DEFAULT_PAYMENTS.card.label,
            description:
              doc?.paymentMethods?.card?.description ?? DEFAULT_PAYMENTS.card.description,
          },
        },
      };
    });

    shippingConfig = cached.shipping;
    paymentMethods = cached.paymentMethods;
  } catch {
    // Fallback gracefully to defaults
  }

  return (
    <CheckoutClient
      initialShippingConfig={shippingConfig}
      initialPaymentMethods={paymentMethods}
    />
  );
}
