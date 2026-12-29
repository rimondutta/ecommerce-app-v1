import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import {
  SignJWT,
  createLocalJWKSet,
  decodeJwt,
  jwtVerify,
  type JSONWebKeySet,
} from 'jose';
import {
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthMetadata,
  type OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/server';
import connectToDatabase from '@/lib/db';
import { getJwtSecret } from '@/lib/jwt-secret';
import { redis, hasRedis } from '@/lib/redis';
import {
  McpOAuthClient,
  McpOAuthCode,
  McpOAuthRefreshToken,
  McpRevokedToken,
} from '@/models/McpOAuth';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { ALL_MCP_SCOPES, CUSTOMER_SCOPES, type McpScope } from '@/lib/mcp/context';
import { cleanEnv } from '@/lib/env';

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
const ADMIN_TOKEN_TTL_SECONDS = 15 * 60;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 5000;

export type SupportedTokenEndpointAuthMethod =
  | 'none'
  | 'client_secret_post'
  | 'client_secret_basic'
  | 'private_key_jwt';

export interface ResolvedOAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: SupportedTokenEndpointAuthMethod;
  clientSecretHash?: string | null;
  jwksUri?: string;
  jwks?: JSONWebKeySet;
  isCimd: boolean;
}

export interface ExtendedOAuthMetadata extends OAuthMetadata {
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_signing_alg_values_supported?: string[];
}

// Lightweight per-isolate CIMD/JWKS cache respecting HTTP max-age
const cimdMemoryCache = new Map<string, { value: ResolvedOAuthClient; expiresAt: number }>();
const jwksMemoryCache = new Map<string, { value: JSONWebKeySet; expiresAt: number }>();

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
 * Determines whether an incoming host header belongs to a trusted deployment domain.
 * Prevents Host-header poisoning while ensuring www vs apex vs preview hosts match RFC 9728/8414.
 */
function isTrustedRequestHost(rawHost: string): boolean {
  const hostname = rawHost.split(':')[0].toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === 'toyhourse.shop' ||
    hostname === 'www.toyhourse.shop' ||
    hostname.endsWith('.vercel.app')
  ) {
    return true;
  }

  const extraHosts = cleanEnv(process.env.MCP_ALLOWED_HOSTS);
  if (extraHosts) {
    const allowedSet = new Set(
      extraHosts
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean)
    );
    if (allowedSet.has(hostname) || allowedSet.has(rawHost.toLowerCase())) {
      return true;
    }
  }

  const configuredUrls = [
    cleanEnv(process.env.MCP_ISSUER_URL),
    cleanEnv(process.env.NEXT_PUBLIC_SITE_URL),
    cleanEnv(process.env.NEXTAUTH_URL),
  ].filter(Boolean) as string[];

  for (const rawUrl of configuredUrls) {
    try {
      const u = new URL(rawUrl);
      if (u.hostname.toLowerCase() === hostname) return true;
    } catch {
      // Ignore malformed env entries
    }
  }

  return false;
}

/**
 * Resolves canonical origin URL matching the exact trusted host the HTTP request arrived on.
 * Crucial on Vercel when `toyhourse.shop` 308-redirects to `www.toyhourse.shop` or when
 * `NEXTAUTH_URL` points to a `.vercel.app` domain.
 */
export function resolveCanonicalOrigin(req?: Request): string {
  const configured =
    cleanEnv(process.env.MCP_ISSUER_URL) ||
    cleanEnv(process.env.NEXT_PUBLIC_SITE_URL) ||
    cleanEnv(process.env.NEXTAUTH_URL);

  if (req) {
    const url = new URL(req.url);
    const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const headerHost = forwardedHost || req.headers.get('host')?.trim() || url.host;
    const protoHeader = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const proto =
      protoHeader ||
      (headerHost.startsWith('localhost') || headerHost.startsWith('127.0.0.1') ? 'http' : 'https');

    if (headerHost && isTrustedRequestHost(headerHost)) {
      return `${proto}://${headerHost}`.replace(/\/+$/, '');
    }
  }

  return (configured || 'https://toyhourse.shop').replace(/\/+$/, '');
}

export function getMcpResourceUrl(origin: string): URL {
  return new URL(`${origin.replace(/\/+$/, '')}/api/mcp`);
}

export function getMcpIssuerUrl(origin: string): string {
  return origin.replace(/\/+$/, '');
}

/**
 * Returns equivalent issuer origins for apex/www ToyHourse production hosts
 * because Vercel redirects `toyhourse.shop` <-> `www.toyhourse.shop`.
 */
export function getEquivalentMcpOrigins(origin: string): string[] {
  const clean = origin.replace(/\/+$/, '');
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (host === 'toyhourse.shop' || host === 'www.toyhourse.shop') {
      return ['https://toyhourse.shop', 'https://www.toyhourse.shop'];
    }
    return [clean];
  } catch {
    return [clean];
  }
}

export function getEquivalentMcpResourceUrls(origin: string): string[] {
  return getEquivalentMcpOrigins(origin).map((o) => `${o}/api/mcp`);
}

export function isAllowedMcpResourceTarget(targetResource: string, requestOrigin: string): boolean {
  const cleanTarget = targetResource.replace(/\/+$/, '').toLowerCase();
  return getEquivalentMcpResourceUrls(requestOrigin).some(
    (allowed) => allowed.toLowerCase() === cleanTarget
  );
}

export function getMcpAuthorizationServerMetadata(origin: string): ExtendedOAuthMetadata {
  const base = getMcpIssuerUrl(origin);
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/mcp/oauth/authorize`,
    token_endpoint: `${base}/api/mcp/oauth/token`,
    registration_endpoint: `${base}/api/mcp/oauth/register`,
    revocation_endpoint: `${base}/api/mcp/oauth/revoke`,
    scopes_supported: [...ALL_MCP_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: [
      'none',
      'client_secret_post',
      'client_secret_basic',
      'private_key_jwt',
    ],
    token_endpoint_auth_signing_alg_values_supported: ['RS256', 'ES256', 'PS256'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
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
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Checks whether an IP address is loopback, private, link-local, carrier-grade NAT, or multicast (SSRF protection).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map((p) => Number.parseInt(p, 10));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    const lower = normalized.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // Link-local
    }
    if (lower.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

/**
 * Validates and fetches a remote HTTPS JSON resource safely (with DNS SSRF verification and byte caps).
 */
export async function fetchSsrfSafeJson(
  rawUrl: string,
  options?: { allowTestHttpLocalhost?: boolean }
): Promise<{ json: unknown; maxAgeSeconds: number }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('invalid_client');
  }

  const isLocalTest =
    options?.allowTestHttpLocalhost &&
    process.env.NODE_ENV === 'test' &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

  if (!isLocalTest && parsed.protocol !== 'https:') {
    throw new Error('invalid_client');
  }
  if (parsed.username || parsed.password) {
    throw new Error('invalid_client');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!isLocalTest) {
    if (
      hostname === 'localhost' ||
      hostname === 'localhost.localdomain' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      throw new Error('invalid_client');
    }

    if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
      throw new Error('invalid_client');
    }

    try {
      const addresses = await dns.lookup(hostname, { all: true });
      if (!addresses.length || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
        throw new Error('invalid_client');
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'invalid_client') throw err;
      throw new Error('invalid_client');
    }
  }

  const res = await fetch(parsed.href, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error('invalid_client');
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > CIMD_MAX_BYTES) {
    throw new Error('invalid_client');
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > CIMD_MAX_BYTES) {
    throw new Error('invalid_client');
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('invalid_client');
  }

  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
  const maxAgeSeconds = maxAgeMatch
    ? Math.min(3600, Math.max(30, Number.parseInt(maxAgeMatch[1], 10)))
    : 300;

  return { json, maxAgeSeconds };
}

export function isCimdClientId(clientId: string): boolean {
  if (!clientId.startsWith('https://')) {
    if (
      process.env.NODE_ENV === 'test' &&
      (clientId.startsWith('http://127.0.0.1') || clientId.startsWith('http://localhost'))
    ) {
      return true;
    }
    return false;
  }
  try {
    const u = new URL(clientId);
    return Boolean(u.hostname && u.pathname && u.pathname !== '/');
  } catch {
    return false;
  }
}

/**
 * Fetches and validates an OAuth Client ID Metadata Document (draft-ietf-oauth-client-id-metadata-document / MCP SEP-991).
 */
export async function fetchCimdClientMetadata(clientIdUrl: string): Promise<ResolvedOAuthClient> {
  const cached = cimdMemoryCache.get(clientIdUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const { json, maxAgeSeconds } = await fetchSsrfSafeJson(clientIdUrl, {
    allowTestHttpLocalhost: true,
  });

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('invalid_client');
  }

  const doc = json as Record<string, unknown>;
  if (doc.client_id !== clientIdUrl) {
    throw new Error('invalid_client');
  }

  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
    throw new Error('invalid_client');
  }
  const redirectUris = doc.redirect_uris.filter(
    (u): u is string => typeof u === 'string' && isValidRedirectUri(u)
  );
  if (redirectUris.length === 0) {
    throw new Error('invalid_client');
  }

  const rawAuthMethod =
    typeof doc.token_endpoint_auth_method === 'string' ? doc.token_endpoint_auth_method : 'none';

  // Symmetric shared-secret methods are strictly forbidden for URL-based CIMD clients
  if (rawAuthMethod === 'client_secret_basic' || rawAuthMethod === 'client_secret_post') {
    throw new Error('invalid_client');
  }

  const tokenEndpointAuthMethod: SupportedTokenEndpointAuthMethod =
    rawAuthMethod === 'private_key_jwt' ? 'private_key_jwt' : 'none';

  const jwksUri = typeof doc.jwks_uri === 'string' ? doc.jwks_uri : undefined;
  const jwks =
    doc.jwks && typeof doc.jwks === 'object' && Array.isArray((doc.jwks as JSONWebKeySet).keys)
      ? (doc.jwks as JSONWebKeySet)
      : undefined;

  if (tokenEndpointAuthMethod === 'private_key_jwt' && !jwksUri && !jwks) {
    throw new Error('invalid_client');
  }

  const resolved: ResolvedOAuthClient = {
    clientId: clientIdUrl,
    clientName:
      typeof doc.client_name === 'string' && doc.client_name.trim()
        ? doc.client_name.trim().slice(0, 100)
        : new URL(clientIdUrl).hostname,
    redirectUris,
    tokenEndpointAuthMethod,
    jwksUri,
    jwks,
    isCimd: true,
  };

  cimdMemoryCache.set(clientIdUrl, {
    value: resolved,
    expiresAt: Date.now() + maxAgeSeconds * 1000,
  });

  return resolved;
}

/**
 * Resolves an OAuth client from either MongoDB (RFC 7591 DCR) or HTTPS Client ID Metadata Document (CIMD).
 */
export async function resolveOAuthClient(clientId: string): Promise<ResolvedOAuthClient | null> {
  if (isCimdClientId(clientId)) {
    try {
      return await fetchCimdClientMetadata(clientId);
    } catch {
      return null;
    }
  }

  await connectToDatabase();
  const doc = (await McpOAuthClient.findOne({ clientId })
    .select('+clientSecretHash')
    .lean()) as {
    clientId: string;
    clientName: string;
    redirectUris: string[];
    tokenEndpointAuthMethod: SupportedTokenEndpointAuthMethod;
    clientSecretHash?: string | null;
    jwksUri?: string;
    jwks?: JSONWebKeySet;
  } | null;

  if (!doc) return null;

  return {
    clientId: doc.clientId,
    clientName: doc.clientName,
    redirectUris: doc.redirectUris || [],
    tokenEndpointAuthMethod: doc.tokenEndpointAuthMethod || 'none',
    clientSecretHash: doc.clientSecretHash,
    jwksUri: doc.jwksUri,
    jwks: doc.jwks,
    isCimd: false,
  };
}

/**
 * Verifies OAuth client credentials at `/api/mcp/oauth/token` across all supported auth methods:
 * `none`, `client_secret_post`, `client_secret_basic`, and `private_key_jwt` (RFC 7523).
 */
async function verifyClientAuthentication(params: {
  client: ResolvedOAuthClient;
  clientSecret?: string;
  clientAssertionType?: string;
  clientAssertion?: string;
  origin: string;
}): Promise<void> {
  const { client } = params;

  if (client.tokenEndpointAuthMethod === 'none') {
    return;
  }

  if (
    client.tokenEndpointAuthMethod === 'client_secret_post' ||
    client.tokenEndpointAuthMethod === 'client_secret_basic'
  ) {
    if (!params.clientSecret || !client.clientSecretHash) {
      throw new Error('invalid_client');
    }
    const providedBuf = Buffer.from(sha256Hex(params.clientSecret), 'utf8');
    const storedBuf = Buffer.from(client.clientSecretHash, 'utf8');
    if (providedBuf.length !== storedBuf.length || !crypto.timingSafeEqual(providedBuf, storedBuf)) {
      throw new Error('invalid_client');
    }
    return;
  }

  if (client.tokenEndpointAuthMethod === 'private_key_jwt') {
    if (
      params.clientAssertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' ||
      !params.clientAssertion
    ) {
      // Allow public fallback ONLY if this is NOT strict or wait: RFC 7523 requires client_assertion
      throw new Error('invalid_client');
    }

    let keySetData = client.jwks;
    if (!keySetData && client.jwksUri) {
      const cachedJwks = jwksMemoryCache.get(client.jwksUri);
      if (cachedJwks && cachedJwks.expiresAt > Date.now()) {
        keySetData = cachedJwks.value;
      } else {
        const fetched = await fetchSsrfSafeJson(client.jwksUri, {
          allowTestHttpLocalhost: true,
        });
        const jwksObj = fetched.json as JSONWebKeySet;
        if (!jwksObj || !Array.isArray(jwksObj.keys) || jwksObj.keys.length === 0) {
          throw new Error('invalid_client');
        }
        keySetData = jwksObj;
        jwksMemoryCache.set(client.jwksUri, {
          value: jwksObj,
          expiresAt: Date.now() + fetched.maxAgeSeconds * 1000,
        });
      }
    }

    if (!keySetData) {
      throw new Error('invalid_client');
    }

    const tokenEndpointUrl = `${getMcpIssuerUrl(params.origin)}/api/mcp/oauth/token`;
    const issuerUrl = getMcpIssuerUrl(params.origin);
    const localJwks = createLocalJWKSet(keySetData);

    try {
      const { payload } = await jwtVerify(params.clientAssertion, localJwks, {
        issuer: client.clientId,
        subject: client.clientId,
        audience: [tokenEndpointUrl, issuerUrl],
        algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256', 'EdDSA'],
        clockTolerance: 30,
        maxTokenAge: '10m',
      });

      // Best-effort jti replay check
      if (typeof payload.jti === 'string' && payload.jti && hasRedis && redis) {
        const replayKey = `mcp:client_assertion:${sha256Hex(payload.jti)}`;
        const alreadySeen = await redis.set(replayKey, '1', { ex: 600, nx: true }).catch(() => 'OK');
        if (!alreadySeen) {
          throw new Error('invalid_client');
        }
      }
    } catch {
      throw new Error('invalid_client');
    }
  }
}

/**
 * Normalizes requested OAuth scopes for public callers.
 * Security rule: non-admin users ALWAYS have `mcp:admin` stripped; even for admins, `mcp:admin`
 * is ONLY included when `allowAdminScope === true` from explicit consent + live DB check.
 */
export function sanitizePublicRequestedScopes(
  rawScope?: string | null,
  options?: { allowAdminScope?: boolean }
): McpScope[] {
  const allowedList = options?.allowAdminScope ? ALL_MCP_SCOPES : CUSTOMER_SCOPES;
  const allowed = new Set<string>(allowedList);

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
  jwks_uri?: string;
  jwks?: JSONWebKeySet;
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

  let authMethod: SupportedTokenEndpointAuthMethod = 'none';
  if (input.token_endpoint_auth_method === 'client_secret_post') {
    authMethod = 'client_secret_post';
  } else if (input.token_endpoint_auth_method === 'client_secret_basic') {
    authMethod = 'client_secret_basic';
  } else if (input.token_endpoint_auth_method === 'private_key_jwt') {
    authMethod = 'private_key_jwt';
  }

  const clientId = `th_mcp_${crypto.randomBytes(16).toString('hex')}`;
  const needsSecret = authMethod === 'client_secret_post' || authMethod === 'client_secret_basic';
  const rawSecret = needsSecret ? crypto.randomBytes(32).toString('hex') : null;
  const scopes = sanitizePublicRequestedScopes(input.scope, { allowAdminScope: false });

  await connectToDatabase();
  const doc = await McpOAuthClient.create({
    clientId,
    clientSecretHash: rawSecret ? sha256Hex(rawSecret) : null,
    clientName: (input.client_name || 'MCP Client').trim().slice(0, 100),
    redirectUris: input.redirect_uris,
    tokenEndpointAuthMethod: authMethod,
    jwksUri: input.jwks_uri || undefined,
    jwks: input.jwks || undefined,
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    scopes,
    clientUri: input.client_uri || undefined,
    createdByUserId: input.createdByUserId || null,
  });

  return {
    client_id: doc.clientId,
    ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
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
 * `allowAdminScope` MUST only be true after server-side DB verification of `admin`/`manager` role.
 */
export async function createAuthorizationCode(params: {
  clientId: string;
  userId: string;
  redirectUri: string;
  resource: string;
  scope?: string;
  codeChallenge: string;
  codeChallengeMethod?: string;
  allowAdminScope?: boolean;
}): Promise<string> {
  if (params.codeChallengeMethod && params.codeChallengeMethod !== 'S256') {
    throw new Error('Only S256 PKCE code_challenge_method is supported.');
  }
  if (!params.codeChallenge || params.codeChallenge.length < 43) {
    throw new Error('Valid PKCE code_challenge (S256) is required.');
  }

  const client = await resolveOAuthClient(params.clientId);
  if (!client || !client.redirectUris.includes(params.redirectUri)) {
    throw new Error('Unknown client_id or unauthorized redirect_uri.');
  }

  const rawCode = crypto.randomBytes(32).toString('base64url');
  const scopes = sanitizePublicRequestedScopes(params.scope, {
    allowAdminScope: Boolean(params.allowAdminScope),
  });

  await connectToDatabase();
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
  clientAssertionType?: string;
  clientAssertion?: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string;
  origin: string;
}) {
  const client = await resolveOAuthClient(params.clientId);
  if (!client) {
    throw new Error('invalid_client');
  }

  await verifyClientAuthentication({
    client,
    clientSecret: params.clientSecret,
    clientAssertionType: params.clientAssertionType,
    clientAssertion: params.clientAssertion,
    origin: params.origin,
  });

  await connectToDatabase();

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
  if (params.resource) {
    const reqResource = params.resource.replace(/\/+$/, '');
    if (
      reqResource !== codeResource &&
      !(isAllowedMcpResourceTarget(reqResource, params.origin) && isAllowedMcpResourceTarget(codeResource, params.origin))
    ) {
      throw new Error('invalid_target');
    }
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

  if (!user || !user.email) {
    throw new Error('invalid_grant');
  }

  // Authoritative server-side RBAC: only live DB admin/manager can hold `mcp:admin`
  const liveRole: 'customer' | 'admin' | 'manager' =
    user.role === 'admin' || user.role === 'manager' ? user.role : 'customer';

  const grantedScopes = (authCode.scopes as McpScope[]).filter(
    (s) => s !== 'mcp:admin' || liveRole === 'admin' || liveRole === 'manager'
  );
  const finalScopes: McpScope[] = grantedScopes.length > 0 ? grantedScopes : ['mcp:read'];

  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: liveRole,
    scopes: finalScopes,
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
    scopes: finalScopes,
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
  clientAssertionType?: string;
  clientAssertion?: string;
  resource?: string;
  origin: string;
}) {
  const client = await resolveOAuthClient(params.clientId);
  if (!client) {
    throw new Error('invalid_client');
  }

  await verifyClientAuthentication({
    client,
    clientSecret: params.clientSecret,
    clientAssertionType: params.clientAssertionType,
    clientAssertion: params.clientAssertion,
    origin: params.origin,
  });

  await connectToDatabase();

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
  if (params.resource) {
    const reqResource = params.resource.replace(/\/+$/, '');
    if (
      reqResource !== expectedResource &&
      !(isAllowedMcpResourceTarget(reqResource, params.origin) && isAllowedMcpResourceTarget(expectedResource, params.origin))
    ) {
      throw new Error('invalid_target');
    }
  }

  const user = (await User.findById(existing.userId)
    .select('email role mcpTokensInvalidBefore')
    .lean()) as {
    _id: { toString(): string };
    email: string;
    role?: string;
    mcpTokensInvalidBefore?: Date | null;
  } | null;

  if (!user || !user.email) {
    throw new Error('invalid_grant');
  }

  if (
    user.mcpTokensInvalidBefore &&
    existing.createdAt &&
    new Date(existing.createdAt).getTime() < new Date(user.mcpTokensInvalidBefore).getTime()
  ) {
    throw new Error('invalid_grant');
  }

  const liveRole: 'customer' | 'admin' | 'manager' =
    user.role === 'admin' || user.role === 'manager' ? user.role : 'customer';

  const grantedScopes = (existing.scopes as McpScope[]).filter(
    (s) => s !== 'mcp:admin' || liveRole === 'admin' || liveRole === 'manager'
  );
  const finalScopes: McpScope[] = grantedScopes.length > 0 ? grantedScopes : ['mcp:read'];

  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: liveRole,
    scopes: finalScopes,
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
    scopes: finalScopes,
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
 * Extracts unverified `sub`/`iss` client ID from a JWT assertion strictly as a lookup identifier
 * before full cryptographic verification in `verifyClientAuthentication()`.
 */
export function extractClientIdFromAssertion(clientAssertion?: string): string | null {
  if (!clientAssertion || typeof clientAssertion !== 'string') return null;
  try {
    const claims = decodeJwt(clientAssertion);
    if (typeof claims.sub === 'string' && claims.sub) return claims.sub;
    if (typeof claims.iss === 'string' && claims.iss) return claims.iss;
    return null;
  } catch {
    return null;
  }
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
    if (params.token.split('.').length === 3) {
      try {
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
    await redis
      .setex(`mcp:user_revoked_before:${userId}`, 7 * 24 * 60 * 60, String(now.getTime()))
      .catch(() => undefined);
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
