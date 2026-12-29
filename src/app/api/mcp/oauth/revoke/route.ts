import { NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import {
  getMcpIssuerUrl,
  getMcpResourceUrl,
  getMcpSigningSecretBytes,
  resolveCanonicalOrigin,
  revokeMcpToken,
} from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

async function parseRevokeBody(req: Request): Promise<Record<string, string>> {
  const contentType = req.headers.get('content-type') || '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = await req.formData();
    const out: Record<string, string> = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  const json = await req.json().catch(() => ({}));
  return typeof json === 'object' && json !== null ? (json as Record<string, string>) : {};
}

/**
 * RFC 7009 OAuth 2.1 Token Revocation endpoint.
 */
export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_revoke:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'temporarily_unavailable', error_description: 'Too many requests.' },
        { status: 429, headers: { ...CORS_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const body = await parseRevokeBody(req);
    const token = body.token?.trim();
    if (!token) {
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'token parameter is required.' },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const origin = resolveCanonicalOrigin(req);
    let jti: string | undefined;
    let userId: string | undefined;
    let expiresAt: Date | undefined;

    try {
      const { payload } = await jwtVerify(token, getMcpSigningSecretBytes(), {
        issuer: getMcpIssuerUrl(origin),
        audience: getMcpResourceUrl(origin).href,
        algorithms: ['HS256'],
      });
      jti = typeof payload.jti === 'string' ? payload.jti : undefined;
      userId = typeof payload.sub === 'string' ? payload.sub : undefined;
      expiresAt = typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : undefined;
    } catch {
      // If not a valid/active JWT, treat as an opaque refresh token for revocation
    }

    await revokeMcpToken({
      token,
      jti,
      userId,
      expiresAt,
      reason: 'oauth_revoke_endpoint',
    });

    return NextResponse.json({ revoked: true }, { status: 200, headers: CORS_HEADERS });
  } catch {
    return NextResponse.json({ error: 'server_error' }, { status: 500, headers: CORS_HEADERS });
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

