import type { AuthInfo, ServerContext } from '@modelcontextprotocol/server';
import { McpDomainError } from '@/lib/mcp/errors';
import { enforceMcpToolRateLimit, type McpRateTier } from '@/lib/mcp/rate-limit';

export type McpScope =
  | 'mcp:read'
  | 'mcp:cart'
  | 'mcp:orders'
  | 'mcp:admin';

export const CUSTOMER_SCOPES: readonly McpScope[] = [
  'mcp:read',
  'mcp:cart',
  'mcp:orders',
];

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  'mcp:read',
  'mcp:cart',
  'mcp:orders',
  'mcp:admin',
];

export interface McpPrincipal {
  userId: string;
  email: string;
  name?: string;
  role: 'customer' | 'admin' | 'manager';
  scopes: McpScope[];
  clientId: string;
  tokenJti: string;
  authMethod: 'oauth_jwt' | 'admin_session_token';
}

export interface McpRequestStateContext {
  principal: McpPrincipal | null;
  clientIp: string;
}

/**
 * Extracts verified MCP principal strictly from server-validated AuthInfo.
 * Never trusts AI arguments, userId inputs, or client-asserted roles.
 */
export function getPrincipalFromServerContext(ctx?: ServerContext): McpPrincipal | null {
  const authInfo = ctx?.http?.authInfo as AuthInfo | undefined;
  const principal = authInfo?.extra?.principal as McpPrincipal | undefined;
  if (!principal || !principal.userId || !principal.email) {
    return null;
  }
  return principal;
}

export function getClientIpFromServerContext(ctx?: ServerContext): string {
  const req = ctx?.http?.req;
  if (!req) return 'internal';
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

export async function enforceContextRateLimit(
  ctx: ServerContext | undefined,
  tier: McpRateTier
): Promise<void> {
  const principal = getPrincipalFromServerContext(ctx);
  const key = principal ? `user:${principal.userId}` : `ip:${getClientIpFromServerContext(ctx)}`;
  await enforceMcpToolRateLimit(key, tier);
}

/**
 * Requires a verified authenticated principal and optionally checks for an OAuth scope.
 */
export function requireAuthenticatedPrincipal(
  ctx?: ServerContext,
  requiredScope?: McpScope
): McpPrincipal {
  const principal = getPrincipalFromServerContext(ctx);
  if (!principal) {
    throw new McpDomainError(
      'UNAUTHORIZED',
      'Authentication required. Please sign in via OAuth 2.1 to access this resource or tool.',
      401
    );
  }

  if (requiredScope && !principal.scopes.includes(requiredScope)) {
    throw new McpDomainError(
      'FORBIDDEN',
      `Missing required OAuth scope "${requiredScope}".`,
      403,
      { requiredScope }
    );
  }

  return principal;
}

/**
 * Requires an authenticated customer (or admin acting in their own customer context).
 */
export function requireCustomerPrincipal(
  ctx?: ServerContext,
  requiredScope: McpScope = 'mcp:read'
): McpPrincipal {
  return requireAuthenticatedPrincipal(ctx, requiredScope);
}

/**
 * Strictly requires an active administrator or manager with the `mcp:admin` scope.
 * Privilege check comes solely from verified server principal synced with MongoDB.
 */
export function requireAdminPrincipal(ctx?: ServerContext): McpPrincipal {
  const principal = requireAuthenticatedPrincipal(ctx, 'mcp:admin');
  if (principal.role !== 'admin' && principal.role !== 'manager') {
    throw new McpDomainError(
      'FORBIDDEN',
      'Administrator privileges are required for this operation.',
      403
    );
  }
  return principal;
}
