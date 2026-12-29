/**
 * Centralized JWT secret accessor.
 *
 * Ensures that all JWT signing and verification operations across the application
 * use the authoritative environment secret and fail securely if it is missing.
 *
 * NEVER falls back to a hardcoded or development secret in production.
 */

import { cleanEnv } from '@/lib/env';

export function getJwtSecret(): string {
  const secret = cleanEnv(process.env.NEXTAUTH_SECRET);
  const isRuntimeProduction =
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PHASE !== 'phase-production-build';

  if (!secret) {
    throw new Error(
      'FATAL: NEXTAUTH_SECRET is not configured. Authentication operations cannot proceed securely.'
    );
  }

  if (isRuntimeProduction && secret.length < 32) {
    throw new Error(
      'FATAL: NEXTAUTH_SECRET must be at least 32 characters long in production.'
    );
  }

  return secret;
}

export const RESET_JWT_ISSUER = 'toyhourse:password-reset';
export const RESET_JWT_AUDIENCE = 'toyhourse:reset-password';

export function getJwtSecretBytes(): Uint8Array {
  return new TextEncoder().encode(getJwtSecret());
}

