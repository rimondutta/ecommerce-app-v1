import { errors as joseErrors, jwtVerify } from 'jose';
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
  canonicalizeOriginUrl,
  getEquivalentMcpIssuers,
  getEquivalentMcpResourceUrls,
  getLegacyDirectMcpSigningSecretBytes,
  getMcpResourceUrl,
  getMcpSigningSecretBytes,
  getProtectedResourceMetadataUrlForRequest,
  resolveAuthorizationServerOrigin,
  resolveCanonicalOrigin,
  sanitizeScopesForServerTarget,
} from '@/lib/mcp/oauth';
import type { McpAuthFailureCategory } from '@/lib/mcp/diagnostics';
import type { McpPrincipal, McpScope, McpServerTarget } from '@/lib/mcp/context';

const AUTH_FAILURE_CATEGORY_SYMBOL = Symbol.for('toyhourse.mcp.authFailureCategory');

function tagAuthFailure(err: OAuthError, category: McpAuthFailureCategory): OAuthError {
  Object.defineProperty(err, AUTH_FAILURE_CATEGORY_SYMBOL, {
    value: category,
    enumerable: false,
    configurable: true,
  });
  return err;
}

export function getAuthFailureCategory(err: unknown): McpAuthFailureCategory {
  if (err && typeof err === 'object' && AUTH_FAILURE_CATEGORY_SYMBOL in err) {
    return (err as Record<symbol, McpAuthFailureCategory>)[AUTH_FAILURE_CATEGORY_SYMBOL];
  }
  if (OAuthError.isInstance(err)) {
    if (err.code === OAuthErrorCode.InsufficientScope) return 'INSUFFICIENT_ROLE';
    if (err.message.toLowerCase().includes('expired')) return 'TOKEN_EXPIRED';
    if (err.message.toLowerCase().includes('resource')) return 'INVALID_AUDIENCE';
    if (err.message.toLowerCase().includes('missing authorization')) return 'MISSING_BEARER_TOKEN';
    if (err.message.toLowerCase().includes('header format')) return 'MALFORMED_AUTHORIZATION_HEADER';
  }
  return 'INVALID_TOKEN_CLAIMS';
}

async function isTokenRevoked(
  jti: string,
  userId: string,
  issuedAtMs: number,
  tokenVersion?: number
): Promise<{
  revoked: boolean;
  reason?: 'disabled' | 'revoked';
  userRole?: string;
  userEmail?: string;
  userName?: string;
}> {
  // Redis is used strictly as an early-reject acceleration check; authoritative
  // MongoDB verification is ALWAYS performed so stale Redis caches never authorize revoked tokens.
  if (hasRedis && redis) {
    try {
      const [jtiFlag, userRevokedBeforeRaw, redisVersionRaw] = await Promise.all([
        redis.get<string>(`mcp:revoked:${jti}`),
        redis.get<string>(`mcp:user_revoked_before:${userId}`),
        redis.get<string>(`mcp:user_token_version:${userId}`),
      ]);
      if (jtiFlag) {
        return { revoked: true, reason: 'revoked' };
      }
      if (userRevokedBeforeRaw) {
        const cutoffMs = Number(userRevokedBeforeRaw);
        if (Number.isFinite(cutoffMs) && issuedAtMs <= cutoffMs) {
          return { revoked: true, reason: 'revoked' };
        }
      }
      if (redisVersionRaw !== null && redisVersionRaw !== undefined) {
        const minVersion = Number(redisVersionRaw);
        if (Number.isFinite(minVersion)) {
          if (tokenVersion === undefined && minVersion > 0) {
            return { revoked: true, reason: 'revoked' };
          }
          if (typeof tokenVersion === 'number' && tokenVersion < minVersion) {
            return { revoked: true, reason: 'revoked' };
          }
        }
      }
    } catch {
      // Fail closed to authoritative MongoDB verification below
    }
  }

  await connectToDatabase();
  const [revokedDoc, userDoc] = await Promise.all([
    McpRevokedToken.findOne({ jti }).select('_id').lean(),
    User.findById(userId)
      .select('email name role isDisabled mcpTokensInvalidBefore mcpTokenVersion')
      .lean() as Promise<{
      email?: string;
      name?: string;
      role?: string;
      isDisabled?: boolean;
      mcpTokensInvalidBefore?: Date | null;
      mcpTokenVersion?: number;
    } | null>,
  ]);

  if (userDoc?.isDisabled) {
    return { revoked: true, reason: 'disabled' };
  }

  if (revokedDoc || !userDoc || !userDoc.email) {
    return { revoked: true, reason: 'revoked' };
  }

  const dbTokenVersion = Number(userDoc.mcpTokenVersion ?? 0);
  if (typeof tokenVersion === 'number') {
    if (tokenVersion !== dbTokenVersion) {
      return { revoked: true, reason: 'revoked' };
    }
  } else if (dbTokenVersion > 0) {
    // Migration rule: legacy tokens without a `tv` claim remain valid only while account
    // token version is still 0 (and within short 15m TTL / cutoff); any revocation invalidates them.
    return { revoked: true, reason: 'revoked' };
  }

  if (userDoc.mcpTokensInvalidBefore) {
    const cutoffMs = new Date(userDoc.mcpTokensInvalidBefore).getTime();
    if (issuedAtMs <= cutoffMs) {
      return { revoked: true, reason: 'revoked' };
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
  serverTarget: McpServerTarget = 'legacy',
  asOrigin?: string
): OAuthTokenVerifier {
  const issuerSet = new Set(getEquivalentMcpIssuers(origin, serverTarget));
  if (asOrigin) {
    for (const iss of getEquivalentMcpIssuers(asOrigin, serverTarget)) {
      issuerSet.add(iss);
    }
  }
  const allowedIssuers = Array.from(issuerSet);

  const audienceSet = new Set(getEquivalentMcpResourceUrls(origin, serverTarget));
  if (asOrigin) {
    for (const aud of getEquivalentMcpResourceUrls(asOrigin, serverTarget)) {
      audienceSet.add(aud);
    }
  }
  const allowedAudiences = Array.from(audienceSet);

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
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Token audience does not match this MCP server'),
            'INVALID_SERVER_TARGET'
          );
        }

        const sub = typeof payload.sub === 'string' ? payload.sub : '';
        const jti = typeof payload.jti === 'string' ? payload.jti : '';
        const iat = typeof payload.iat === 'number' ? payload.iat : 0;
        const iatMs =
          typeof payload.iat_ms === 'number' && Number.isFinite(payload.iat_ms)
            ? payload.iat_ms
            : iat * 1000;
        const exp = typeof payload.exp === 'number' ? payload.exp : undefined;
        const clientId = typeof payload.client_id === 'string' ? payload.client_id : 'unknown';
        const authMethod =
          payload.auth_method === 'admin_session_token'
            ? 'admin_session_token'
            : payload.auth_method === 'customer_otp_token'
            ? 'customer_otp_token'
            : 'oauth_jwt';

        if (!sub || !mongoose.Types.ObjectId.isValid(sub) || !jti || !exp || !iat) {
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Token missing required security claims'),
            'INVALID_TOKEN_CLAIMS'
          );
        }

        let tokenVersion: number | undefined;
        if (payload.tv !== undefined) {
          if (typeof payload.tv !== 'number' || !Number.isInteger(payload.tv) || payload.tv < 0) {
            throw tagAuthFailure(
              new OAuthError(OAuthErrorCode.InvalidToken, 'Malformed token version claim'),
              'INVALID_TOKEN_CLAIMS'
            );
          }
          tokenVersion = payload.tv;
        }

        const dbCheck = await isTokenRevoked(jti, sub, iatMs, tokenVersion);
        if (dbCheck.revoked || !dbCheck.userEmail) {
          if (dbCheck.reason === 'disabled') {
            throw tagAuthFailure(
              serverTarget === 'admin'
                ? new OAuthError(OAuthErrorCode.InsufficientScope, 'Account has been disabled.')
                : new OAuthError(OAuthErrorCode.InvalidToken, 'Token has been revoked or user is invalid'),
              'ACCOUNT_DISABLED'
            );
          }
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Token has been revoked or user is invalid'),
            'TOKEN_REVOKED'
          );
        }

        const liveRole =
          dbCheck.userRole === 'admin' || dbCheck.userRole === 'manager'
            ? dbCheck.userRole
            : 'customer';

        // Admin MCP server strictly rejects non-admin accounts
        if (serverTarget === 'admin' && liveRole === 'customer') {
          throw tagAuthFailure(
            new OAuthError(
              OAuthErrorCode.InsufficientScope,
              'Administrator account privileges are required for Admin MCP.'
            ),
            'INSUFFICIENT_ROLE'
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
          resource: getMcpResourceUrl(canonicalizeOriginUrl(origin), serverTarget),
          extra: {
            principal,
          },
        };
      } catch (err) {
        if (OAuthError.isInstance(err)) {
          throw err;
        }
        if (err instanceof joseErrors.JWTExpired) {
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token'),
            'TOKEN_EXPIRED'
          );
        }
        if (err instanceof joseErrors.JWSSignatureVerificationFailed) {
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token'),
            'INVALID_SIGNATURE'
          );
        }
        if (err instanceof joseErrors.JWTClaimValidationFailed) {
          const cat: McpAuthFailureCategory =
            err.claim === 'iss'
              ? 'INVALID_ISSUER'
              : err.claim === 'aud'
              ? 'INVALID_AUDIENCE'
              : 'INVALID_TOKEN_CLAIMS';
          throw tagAuthFailure(
            new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token'),
            cat
          );
        }
        throw tagAuthFailure(
          new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token'),
          'INVALID_TOKEN_CLAIMS'
        );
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
  const rawAuthHeader = req.headers.get('authorization');
  if (!rawAuthHeader || !rawAuthHeader.trim()) {
    return undefined;
  }

  const normalizedAuthHeader = rawAuthHeader.trim().replace(/\s+/g, ' ');
  const origin = resolveCanonicalOrigin(req);
  const asOrigin = resolveAuthorizationServerOrigin(req);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(req, serverTarget);
  const expectedResource = getMcpResourceUrl(origin, serverTarget);
  const verifier = createMcpTokenVerifier(origin, serverTarget, asOrigin);

  return await verifyBearerToken(normalizedAuthHeader, {
    verifier,
    expectedResource,
    resourceMetadataUrl,
  });
}
