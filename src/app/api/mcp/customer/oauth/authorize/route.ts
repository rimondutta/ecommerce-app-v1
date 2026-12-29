import { handleOAuthAuthorizeGet, handleOAuthAuthorizePost } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';
export function GET(req: Request) {
  return handleOAuthAuthorizeGet(req, 'customer');
}
export function POST(req: Request) {
  return handleOAuthAuthorizePost(req, 'customer');
}
