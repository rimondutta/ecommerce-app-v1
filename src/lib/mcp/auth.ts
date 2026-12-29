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
  getEquivalentMcpIssuers,
  getEquivalentMcpResourceUrls,
  getLegacyDirectMcpSigningSecretBytes,
  getMcpResourceUrl,
  getMcpSigningSecretBytes,
  getProtectedResourceMetadataUrlForRequest,
  resolveCanonicalOrigin,
  sanitizeScopesForServerTarget,
} from '@/lib/mcp/oauth';
import type { McpPrincipal, McpScope, McpServerTarget } from '@/lib/mcp/context';

async function isTokenRevoked(
  jti: string,
  userId: string,
  issuedAtSec: number
): Promise<{ revoked: boolean; userRole?: string; userEmail?: string; userName?: string }> {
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

  if (revokedDoc || !userDoc || !userDoc.email) {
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
 * Builds an RFC 8707 / RFC 9728 OAuthTokenVerifier strictly isolated per serverTarget (`admin` | `customer` | `legacy`).
 */
export function createMcpTokenVerifier(
  origin: string,
  serverTarget: McpServerTarget = 'legacy'
): OAuthTokenVerifier {
  const allowedIssuers = getEquivalentMcpIssuers(origin, serverTarget);
  const allowedAudiences = getEquivalentMcpResourceUrls(origin, serverTarget);
  const signingKey =
    serverTarget === 'legacy'
      ? getLegacyDirectMcpSigningSecretBytes()
      : getMcpSigningSecretBytes(serverTarget);

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, signingKey, {
          issuer: allowedIssuers.length === 1 ? allowedIssuers[0] : allowedIssuers,
          audience: allowedAudiences.length === 1 ? allowedAudiences[0] : allowedAudiences,
          algorithms: ['HS256'],
          clockTolerance: 5,
        });

        // Strict target binding prevents token confusion across Admin MCP and Customer MCP
        if (
          payload.server_target &&
          payload.server_target !== serverTarget &&
          !(serverTarget === 'legacy' && payload.server_target === 'legacy')
        ) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token audience does not match this MCP server');
        }

        const sub = typeof payload.sub === 'string' ? payload.sub : '';
        const jti = typeof payload.jti === 'string' ? payload.jti : '';
        const iat = typeof payload.iat === 'number' ? payload.iat : 0;
        const exp = typeof payload.exp === 'number' ? payload.exp : undefined;
        const clientId = typeof payload.client_id === 'string' ? payload.client_id : 'unknown';
        const authMethod =
          payload.auth_method === 'admin_session_token'
            ? 'admin_session_token'
            : payload.auth_method === 'customer_otp_token'
            ? 'customer_otp_token'
            : 'oauth_jwt';

        if (!sub || !mongoose.Types.ObjectId.isValid(sub) || !jti || !exp || !iat) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token missing required security claims');
        }

        const dbCheck = await isTokenRevoked(jti, sub, iat);
        if (dbCheck.revoked || !dbCheck.userEmail) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token has been revoked or user is invalid');
        }

        const liveRole =
          dbCheck.userRole === 'admin' || dbCheck.userRole === 'manager'
            ? dbCheck.userRole
            : 'customer';

        // Admin MCP server strictly rejects non-admin accounts
        if (serverTarget === 'admin' && liveRole === 'customer') {
          throw new OAuthError(
            OAuthErrorCode.InsufficientScope,
            'Administrator account privileges are required for Admin MCP.'
          );
        }

        const rawScopeStr = typeof payload.scope === 'string' ? payload.scope : '';
        const scopes: McpScope[] = sanitizeScopesForServerTarget(
          rawScopeStr,
          serverTarget,
          serverTarget === 'customer' ? false : liveRole === 'admin' || liveRole === 'manager'
        );

        const principal: McpPrincipal = {
          userId: sub,
          email: dbCheck.userEmail,
          name: dbCheck.userName,
          role: serverTarget === 'customer' ? 'customer' : liveRole,
          scopes,
          clientId,
          tokenJti: jti,
          serverTarget,
          authMethod,
        };

        return {
          token,
          clientId,
          scopes,
          expiresAt: exp,
          resource: getMcpResourceUrl(origin, serverTarget),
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
 * Verifies an HTTP `Authorization: Bearer ...` header against the specific MCP server target.
 */
export async function authenticateMcpHttpRequest(
  req: Request,
  serverTarget: McpServerTarget = 'legacy'
): Promise<AuthInfo | undefined> {
  const authHeader = req.headers.get('authorization');
  if (!authHeader) {
    return undefined;
  }

  const origin = resolveCanonicalOrigin(req);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(req, serverTarget);
  const expectedResource = getMcpResourceUrl(origin, serverTarget);
  const verifier = createMcpTokenVerifier(origin, serverTarget);

  return await verifyBearerToken(authHeader, {
    verifier,
    expectedResource,
    resourceMetadataUrl,
  });
}
