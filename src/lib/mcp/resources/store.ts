import type { McpServer } from '@modelcontextprotocol/server';
import {
  getStoreInformationService,
  getCustomerSupportService,
} from '@/lib/mcp/services/store';

export function registerStoreResources(server: McpServer): void {
  server.registerResource(
    'store-information',
    'store://information',
    {
      title: 'ToyHourse Store Information',
      description: 'Store profile, website, currency, and contact details loaded from ToyHourse settings.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getStoreInformationService();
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
    'store-customer-support',
    'store://customer-support',
    {
      title: 'ToyHourse Customer Support',
      description: 'Customer support phone, email, tracking link, and contact page URL.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getCustomerSupportService();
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

