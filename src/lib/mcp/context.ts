import type { AuthInfo, ServerContext } from '@modelcontextprotocol/server';
import { McpDomainError } from '@/lib/mcp/errors';
import { enforceMcpToolRateLimit, type McpRateTier } from '@/lib/mcp/rate-limit';

export type McpServerTarget = 'admin' | 'customer' | 'legacy';

export type AdminMcpScope =
  | 'mcp:admin'
  | 'mcp:admin:products'
  | 'mcp:admin:orders'
  | 'mcp:admin:inventory'
  | 'mcp:admin:customers'
  | 'mcp:admin:analytics'
  | 'mcp:admin:marketing'
  | 'mcp:admin:settings'
  | 'mcp:admin:staff';

export type CustomerMcpScope =
  | 'mcp:customer'
  | 'mcp:customer:profile'
  | 'mcp:customer:cart'
  | 'mcp:customer:orders'
  | 'mcp:read'
  | 'mcp:cart'
  | 'mcp:orders';

export type McpScope = AdminMcpScope | CustomerMcpScope;

export const ADMIN_MCP_SCOPES: readonly AdminMcpScope[] = [
  'mcp:admin',
  'mcp:admin:products',
  'mcp:admin:orders',
  'mcp:admin:inventory',
  'mcp:admin:customers',
  'mcp:admin:analytics',
  'mcp:admin:marketing',
  'mcp:admin:settings',
  'mcp:admin:staff',
];

export const CUSTOMER_MCP_SCOPES: readonly CustomerMcpScope[] = [
  'mcp:customer',
  'mcp:customer:profile',
  'mcp:customer:cart',
  'mcp:customer:orders',
];

export const CUSTOMER_SCOPES: readonly McpScope[] = [
  'mcp:customer',
  'mcp:customer:profile',
  'mcp:customer:cart',
  'mcp:customer:orders',
  'mcp:read',
  'mcp:cart',
  'mcp:orders',
];

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  ...CUSTOMER_SCOPES,
  ...ADMIN_MCP_SCOPES,
];

export interface McpPrincipal {
  userId: string;
  email: string;
  name?: string;
  role: 'customer' | 'admin' | 'manager';
  scopes: McpScope[];
  clientId: string;
  tokenJti: string;
  serverTarget: McpServerTarget;
  authMethod: 'oauth_jwt' | 'admin_session_token' | 'customer_otp_token';
}

const CUSTOMER_SCOPE_EQUIVALENTS: Record<string, string[]> = {
  'mcp:read': ['mcp:read', 'mcp:customer', 'mcp:customer:profile'],
  'mcp:customer': ['mcp:customer', 'mcp:read'],
  'mcp:customer:profile': ['mcp:customer:profile', 'mcp:customer', 'mcp:read'],
  'mcp:cart': ['mcp:cart', 'mcp:customer:cart', 'mcp:customer'],
  'mcp:customer:cart': ['mcp:customer:cart', 'mcp:cart', 'mcp:customer'],
  'mcp:orders': ['mcp:orders', 'mcp:customer:orders', 'mcp:customer'],
  'mcp:customer:orders': ['mcp:customer:orders', 'mcp:orders', 'mcp:customer'],
};

const ADMIN_SCOPE_EQUIVALENTS: Record<string, string[]> = {
  'mcp:admin': ['mcp:admin'],
  'mcp:admin:products': ['mcp:admin:products', 'mcp:admin'],
  'mcp:admin:orders': ['mcp:admin:orders', 'mcp:admin'],
  'mcp:admin:inventory': ['mcp:admin:inventory', 'mcp:admin'],
  'mcp:admin:customers': ['mcp:admin:customers', 'mcp:admin'],
  'mcp:admin:analytics': ['mcp:admin:analytics', 'mcp:admin'],
  'mcp:admin:marketing': ['mcp:admin:marketing', 'mcp:admin'],
  'mcp:admin:settings': ['mcp:admin:settings', 'mcp:admin'],
  'mcp:admin:staff': ['mcp:admin:staff', 'mcp:admin'],
};

export function principalHasScope(principal: McpPrincipal, requiredScope: McpScope): boolean {
  if (requiredScope.startsWith('mcp:admin')) {
    const accepted = ADMIN_SCOPE_EQUIVALENTS[requiredScope] || [requiredScope];
    return accepted.some((s) => principal.scopes.includes(s as McpScope));
  }
  const accepted = CUSTOMER_SCOPE_EQUIVALENTS[requiredScope] || [requiredScope];
  return accepted.some((s) => principal.scopes.includes(s as McpScope));
}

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
  const serverPrefix = principal?.serverTarget || 'mcp';
  const key = principal
    ? `${serverPrefix}:user:${principal.userId}`
    : `${serverPrefix}:ip:${getClientIpFromServerContext(ctx)}`;
  await enforceMcpToolRateLimit(key, tier);
}

/**
 * Requires a verified authenticated principal and checks required scope (with alias support).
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

  if (requiredScope && !principalHasScope(principal, requiredScope)) {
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
 * Requires an authenticated customer (rejects admin-only serverTarget tokens cross-posted to Customer MCP).
 */
export function requireCustomerPrincipal(
  ctx?: ServerContext,
  requiredScope: McpScope = 'mcp:customer'
): McpPrincipal {
  const principal = requireAuthenticatedPrincipal(ctx, requiredScope);
  if (principal.serverTarget === 'admin') {
    throw new McpDomainError(
      'FORBIDDEN',
      'Admin MCP tokens cannot be used on the Customer MCP server.',
      403
    );
  }
  return principal;
}

/**
 * Strictly requires an active administrator or manager authenticated on the Admin MCP audience.
 */
export function requireAdminPrincipal(
  ctx?: ServerContext,
  requiredScope: AdminMcpScope = 'mcp:admin'
): McpPrincipal {
  const principal = requireAuthenticatedPrincipal(ctx, requiredScope);
  if (principal.serverTarget === 'customer') {
    throw new McpDomainError(
      'FORBIDDEN',
      'Customer MCP tokens cannot access Administrator tools.',
      403
    );
  }
  if (principal.role !== 'admin' && principal.role !== 'manager') {
    throw new McpDomainError(
      'FORBIDDEN',
      'Administrator privileges are required for this operation.',
      403
    );
  }
  return principal;
}
