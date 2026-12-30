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
import {
  ADMIN_MCP_SCOPES,
  ALL_MCP_SCOPES,
  CUSTOMER_MCP_SCOPES,
  type McpScope,
  type McpServerTarget,
} from '@/lib/mcp/context';
import { cleanEnv } from '@/lib/env';

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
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
  serverTarget?: McpServerTarget;
}

export interface ExtendedOAuthMetadata extends OAuthMetadata {
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_signing_alg_values_supported?: string[];
}

const cimdMemoryCache = new Map<string, { value: ResolvedOAuthClient; expiresAt: number }>();
const jwksMemoryCache = new Map<string, { value: JSONWebKeySet; expiresAt: number }>();

/**
 * Derives an isolated 256-bit HMAC key per MCP server target (HKDF domain separation between Admin, Customer & Legacy).
 */
export function getMcpSigningSecretBytes(serverTarget: McpServerTarget = 'legacy'): Uint8Array {
  if (serverTarget === 'legacy') {
    return getLegacyDirectMcpSigningSecretBytes();
  }

  const targetSpecific =
    serverTarget === 'admin'
      ? cleanEnv(process.env.MCP_ADMIN_JWT_SECRET)
      : cleanEnv(process.env.MCP_CUSTOMER_JWT_SECRET);

  const dedicated = targetSpecific || cleanEnv(process.env.MCP_JWT_SECRET);
  if (dedicated && dedicated.length < 32) {
    throw new Error('MCP JWT secret must be at least 32 characters long.');
  }

  const baseSecret = dedicated || getJwtSecret();
  const info =
    serverTarget === 'admin'
      ? 'toyhourse-mcp-admin-jwt-key-v1'
      : 'toyhourse-mcp-customer-jwt-key-v1';

  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(baseSecret, 'utf8'),
    Buffer.from(`toyhourse-mcp-oauth-salt-${serverTarget}-v1`, 'utf8'),
    Buffer.from(info, 'utf8'),
    32
  );
  return new Uint8Array(derived);
}

/**
 * Checks raw secret for legacy `/api/mcp` compatibility when `MCP_JWT_SECRET` was used directly without per-target HKDF.
 */
export function getLegacyDirectMcpSigningSecretBytes(): Uint8Array {
  const dedicated = cleanEnv(process.env.MCP_JWT_SECRET);
  if (dedicated) {
    if (dedicated.length < 32) {
      throw new Error('MCP_JWT_SECRET must be at least 32 characters long.');
    }
    return new TextEncoder().encode(dedicated);
  }
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(getJwtSecret(), 'utf8'),
    Buffer.from('toyhourse-mcp-oauth-salt-v1', 'utf8'),
    Buffer.from('toyhourse-mcp-jwt-signing-key', 'utf8'),
    32
  );
  return new Uint8Array(derived);
}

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

export function canonicalizeOriginUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = '/';
  return parsed.origin.replace(/\/+$/, '').toLowerCase();
}

export function canonicalizeMcpResourceUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.hash || parsed.search || parsed.username || parsed.password) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return null;
  }
}

export function resolveCanonicalOrigin(req?: Request): string {
  const configured =
    cleanEnv(process.env.MCP_ISSUER_URL) ||
    cleanEnv(process.env.NEXT_PUBLIC_SITE_URL) ||
    cleanEnv(process.env.NEXTAUTH_URL);

  if (req) {
    const url = new URL(req.url);
    const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const headerHost = forwardedHost || req.headers.get('host')?.trim() || url.host;
    const protoHeader = req.headers
      .get('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      ?.toLowerCase();
    const lowerHost = headerHost.toLowerCase();
    const isLocalHost =
      lowerHost.startsWith('localhost') ||
      lowerHost.startsWith('127.0.0.1') ||
      lowerHost.startsWith('[::1]');
    const proto =
      protoHeader === 'http' || protoHeader === 'https'
        ? protoHeader
        : isLocalHost
        ? 'http'
        : 'https';

    if (headerHost && isTrustedRequestHost(headerHost)) {
      try {
        return canonicalizeOriginUrl(`${proto}://${headerHost}`);
      } catch {
        // Fall through to configured fallback
      }
    }
  }

  try {
    return canonicalizeOriginUrl(configured || 'https://toyhourse.shop');
  } catch {
    return 'https://toyhourse.shop';
  }
}

/**
 * Resolves the canonical Authorization Server origin so `issuer` stays consistent across
 * `toyhourse.shop`, `www.toyhourse.shop`, and Vercel deployment proxies when `MCP_ISSUER_URL` is configured.
 */
export function resolveAuthorizationServerOrigin(req?: Request): string {
  const requestOrigin = resolveCanonicalOrigin(req);
  try {
    const reqUrl = new URL(requestOrigin);
    const hostname = reqUrl.hostname.toLowerCase();
    const isLocal =
      hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    const configuredIssuer = cleanEnv(process.env.MCP_ISSUER_URL);
    if (!isLocal && configuredIssuer) {
      return canonicalizeOriginUrl(configuredIssuer);
    }
  } catch {
    // Fallback to requestOrigin
  }
  return requestOrigin;
}

export function getMcpPathForTarget(serverTarget: McpServerTarget = 'legacy'): string {
  if (serverTarget === 'admin') return '/api/mcp/admin';
  if (serverTarget === 'customer') return '/api/mcp/customer';
  return '/api/mcp';
}

export function getMcpResourceUrl(origin: string, serverTarget: McpServerTarget = 'legacy'): URL {
  return new URL(`${canonicalizeOriginUrl(origin)}${getMcpPathForTarget(serverTarget)}`);
}

export function getMcpIssuerUrl(origin: string, serverTarget: McpServerTarget = 'legacy'): string {
  const cleanOrigin = canonicalizeOriginUrl(origin);
  if (serverTarget === 'admin') return `${cleanOrigin}/api/mcp/admin`;
  if (serverTarget === 'customer') return `${cleanOrigin}/api/mcp/customer`;
  return cleanOrigin;
}

export function getEquivalentMcpOrigins(origin: string): string[] {
  const origins = new Set<string>();
  let clean: string;
  try {
    clean = canonicalizeOriginUrl(origin);
  } catch {
    clean = origin.replace(/\/+$/, '').toLowerCase();
  }
  origins.add(clean);

  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (host === 'toyhourse.shop' || host === 'www.toyhourse.shop') {
      origins.add('https://toyhourse.shop');
      origins.add('https://www.toyhourse.shop');
    }
    const configuredIssuer = cleanEnv(process.env.MCP_ISSUER_URL);
    if (
      configuredIssuer &&
      host !== 'localhost' &&
      host !== '127.0.0.1' &&
      host !== '[::1]'
    ) {
      origins.add(canonicalizeOriginUrl(configuredIssuer));
    }
  } catch {
    // Ignore malformed optional origin values
  }

  return Array.from(origins);
}

export function getEquivalentMcpIssuers(
  origin: string,
  serverTarget: McpServerTarget = 'legacy'
): string[] {
  return getEquivalentMcpOrigins(origin).map((o) => getMcpIssuerUrl(o, serverTarget));
}

export function getEquivalentMcpResourceUrls(
  origin: string,
  serverTarget: McpServerTarget = 'legacy'
): string[] {
  const p = getMcpPathForTarget(serverTarget);
  return getEquivalentMcpOrigins(origin).map((o) => `${o}${p}`);
}

export function isAllowedMcpResourceTarget(
  targetResource: string,
  requestOrigin: string,
  serverTarget: McpServerTarget = 'legacy'
): boolean {
  const canonicalTarget = canonicalizeMcpResourceUrl(targetResource);
  if (!canonicalTarget) return false;
  return getEquivalentMcpResourceUrls(requestOrigin, serverTarget).some(
    (allowed) => allowed.toLowerCase() === canonicalTarget
  );
}

export function getMcpAuthorizationServerMetadata(
  origin: string,
  serverTarget: McpServerTarget = 'legacy'
): ExtendedOAuthMetadata {
  const baseOrigin = origin.replace(/\/+$/, '');
  const issuer = getMcpIssuerUrl(baseOrigin, serverTarget);

  const oauthPrefix =
    serverTarget === 'admin'
      ? `${baseOrigin}/api/mcp/admin/oauth`
      : serverTarget === 'customer'
      ? `${baseOrigin}/api/mcp/customer/oauth`
      : `${baseOrigin}/api/mcp/oauth`;

  const scopesSupported =
    serverTarget === 'admin'
      ? [...ADMIN_MCP_SCOPES]
      : serverTarget === 'customer'
      ? [...CUSTOMER_MCP_SCOPES]
      : [...ALL_MCP_SCOPES];

  return {
    issuer,
    authorization_endpoint: `${oauthPrefix}/authorize`,
    token_endpoint: `${oauthPrefix}/token`,
    registration_endpoint: `${oauthPrefix}/register`,
    revocation_endpoint: `${oauthPrefix}/revoke`,
    scopes_supported: scopesSupported,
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
    service_documentation: getMcpResourceUrl(baseOrigin, serverTarget).href,
  };
}

export function getMcpProtectedResourceMetadata(
  origin: string,
  serverTarget: McpServerTarget = 'legacy',
  authorizationServerOrigin?: string
): OAuthProtectedResourceMetadata {
  const baseOrigin = canonicalizeOriginUrl(origin);
  const asOrigin = authorizationServerOrigin
    ? canonicalizeOriginUrl(authorizationServerOrigin)
    : baseOrigin;
  const resourceServerUrl = getMcpResourceUrl(baseOrigin, serverTarget);
  const isLocalhost =
    resourceServerUrl.hostname === 'localhost' || resourceServerUrl.hostname === '127.0.0.1';

  const scopesSupported =
    serverTarget === 'admin'
      ? [...ADMIN_MCP_SCOPES]
      : serverTarget === 'customer'
      ? [...CUSTOMER_MCP_SCOPES]
      : [...ALL_MCP_SCOPES];

  const resourceName =
    serverTarget === 'admin'
      ? 'ToyHourse Store Management Admin MCP'
      : serverTarget === 'customer'
      ? 'ToyHourse Shopping Assistant Customer MCP'
      : 'ToyHourse E-Commerce MCP Server';

  return buildOAuthProtectedResourceMetadata({
    oauthMetadata: getMcpAuthorizationServerMetadata(asOrigin, serverTarget),
    resourceServerUrl,
    scopesSupported,
    resourceName,
    serviceDocumentationUrl: new URL(`${baseOrigin}/contact`),
    dangerouslyAllowInsecureIssuerUrl: isLocalhost,
  });
}

export function getProtectedResourceMetadataUrlForRequest(
  req?: Request,
  serverTarget: McpServerTarget = 'legacy'
): string {
  const origin = resolveCanonicalOrigin(req);
  return getOAuthProtectedResourceMetadataUrl(getMcpResourceUrl(origin, serverTarget));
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
    // OAuth 2.1 Section 2.3.1: Redirect URIs MUST NOT contain fragments, credentials, or wildcard hosts
    if (parsed.hash || parsed.username || parsed.password || parsed.hostname.includes('*')) {
      return false;
    }
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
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

const PKCE_S256_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9._~-]{43,128}$/;

export function isValidPkceChallenge(challenge: string): boolean {
  return PKCE_S256_CHALLENGE_REGEX.test(challenge);
}

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VERIFIER_REGEX.test(verifier);
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map((p) => Number.parseInt(p, 10));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    const lower = normalized.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return true;
    }
    if (lower.startsWith('ff')) return true;
    return false;
  }
  return true;
}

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

export async function resolveOAuthClient(
  clientId: string,
  expectedServerTarget?: McpServerTarget
): Promise<ResolvedOAuthClient | null> {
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
    serverTarget?: McpServerTarget;
    clientName: string;
    redirectUris: string[];
    tokenEndpointAuthMethod: SupportedTokenEndpointAuthMethod;
    clientSecretHash?: string | null;
    jwksUri?: string;
    jwks?: JSONWebKeySet;
  } | null;

  if (!doc) return null;

  // Isolate dynamically registered OAuth clients per server target when specified
  if (
    expectedServerTarget &&
    expectedServerTarget !== 'legacy' &&
    doc.serverTarget &&
    doc.serverTarget !== 'legacy' &&
    doc.serverTarget !== expectedServerTarget
  ) {
    return null;
  }

  return {
    clientId: doc.clientId,
    serverTarget: doc.serverTarget,
    clientName: doc.clientName,
    redirectUris: doc.redirectUris || [],
    tokenEndpointAuthMethod: doc.tokenEndpointAuthMethod || 'none',
    clientSecretHash: doc.clientSecretHash,
    jwksUri: doc.jwksUri,
    jwks: doc.jwks,
    isCimd: false,
  };
}

async function verifyClientAuthentication(params: {
  client: ResolvedOAuthClient;
  clientSecret?: string;
  clientAssertionType?: string;
  clientAssertion?: string;
  origin: string;
  serverTarget: McpServerTarget;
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

    const meta = getMcpAuthorizationServerMetadata(params.origin, params.serverTarget);
    const localJwks = createLocalJWKSet(keySetData);

    try {
      const { payload } = await jwtVerify(params.clientAssertion, localJwks, {
        issuer: client.clientId,
        subject: client.clientId,
        audience: [meta.token_endpoint, meta.issuer, params.origin.replace(/\/+$/, '')],
        algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256', 'EdDSA'],
        clockTolerance: 30,
        maxTokenAge: '10m',
      });

      if (typeof payload.jti === 'string' && payload.jti && hasRedis && redis) {
        const replayKey = `mcp:client_assertion:${params.serverTarget}:${sha256Hex(payload.jti)}`;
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
 * Normalizes requested scopes for the target server.
 * Security rule: Customer & public paths NEVER admit `mcp:admin*` scopes; Admin paths NEVER accept customer self-registration.
 */
export function sanitizeScopesForServerTarget(
  rawScope: string | null | undefined,
  serverTarget: McpServerTarget,
  allowAdminScopes = false
): McpScope[] {
  if (serverTarget === 'admin') {
    if (!allowAdminScopes) {
      return [];
    }
    const adminAllowed = new Set<string>(ADMIN_MCP_SCOPES);
    if (!rawScope || !rawScope.trim()) {
      return [...ADMIN_MCP_SCOPES];
    }
    const parsed = rawScope
      .trim()
      .split(/\s+/)
      .filter((s) => adminAllowed.has(s)) as McpScope[];
    return parsed.length > 0 ? Array.from(new Set(parsed)) : [...ADMIN_MCP_SCOPES];
  }

  if (serverTarget === 'customer') {
    const custAllowed = new Set<string>(['mcp:customer', 'mcp:customer:profile', 'mcp:customer:cart', 'mcp:customer:orders', 'mcp:read', 'mcp:cart', 'mcp:orders']);
    if (!rawScope || !rawScope.trim()) {
      return [...CUSTOMER_MCP_SCOPES];
    }
    const parsed = rawScope
      .trim()
      .split(/\s+/)
      .filter((s) => custAllowed.has(s)) as McpScope[];
    return parsed.length > 0 ? Array.from(new Set(parsed)) : [...CUSTOMER_MCP_SCOPES];
  }

  // Legacy endpoint: strip admin scopes unless allowAdminScopes=true
  const legacyAllowed = new Set<string>(
    allowAdminScopes
      ? ALL_MCP_SCOPES
      : ['mcp:customer', 'mcp:customer:profile', 'mcp:customer:cart', 'mcp:customer:orders', 'mcp:read', 'mcp:cart', 'mcp:orders']
  );
  if (!rawScope || !rawScope.trim()) {
    return ['mcp:read', 'mcp:cart', 'mcp:orders'];
  }
  const parsed = rawScope
    .trim()
    .split(/\s+/)
    .filter((s) => legacyAllowed.has(s)) as McpScope[];
  return parsed.length > 0 ? Array.from(new Set(parsed)) : ['mcp:read'];
}

/**
 * Compatibility export for callers importing `sanitizePublicRequestedScopes`.
 */
export function sanitizePublicRequestedScopes(
  rawScope?: string | null,
  options?: { allowAdminScope?: boolean; serverTarget?: McpServerTarget }
): McpScope[] {
  return sanitizeScopesForServerTarget(
    rawScope,
    options?.serverTarget ?? 'legacy',
    Boolean(options?.allowAdminScope)
  );
}

export interface IssuedAccessToken {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  scope: string;
  jti: string;
  tokenVersion: number;
  expiresAt: Date;
}

export async function issueMcpAccessToken(params: {
  userId: string;
  email: string;
  role: 'customer' | 'admin' | 'manager';
  scopes: McpScope[];
  clientId: string;
  origin: string;
  resource?: string;
  serverTarget?: McpServerTarget;
  authMethod: 'oauth_jwt' | 'admin_session_token' | 'customer_otp_token';
  ttlSeconds?: number;
  tokenVersion?: number;
}): Promise<IssuedAccessToken> {
  const serverTarget: McpServerTarget = params.serverTarget ?? 'legacy';
  const ttl = Math.min(
    params.role === 'customer' ? ACCESS_TOKEN_TTL_SECONDS : ADMIN_TOKEN_TTL_SECONDS,
    Math.max(60, params.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS)
  );

  // Authoritative read of user state + monotonic token version so concurrent revocations
  // and account disables are captured at the exact instant of issuance.
  let tokenVersion = params.tokenVersion;
  await connectToDatabase();
  const liveUser = (await User.findById(params.userId)
    .select('email role isDisabled mcpTokenVersion')
    .lean()) as {
    email?: string;
    role?: string;
    isDisabled?: boolean;
    mcpTokenVersion?: number;
  } | null;

  if (!liveUser || !liveUser.email || liveUser.isDisabled) {
    throw new Error('invalid_grant');
  }
  const dbVersion = Number(liveUser.mcpTokenVersion ?? 0);
  if (tokenVersion === undefined || tokenVersion < dbVersion) {
    tokenVersion = dbVersion;
  }

  const jti = crypto.randomUUID();
  const issuer = getMcpIssuerUrl(params.origin, serverTarget);
  const canonicalRequestedResource = params.resource
    ? canonicalizeMcpResourceUrl(params.resource)
    : null;
  const audience =
    canonicalRequestedResource &&
    isAllowedMcpResourceTarget(canonicalRequestedResource, params.origin, serverTarget)
      ? canonicalRequestedResource
      : getMcpResourceUrl(params.origin, serverTarget).href;
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const expiresAt = new Date((nowSec + ttl) * 1000);
  const scopeStr = params.scopes.join(' ');

  const signingKey =
    serverTarget === 'legacy'
      ? getLegacyDirectMcpSigningSecretBytes()
      : getMcpSigningSecretBytes(serverTarget);

  const jwt = await new SignJWT({
    email: params.email,
    role: params.role,
    scope: scopeStr,
    client_id: params.clientId,
    server_target: serverTarget,
    auth_method: params.authMethod,
    iat_ms: nowMs,
    tv: tokenVersion,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(params.userId)
    .setJti(jti)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttl)
    .sign(signingKey);

  return {
    accessToken: jwt,
    tokenType: 'Bearer',
    expiresIn: ttl,
    scope: scopeStr,
    jti,
    tokenVersion,
    expiresAt,
  };
}

/**
 * Registers an OAuth 2.1 Dynamic Client (RFC 7591), isolated to `serverTarget`.
 * NEVER grants store/admin privileges by itself.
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
  serverTarget?: McpServerTarget;
}) {
  const serverTarget: McpServerTarget = input.serverTarget ?? 'legacy';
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

  const clientId = `th_mcp_${serverTarget}_${crypto.randomBytes(14).toString('hex')}`;
  const needsSecret = authMethod === 'client_secret_post' || authMethod === 'client_secret_basic';
  const rawSecret = needsSecret ? crypto.randomBytes(32).toString('hex') : null;
  // SECURITY: Dynamic Client Registration is unauthenticated and must NEVER pre-grant
  // any store or admin scopes. All user/admin permissions are determined strictly at
  // user authorization time from live MongoDB account roles.
  const scopes: McpScope[] = [];

  await connectToDatabase();
  const doc = await McpOAuthClient.create({
    clientId,
    serverTarget,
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
    scope: '',
  };
}

export async function createAuthorizationCode(params: {
  clientId: string;
  userId: string;
  redirectUri: string;
  resource: string;
  scope?: string;
  codeChallenge: string;
  codeChallengeMethod?: string;
  allowAdminScope?: boolean;
  serverTarget?: McpServerTarget;
}): Promise<string> {
  const serverTarget: McpServerTarget = params.serverTarget ?? 'legacy';
  if (params.codeChallengeMethod && params.codeChallengeMethod !== 'S256') {
    throw new Error('Only S256 PKCE code_challenge_method is supported.');
  }
  if (!params.codeChallenge || !isValidPkceChallenge(params.codeChallenge)) {
    throw new Error('Valid PKCE code_challenge (S256 base64url, 43-128 chars) is required.');
  }

  const client = await resolveOAuthClient(params.clientId, serverTarget);
  if (!client || !client.redirectUris.includes(params.redirectUri)) {
    throw new Error('Unknown client_id or unauthorized redirect_uri.');
  }

  const rawCode = crypto.randomBytes(32).toString('base64url');
  const scopes = sanitizeScopesForServerTarget(
    params.scope,
    serverTarget,
    serverTarget === 'customer' ? false : Boolean(params.allowAdminScope)
  );
  const canonicalResource =
    canonicalizeMcpResourceUrl(params.resource) ||
    params.resource.replace(/\/+$/, '').toLowerCase();

  await connectToDatabase();
  await McpOAuthCode.create({
    codeHash: sha256Hex(rawCode),
    serverTarget,
    clientId: params.clientId,
    userId: params.userId,
    redirectUri: params.redirectUri,
    resource: canonicalResource,
    scopes,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: 'S256',
    consumed: false,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
  });

  return rawCode;
}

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
  serverTarget?: McpServerTarget;
}) {
  if (!params.code || !params.codeVerifier || !isValidPkceVerifier(params.codeVerifier)) {
    throw new Error('invalid_grant');
  }

  const serverTarget: McpServerTarget = params.serverTarget ?? 'legacy';
  const client = await resolveOAuthClient(params.clientId, serverTarget);
  if (!client) {
    throw new Error('invalid_client');
  }

  await verifyClientAuthentication({
    client,
    clientSecret: params.clientSecret,
    clientAssertionType: params.clientAssertionType,
    clientAssertion: params.clientAssertion,
    origin: params.origin,
    serverTarget,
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

  // Strictly prevent cross-server code replay
  if (authCode.serverTarget && authCode.serverTarget !== serverTarget) {
    throw new Error('invalid_target');
  }

  if (authCode.redirectUri !== params.redirectUri) {
    throw new Error('invalid_grant');
  }

  const expectedResource = getMcpResourceUrl(params.origin, serverTarget).href;
  const codeResource =
    canonicalizeMcpResourceUrl(String(authCode.resource || expectedResource)) || expectedResource;
  if (params.resource) {
    const reqResource = canonicalizeMcpResourceUrl(params.resource);
    if (!reqResource) {
      throw new Error('invalid_target');
    }
    if (
      reqResource !== codeResource &&
      !(
        isAllowedMcpResourceTarget(reqResource, params.origin, serverTarget) &&
        isAllowedMcpResourceTarget(codeResource, params.origin, serverTarget)
      )
    ) {
      throw new Error('invalid_target');
    }
  }

  const expectedChallenge = computePkceS256Challenge(params.codeVerifier);
  const actualBuf = Buffer.from(expectedChallenge);
  const storedBuf = Buffer.from(String(authCode.codeChallenge));
  if (actualBuf.length !== storedBuf.length || !crypto.timingSafeEqual(actualBuf, storedBuf)) {
    throw new Error('invalid_grant');
  }

  const user = (await User.findById(authCode.userId)
    .select('email role isDisabled mcpTokenVersion')
    .lean()) as {
    _id: { toString(): string };
    email: string;
    role?: string;
    isDisabled?: boolean;
    mcpTokenVersion?: number;
  } | null;

  if (!user || !user.email || user.isDisabled) {
    throw new Error('invalid_grant');
  }

  const liveRole: 'customer' | 'admin' | 'manager' =
    user.role === 'admin' || user.role === 'manager' ? user.role : 'customer';

  if (serverTarget === 'admin' && liveRole === 'customer') {
    throw new Error('invalid_grant');
  }

  const finalScopes = sanitizeScopesForServerTarget(
    (authCode.scopes as string[]).join(' '),
    serverTarget,
    serverTarget === 'customer' ? false : liveRole === 'admin' || liveRole === 'manager'
  );

  const currentTokenVersion = Number(user.mcpTokenVersion ?? 0);
  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: serverTarget === 'customer' ? 'customer' : liveRole,
    scopes: finalScopes,
    clientId: params.clientId,
    origin: params.origin,
    resource: codeResource,
    serverTarget,
    authMethod: 'oauth_jwt',
    tokenVersion: currentTokenVersion,
  });

  const rawRefresh = crypto.randomBytes(36).toString('base64url');
  await McpOAuthRefreshToken.create({
    tokenHash: sha256Hex(rawRefresh),
    jtiFamily: crypto.randomUUID(),
    serverTarget,
    clientId: params.clientId,
    userId: user._id.toString(),
    resource: codeResource,
    scopes: finalScopes,
    tokenVersion: issued.tokenVersion,
    revoked: false,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });

  await AuditLog.create({
    category: 'auth',
    action: 'mcp_oauth_token_issued',
    actorId: user._id.toString(),
    actorRole: serverTarget === 'customer' ? 'customer' : liveRole,
    targetType: 'McpOAuthClient',
    targetId: params.clientId,
    newValue: {
      serverTarget,
      scopes: finalScopes,
      jti: issued.jti,
      tokenVersion: issued.tokenVersion,
    },
    source: `mcp_${serverTarget}_oauth`,
  }).catch(() => undefined);

  return {
    access_token: issued.accessToken,
    token_type: issued.tokenType,
    expires_in: issued.expiresIn,
    refresh_token: rawRefresh,
    scope: issued.scope,
  };
}

export async function exchangeRefreshToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  clientAssertionType?: string;
  clientAssertion?: string;
  resource?: string;
  origin: string;
  serverTarget?: McpServerTarget;
}) {
  const serverTarget: McpServerTarget = params.serverTarget ?? 'legacy';
  const client = await resolveOAuthClient(params.clientId, serverTarget);
  if (!client) {
    throw new Error('invalid_client');
  }

  await verifyClientAuthentication({
    client,
    clientSecret: params.clientSecret,
    clientAssertionType: params.clientAssertionType,
    clientAssertion: params.clientAssertion,
    origin: params.origin,
    serverTarget,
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
    // Refresh token reuse detection (OAuth 2.1 Section 4.3.1): if an already-revoked
    // refresh token is re-presented, revoke the entire token family immediately.
    const reusedRecord = (await McpOAuthRefreshToken.findOne({ tokenHash })
      .select('jtiFamily userId clientId serverTarget')
      .lean()) as {
      jtiFamily?: string;
      userId?: string;
      clientId?: string;
      serverTarget?: string;
    } | null;

    if (reusedRecord?.jtiFamily) {
      await McpOAuthRefreshToken.updateMany(
        { jtiFamily: reusedRecord.jtiFamily },
        { $set: { revoked: true } }
      );
      await AuditLog.create({
        category: 'auth',
        action: 'mcp_refresh_token_reuse_detected',
        actorId: reusedRecord.userId || 'unknown',
        actorRole: 'customer',
        targetType: 'McpOAuthRefreshTokenFamily',
        targetId: reusedRecord.jtiFamily,
        newValue: {
          clientId: params.clientId,
          expectedClientId: reusedRecord.clientId,
          serverTarget,
        },
        reason: 'Reused rotated/revoked refresh token detected; entire token family revoked',
        source: `mcp_${serverTarget}_oauth`,
      }).catch(() => undefined);
    }
    throw new Error('invalid_grant');
  }

  if (existing.serverTarget && existing.serverTarget !== serverTarget) {
    throw new Error('invalid_target');
  }

  const expectedResource =
    canonicalizeMcpResourceUrl(String(existing.resource || '')) ||
    getMcpResourceUrl(params.origin, serverTarget).href;
  if (params.resource) {
    const reqResource = canonicalizeMcpResourceUrl(params.resource);
    if (!reqResource) {
      throw new Error('invalid_target');
    }
    if (
      reqResource !== expectedResource &&
      !(
        isAllowedMcpResourceTarget(reqResource, params.origin, serverTarget) &&
        isAllowedMcpResourceTarget(expectedResource, params.origin, serverTarget)
      )
    ) {
      throw new Error('invalid_target');
    }
  }

  const user = (await User.findById(existing.userId)
    .select('email role isDisabled mcpTokensInvalidBefore mcpTokenVersion')
    .lean()) as {
    _id: { toString(): string };
    email: string;
    role?: string;
    isDisabled?: boolean;
    mcpTokensInvalidBefore?: Date | null;
    mcpTokenVersion?: number;
  } | null;

  if (!user || !user.email || user.isDisabled) {
    throw new Error('invalid_grant');
  }

  const dbTokenVersion = Number(user.mcpTokenVersion ?? 0);
  const refreshTokenVersion = Number(existing.tokenVersion ?? 0);
  if (refreshTokenVersion !== dbTokenVersion) {
    throw new Error('invalid_grant');
  }

  if (
    user.mcpTokensInvalidBefore &&
    existing.createdAt &&
    new Date(existing.createdAt).getTime() <= new Date(user.mcpTokensInvalidBefore).getTime()
  ) {
    throw new Error('invalid_grant');
  }

  const liveRole: 'customer' | 'admin' | 'manager' =
    user.role === 'admin' || user.role === 'manager' ? user.role : 'customer';

  if (serverTarget === 'admin' && liveRole === 'customer') {
    throw new Error('invalid_grant');
  }

  const finalScopes = sanitizeScopesForServerTarget(
    (existing.scopes as string[]).join(' '),
    serverTarget,
    serverTarget === 'customer' ? false : liveRole === 'admin' || liveRole === 'manager'
  );

  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: serverTarget === 'customer' ? 'customer' : liveRole,
    scopes: finalScopes,
    clientId: params.clientId,
    origin: params.origin,
    resource: expectedResource,
    serverTarget,
    authMethod: 'oauth_jwt',
    tokenVersion: dbTokenVersion,
  });

  const nextRefresh = crypto.randomBytes(36).toString('base64url');
  await McpOAuthRefreshToken.create({
    tokenHash: sha256Hex(nextRefresh),
    jtiFamily: existing.jtiFamily,
    serverTarget,
    clientId: params.clientId,
    userId: user._id.toString(),
    resource: expectedResource,
    scopes: finalScopes,
    tokenVersion: issued.tokenVersion,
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

export async function revokeAllUserMcpTokens(userId: string, actorId?: string) {
  await connectToDatabase();
  const now = new Date();
  const updatedUser = (await User.findOneAndUpdate(
    { _id: userId },
    {
      $inc: { mcpTokenVersion: 1 },
      $set: { mcpTokensInvalidBefore: now },
    },
    { new: true }
  )
    .select('mcpTokenVersion')
    .lean()) as { mcpTokenVersion?: number } | null;

  const nextVersion = Number(updatedUser?.mcpTokenVersion ?? 1);
  await McpOAuthRefreshToken.updateMany({ userId, revoked: false }, { $set: { revoked: true } });

  if (hasRedis && redis) {
    await Promise.all([
      redis
        .setex(`mcp:user_revoked_before:${userId}`, 7 * 24 * 60 * 60, String(now.getTime()))
        .catch(() => undefined),
      redis
        .setex(`mcp:user_token_version:${userId}`, 7 * 24 * 60 * 60, String(nextVersion))
        .catch(() => undefined),
    ]);
  }

  await AuditLog.create({
    category: 'auth',
    action: 'mcp_revoke_all_user_tokens',
    actorId: actorId || userId,
    actorRole: actorId ? 'admin' : 'customer',
    targetType: 'User',
    targetId: userId,
    newValue: {
      mcpTokensInvalidBefore: now.toISOString(),
      mcpTokenVersion: nextVersion,
    },
    source: 'mcp_oauth',
  }).catch(() => undefined);

  return { tokenVersion: nextVersion, revokedBefore: now };
}
