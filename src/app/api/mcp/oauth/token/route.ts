import { NextResponse } from 'next/server';
import {
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  resolveCanonicalOrigin,
} from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

async function parseTokenRequestBody(req: Request): Promise<Record<string, string>> {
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

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_token:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'temporarily_unavailable', error_description: 'Too many token requests.' },
        { status: 429, headers: { ...CORS_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const params = await parseTokenRequestBody(req);
    const grantType = params.grant_type;
    const clientId = params.client_id;
    const origin = resolveCanonicalOrigin(req);

    if (!grantType || !clientId) {
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'grant_type and client_id are required.' },
        { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
      );
    }

    if (grantType === 'authorization_code') {
      if (!params.code || !params.redirect_uri || !params.code_verifier) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'code, redirect_uri, and code_verifier are required.' },
          { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
        );
      }
      const tokens = await exchangeAuthorizationCode({
        code: params.code,
        clientId,
        clientSecret: params.client_secret,
        redirectUri: params.redirect_uri,
        codeVerifier: params.code_verifier,
        resource: params.resource,
        origin,
      });
      return NextResponse.json(tokens, {
        headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    if (grantType === 'refresh_token') {
      if (!params.refresh_token) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'refresh_token is required.' },
          { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
        );
      }
      const tokens = await exchangeRefreshToken({
        refreshToken: params.refresh_token,
        clientId,
        clientSecret: params.client_secret,
        resource: params.resource,
        origin,
      });
      return NextResponse.json(tokens, {
        headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    return NextResponse.json(
      { error: 'unsupported_grant_type', error_description: 'Supported grants: authorization_code, refresh_token' },
      { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const code = err instanceof Error ? err.message : 'invalid_grant';
    const allowedCodes = new Set(['invalid_client', 'invalid_grant', 'invalid_target']);
    const oauthErr = allowedCodes.has(code) ? code : 'invalid_grant';
    return NextResponse.json(
      { error: oauthErr },
      { status: oauthErr === 'invalid_client' ? 401 : 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
