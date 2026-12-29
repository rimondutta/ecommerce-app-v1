import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import * as z from 'zod/v4';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { ALL_MCP_SCOPES } from '@/lib/mcp/context';
import {
  createAuthorizationCode,
  getMcpIssuerUrl,
  getMcpResourceUrl,
  isAllowedMcpResourceTarget,
  resolveCanonicalOrigin,
  resolveOAuthClient,
  sanitizePublicRequestedScopes,
} from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const AuthorizeQuerySchema = z.object({
  response_type: z.literal('code'),
  client_id: z.string().trim().min(4).max(512),
  redirect_uri: z.string().url(),
  code_challenge: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{43,128}$/, 'Valid PKCE S256 code_challenge is required.'),
  code_challenge_method: z.literal('S256').default('S256'),
  state: z.string().max(2048).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().url().optional(),
});

/**
 * GET /api/mcp/oauth/authorize
 * Validates OAuth 2.1 PKCE parameters for DCR or CIMD clients and redirects to consent UI.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const rawParams = Object.fromEntries(url.searchParams.entries());
  const parsed = AuthorizeQuerySchema.safeParse(rawParams);

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'invalid_request',
        error_description:
          'Missing or invalid OAuth 2.1 authorization parameters (PKCE S256 required).',
      },
      { status: 400 }
    );
  }

  const client = await resolveOAuthClient(parsed.data.client_id);
  if (!client || !client.redirectUris.includes(parsed.data.redirect_uri)) {
    return NextResponse.json(
      { error: 'invalid_client', error_description: 'Unregistered client_id or mismatched redirect_uri.' },
      { status: 400 }
    );
  }

  const origin = resolveCanonicalOrigin(req);
  const consentUrl = new URL('/mcp/authorize', origin);
  for (const [k, v] of url.searchParams.entries()) {
    consentUrl.searchParams.set(k, v);
  }
  consentUrl.searchParams.set('client_name', client.clientName);

  return NextResponse.redirect(consentUrl);
}

/**
 * POST /api/mcp/oauth/authorize
 * Approves or denies authorization for the authenticated NextAuth user and returns redirect URL with RFC 9207 `iss`.
 * Admin scope (`mcp:admin`) is ONLY granted if live DB user has `admin`/`manager` role AND `approveAdmin === true`.
 */
export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = await checkMcpRateLimit(`oauth_authz:${ip}`, 'oauth');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'too_many_requests', error_description: 'Too many authorization attempts.' },
        { status: 429 }
      );
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !session.user.email) {
      return NextResponse.json(
        { error: 'unauthorized', error_description: 'You must sign in first to authorize an MCP client.' },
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

    const client = await resolveOAuthClient(parsed.data.client_id);
    if (!client || !client.redirectUris.includes(parsed.data.redirect_uri)) {
      return NextResponse.json(
        { error: 'invalid_client', error_description: 'Unregistered client_id or mismatched redirect_uri.' },
        { status: 400 }
      );
    }

    const origin = resolveCanonicalOrigin(req);
    const issuer = getMcpIssuerUrl(origin);
    const redirectTarget = new URL(parsed.data.redirect_uri);

    if (decision === 'deny') {
      redirectTarget.searchParams.set('error', 'access_denied');
      redirectTarget.searchParams.set('iss', issuer);
      if (parsed.data.state) redirectTarget.searchParams.set('state', parsed.data.state);
      return NextResponse.json({ redirectTo: redirectTarget.toString() });
    }

    const expectedResource = getMcpResourceUrl(origin).href.replace(/\/+$/, '');
    const targetResource = (parsed.data.resource || expectedResource).replace(/\/+$/, '');
    if (!isAllowedMcpResourceTarget(targetResource, origin)) {
      return NextResponse.json(
        {
          error: 'invalid_target',
          error_description: 'Requested resource does not match ToyHourse MCP endpoint.',
        },
        { status: 400 }
      );
    }

    // Authoritative server-side DB lookup for live role & account status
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
      return NextResponse.json(
        { error: 'access_denied', error_description: 'This account has been disabled.' },
        { status: 403 }
      );
    }

    const isPrivilegedUser = liveUser.role === 'admin' || liveUser.role === 'manager';
    const requestedScopeTokens = (parsed.data.scope || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const requestedAdminScope =
      approveAdmin ||
      requestedScopeTokens.some((s) => s === 'mcp:admin' || s.startsWith('mcp:admin:'));

    // SECURITY: Explicitly reject customer accounts attempting to obtain admin scopes,
    // even via modified OAuth POST payloads.
    if (requestedAdminScope && !isPrivilegedUser) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_admin_privilege_escalation_attempt',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: {
          approveAdmin,
          requestedScope: parsed.data.scope || '',
          ip,
        },
        reason: 'Customer attempted to request mcp:admin during OAuth authorization',
        source: 'mcp_oauth',
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'invalid_scope',
          error_description:
            'Only existing verified ToyHourse administrators can receive mcp:admin access.',
        },
        { status: 403 }
      );
    }

    const allowedScopeSet = new Set<string>(ALL_MCP_SCOPES);
    const unknownScopes = requestedScopeTokens.filter((s) => !allowedScopeSet.has(s));
    if (unknownScopes.length > 0) {
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_oauth_unknown_scope_rejected',
        actorId: session.user.id,
        actorRole: liveUser.role || 'customer',
        targetType: 'OAuthAuthorization',
        targetId: parsed.data.client_id,
        newValue: { unknownScopes, ip },
        reason: 'Unknown OAuth scopes requested',
        source: 'mcp_oauth',
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: 'invalid_scope',
          error_description: `Unsupported scope(s): ${unknownScopes.join(', ')}`,
        },
        { status: 400 }
      );
    }

    const allowAdminScope = Boolean(isPrivilegedUser && requestedAdminScope);
    const requestedScopeInput = allowAdminScope
      ? `${parsed.data.scope || 'mcp:read mcp:cart mcp:orders'} mcp:admin`
      : parsed.data.scope;
    const safeScopes = sanitizePublicRequestedScopes(requestedScopeInput, {
      allowAdminScope,
    }).join(' ');

    const code = await createAuthorizationCode({
      clientId: parsed.data.client_id,
      userId: session.user.id,
      redirectUri: parsed.data.redirect_uri,
      resource: targetResource,
      scope: safeScopes,
      codeChallenge: parsed.data.code_challenge,
      codeChallengeMethod: parsed.data.code_challenge_method,
      allowAdminScope,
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
