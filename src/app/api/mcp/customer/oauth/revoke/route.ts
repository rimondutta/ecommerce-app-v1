import { handleOAuthPostOptions, handleOAuthRevokePost } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';
export function POST(req: Request) {
  return handleOAuthRevokePost(req, 'customer');
}
export function OPTIONS() {
  return handleOAuthPostOptions();
}
