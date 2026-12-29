import crypto from 'crypto';
import { cleanEnv } from '@/lib/env';
import { logger } from '@/lib/logger';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // Standard for GCM
const AUTH_TAG_LENGTH = 16;

function parseKeyMaterial(raw: string): Buffer | null {
  const cleaned = cleanEnv(raw);
  if (!cleaned) return null;
  if (/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    return Buffer.from(cleaned, 'hex');
  }
  if (cleaned.length >= 32) {
    return crypto.createHash('sha256').update(cleaned).digest();
  }
  return null;
}

/**
 * Resolves the active 256-bit AES-GCM encryption key.
 * - Requires dedicated `AI_SETTINGS_ENCRYPTION_KEY` in production (fails closed if missing/weak).
 * - Never falls back to any hardcoded literal salt/secret.
 * - In development/test only, permits a >=32-char `NEXTAUTH_SECRET` if `AI_SETTINGS_ENCRYPTION_KEY` is omitted.
 */
function getPrimaryEncryptionKey(): Buffer {
  const rawAiKey = cleanEnv(process.env.AI_SETTINGS_ENCRYPTION_KEY);
  if (rawAiKey) {
    const parsed = parseKeyMaterial(rawAiKey);
    if (!parsed) {
      throw new Error(
        'AI_SETTINGS_ENCRYPTION_KEY must be a 64-character hex key or at least 32 characters long.'
      );
    }
    return parsed;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'AI_SETTINGS_ENCRYPTION_KEY is required in production. Refusing to use insecure fallback secrets.'
    );
  }

  const devFallback = cleanEnv(process.env.NEXTAUTH_SECRET);
  if (devFallback) {
    const parsedDev = parseKeyMaterial(devFallback);
    if (parsedDev) return parsedDev;
  }

  throw new Error(
    'Missing AI_SETTINGS_ENCRYPTION_KEY (minimum 32 chars or 64-hex chars) for credential encryption.'
  );
}

/**
 * Candidate decryption keys (primary key first, then rotated/legacy environment keys).
 * Hardcoded literal salts are never included.
 */
function getCandidateDecryptionKeys(): Buffer[] {
  const keys: Buffer[] = [];

  const pushIfValid = (raw?: string) => {
    if (!raw) return;
    const stripped = cleanEnv(raw);
    for (const candidate of [stripped, raw]) {
      if (!candidate) continue;
      let keyBuf: Buffer | null = null;
      if (/^[0-9a-fA-F]{64}$/.test(candidate)) {
        keyBuf = Buffer.from(candidate, 'hex');
      } else if (candidate.length >= 16) {
        keyBuf = crypto.createHash('sha256').update(candidate).digest();
      }
      if (keyBuf && !keys.some((existing) => existing.equals(keyBuf))) {
        keys.push(keyBuf);
      }
    }
  };

  pushIfValid(process.env.AI_SETTINGS_ENCRYPTION_KEY);
  pushIfValid(process.env.NEXTAUTH_SECRET);
  pushIfValid(process.env.AUTH_SECRET);
  pushIfValid(process.env.JWT_SECRET);
  pushIfValid(process.env.SECRET);

  return keys;
}

/**
 * Returns true if the stored string matches our authenticated AES-256-GCM ciphertext format:
 * `ivHex(24):authTagHex(32):cipherHex` or `v2:ivHex(24):authTagHex(32):cipherHex`.
 */
export function isEncryptedSecretFormat(value?: string): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  const parts = trimmed.split(':');
  const offset = parts[0] === 'v2' ? 1 : 0;
  if (parts.length !== 3 + offset) return false;
  const ivHex = parts[offset];
  const tagHex = parts[offset + 1];
  const cipherHex = parts[offset + 2];
  return (
    /^[0-9a-fA-F]{24}$/.test(ivHex) &&
    /^[0-9a-fA-F]{32}$/.test(tagHex) &&
    /^[0-9a-fA-F]+$/.test(cipherHex) &&
    cipherHex.length % 2 === 0
  );
}

/**
 * Encrypts a plaintext API key / secret using AES-256-GCM with a unique CSPRNG IV.
 * Output format: `iv:authTag:ciphertext` (hex encoded).
 * Fails closed: throws a controlled error on failure, never returning plaintext.
 */
export function encryptApiKey(text: string): string {
  if (!text || !text.trim()) return '';
  const key = getPrimaryEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });

  let encrypted = cipher.update(text.trim(), 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Decrypts an AES-256-GCM ciphertext string.
 * - Verifies authentication tag strictly.
 * - Rejects malformed or unencrypted values cleanly (returns '') rather than passing plaintext silently.
 */
export function decryptApiKey(cipherText?: string): string {
  if (!cipherText || !cipherText.trim()) return '';
  const trimmed = cipherText.trim();
  if (!isEncryptedSecretFormat(trimmed)) {
    logger.warn('[crypto] Ignoring secret not stored in authenticated AES-256-GCM format.');
    return '';
  }

  const parts = trimmed.split(':');
  const offset = parts[0] === 'v2' ? 1 : 0;
  const ivHex = parts[offset];
  const authTagHex = parts[offset + 1];
  const encryptedHex = parts[offset + 2];

  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const candidates = getCandidateDecryptionKeys();

    for (const key of candidates) {
      try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
          authTagLength: AUTH_TAG_LENGTH,
        });
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        if (decrypted) return decrypted;
      } catch {
        // Authentication tag mismatch for this key; continue checking rotation candidates
      }
    }

    return '';
  } catch {
    logger.warn('[crypto] Failed to decrypt stored credential.');
    return '';
  }
}

/**
 * Masks an API key for safe display in the admin dashboard:
 * e.g., "AIzaSy...1234" -> "••••••••••••1234"
 */
export function maskApiKey(key?: string): string {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '••••';
  const last4 = trimmed.slice(-4);
  return `••••••••••••${last4}`;
}

/**
 * Checks if a value sent from client is a masked placeholder
 */
export function isMaskedKey(val?: string): boolean {
  if (!val) return false;
  return val.startsWith('••••');
}
