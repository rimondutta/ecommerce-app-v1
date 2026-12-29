import type { McpServer } from '@modelcontextprotocol/server';
import {
  getShippingPolicyService,
  getReturnPolicyService,
  getPaymentMethodsService,
} from '@/lib/mcp/services/store';

export function registerPolicyResources(server: McpServer): void {
  server.registerResource(
    'store-shipping-policy',
    'store://shipping-policy',
    {
      title: 'ToyHourse Shipping Policy',
      description: 'Dynamic delivery zone shipping rates and free shipping rules from live store Settings.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getShippingPolicyService();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'store-return-policy',
    'store://return-policy',
    {
      title: 'ToyHourse Return & Cancellation Policy',
      description: 'Order cancellation rules, return eligibility, and storefront policy URLs.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getReturnPolicyService();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'store-payment-methods',
    'store://payment-methods',
    {
      title: 'ToyHourse Payment Methods',
      description: 'Enabled payment methods configured in ToyHourse Admin Settings.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getPaymentMethodsService();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );
}

