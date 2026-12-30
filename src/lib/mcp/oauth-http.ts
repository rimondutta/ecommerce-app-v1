import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { decodeJwt, jwtVerify } from 'jose';
import * as z from 'zod/v4';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import {
  ADMIN_MCP_SCOPES,
  ALL_MCP_SCOPES,
  CUSTOMER_SCOPES,
  type McpServerTarget,
} from '@/lib/mcp/context';
import {
  canonicalizeMcpResourceUrl,
  createAuthorizationCode,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  extractClientIdFromAssertion,
  getEquivalentMcpIssuers,
  getEquivalentMcpResourceUrls,
  getLegacyDirectMcpSigningSecretBytes,
  getMcpAuthorizationServerMetadata,
  getMcpIssuerUrl,
  getMcpProtectedResourceMetadata,
  getMcpResourceUrl,
  getMcpSigningSecretBytes,
  isAllowedMcpResourceTarget,
  registerOAuthClient,
  resolveAuthorizationServerOrigin,
  resolveCanonicalOrigin,
  resolveOAuthClient,
  revokeMcpToken,
  sanitizeScopesForServerTarget,
} from '@/lib/mcp/oauth';
import { getOrCreateCorrelationId, logMcpDiagnostic } from '@/lib/mcp/diagnostics';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

const CORS_GET_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
};

const CORS_POST_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
};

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

const AuthorizeQuerySchema = z.object({
  response_type: z.literal('code'),
  client_id: z.string().trim().min(4).max(512),
  redirect_uri: z.string().url(),
  code_challenge: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{43,128}$/, 'Valid PKCE S256 code_challenge is required.'),
  code_challenge_method: z.literal('S256').default('S256'),
  state: z.string().max(4096).optional(),
  scope: z.string().max(2000).optional(),
  resource: z.string().url().optional(),
});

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

async function parseFormOrJsonBody(req: Request): Promise<Record<string, string>> {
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
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

export function handleProtectedResourceMetadata(req: Request, target: McpServerTarget) {
  const origin = resolveCanonicalOrigin(req);
  const asOrigin = resolveAuthorizationServerOrigin(req);
  const metadata = getMcpProtectedResourceMetadata(origin, target, asOrigin);
  return NextResponse.json(metadata, {
    headers: {
      ...CORS_GET_HEADERS,
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export function handleAuthorizationServerMetadata(req: Request, target: McpServerTarget) {
  const asOrigin = resolveAuthorizationServerOrigin(req);
  const metadata = getMcpAuthorizationServerMetadata(asOrigin, target);
  return NextResponse.json(metadata, {
    headers: {
      ...CORS_GET_HEADERS,
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export function handleWellKnownOptions() {
  return new NextResponse(null, { status: 204, headers: CORS_GET_HEADERS });
}

export function handleOAuthPostOptions() {
  return new NextResponse(null, { status: 204, headers: CORS_POST_HEADERS });
}

export async function handleOAuthRegisterPost(req: Request, target: McpServerTarget) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_reg:${target}:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'too_many_requests', error_description: 'Too many client registration requests.' },
        { status: 429, headers: { ...CORS_POST_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = RegisterClientSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'invalid_client_metadata', error_description: 'Invalid OAuth client metadata.' },
        { status: 400, headers: CORS_POST_HEADERS }
      );
    }

    const client = await registerOAuthClient({ ...parsed.data, serverTarget: target });
    return NextResponse.json(client, { status: 201, headers: CORS_POST_HEADERS });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Client registration failed';
    return NextResponse.json(
      { error: 'invalid_redirect_uri', error_description: msg },
      { status: 400, headers: CORS_POST_HEADERS }
    );
  }
}

export async function handleOAuthAuthorizeGet(req: Request, target: McpServerTarget) {
  const startMs = Date.now();
  const correlationId = getOrCreateCorrelationId(req);
  const endpoint = `/api/mcp/${target === 'legacy' ? '' : `${target}/`}oauth/authorize`;
  const url = new URL(req.url);
  const rawParams = Object.fromEntries(url.searchParams.entries());
  const parsed = AuthorizeQuerySchema.safeParse(rawParams);

  if (!parsed.success) {
    logMcpDiagnostic({
      correlationId,
      httpMethod: 'GET',
      endpoint,
      httpStatus: 400,
      durationMs: Date.now() - startMs,
      serverTarget: target,
      authOutcome: 'not_applicable',
      failureCategory: 'INVALID_REQUEST',
    });
    return NextResponse.json(
      {
        error: 'invalid_request',
        error_description: 'Missing or invalid OAuth 2.1 authorization parameters (PKCE S256 required).',
      },
      { status: 400 }
    );
  }

  const origin = resolveCanonicalOrigin(req);
  let canonicalResource: string | undefined;
  if (parsed.data.resource) {
    if (!isAllowedMcpResourceTarget(parsed.data.resource, origin, target)) {
      logMcpDiagnostic({
        correlationId,
        httpMethod: 'GET',
        endpoint,
        httpStatus: 400,
        durationMs: Date.now() - startMs,
        serverTarget: target,
        authOutcome: 'not_applicable',
        resourceValidation: 'invalid',
        failureCategory: 'INVALID_TARGET',
      });
      return NextResponse.json(
        {
          error: 'invalid_target',
          error_description: 'Requested resource does not match target ToyHourse MCP endpoint.',
        },
        { status: 400 }
      );
    }
    canonicalResource = canonicalizeMcpResourceUrl(parsed.data.resource) ?? undefined;
  }

  const client = await resolveOAuthClient(parsed.data.client_id, target);
  if (!client || !client.redirectUris.includes(parsed.data.redirect_uri)) {
    logMcpDiagnostic({
      correlationId,
      httpMethod: 'GET',
      endpoint,
      httpStatus: 400,
      durationMs: Date.now() - startMs,
      serverTarget: target,
      authOutcome: 'not_applicable',
      failureCategory: 'INVALID_CLIENT',
    });
    return NextResponse.json(
      { error: 'invalid_client', error_description: 'Unregistered client_id or mismatched redirect_uri.' },
      { status: 400 }
    );
  }

  const consentPath =
    target === 'admin'
      ? '/mcp/admin/authorize'
      : target === 'customer'
      ? '/mcp/customer/authorize'
      : '/mcp/authorize';

  const consentUrl = new URL(consentPath, origin);
  for (const [k, v] of url.searchParams.entries()) {
    consentUrl.searchParams.set(k, v);
  }
  if (canonicalResource) {
    consentUrl.searchParams.set('resource', canonicalResource);
  }
  consentUrl.searchParams.set('client_name', client.clientName);

  logMcpDiagnostic({
    correlationId,
    httpMethod: 'GET',
    endpoint,
    httpStatus: 307,
    durationMs: Date.now() - startMs,
    serverTarget: target,
    authOutcome: 'not_applicable',
    resourceValidation: canonicalResource ? 'valid' : 'defaulted',
    authorizationResult: 'allowed',
  });

  return NextResponse.redirect(consentUrl);
}

export async function handleOAuthAuthorizePost(req: Request, target: McpServerTarget) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_authz:${target}:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'too_many_requests', error_description: 'Too many authorization attempts.' },
        { status: 429 }
      );
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !session.user.email) {
      return NextResponse.json(
        { error: 'unauthorized', error_description: 'You must sign in first to authorize this connection.' },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => null);
    const decision = body?.decision === 'deny' ? 'deny' : 'approve';
    const approveAdmin = body?.approveAdmin === true;
    const parsed = AuthorizeQuerySchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'Invalid OAuth parameters.' },
        { status: 400 }
      );
    }

    const client = await resolveOAuthClient(parsed.data.client_id, target);
    if (!client || !client.redirectUris.includes(parsed.data.redirect_uri)) {
      return NextResponse.json(
        { error: 'invalid_client', error_description: 'Unregistered client_id or mismatched redirect_uri.' },
        { status: 400 }
      );
    }

    const requestOrigin = resolveCanonicalOrigin(req);
    const asOrigin = resolveAuthorizationServerOrigin(req);
    const issuer = getMcpIssuerUrl(asOrigin, target);
    const redirectTarget = new URL(parsed.data.redirect_uri);

    if (decision === 'deny') {
      redirectTarget.searchParams.set('error', 'access_denied');
      redirectTarget.searchParams.set('iss', issuer);
      if (parsed.data.state) redirectTarget.searchParams.set('state', parsed.data.state);
      return NextResponse.json({ redirectTo: redirectTarget.toString() });
    }

    const expectedResource = getMcpResourceUrl(requestOrigin, target).href;
    const rawTargetResource = parsed.data.resource || expectedResource;
    if (!isAllowedMcpResourceTarget(rawTargetResource, requestOrigin, target)) {
      return NextResponse.json(
        {
          error: 'invalid_target',
          error_description: 'Requested resource does not match target ToyHourse MCP endpoint.',
        },
        { status: 400 }
      );
    }
    const targetResource = canonicalizeMcpResourceUrl(rawTargetResource) || expectedResource;

    await connectToDatabase();
    const liveUser = (await User.findById(session.user.id)
      .select('role email isDisabled')
      .lean()) as { role?: string; email?: string; isDisabled?: boolean } | null;

    if (!liveUser || !liveUser.email) {
      return NextResponse.json(
        { error: 'unauthorized', error_description: 'User account not found.' },
        { status: 401 }
      );
    }

    if (liveUser.isDisabled) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_oauth_disabled_user_attempt',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { target, ip },
        reason: 'Disabled account attempted OAuth authorization',
        source: `mcp_${target}_oauth`,
      }).catch(() => undefined);

      return NextResponse.json(
        { error: 'access_denied', error_description: 'This account has been disabled.' },
        { status: 403 }
      );
    }

    const isPrivilegedUser = liveUser.role === 'admin' || liveUser.role === 'manager';

    // Strict isolation for Admin MCP: Customer accounts are ALWAYS rejected
    if (target === 'admin' && !isPrivilegedUser) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_admin_unauthorized_oauth_attempt',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { target, ip },
        reason: 'Non-admin user attempted to authorize Admin MCP access',
        source: 'mcp_admin_oauth',
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'access_denied',
          error_description:
            'Only existing verified ToyHourse administrators can authorize Admin MCP access.',
        },
        { status: 403 }
      );
    }

    // Strict isolation for Customer & Legacy MCP: explicitly reject any attempt
    // to request admin scopes by a customer (or any admin scope on Customer MCP),
    // and reject unknown scopes outside the server target's allowlist.
    const requestedScopeTokens = (parsed.data.scope || '').trim().split(/\s+/).filter(Boolean);
    const requestsAdminScope =
      approveAdmin ||
      requestedScopeTokens.some((s) => s === 'mcp:admin' || s.startsWith('mcp:admin:'));

    if (target === 'customer' && requestsAdminScope) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_customer_admin_escalation_attempt',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { target, requestedScopes: requestedScopeTokens, ip },
        reason: 'Caller attempted to request mcp:admin scopes via Customer MCP OAuth endpoint',
        source: 'mcp_customer_oauth',
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'invalid_scope',
          error_description: 'Customer MCP cannot issue mcp:admin scopes.',
        },
        { status: 403 }
      );
    }

    if (target === 'legacy' && requestsAdminScope && !isPrivilegedUser) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_legacy_admin_escalation_attempt',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { target, requestedScopes: requestedScopeTokens, ip },
        reason: 'Non-admin user attempted to request mcp:admin scopes via Legacy MCP OAuth endpoint',
        source: 'mcp_legacy_oauth',
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'invalid_scope',
          error_description: 'Only verified administrators can receive mcp:admin access.',
        },
        { status: 403 }
      );
    }

    const allowedScopeSet = new Set<string>(
      target === 'admin'
        ? ADMIN_MCP_SCOPES
        : target === 'customer'
        ? CUSTOMER_SCOPES
        : ALL_MCP_SCOPES
    );
    const unknownScopes = requestedScopeTokens.filter((s) => !allowedScopeSet.has(s));
    if (unknownScopes.length > 0) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_oauth_unknown_scope_rejected',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { target, unknownScopes, ip },
        reason: 'Unknown or unpermitted OAuth scopes requested',
        source: `mcp_${target}_oauth`,
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'invalid_scope',
          error_description: `Unsupported scope(s) for this MCP server: ${unknownScopes.join(', ')}`,
        },
        { status: 400 }
      );
    }

    const allowAdminScopes =
      target === 'admin' ? isPrivilegedUser : target === 'legacy' ? Boolean(isPrivilegedUser && approveAdmin) : false;

    const safeScopes = sanitizeScopesForServerTarget(
      parsed.data.scope,
      target,
      allowAdminScopes
    ).join(' ');

    const code = await createAuthorizationCode({
      clientId: parsed.data.client_id,
      userId: session.user.id,
      redirectUri: parsed.data.redirect_uri,
      resource: targetResource,
      scope: safeScopes,
      codeChallenge: parsed.data.code_challenge,
      codeChallengeMethod: parsed.data.code_challenge_method,
      allowAdminScope: allowAdminScopes,
      serverTarget: target,
    });

    redirectTarget.searchParams.set('code', code);
    redirectTarget.searchParams.set('iss', issuer);
    if (parsed.data.state) {
      redirectTarget.searchParams.set('state', parsed.data.state);
    }

    return NextResponse.json({ redirectTo: redirectTarget.toString() });
  } catch (err) {
    return NextResponse.json(
      { error: 'server_error', error_description: err instanceof Error ? err.message : 'Authorization failed' },
      { status: 400 }
    );
  }
}

export async function handleOAuthTokenPost(req: Request, target: McpServerTarget) {
  const startMs = Date.now();
  const correlationId = getOrCreateCorrelationId(req);
  const endpoint = `/api/mcp/${target === 'legacy' ? '' : `${target}/`}oauth/token`;
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_token:${target}:${ip}`, 'oauth');
    if (!rate.allowed) {
      logMcpDiagnostic({
        correlationId,
        httpMethod: 'POST',
        endpoint,
        httpStatus: 429,
        durationMs: Date.now() - startMs,
        serverTarget: target,
        authOutcome: 'rejected',
        failureCategory: 'RATE_LIMITED',
      });
      return NextResponse.json(
        { error: 'temporarily_unavailable', error_description: 'Too many token requests.' },
        { status: 429, headers: { ...CORS_POST_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const params = await parseFormOrJsonBody(req);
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
    const asOrigin = resolveAuthorizationServerOrigin(req);

    if (!grantType || !clientId) {
      logMcpDiagnostic({
        correlationId,
        httpMethod: 'POST',
        endpoint,
        httpStatus: 400,
        durationMs: Date.now() - startMs,
        serverTarget: target,
        authOutcome: 'rejected',
        failureCategory: 'INVALID_REQUEST',
      });
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'grant_type and client_id are required.' },
        { status: 400, headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store' } }
      );
    }

    if (grantType === 'authorization_code') {
      if (!params.code || !params.redirect_uri || !params.code_verifier) {
        return NextResponse.json(
          {
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required.',
          },
          { status: 400, headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store' } }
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
        origin: asOrigin,
        serverTarget: target,
      });
      logMcpDiagnostic({
        correlationId,
        httpMethod: 'POST',
        endpoint,
        httpStatus: 200,
        durationMs: Date.now() - startMs,
        serverTarget: target,
        authOutcome: 'authenticated',
        resourceValidation: params.resource ? 'valid' : 'defaulted',
        scopeValidation: 'valid',
        authorizationResult: 'allowed',
      });
      return NextResponse.json(tokens, {
        headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    if (grantType === 'refresh_token') {
      if (!params.refresh_token) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'refresh_token is required.' },
          { status: 400, headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store' } }
        );
      }
      const tokens = await exchangeRefreshToken({
        refreshToken: params.refresh_token,
        clientId,
        clientSecret,
        clientAssertionType,
        clientAssertion,
        resource: params.resource,
        origin: asOrigin,
        serverTarget: target,
      });
      logMcpDiagnostic({
        correlationId,
        httpMethod: 'POST',
        endpoint,
        httpStatus: 200,
        durationMs: Date.now() - startMs,
        serverTarget: target,
        authOutcome: 'authenticated',
        resourceValidation: params.resource ? 'valid' : 'defaulted',
        scopeValidation: 'valid',
        authorizationResult: 'allowed',
      });
      return NextResponse.json(tokens, {
        headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    return NextResponse.json(
      {
        error: 'unsupported_grant_type',
        error_description: 'Supported grants: authorization_code, refresh_token',
      },
      { status: 400, headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const code = err instanceof Error ? err.message : 'invalid_grant';
    const allowedCodes = new Set(['invalid_client', 'invalid_grant', 'invalid_target']);
    const oauthErr = allowedCodes.has(code) ? code : 'invalid_grant';
    const status = oauthErr === 'invalid_client' ? 401 : 400;
    logMcpDiagnostic({
      correlationId,
      httpMethod: 'POST',
      endpoint,
      httpStatus: status,
      durationMs: Date.now() - startMs,
      serverTarget: target,
      authOutcome: 'rejected',
      failureCategory:
        oauthErr === 'invalid_target'
          ? 'INVALID_AUDIENCE'
          : oauthErr === 'invalid_client'
          ? 'INVALID_CLIENT'
          : 'INVALID_GRANT',
    });
    await connectToDatabase()
      .then(() =>
        AuditLog.create({
          category: 'auth',
          action: 'mcp_oauth_token_exchange_failed',
          actorId: 'oauth_client',
          actorRole: 'system',
          targetType: 'OAuthTokenEndpoint',
          targetId: target,
          newValue: { error: oauthErr },
          reason: `OAuth token endpoint rejected request: ${oauthErr}`,
          source: `mcp_${target}_oauth`,
        })
      )
      .catch(() => undefined);
    return NextResponse.json(
      { error: oauthErr },
      {
        status,
        headers: { ...CORS_POST_HEADERS, 'Cache-Control': 'no-store' },
      }
    );
  }
}

export async function handleOAuthRevokePost(req: Request, target: McpServerTarget) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_revoke:${target}:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'temporarily_unavailable', error_description: 'Too many requests.' },
        { status: 429, headers: { ...CORS_POST_HEADERS, 'Retry-After': String(rate.retryAfter) } }
      );
    }

    const body = await parseFormOrJsonBody(req);
    const token = body.token?.trim();
    if (!token) {
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'token parameter is required.' },
        { status: 400, headers: CORS_POST_HEADERS }
      );
    }

    const origin = resolveCanonicalOrigin(req);
    const signingKey =
      target === 'legacy'
        ? getLegacyDirectMcpSigningSecretBytes()
        : getMcpSigningSecretBytes(target);
    let jti: string | undefined;
    let userId: string | undefined;
    let expiresAt: Date | undefined;

    try {
      const issuers = getEquivalentMcpIssuers(origin, target);
      const audiences = getEquivalentMcpResourceUrls(origin, target);
      const { payload } = await jwtVerify(token, signingKey, {
        issuer: issuers.length === 1 ? issuers[0] : issuers,
        audience: audiences.length === 1 ? audiences[0] : audiences,
        algorithms: ['HS256'],
      });
      jti = typeof payload.jti === 'string' ? payload.jti : undefined;
      userId = typeof payload.sub === 'string' ? payload.sub : undefined;
      expiresAt = typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : undefined;
    } catch {
      try {
        const claims = decodeJwt(token);
        if (typeof claims.jti === 'string') jti = claims.jti;
      } catch {
        // Opaque refresh token
      }
    }

    await revokeMcpToken({
      token,
      jti,
      userId,
      expiresAt,
      reason: `oauth_revoke_${target}`,
    });

    return NextResponse.json({ revoked: true }, { status: 200, headers: CORS_POST_HEADERS });
  } catch {
    return NextResponse.json({ error: 'server_error' }, { status: 500, headers: CORS_POST_HEADERS });
  }
}
