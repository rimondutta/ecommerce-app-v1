import { withAuth } from "next-auth/middleware";
import { NextRequest, NextResponse, type NextFetchEvent } from 'next/server';
import {
  attachRateLimitHeaders,
  checkRateLimit,
  createRateLimitResponse,
  getClientIp,
  type RateLimitResult,
  type RateLimitTier,
} from "@/lib/ratelimit";
import { handleCorsPreflight, getCorsHeaders } from "@/lib/cors";

// Sensitive auth endpoints that must be strictly rate-limited against brute force
const SENSITIVE_AUTH_PREFIXES = [
  '/api/auth/callback/credentials',
  '/api/auth/mobile/login',
  '/api/auth/mobile/google',
  '/api/auth/register',
  '/api/auth/forgot-password',
  '/api/auth/verify-reset-otp',
  '/api/auth/reset-password',
];

// NextAuth read/session-check internal endpoints that run frequently on client mount
const NEXTAUTH_SESSION_READ_PREFIXES = [
  '/api/auth/session',
  '/api/auth/csrf',
  '/api/auth/providers',
];

// ─── Routes whose responses must never be served from a shared cache ──────────
const PRIVATE_ROUTE_PREFIXES = [
  '/account',
  '/checkout',
  '/wishlist',
  '/admin',
  '/api/admin',
  '/api/store/orders',
  '/api/orders',
  '/api/v1/orders',
  '/api/users',
  '/api/notifications',
  '/api/auth',
  '/invoice',
];

// Public read-only catalog/settings GET routes that are already edge/memory cached;
// uses fast in-memory 'read' tier (120 req/min) to protect against bursts with zero Redis latency.
const PUBLIC_FAST_GET_PREFIXES = [
  '/api/categories',
  '/api/menu',
  '/api/products',
  '/api/settings/',
  '/api/blogs',
  '/api/chat',
  '/api/ai/order-agent',
];

function isPrivateRoute(pathname: string): boolean {
  return PRIVATE_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function resolveApiRateLimit(
  pathname: string,
  method: string
): { tier: RateLimitTier; skipRedis?: boolean } | null {
  if (!pathname.startsWith('/api/')) return null;

  // MCP Gateway & OAuth routes manage their own specialized rate limits & Bearer/CORS headers
  if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) {
    return null;
  }

  // NextAuth credentials callback has no custom route.ts handler; enforce full Redis 'auth' tier here
  if (pathname.startsWith('/api/auth/callback/credentials')) {
    return { tier: 'auth' };
  }

  // Other auth/order/upload/sensitive/ai routes run route-level Redis limiters; use zero-latency
  // in-memory burst guard in proxy so each request incurs at most 1 Redis rate-limit round trip.
  if (SENSITIVE_AUTH_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return { tier: 'auth', skipRedis: true };
  }

  if (
    NEXTAUTH_SESSION_READ_PREFIXES.some((prefix) => pathname.startsWith(prefix)) &&
    method === 'GET'
  ) {
    return null;
  }

  if (
    pathname.startsWith('/api/admin/upload') ||
    pathname.startsWith('/api/users/profile/image') ||
    pathname.startsWith('/api/admin/products/import-csv')
  ) {
    return { tier: 'upload', skipRedis: true };
  }

  if (
    method === 'POST' &&
    (pathname.startsWith('/api/store/orders') || pathname.startsWith('/api/v1/orders'))
  ) {
    return { tier: 'order', skipRedis: true };
  }

  if (
    pathname.startsWith('/api/orders/track') ||
    pathname.startsWith('/api/store/coupons/validate') ||
    /^\/api\/(?:store\/)?products\/[^/]+\/reviews/.test(pathname)
  ) {
    return { tier: 'sensitive', skipRedis: true };
  }

  if (pathname.startsWith('/api/chat') || pathname.startsWith('/api/ai/')) {
    return { tier: 'ai', skipRedis: true };
  }

  if (method === 'GET' && PUBLIC_FAST_GET_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return { tier: 'read', skipRedis: true };
  }

  return { tier: 'global' };
}

const authMiddleware = withAuth({
  callbacks: {
    authorized: ({ req, token }) => {
      const path = req.nextUrl.pathname;

      // Protect both admin dashboard pages AND admin API routes
      const isAdminRoute =
        (path.startsWith('/admin') && !path.startsWith('/admin/login')) ||
        path.startsWith('/api/admin');

      if (isAdminRoute) {
        return token?.role === "admin" || token?.role === "manager";
      }
      return true;
    },
  },
  pages: {
    signIn: "/admin/login",
  }
});

export default async function middleware(req: NextRequest, event: NextFetchEvent) {
  const { pathname } = req.nextUrl;
  const ip = getClientIp(req);

  // MCP Streamable HTTP & OAuth endpoints handle their own Bearer JWT auth, CORS,
  // WWW-Authenticate challenges, and rate limiting without NextAuth middleware interference.
  if (
    pathname === '/api/mcp' ||
    pathname.startsWith('/api/mcp/') ||
    pathname.startsWith('/.well-known/')
  ) {
    return NextResponse.next();
  }

  // ── 0. Handle CORS preflight on API routes (let MCP routes handle MCP-specific headers) ──
  if (
    req.method === "OPTIONS" &&
    pathname.startsWith("/api/") &&
    pathname !== "/api/mcp" &&
    !pathname.startsWith("/api/mcp/")
  ) {
    return handleCorsPreflight(req);
  }

  // ── 1. Tiered rate limiting across all /api/ endpoints ──────────────────────
  let apiRateLimit: RateLimitResult | null = null;
  const limitRule = resolveApiRateLimit(pathname, req.method);

  if (limitRule) {
    apiRateLimit = await checkRateLimit(`proxy:${ip}`, limitRule.tier, {
      skipRedis: limitRule.skipRedis,
    });
    if (!apiRateLimit.success) {
      return createRateLimitResponse(apiRateLimit, getCorsHeaders(req));
    }
  }

  // ── 2. Cache poisoning protection & private routes ──────────────────────────
  if (isPrivateRoute(pathname)) {
    // Run auth checks first for these protected routes
    const authResult = await (authMiddleware as (req: NextRequest, event: NextFetchEvent) => Promise<NextResponse | Response | undefined>)(req, event);

    // If auth redirected, return that redirect
    if (authResult && authResult.status !== 200) {
      return authResult;
    }

    // Otherwise apply cache-poisoning protection headers
    const response = NextResponse.next();
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Vary', 'Cookie, Authorization, Origin');

    // Attach dynamic CORS & rate-limit headers to API responses
    if (pathname.startsWith('/api/')) {
      const corsHeaders = getCorsHeaders(req);
      for (const [k, v] of Object.entries(corsHeaders)) {
        response.headers.set(k, v);
      }
      if (apiRateLimit) attachRateLimitHeaders(response, apiRateLimit);
    }

    return response;
  }

  // Pass to Auth Middleware for remaining routes
  const finalResponse = await (authMiddleware as (req: NextRequest, event: NextFetchEvent) => Promise<NextResponse | Response | undefined>)(req, event);
  if (finalResponse && pathname.startsWith('/api/')) {
    const corsHeaders = getCorsHeaders(req);
    for (const [k, v] of Object.entries(corsHeaders)) {
      finalResponse.headers.set(k, v);
    }
    if (apiRateLimit) attachRateLimitHeaders(finalResponse, apiRateLimit);
  }

  return finalResponse;
}

export const config = {
  // Match admin routes, API routes, and auth-required/private routes.
  // /checkout is served via ISR + client cart without forcing Edge auth middleware latency.
  matcher: [
    "/admin/:path*",
    "/api/:path*",
    "/account/:path*",
    "/wishlist/:path*",
    "/invoice/:path*",
  ],
};
