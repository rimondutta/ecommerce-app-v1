import { jwtVerify } from 'jose';
import mongoose from 'mongoose';
import {
  OAuthError,
  OAuthErrorCode,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { McpRevokedToken } from '@/models/McpOAuth';
import { redis, hasRedis } from '@/lib/redis';
import {
  getEquivalentMcpOrigins,
  getEquivalentMcpResourceUrls,
  getMcpResourceUrl,
  getMcpSigningSecretBytes,
  getProtectedResourceMetadataUrlForRequest,
  resolveCanonicalOrigin,
} from '@/lib/mcp/oauth';
import type { McpPrincipal, McpScope } from '@/lib/mcp/context';

const ALLOWED_SCOPE_SET = new Set<string>(['mcp:read', 'mcp:cart', 'mcp:orders', 'mcp:admin']);

/**
 * Checks Redis & MongoDB to confirm neither the token's `jti` nor the user's tokens were revoked.
 */
async function isTokenRevoked(
  jti: string,
  userId: string,
  issuedAtSec: number
): Promise<{ revoked: boolean; userRole?: string; userEmail?: string; userName?: string }> {
  // Fast check in Redis if available
  if (hasRedis && redis) {
    try {
      const [jtiFlag, userRevokedBeforeRaw] = await Promise.all([
        redis.get<string>(`mcp:revoked:${jti}`),
        redis.get<string>(`mcp:user_revoked_before:${userId}`),
      ]);
      if (jtiFlag) {
        return { revoked: true };
      }
      if (userRevokedBeforeRaw) {
        const cutoffMs = Number(userRevokedBeforeRaw);
        if (Number.isFinite(cutoffMs) && issuedAtSec * 1000 < cutoffMs) {
          return { revoked: true };
        }
      }
    } catch {
      // Fall through to MongoDB authoritative check
    }
  }

  await connectToDatabase();
  const [revokedDoc, userDoc] = await Promise.all([
    McpRevokedToken.findOne({ jti }).select('_id').lean(),
    User.findById(userId)
      .select('email name role mcpTokensInvalidBefore')
      .lean() as Promise<{
      email?: string;
      name?: string;
      role?: string;
      mcpTokensInvalidBefore?: Date | null;
    } | null>,
  ]);

  if (revokedDoc) {
    return { revoked: true };
  }

  if (!userDoc || !userDoc.email) {
    return { revoked: true };
  }

  if (userDoc.mcpTokensInvalidBefore) {
    const cutoffMs = new Date(userDoc.mcpTokensInvalidBefore).getTime();
    if (issuedAtSec * 1000 < cutoffMs) {
      return { revoked: true };
    }
  }

  return {
    revoked: false,
    userRole: userDoc.role || 'customer',
    userEmail: userDoc.email,
    userName: userDoc.name,
  };
}

/**
 * Builds an RFC 8707 / RFC 9728 compliant OAuthTokenVerifier using JOSE + MongoDB RBAC lookup.
 */
export function createMcpTokenVerifier(origin: string): OAuthTokenVerifier {
  const allowedIssuers = getEquivalentMcpOrigins(origin);
  const allowedAudiences = getEquivalentMcpResourceUrls(origin);

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, getMcpSigningSecretBytes(), {
          issuer: allowedIssuers.length === 1 ? allowedIssuers[0] : allowedIssuers,
          audience: allowedAudiences.length === 1 ? allowedAudiences[0] : allowedAudiences,
          algorithms: ['HS256'],
          clockTolerance: 5,
        });

        const sub = typeof payload.sub === 'string' ? payload.sub : '';
        const jti = typeof payload.jti === 'string' ? payload.jti : '';
        const iat = typeof payload.iat === 'number' ? payload.iat : 0;
        const exp = typeof payload.exp === 'number' ? payload.exp : undefined;
        const clientId = typeof payload.client_id === 'string' ? payload.client_id : 'unknown';
        const authMethod =
          payload.auth_method === 'admin_session_token' ? 'admin_session_token' : 'oauth_jwt';

        if (!sub || !mongoose.Types.ObjectId.isValid(sub) || !jti || !exp || !iat) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token missing required security claims');
        }

        const rawScopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : [];
        let scopes = rawScopes.filter((s) => ALLOWED_SCOPE_SET.has(s)) as McpScope[];

        // Check revocation & live DB user role (prevents stale/escalated privileges)
        const dbCheck = await isTokenRevoked(jti, sub, iat);
        if (dbCheck.revoked || !dbCheck.userEmail) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token has been revoked or user is invalid');
        }

        const liveRole =
          dbCheck.userRole === 'admin' || dbCheck.userRole === 'manager'
            ? dbCheck.userRole
            : 'customer';

        // Strip admin scope unless verified against live MongoDB role (`admin` or `manager`)
        if (liveRole === 'customer') {
          scopes = scopes.filter((s) => s !== 'mcp:admin');
        }

        const principal: McpPrincipal = {
          userId: sub,
          email: dbCheck.userEmail,
          name: dbCheck.userName,
          role: liveRole,
          scopes,
          clientId,
          tokenJti: jti,
          authMethod,
        };

        return {
          token,
          clientId,
          scopes,
          expiresAt: exp,
          resource: getMcpResourceUrl(origin),
          extra: {
            principal,
          },
        };
      } catch (err) {
        if (OAuthError.isInstance(err)) {
          throw err;
        }
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token');
      }
    },
  };
}

/**
 * Verifies an HTTP `Authorization: Bearer ...` header against our MCP OAuth Resource Server rules.
 */
export async function authenticateMcpHttpRequest(req: Request): Promise<AuthInfo | undefined> {
  const authHeader = req.headers.get('authorization');
  if (!authHeader) {
    return undefined;
  }

  const origin = resolveCanonicalOrigin(req);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(req);
  const expectedResource = getMcpResourceUrl(origin);
  const verifier = createMcpTokenVerifier(origin);

  return await verifyBearerToken(authHeader, {
    verifier,
    expectedResource,
    resourceMetadataUrl,
  });
}
