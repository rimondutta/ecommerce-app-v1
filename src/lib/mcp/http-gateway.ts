import { NextResponse } from 'next/server';
import {
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import type { McpServerTarget } from '@/lib/mcp/context';
import { authenticateMcpHttpRequest } from '@/lib/mcp/auth';
import { getProtectedResourceMetadataUrlForRequest } from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';
import { logger } from '@/lib/logger';

function applyMcpHeaders(
  headers: Headers,
  rateLimit?: { limit: number; remaining: number; reset: number }
): void {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id'
  );
  headers.set(
    'Access-Control-Expose-Headers',
    'Mcp-Session-Id, WWW-Authenticate, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset'
  );
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Authorization, Origin');
  headers.set('X-Content-Type-Options', 'nosniff');

  if (rateLimit) {
    headers.set('X-RateLimit-Limit', String(rateLimit.limit));
    headers.set('X-RateLimit-Remaining', String(rateLimit.remaining));
    headers.set('X-RateLimit-Reset', String(rateLimit.reset));
  }
}

function finalizeResponse(
  res: Response,
  rateLimit?: { limit: number; remaining: number; reset: number }
): Response {
  const headers = new Headers(res.headers);
  applyMcpHeaders(headers, rateLimit);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function extractCalledToolNames(parsedBody: unknown): string[] {
  const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  const names: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const msg = item as Record<string, unknown>;
    if (msg.method === 'tools/call' && msg.params && typeof msg.params === 'object') {
      const toolName = (msg.params as Record<string, unknown>).name;
      if (typeof toolName === 'string') {
        names.push(toolName);
      }
    }
  }
  return names;
}

export function createMcpOptionsResponse(): Response {
  const res = new NextResponse(null, { status: 204 });
  applyMcpHeaders(res.headers);
  res.headers.set('Access-Control-Max-Age', '86400');
  return res;
}

/**
 * Resolves whether ALL MCP transport calls (including initialize & tools/list)
 * require an authenticated Bearer JWT.
 *
 * Security invariant:
 * - Admin MCP (`/api/mcp/admin`) ALWAYS requires valid admin authentication (`true`),
 *   even if `MCP_REQUIRE_AUTH=false`.
 * - On Customer/Legacy MCP, protected customer/admin tools ALWAYS require OAuth Bearer JWT;
 *   `MCP_REQUIRE_AUTH=true` additionally gates public catalog discovery & initialize.
 */
export function shouldRequireAuthAllMcpRequests(
  serverTarget: McpServerTarget,
  routeDefault: boolean
): boolean {
  if (serverTarget === 'admin') {
    return true;
  }
  return routeDefault || process.env.MCP_REQUIRE_AUTH === 'true';
}

export async function executeMcpHttpGateway(opts: {
  request: Request;
  serverTarget: McpServerTarget;
  handler: McpHttpHandler;
  maxBodyBytes: number;
  requireAuthAllRequests: boolean;
  isProtectedTool: (toolName: string) => boolean;
  isForbiddenToolForPrincipal: (toolName: string, authInfo: AuthInfo) => boolean;
}): Promise<Response> {
  const { request, serverTarget, handler, maxBodyBytes } = opts;
  const ip = getClientIp(request);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(request, serverTarget);

  let authInfo: AuthInfo | undefined;
  try {
    authInfo = await authenticateMcpHttpRequest(request, serverTarget);
  } catch (err) {
    const challenge = bearerAuthChallengeResponse(err, { resourceMetadataUrl });
    return finalizeResponse(challenge);
  }

  if (!authInfo && shouldRequireAuthAllMcpRequests(serverTarget, opts.requireAuthAllRequests)) {
    const challenge = bearerAuthChallengeResponse(
      new OAuthError(OAuthErrorCode.InvalidToken, 'Authentication required'),
      { resourceMetadataUrl }
    );
    return finalizeResponse(challenge);
  }

  const rlIdentifier = authInfo?.extra?.principal
    ? `gateway:${serverTarget}:user:${(authInfo.extra.principal as { userId: string }).userId}`
    : `gateway:${serverTarget}:ip:${ip}`;
  const rlTier = serverTarget === 'admin' ? 'admin' : authInfo ? 'customer' : 'public';
  const rl = await checkMcpRateLimit(rlIdentifier, rlTier);

  if (!rl.allowed) {
    const res = NextResponse.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: `Rate limit exceeded. Retry in ${rl.retryAfter} seconds.`,
        },
        id: null,
      },
      { status: 429 }
    );
    applyMcpHeaders(res.headers, rl);
    res.headers.set('Retry-After', String(rl.retryAfter));
    return res;
  }

  let parsedBody: unknown;
  let forwardRequest = request;

  if (request.method === 'POST') {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredSize = Number(contentLengthHeader);
      if (Number.isFinite(declaredSize) && declaredSize > maxBodyBytes) {
        return finalizeResponse(
          NextResponse.json(
            {
              jsonrpc: '2.0',
              error: { code: -32600, message: 'Request payload exceeds 1 MiB limit.' },
              id: null,
            },
            { status: 413 }
          ),
          rl
        );
      }
    }

    const rawText = await request.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBodyBytes) {
      return finalizeResponse(
        NextResponse.json(
          {
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Request payload exceeds 1 MiB limit.' },
            id: null,
          },
          { status: 413 }
        ),
        rl
      );
    }

    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      parsedBody = undefined;
    }

    forwardRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: rawText,
    });

    if (Array.isArray(parsedBody) && parsedBody.length > 10) {
      return finalizeResponse(
        NextResponse.json(
          {
            jsonrpc: '2.0',
            error: { code: -32600, message: 'JSON-RPC batch size cannot exceed 10 requests.' },
            id: null,
          },
          { status: 400 }
        ),
        rl
      );
    }

    const calledTools = extractCalledToolNames(parsedBody);
    for (const calledTool of calledTools) {
      if (!authInfo && opts.isProtectedTool(calledTool)) {
        const challenge = bearerAuthChallengeResponse(
          new OAuthError(
            OAuthErrorCode.InvalidToken,
            `Authentication required to invoke "${calledTool}".`
          ),
          { resourceMetadataUrl }
        );
        return finalizeResponse(challenge, rl);
      }

      if (authInfo && opts.isForbiddenToolForPrincipal(calledTool, authInfo)) {
        const principal = authInfo.extra?.principal as { userId?: string; role?: string } | undefined;
        logger.security(`[MCP Gateway:${serverTarget}] Denied unauthorized tool invocation`, {
          toolName: calledTool,
          userId: principal?.userId,
          role: principal?.role,
          ip,
        });
        const reqId =
          parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) && 'id' in parsedBody
            ? (parsedBody as { id: unknown }).id
            : null;
        return finalizeResponse(
          NextResponse.json(
            {
              jsonrpc: '2.0',
              id: reqId,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: true,
                      code: 'FORBIDDEN',
                      message:
                        serverTarget === 'admin'
                          ? 'Administrator privileges (mcp:admin) are required.'
                          : 'This tool is not available on the Customer MCP server.',
                    }),
                  },
                ],
              },
            },
            { status: 403 }
          ),
          rl
        );
      }
    }
  }

  try {
    const mcpResponse = await handler.fetch(forwardRequest, {
      authInfo,
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    });
    return finalizeResponse(mcpResponse, rl);
  } catch (err) {
    logger.error(`[MCP Route:${serverTarget}] Unhandled transport error`, err);
    return finalizeResponse(
      NextResponse.json(
        {
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal server error while handling MCP request.',
          },
          id: null,
        },
        { status: 500 }
      ),
      rl
    );
  }
}
