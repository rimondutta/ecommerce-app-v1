import { handleProtectedResourceMetadata, handleWellKnownOptions } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';
export function GET(req: Request) {
  return handleProtectedResourceMetadata(req, 'customer');
}
export function OPTIONS() {
  return handleWellKnownOptions();
}
