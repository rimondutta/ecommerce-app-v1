import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import * as z from 'zod/v4';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import { McpOAuthClient } from '@/models/McpOAuth';
import {
  createAuthorizationCode,
  getMcpResourceUrl,
  resolveCanonicalOrigin,
  sanitizePublicRequestedScopes,
} from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

const AuthorizeQuerySchema = z.object({
  response_type: z.literal('code'),
  client_id: z.string().min(4).max(120),
  redirect_uri: z.string().url(),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal('S256').default('S256'),
  state: z.string().max(256).optional(),
  scope: z.string().max(250).optional(),
  resource: z.string().url().optional(),
});

/**
 * GET /api/mcp/oauth/authorize
 * Validates the OAuth 2.1 PKCE request parameters and redirects to the interactive consent screen.
 * Public OAuth requests NEVER grant `mcp:admin` scope.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const rawParams = Object.fromEntries(url.searchParams.entries());
  const parsed = AuthorizeQuerySchema.safeParse(rawParams);

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'Missing or invalid OAuth 2.1 authorization parameters (PKCE S256 required).' },
      { status: 400 }
    );
  }

  await connectToDatabase();
  const client = (await McpOAuthClient.findOne({ clientId: parsed.data.client_id })
    .select('clientId clientName redirectUris')
    .lean()) as { clientId: string; clientName: string; redirectUris: string[] } | null;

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
 * Approves or denies authorization for the authenticated NextAuth user and returns the redirect URL.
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
    const parsed = AuthorizeQuerySchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'invalid_request', error_description: 'Invalid OAuth parameters.' },
        { status: 400 }
      );
    }

    const redirectTarget = new URL(parsed.data.redirect_uri);
    if (decision === 'deny') {
      redirectTarget.searchParams.set('error', 'access_denied');
      if (parsed.data.state) redirectTarget.searchParams.set('state', parsed.data.state);
      return NextResponse.json({ redirectTo: redirectTarget.toString() });
    }

    const origin = resolveCanonicalOrigin(req);
    const expectedResource = getMcpResourceUrl(origin).href.replace(/\/+$/, '');
    const targetResource = (parsed.data.resource || expectedResource).replace(/\/+$/, '');
    if (targetResource !== expectedResource) {
      return NextResponse.json(
        { error: 'invalid_target', error_description: 'Requested resource does not match ToyHourse MCP endpoint.' },
        { status: 400 }
      );
    }

    const safeScopes = sanitizePublicRequestedScopes(parsed.data.scope).join(' ');
    const code = await createAuthorizationCode({
      clientId: parsed.data.client_id,
      userId: session.user.id,
      redirectUri: parsed.data.redirect_uri,
      resource: targetResource,
      scope: safeScopes,
      codeChallenge: parsed.data.code_challenge,
      codeChallengeMethod: parsed.data.code_challenge_method,
    });

    redirectTarget.searchParams.set('code', code);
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
