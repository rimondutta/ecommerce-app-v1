import { NextResponse } from 'next/server';
import {
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { authenticateMcpHttpRequest } from '@/lib/mcp/auth';
import { getProtectedResourceMetadataUrlForRequest } from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import {
  MCP_MAX_REQUEST_BODY_BYTES,
  isAdminMcpTool,
  isProtectedMcpTool,
  isVerifiedAdminAuthInfo,
  toyHourseMcpHandler,
} from '@/lib/mcp/server';
import { getClientIp } from '@/lib/ratelimit';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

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

export async function OPTIONS() {
  const res = new NextResponse(null, { status: 204 });
  applyMcpHeaders(res.headers);
  res.headers.set('Access-Control-Max-Age', '86400');
  return res;
}

async function handleMcpRequest(request: Request): Promise<Response> {
  const ip = getClientIp(request);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(request);

  // 1. Validate Bearer JWT if Authorization header was sent
  let authInfo: AuthInfo | undefined;
  try {
    authInfo = await authenticateMcpHttpRequest(request);
  } catch (err) {
    const challenge = bearerAuthChallengeResponse(err, { resourceMetadataUrl });
    return finalizeResponse(challenge);
  }

  // Optional strict mode for deployments requiring OAuth for every MCP call
  if (!authInfo && process.env.MCP_REQUIRE_AUTH === 'true') {
    const challenge = bearerAuthChallengeResponse(
      new OAuthError(OAuthErrorCode.InvalidToken, 'Authentication required'),
      { resourceMetadataUrl }
    );
    return finalizeResponse(challenge);
  }

  // 2. Gateway IP / Principal Rate Limit
  const rlIdentifier = authInfo?.extra?.principal
    ? `gateway:user:${(authInfo.extra.principal as { userId: string }).userId}`
    : `gateway:ip:${ip}`;
  const rl = await checkMcpRateLimit(rlIdentifier, authInfo ? 'customer' : 'public');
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

  // 3. Parse POST JSON body once with strict size guard
  let parsedBody: unknown;
  let forwardRequest = request;

  if (request.method === 'POST') {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredSize = Number(contentLengthHeader);
      if (Number.isFinite(declaredSize) && declaredSize > MCP_MAX_REQUEST_BODY_BYTES) {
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
    if (Buffer.byteLength(rawText, 'utf8') > MCP_MAX_REQUEST_BODY_BYTES) {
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

    // Reconstruct request in case SDK needs raw text fallback (e.g. invalid JSON parse error)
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

    // Enforce HTTP gateway authorization before dispatch
    const calledTools = extractCalledToolNames(parsedBody);
    for (const calledTool of calledTools) {
      if (!authInfo && isProtectedMcpTool(calledTool)) {
        const challenge = bearerAuthChallengeResponse(
          new OAuthError(
            OAuthErrorCode.InvalidToken,
            `Authentication required to invoke "${calledTool}".`
          ),
          { resourceMetadataUrl }
        );
        return finalizeResponse(challenge, rl);
      }

      if (authInfo && isAdminMcpTool(calledTool) && !isVerifiedAdminAuthInfo(authInfo)) {
        const principal = authInfo.extra?.principal as { userId?: string; role?: string } | undefined;
        logger.security('[MCP Gateway] Denied customer attempt to invoke admin tool', {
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
                      message: 'Administrator privileges (mcp:admin) are required for this tool.',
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
    const mcpResponse = await toyHourseMcpHandler.fetch(forwardRequest, {
      authInfo,
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    });
    return finalizeResponse(mcpResponse, rl);
  } catch (err) {
    logger.error('[MCP Route] Unhandled transport error', err);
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

export async function POST(request: Request) {
  return handleMcpRequest(request);
}

export async function GET(request: Request) {
  return handleMcpRequest(request);
}

export async function DELETE(request: Request) {
  return handleMcpRequest(request);
}

