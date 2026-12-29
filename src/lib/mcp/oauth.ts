import crypto from 'crypto';
import { SignJWT } from 'jose';
import {
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthMetadata,
  type OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/server';
import connectToDatabase from '@/lib/db';
import { getJwtSecret } from '@/lib/jwt-secret';
import { redis, hasRedis } from '@/lib/redis';
import { McpOAuthClient, McpOAuthCode, McpOAuthRefreshToken, McpRevokedToken } from '@/models/McpOAuth';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { ALL_MCP_SCOPES, CUSTOMER_SCOPES, type McpScope } from '@/lib/mcp/context';
import { cleanEnv } from '@/lib/env';

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes (short-lived per security requirement)
const ADMIN_TOKEN_TTL_SECONDS = 15 * 60;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Derives a dedicated 256-bit HMAC key specifically for MCP tokens using HKDF-SHA256
 * when `MCP_JWT_SECRET` is not configured separately. Keeps NextAuth/mobile JWT secrets isolated.
 */
export function getMcpSigningSecretBytes(): Uint8Array {
  const dedicated = cleanEnv(process.env.MCP_JWT_SECRET);
  if (dedicated) {
    if (dedicated.length < 32) {
      throw new Error('MCP_JWT_SECRET must be at least 32 characters long.');
    }
    return new TextEncoder().encode(dedicated);
  }

  const baseSecret = getJwtSecret();
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(baseSecret, 'utf8'),
    Buffer.from('toyhourse-mcp-oauth-salt-v1', 'utf8'),
    Buffer.from('toyhourse-mcp-jwt-signing-key', 'utf8'),
    32
  );
  return new Uint8Array(derived);
}

/**
 * Resolves canonical origin URL (`https://toyhourse.shop` in prod, or request origin in dev/staging).
 */
export function resolveCanonicalOrigin(req?: Request): string {
  const configured =
    cleanEnv(process.env.MCP_ISSUER_URL) ||
    cleanEnv(process.env.NEXT_PUBLIC_SITE_URL) ||
    cleanEnv(process.env.NEXTAUTH_URL);

  if (req) {
    const url = new URL(req.url);
    const host = req.headers.get('x-forwarded-host') || req.headers.get('host') || url.host;
    const proto =
      req.headers.get('x-forwarded-proto') ||
      (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');

    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) {
      return `${proto}://${host}`;
    }
    if (configured) {
      return configured.replace(/\/+$/, '');
    }
    return `${proto}://${host}`;
  }

  return (configured || 'https://toyhourse.shop').replace(/\/+$/, '');
}

export function getMcpResourceUrl(origin: string): URL {
  return new URL(`${origin.replace(/\/+$/, '')}/api/mcp`);
}

export function getMcpIssuerUrl(origin: string): string {
  return origin.replace(/\/+$/, '');
}

export function getMcpAuthorizationServerMetadata(origin: string): OAuthMetadata {
  const base = getMcpIssuerUrl(origin);
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/mcp/oauth/authorize`,
    token_endpoint: `${base}/api/mcp/oauth/token`,
    registration_endpoint: `${base}/api/mcp/oauth/register`,
    revocation_endpoint: `${base}/api/mcp/oauth/revoke`,
    scopes_supported: [...CUSTOMER_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    service_documentation: `${base}/api/mcp`,
  };
}

export function getMcpProtectedResourceMetadata(origin: string): OAuthProtectedResourceMetadata {
  const base = getMcpIssuerUrl(origin);
  const resourceServerUrl = getMcpResourceUrl(base);
  const isLocalhost =
    resourceServerUrl.hostname === 'localhost' || resourceServerUrl.hostname === '127.0.0.1';

  return buildOAuthProtectedResourceMetadata({
    oauthMetadata: getMcpAuthorizationServerMetadata(base),
    resourceServerUrl,
    scopesSupported: [...ALL_MCP_SCOPES],
    resourceName: 'ToyHourse E-Commerce MCP Server',
    serviceDocumentationUrl: new URL(`${base}/contact`),
    dangerouslyAllowInsecureIssuerUrl: isLocalhost,
  });
}

export function getProtectedResourceMetadataUrlForRequest(req?: Request): string {
  const origin = resolveCanonicalOrigin(req);
  return getOAuthProtectedResourceMetadataUrl(getMcpResourceUrl(origin));
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function computePkceS256Challenge(codeVerifier: string): string {
  return crypto.createHash('sha256').update(codeVerifier).digest('base64url');
}

export function isValidRedirectUri(uriStr: string): boolean {
  try {
    const parsed = new URL(uriStr);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Normalizes requested OAuth scopes for public OAuth endpoints.
 * CRITICAL SECURITY RULE: Public OAuth endpoints MUST NEVER issue `mcp:admin`.
 */
export function sanitizePublicRequestedScopes(rawScope?: string | null): McpScope[] {
  const allowed = new Set<string>(CUSTOMER_SCOPES);
  if (!rawScope || !rawScope.trim()) {
    return [...CUSTOMER_SCOPES];
  }
  const requested = rawScope
    .trim()
    .split(/\s+/)
    .filter((s) => allowed.has(s)) as McpScope[];

  return requested.length > 0 ? Array.from(new Set(requested)) : ['mcp:read'];
}

export interface IssuedAccessToken {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  scope: string;
  jti: string;
  expiresAt: Date;
}

export async function issueMcpAccessToken(params: {
  userId: string;
  email: string;
  role: 'customer' | 'admin' | 'manager';
  scopes: McpScope[];
  clientId: string;
  origin: string;
  authMethod: 'oauth_jwt' | 'admin_session_token';
  ttlSeconds?: number;
}): Promise<IssuedAccessToken> {
  const ttl = Math.min(
    params.role === 'customer' ? ACCESS_TOKEN_TTL_SECONDS : ADMIN_TOKEN_TTL_SECONDS,
    Math.max(60, params.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS)
  );
  const jti = crypto.randomUUID();
  const issuer = getMcpIssuerUrl(params.origin);
  const audience = getMcpResourceUrl(params.origin).href;
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = new Date((nowSec + ttl) * 1000);
  const scopeStr = params.scopes.join(' ');

  const jwt = await new SignJWT({
    email: params.email,
    role: params.role,
    scope: scopeStr,
    client_id: params.clientId,
    auth_method: params.authMethod,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(params.userId)
    .setJti(jti)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttl)
    .sign(getMcpSigningSecretBytes());

  return {
    accessToken: jwt,
    tokenType: 'Bearer',
    expiresIn: ttl,
    scope: scopeStr,
    jti,
    expiresAt,
  };
}

/**
 * Registers an OAuth 2.1 Dynamic Client (RFC 7591).
 */
export async function registerOAuthClient(input: {
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
  scope?: string;
  client_uri?: string;
  createdByUserId?: string;
}) {
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
    throw new Error('redirect_uris is required');
  }
  for (const uri of input.redirect_uris) {
    if (!isValidRedirectUri(uri)) {
      throw new Error(`Invalid redirect_uri: ${uri}. Must be https:// or localhost http://`);
    }
  }

  const authMethod =
    input.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none';
  const clientId = `th_mcp_${crypto.randomBytes(16).toString('hex')}`;
  const rawSecret = authMethod === 'client_secret_post' ? crypto.randomBytes(32).toString('hex') : null;
  const scopes = sanitizePublicRequestedScopes(input.scope);

  await connectToDatabase();
  const doc = await McpOAuthClient.create({
    clientId,
    clientSecretHash: rawSecret ? sha256Hex(rawSecret) : null,
    clientName: (input.client_name || 'MCP Client').trim().slice(0, 100),
    redirectUris: input.redirect_uris,
    tokenEndpointAuthMethod: authMethod,
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    scopes,
    clientUri: input.client_uri,
    createdByUserId: input.createdByUserId || null,
  });

  return {
    client_id: doc.clientId,
    ...(rawSecret ? { client_secret: rawSecret } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: doc.clientName,
    redirect_uris: doc.redirectUris,
    grant_types: doc.grantTypes,
    response_types: doc.responseTypes,
    token_endpoint_auth_method: doc.tokenEndpointAuthMethod,
    scope: doc.scopes.join(' '),
  };
}

/**
 * Issues a single-use PKCE authorization code after authenticated user consent.
 * Public OAuth flow ALWAYS strips `mcp:admin`.
 */
export async function createAuthorizationCode(params: {
  clientId: string;
  userId: string;
  redirectUri: string;
  resource: string;
  scope?: string;
  codeChallenge: string;
  codeChallengeMethod?: string;
}): Promise<string> {
  if (params.codeChallengeMethod && params.codeChallengeMethod !== 'S256') {
    throw new Error('Only S256 PKCE code_challenge_method is supported.');
  }
  if (!params.codeChallenge || params.codeChallenge.length < 43) {
    throw new Error('Valid PKCE code_challenge (S256) is required.');
  }

  await connectToDatabase();
  const client = (await McpOAuthClient.findOne({ clientId: params.clientId }).lean()) as {
    redirectUris?: string[];
  } | null;

  if (!client || !client.redirectUris?.includes(params.redirectUri)) {
    throw new Error('Unknown client_id or unauthorized redirect_uri.');
  }

  const rawCode = crypto.randomBytes(32).toString('base64url');
  const scopes = sanitizePublicRequestedScopes(params.scope);

  await McpOAuthCode.create({
    codeHash: sha256Hex(rawCode),
    clientId: params.clientId,
    userId: params.userId,
    redirectUri: params.redirectUri,
    resource: params.resource,
    scopes,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: 'S256',
    consumed: false,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
  });

  return rawCode;
}

/**
 * Exchanges a single-use authorization code + PKCE code_verifier for short-lived access + refresh tokens.
 */
export async function exchangeAuthorizationCode(params: {
  code: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string;
  origin: string;
}) {
  await connectToDatabase();

  const client = (await McpOAuthClient.findOne({ clientId: params.clientId })
    .select('+clientSecretHash')
    .lean()) as {
    clientId: string;
    tokenEndpointAuthMethod: string;
    clientSecretHash?: string | null;
    redirectUris: string[];
  } | null;

  if (!client) {
    throw new Error('invalid_client');
  }

  if (client.tokenEndpointAuthMethod === 'client_secret_post') {
    if (!params.clientSecret || sha256Hex(params.clientSecret) !== client.clientSecretHash) {
      throw new Error('invalid_client');
    }
  }

  const codeHash = sha256Hex(params.code);
  const authCode = await McpOAuthCode.findOneAndUpdate(
    {
      codeHash,
      clientId: params.clientId,
      consumed: false,
      expiresAt: { $gt: new Date() },
    },
    { $set: { consumed: true } },
    { new: false }
  );

  if (!authCode) {
    throw new Error('invalid_grant');
  }

  if (authCode.redirectUri !== params.redirectUri) {
    throw new Error('invalid_grant');
  }

  // Enforce RFC 8707 audience / resource match when specified
  const expectedResource = getMcpResourceUrl(params.origin).href.replace(/\/+$/, '');
  const codeResource = String(authCode.resource || expectedResource).replace(/\/+$/, '');
  if (params.resource && params.resource.replace(/\/+$/, '') !== codeResource) {
    throw new Error('invalid_target');
  }

  // Verify PKCE S256
  const expectedChallenge = computePkceS256Challenge(params.codeVerifier);
  const actualBuf = Buffer.from(expectedChallenge);
  const storedBuf = Buffer.from(String(authCode.codeChallenge));
  if (actualBuf.length !== storedBuf.length || !crypto.timingSafeEqual(actualBuf, storedBuf)) {
    throw new Error('invalid_grant');
  }

  const user = (await User.findById(authCode.userId)
    .select('email role')
    .lean()) as { _id: { toString(): string }; email: string; role?: string } | null;

  if (!user) {
    throw new Error('invalid_grant');
  }

  // Never grant mcp:admin from public OAuth code exchange
  const safeScopes = (authCode.scopes as string[]).filter((s) => s !== 'mcp:admin') as McpScope[];
  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: 'customer',
    scopes: safeScopes.length > 0 ? safeScopes : ['mcp:read'],
    clientId: params.clientId,
    origin: params.origin,
    authMethod: 'oauth_jwt',
  });

  const rawRefresh = crypto.randomBytes(36).toString('base64url');
  await McpOAuthRefreshToken.create({
    tokenHash: sha256Hex(rawRefresh),
    jtiFamily: crypto.randomUUID(),
    clientId: params.clientId,
    userId: user._id.toString(),
    resource: codeResource,
    scopes: safeScopes.length > 0 ? safeScopes : ['mcp:read'],
    revoked: false,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });

  return {
    access_token: issued.accessToken,
    token_type: issued.tokenType,
    expires_in: issued.expiresIn,
    refresh_token: rawRefresh,
    scope: issued.scope,
  };
}

/**
 * Rotates an OAuth 2.1 refresh token cleanly (old token is invalidated immediately).
 */
export async function exchangeRefreshToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  resource?: string;
  origin: string;
}) {
  await connectToDatabase();

  const client = (await McpOAuthClient.findOne({ clientId: params.clientId })
    .select('+clientSecretHash')
    .lean()) as {
    clientId: string;
    tokenEndpointAuthMethod: string;
    clientSecretHash?: string | null;
  } | null;

  if (!client) {
    throw new Error('invalid_client');
  }

  if (client.tokenEndpointAuthMethod === 'client_secret_post') {
    if (!params.clientSecret || sha256Hex(params.clientSecret) !== client.clientSecretHash) {
      throw new Error('invalid_client');
    }
  }

  const tokenHash = sha256Hex(params.refreshToken);
  const existing = await McpOAuthRefreshToken.findOneAndUpdate(
    {
      tokenHash,
      clientId: params.clientId,
      revoked: false,
      expiresAt: { $gt: new Date() },
    },
    { $set: { revoked: true } },
    { new: false }
  );

  if (!existing) {
    throw new Error('invalid_grant');
  }

  const expectedResource = String(existing.resource || '').replace(/\/+$/, '');
  if (params.resource && params.resource.replace(/\/+$/, '') !== expectedResource) {
    throw new Error('invalid_target');
  }

  const user = (await User.findById(existing.userId)
    .select('email mcpTokensInvalidBefore')
    .lean()) as {
    _id: { toString(): string };
    email: string;
    mcpTokensInvalidBefore?: Date | null;
  } | null;

  if (!user) {
    throw new Error('invalid_grant');
  }

  if (
    user.mcpTokensInvalidBefore &&
    existing.createdAt &&
    new Date(existing.createdAt).getTime() < new Date(user.mcpTokensInvalidBefore).getTime()
  ) {
    throw new Error('invalid_grant');
  }

  const safeScopes = (existing.scopes as string[]).filter((s) => s !== 'mcp:admin') as McpScope[];
  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: 'customer',
    scopes: safeScopes.length > 0 ? safeScopes : ['mcp:read'],
    clientId: params.clientId,
    origin: params.origin,
    authMethod: 'oauth_jwt',
  });

  const nextRefresh = crypto.randomBytes(36).toString('base64url');
  await McpOAuthRefreshToken.create({
    tokenHash: sha256Hex(nextRefresh),
    jtiFamily: existing.jtiFamily,
    clientId: params.clientId,
    userId: user._id.toString(),
    resource: expectedResource,
    scopes: safeScopes.length > 0 ? safeScopes : ['mcp:read'],
    revoked: false,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });

  return {
    access_token: issued.accessToken,
    token_type: issued.tokenType,
    expires_in: issued.expiresIn,
    refresh_token: nextRefresh,
    scope: issued.scope,
  };
}

/**
 * Marks a specific JWT `jti` or refresh token as revoked (stored in both Redis and MongoDB).
 */
export async function revokeMcpToken(params: {
  token?: string;
  jti?: string;
  userId?: string;
  expiresAt?: Date;
  reason?: string;
}) {
  await connectToDatabase();

  if (params.token && !params.jti) {
    // Try decoding JWT jti if the supplied token is a signed access token
    if (params.token.split('.').length === 3) {
      try {
        const { decodeJwt } = await import('jose');
        const claims = decodeJwt(params.token);
        if (typeof claims.jti === 'string' && claims.jti) {
          params.jti = claims.jti;
          if (typeof claims.sub === 'string' && !params.userId) {
            params.userId = claims.sub;
          }
          if (typeof claims.exp === 'number' && !params.expiresAt) {
            params.expiresAt = new Date(claims.exp * 1000);
          }
        }
      } catch {
        // Treat as opaque refresh token
      }
    }

    // Also revoke if it matches a stored refresh token
    await McpOAuthRefreshToken.updateMany(
      { tokenHash: sha256Hex(params.token) },
      { $set: { revoked: true } }
    );
  }

  if (params.jti) {
    const exp = params.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000);
    await McpRevokedToken.updateOne(
      { jti: params.jti },
      {
        $set: {
          jti: params.jti,
          userId: params.userId || null,
          reason: params.reason || 'revoked',
          expiresAt: exp,
        },
      },
      { upsert: true }
    );

    if (hasRedis && redis) {
      const ttl = Math.max(60, Math.ceil((exp.getTime() - Date.now()) / 1000));
      await redis.setex(`mcp:revoked:${params.jti}`, ttl, '1').catch(() => undefined);
    }
  }
}

/**
 * Account-level revocation: invalidates ALL previously issued MCP access and refresh tokens for a user.
 */
export async function revokeAllUserMcpTokens(userId: string, actorId?: string) {
  await connectToDatabase();
  const now = new Date();
  await User.updateOne({ _id: userId }, { $set: { mcpTokensInvalidBefore: now } });
  await McpOAuthRefreshToken.updateMany({ userId, revoked: false }, { $set: { revoked: true } });

  if (hasRedis && redis) {
    await redis.setex(`mcp:user_revoked_before:${userId}`, 7 * 24 * 60 * 60, String(now.getTime())).catch(() => undefined);
  }

  await AuditLog.create({
    category: 'auth',
    action: 'mcp_revoke_all_user_tokens',
    actorId: actorId || userId,
    actorRole: actorId ? 'admin' : 'customer',
    targetType: 'User',
    targetId: userId,
    newValue: { mcpTokensInvalidBefore: now.toISOString() },
    source: 'mcp_oauth',
  }).catch(() => undefined);
}
