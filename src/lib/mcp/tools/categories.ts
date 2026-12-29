import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit } from '@/lib/mcp/context';
import { getCategoriesService } from '@/lib/mcp/services/catalog';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

export function registerCategoryTools(server: McpServer): void {
  server.registerTool(
    'get_categories',
    {
      title: 'List Store Categories',
      description:
        'Retrieve all product categories in ToyHourse along with published and in-stock product counts.',
      inputSchema: EmptyInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        const result = await getCategoriesService();
        return toToolSuccessResult(result);
      } catch (err) {
        return toToolErrorResult(err, 'get_categories');
      }
    }
  );
}

