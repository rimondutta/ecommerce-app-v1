import { handleOAuthPostOptions, handleOAuthTokenPost } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';

export function POST(req: Request) {
  return handleOAuthTokenPost(req, 'legacy');
}

export function OPTIONS() {
  return handleOAuthPostOptions();
}
