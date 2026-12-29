import { NextResponse } from 'next/server';
import * as z from 'zod/v4';
import { registerOAuthClient } from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const OptionalUrlOrEmptySchema = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().url().optional()
);

const RegisterClientSchema = z
  .object({
    client_name: z.string().trim().min(1).max(100).optional(),
    redirect_uris: z.array(z.string().url()).min(1).max(20),
    token_endpoint_auth_method: z
      .enum(['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'])
      .optional(),
    scope: z.string().max(500).optional(),
    client_uri: OptionalUrlOrEmptySchema,
    logo_uri: OptionalUrlOrEmptySchema,
    jwks_uri: OptionalUrlOrEmptySchema,
    jwks: z
      .object({
        keys: z.array(z.record(z.string(), z.unknown())).max(20),
      })
      .optional(),
    grant_types: z.array(z.string().max(50)).max(10).optional(),
    response_types: z.array(z.string().max(50)).max(10).optional(),
  })
  .passthrough();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
};

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_reg:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'too_many_requests', error_description: 'Too many client registration requests.' },
        { status: 429, headers: { ...CORS_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = RegisterClientSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'invalid_client_metadata', error_description: 'Invalid OAuth client metadata.' },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const client = await registerOAuthClient(parsed.data);
    return NextResponse.json(client, { status: 201, headers: CORS_HEADERS });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Client registration failed';
    return NextResponse.json(
      { error: 'invalid_redirect_uri', error_description: msg },
      { status: 400, headers: CORS_HEADERS }
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
