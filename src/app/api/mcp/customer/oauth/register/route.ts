import { handleOAuthPostOptions, handleOAuthRegisterPost } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';
export function POST(req: Request) {
  return handleOAuthRegisterPost(req, 'customer');
}
export function OPTIONS() {
  return handleOAuthPostOptions();
}
