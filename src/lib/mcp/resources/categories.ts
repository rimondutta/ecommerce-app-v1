import type { McpServer } from '@modelcontextprotocol/server';
import { getStoreCategoriesResourceService } from '@/lib/mcp/services/store';

export function registerCategoryResources(server: McpServer): void {
  server.registerResource(
    'store-categories',
    'store://categories',
    {
      title: 'ToyHourse Product Categories',
      description: 'Live MongoDB catalog categories with published and in-stock product counts.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await getStoreCategoriesResourceService();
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

