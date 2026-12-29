import { NextResponse } from 'next/server';
import { getMcpAuthorizationServerMetadata, resolveCanonicalOrigin } from '@/lib/mcp/oauth';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
};

export async function GET(req: Request) {
  const origin = resolveCanonicalOrigin(req);
  const metadata = getMcpAuthorizationServerMetadata(origin);
  return NextResponse.json(metadata, {
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
