import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { getJwtSecret } from '@/lib/jwt-secret';

export const MOBILE_JWT_ISSUER = 'toyhourse-api';
export const MOBILE_JWT_AUDIENCE = 'toyhourse-mobile';
const MOBILE_TOKEN_TYP = 'mobile_access';

export interface MobileSession {
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
  };
}

/**
 * Derives an isolated 256-bit HMAC key specifically for mobile Bearer access tokens
 * using HKDF-SHA256 so password-reset or other purpose JWTs cannot verify as mobile tokens.
 */
export function getMobileJwtSecretBytes(): Uint8Array {
  const baseSecret = getJwtSecret();
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(baseSecret, 'utf8'),
    Buffer.from('toyhourse-mobile-jwt-salt-v1', 'utf8'),
    Buffer.from('toyhourse-mobile-access-token', 'utf8'),
    32
  );
  return new Uint8Array(derived);
}

/**
 * Issues a signed mobile access JWT bound to MOBILE_JWT_ISSUER / MOBILE_JWT_AUDIENCE.
 */
export async function signMobileAccessToken(user: {
  id: string;
  email: string;
  role: string;
  name?: string;
}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    id: user.id,
    email: user.email,
    role: user.role,
    name: user.name || '',
    typ: MOBILE_TOKEN_TYP,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(MOBILE_JWT_ISSUER)
    .setAudience(MOBILE_JWT_AUDIENCE)
    .setSubject(user.id)
    .setIssuedAt(nowSec)
    .setNotBefore(nowSec)
    .setExpirationTime('30d')
    .sign(getMobileJwtSecretBytes());
}

/**
 * Extracts and verifies the Bearer token from the request headers.
 * Enforces signature, issuer, audience, expiration, not-before, token type (`mobile_access`),
 * rejects password-reset tokens, and verifies current User existence/role in MongoDB.
 */
export async function getBearerSession(req?: NextRequest | Request): Promise<MobileSession | null> {
  let authHeader = '';

  if (req) {
    authHeader = req.headers.get('authorization') || '';
  } else {
    const headersList = await headers();
    authHeader = headersList.get('authorization') || '';
  }

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getMobileJwtSecretBytes(), {
      issuer: MOBILE_JWT_ISSUER,
      audience: MOBILE_JWT_AUDIENCE,
      algorithms: ['HS256'],
      clockTolerance: 5,
    });

    if (payload.typ !== MOBILE_TOKEN_TYP || 'purpose' in payload) {
      return null;
    }

    const userId =
      typeof payload.id === 'string' && payload.id
        ? payload.id
        : typeof payload.sub === 'string'
        ? payload.sub
        : '';
    const tokenEmail = typeof payload.email === 'string' ? payload.email : '';
    const tokenRole = typeof payload.role === 'string' ? payload.role : '';
    const iatSec = typeof payload.iat === 'number' ? payload.iat : 0;

    if (!userId || !tokenEmail || !tokenRole) {
      return null;
    }

    // Verify user still exists, is enabled, hasn't been revoked, and use current authoritative role from MongoDB
    await connectToDatabase();
    const userDoc = (await User.findById(userId)
      .select('_id email name role isDisabled mcpTokensInvalidBefore')
      .lean()) as {
      _id: { toString(): string };
      email: string;
      name?: string;
      role?: string;
      isDisabled?: boolean;
      mcpTokensInvalidBefore?: Date | null;
    } | null;

    if (!userDoc || !userDoc.email || userDoc.isDisabled) {
      return null;
    }

    if (userDoc.mcpTokensInvalidBefore && iatSec > 0) {
      const revokedCutoff = new Date(userDoc.mcpTokensInvalidBefore).getTime();
      if (iatSec * 1000 <= revokedCutoff) {
        return null;
      }
    }

    return {
      user: {
        id: userDoc._id.toString(),
        email: userDoc.email,
        name: userDoc.name || (typeof payload.name === 'string' ? payload.name : ''),
        role: userDoc.role || 'customer',
      },
    };
  } catch {
    return null;
  }
}
