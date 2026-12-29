import { Ratelimit } from '@upstash/ratelimit';
import { redis, hasRedis } from '@/lib/redis';
import { McpDomainError } from '@/lib/mcp/errors';

export type McpRateTier = 'public' | 'customer' | 'write' | 'order' | 'admin' | 'oauth' | 'otp';

const MCP_TIER_LIMITS: Record<McpRateTier, number> = {
  public: 90,
  customer: 60,
  write: 30,
  order: 8,
  admin: 40,
  oauth: 20,
  otp: 6,
};

const mcpLimiters: Partial<Record<McpRateTier, Ratelimit>> =
  hasRedis && redis
    ? {
        public: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.public, '1 m'),
          prefix: 'ratelimit:mcp:public',
        }),
        customer: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.customer, '1 m'),
          prefix: 'ratelimit:mcp:customer',
        }),
        write: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.write, '1 m'),
          prefix: 'ratelimit:mcp:write',
        }),
        order: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.order, '1 m'),
          prefix: 'ratelimit:mcp:order',
        }),
        admin: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.admin, '1 m'),
          prefix: 'ratelimit:mcp:admin',
        }),
        oauth: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.oauth, '1 m'),
          prefix: 'ratelimit:mcp:oauth',
        }),
        otp: new Ratelimit({
          redis,
          limiter: Ratelimit.slidingWindow(MCP_TIER_LIMITS.otp, '1 m'),
          prefix: 'ratelimit:mcp:otp',
        }),
      }
    : {};

const memoryFallback = new Map<string, { count: number; resetAt: number }>();
const MAX_FALLBACK_KEYS = 3000;
const REDIS_TIMEOUT_MS = 350;

let cooldownUntil = 0;

export interface McpRateLimitStatus {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfter: number;
}

function checkMemoryBucket(key: string, limit: number): McpRateLimitStatus {
  const now = Date.now();
  if (memoryFallback.size >= MAX_FALLBACK_KEYS) {
    for (const [k, b] of memoryFallback.entries()) {
      if (now > b.resetAt) memoryFallback.delete(k);
    }
    if (memoryFallback.size >= MAX_FALLBACK_KEYS) {
      const oldest = memoryFallback.keys().next().value;
      if (oldest) memoryFallback.delete(oldest);
    }
  }

  let bucket = memoryFallback.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60_000 };
    memoryFallback.set(key, bucket);
  }
  bucket.count += 1;

  const remaining = Math.max(0, limit - bucket.count);
  const allowed = bucket.count <= limit;
  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

  return {
    allowed,
    limit,
    remaining,
    reset: bucket.resetAt,
    retryAfter,
  };
}

export async function checkMcpRateLimit(
  identifier: string,
  tier: McpRateTier,
  options?: { skipRedis?: boolean }
): Promise<McpRateLimitStatus> {
  const limit = MCP_TIER_LIMITS[tier];
  const limiter = mcpLimiters[tier];

  if (limiter && !options?.skipRedis && Date.now() > cooldownUntil) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        limiter.limit(identifier),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('MCP Redis rate limit timed out')), REDIS_TIMEOUT_MS);
        }),
      ]);
      const retryAfter = Math.max(1, Math.ceil((res.reset - Date.now()) / 1000));
      return {
        allowed: res.success,
        limit: res.limit,
        remaining: res.remaining,
        reset: res.reset,
        retryAfter,
      };
    } catch {
      cooldownUntil = Date.now() + 60_000;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return checkMemoryBucket(`${tier}:${identifier}`, limit);
}

export async function enforceMcpToolRateLimit(
  identifier: string,
  tier: McpRateTier
): Promise<void> {
  const res = await checkMcpRateLimit(identifier, tier);
  if (!res.allowed) {
    throw new McpDomainError(
      'RATE_LIMIT_EXCEEDED',
      `Rate limit exceeded. Please retry in ${res.retryAfter} seconds.`,
      429,
      { retryAfter: res.retryAfter, tier }
    );
  }
}

export function resetMcpRateLimitStore(): void {
  memoryFallback.clear();
  cooldownUntil = 0;
}
