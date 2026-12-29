import { NextResponse } from 'next/server';
import {
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  extractClientIdFromAssertion,
  resolveCanonicalOrigin,
} from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
};

function safeDecodeBasicPart(val: string): string {
  try {
    return decodeURIComponent(val.replace(/\+/g, '%20'));
  } catch {
    return val;
  }
}

function parseBasicAuthHeader(req: Request): { clientId?: string; clientSecret?: string } {
  const auth = req.headers.get('authorization');
  if (!auth || !/^Basic\s+/i.test(auth)) return {};
  try {
    const raw = Buffer.from(auth.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
    const sep = raw.indexOf(':');
    if (sep < 0) return {};
    return {
      clientId: safeDecodeBasicPart(raw.slice(0, sep)),
      clientSecret: safeDecodeBasicPart(raw.slice(sep + 1)),
    };
  } catch {
    return {};
  }
}

async function parseTokenRequestBody(req: Request): Promise<Record<string, string>> {
  const contentType = req.headers.get('content-type') || '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const text = await req.text();
    const search = new URLSearchParams(text);
    const out: Record<string, string> = {};
    for (const [k, v] of search.entries()) {
      out[k] = v;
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
    const basic = parseBasicAuthHeader(req);

    const grantType = params.grant_type;
    const clientAssertionType = params.client_assertion_type;
    const clientAssertion = params.client_assertion;

    const clientId =
      basic.clientId ||
      params.client_id ||
      (clientAssertionType === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
        ? extractClientIdFromAssertion(clientAssertion) ?? undefined
        : undefined);

    const clientSecret = basic.clientSecret || params.client_secret;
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
          {
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required.',
          },
          { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
        );
      }
      const tokens = await exchangeAuthorizationCode({
        code: params.code,
        clientId,
        clientSecret,
        clientAssertionType,
        clientAssertion,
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
        clientSecret,
        clientAssertionType,
        clientAssertion,
        resource: params.resource,
        origin,
      });
      return NextResponse.json(tokens, {
        headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    return NextResponse.json(
      {
        error: 'unsupported_grant_type',
        error_description: 'Supported grants: authorization_code, refresh_token',
      },
      { status: 400, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const code = err instanceof Error ? err.message : 'invalid_grant';
    const allowedCodes = new Set(['invalid_client', 'invalid_grant', 'invalid_target']);
    const oauthErr = allowedCodes.has(code) ? code : 'invalid_grant';
    return NextResponse.json(
      { error: oauthErr },
      {
        status: oauthErr === 'invalid_client' ? 401 : 400,
        headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' },
      }
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
