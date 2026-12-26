import { Ratelimit } from '@upstash/ratelimit';
import { redis, hasRedis } from './redis';

export type RateLimitTier =
  | 'auth'
  | 'order'
  | 'sensitive'
  | 'ai'
  | 'upload'
  | 'global'
  | 'read'
  | 'strict';

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfter: number; // in seconds
  source: 'redis' | 'emergency-memory' | 'fail-open';
}

export interface RateLimitOptions {
  /** Skip Upstash Redis network call and enforce fast in-memory limit directly (ideal for cached public GET routes). */
  skipRedis?: boolean;
  /** Override the sliding/fixed window duration in milliseconds for the in-memory limiter (default 60000ms). */
  windowMs?: number;
}

const TIER_LIMITS: Record<Exclude<RateLimitTier, 'strict'>, number> = {
  auth: 5,
  order: 5,
  sensitive: 15,
  ai: 20,
  upload: 10,
  global: 60,
  read: 120,
};

// ── Multi-Tier Distributed Limiters ──────────────────────────────────────────

const authRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.auth, '1 m'),
        analytics: true,
        prefix: 'ratelimit:auth',
      })
    : null;

const orderRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.order, '1 m'),
        analytics: true,
        prefix: 'ratelimit:order',
      })
    : null;

const sensitiveRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.sensitive, '1 m'),
        analytics: true,
        prefix: 'ratelimit:sensitive',
      })
    : null;

const aiRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.ai, '1 m'),
        analytics: true,
        prefix: 'ratelimit:ai',
      })
    : null;

const uploadRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.upload, '1 m'),
        analytics: true,
        prefix: 'ratelimit:upload',
      })
    : null;

const globalRatelimit =
  hasRedis && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(TIER_LIMITS.global, '1 m'),
        analytics: true,
        prefix: 'ratelimit:global',
      })
    : null;

// ── In-Memory Limiter & Fallback (when Redis is unavailable, skipped, or in cooldown) ───
// Bounded to 5,000 entries with automatic expiration pruning so memory stays bounded.
interface MemoryBucket {
  count: number;
  resetAt: number;
}
const emergencyMemoryStore = new Map<string, MemoryBucket>();
const MAX_MEMORY_BUCKETS = 5000;

function checkMemoryLimit(key: string, limit: number, windowMs = 60000): RateLimitResult {
  const now = Date.now();

  if (emergencyMemoryStore.size >= MAX_MEMORY_BUCKETS) {
    for (const [k, b] of emergencyMemoryStore.entries()) {
      if (now > b.resetAt) emergencyMemoryStore.delete(k);
    }
    // Evict oldest bucket if still at cap after pruning expired entries
    if (emergencyMemoryStore.size >= MAX_MEMORY_BUCKETS) {
      const oldestKey = emergencyMemoryStore.keys().next().value;
      if (oldestKey !== undefined) emergencyMemoryStore.delete(oldestKey);
    }
  }

  let bucket = emergencyMemoryStore.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    emergencyMemoryStore.set(key, bucket);
  }

  bucket.count += 1;
  const remaining = Math.max(0, limit - bucket.count);
  const success = bucket.count <= limit;
  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

  return {
    success,
    limit,
    remaining,
    reset: bucket.resetAt,
    retryAfter,
    source: 'emergency-memory',
  };
}

/** Clears the in-memory rate-limit buckets and Redis cooldown (intended for tests). */
export function resetRateLimitMemoryStore(): void {
  emergencyMemoryStore.clear();
  globalForRateLimit.__ratelimitRedisCooldownUntil = 0;
}

/** Extracts the caller IP from standard reverse-proxy headers. */
export function getClientIp(req: Request | { headers: Headers }): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }

  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;

  return '127.0.0.1';
}

// Process-wide cooldown so slow/unreachable Redis trips once and skips for 60s instead of stalling every request
const globalForRateLimit = globalThis as typeof globalThis & {
  __ratelimitRedisCooldownUntil?: number;
};
const REDIS_COOLDOWN_MS = 60_000;
const REDIS_TIMEOUT_MS = 300;

/**
 * Standardized Rate Limit Checker.
 * Inspects endpoint risk, applies distributed Upstash Redis limiter (when available & enabled),
 * and enforces bounded in-memory sliding-window fallback across all tiers.
 */
export async function checkRateLimit(
  identifier: string,
  tier: RateLimitTier = 'global',
  options?: RateLimitOptions
): Promise<RateLimitResult> {
  const normalizedTier: Exclude<RateLimitTier, 'strict'> = tier === 'strict' ? 'auth' : tier;

  let limiter: Ratelimit | null = null;
  const fallbackLimit = TIER_LIMITS[normalizedTier] ?? TIER_LIMITS.global;

  switch (normalizedTier) {
    case 'auth':
      limiter = authRatelimit;
      break;
    case 'order':
      limiter = orderRatelimit;
      break;
    case 'sensitive':
      limiter = sensitiveRatelimit;
      break;
    case 'ai':
      limiter = aiRatelimit;
      break;
    case 'upload':
      limiter = uploadRatelimit;
      break;
    case 'read':
      limiter = null; // Fast public GET reads stay in-memory to avoid adding remote Redis latency
      break;
    case 'global':
    default:
      limiter = globalRatelimit;
      break;
  }

  // 1. If Redis is configured, not skipped, and not in cooldown, execute distributed rate limiting
  const now = Date.now();
  const inCooldown = (globalForRateLimit.__ratelimitRedisCooldownUntil ?? 0) > now;
  if (limiter && !options?.skipRedis && !inCooldown) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        limiter.limit(identifier),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Redis rate limit timed out (${REDIS_TIMEOUT_MS}ms)`)),
            REDIS_TIMEOUT_MS
          );
        }),
      ]);
      const retryAfter = Math.max(1, Math.ceil((res.reset - Date.now()) / 1000));

      if (!res.success) {
        console.warn(
          `[RATELIMIT_EXCEEDED] Tier: ${normalizedTier} | ID: ${identifier} | Remaining: ${res.remaining} | Reset in: ${retryAfter}s`
        );
      }

      return {
        success: res.success,
        limit: res.limit,
        remaining: res.remaining,
        reset: res.reset,
        retryAfter,
        source: 'redis',
      };
    } catch (redisError) {
      globalForRateLimit.__ratelimitRedisCooldownUntil = Date.now() + REDIS_COOLDOWN_MS;
      const errMsg = redisError instanceof Error ? redisError.message : String(redisError);
      console.warn(
        `[RATELIMIT_REDIS_COOLDOWN] Tier '${normalizedTier}' fallback to memory for ${REDIS_COOLDOWN_MS / 1000}s (${errMsg})`
      );
      // Fall through to memory limiter
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  // 2. Enforce in-memory limiter across ALL tiers when Redis is unavailable, skipped, or in cooldown
  const memoryRes = checkMemoryLimit(
    `${normalizedTier}:${identifier}`,
    fallbackLimit,
    options?.windowMs ?? 60000
  );
  if (!memoryRes.success) {
    console.warn(
      `[RATELIMIT_MEMORY_BLOCKED] Tier: ${normalizedTier} | ID: ${identifier} | RetryAfter: ${memoryRes.retryAfter}s`
    );
  }
  return memoryRes;
}

/**
 * Backwards-compatible helper returning boolean (true = blocked, false = allowed).
 */
export async function isRateLimited(
  identifier: string,
  type: RateLimitTier = 'strict',
  options?: RateLimitOptions
): Promise<boolean> {
  const result = await checkRateLimit(identifier, type, options);
  return !result.success;
}

/** Attaches standard X-RateLimit-* headers to an outgoing response. */
export function attachRateLimitHeaders<T extends Response>(res: T, result: RateLimitResult): T {
  try {
    res.headers.set('X-RateLimit-Limit', String(result.limit));
    res.headers.set('X-RateLimit-Remaining', String(result.remaining));
    res.headers.set('X-RateLimit-Reset', String(result.reset));
  } catch {
    // Ignore immutable header errors if any wrapped response locks headers
  }
  return res;
}

/**
 * Generates standard HTTP 429 response headers and JSON body.
 */
export function createRateLimitResponse(
  result: RateLimitResult,
  extraHeaders?: Record<string, string>
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Retry-After': String(result.retryAfter),
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(result.reset),
    ...(extraHeaders || {}),
  };

  return new Response(
    JSON.stringify({
      success: false,
      error: `Too many requests. Please wait ${result.retryAfter} seconds before trying again.`,
      retryAfter: result.retryAfter,
    }),
    {
      status: 429,
      headers,
    }
  );
}
