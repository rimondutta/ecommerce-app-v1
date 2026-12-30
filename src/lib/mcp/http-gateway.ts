import { NextResponse } from 'next/server';
import {
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import type { McpServerTarget } from '@/lib/mcp/context';
import { authenticateMcpHttpRequest, getAuthFailureCategory } from '@/lib/mcp/auth';
import { getOrCreateCorrelationId, logMcpDiagnostic } from '@/lib/mcp/diagnostics';
import { getMcpPathForTarget, getProtectedResourceMetadataUrlForRequest } from '@/lib/mcp/oauth';
import { checkMcpRateLimit } from '@/lib/mcp/rate-limit';
import { getClientIp } from '@/lib/ratelimit';
import { logger } from '@/lib/logger';

function applyMcpHeaders(
  headers: Headers,
  correlationId: string,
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
    'Mcp-Session-Id, WWW-Authenticate, X-Correlation-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset'
  );
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Authorization, Origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Correlation-Id', correlationId);

  if (rateLimit) {
    headers.set('X-RateLimit-Limit', String(rateLimit.limit));
    headers.set('X-RateLimit-Remaining', String(rateLimit.remaining));
    headers.set('X-RateLimit-Reset', String(rateLimit.reset));
  }
}

function finalizeResponse(
  res: Response,
  correlationId: string,
  rateLimit?: { limit: number; remaining: number; reset: number }
): Response {
  const headers = new Headers(res.headers);
  applyMcpHeaders(headers, correlationId, rateLimit);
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

function extractJsonRpcMethod(parsedBody: unknown): string | undefined {
  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    const m = (parsedBody as Record<string, unknown>).method;
    if (typeof m === 'string') return m;
  }
  if (Array.isArray(parsedBody) && parsedBody.length > 0) {
    return `batch(${parsedBody.length})`;
  }
  return undefined;
}

async function maybeUnwrapSseForJsonClient(res: Response, unwrapToJson: boolean): Promise<Response> {
  if (!unwrapToJson) return res;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream') || !res.body) {
    return res;
  }
  const text = await res.text();
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6).trim())
    .filter(Boolean);

  if (dataLines.length === 0) {
    return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  const parsedPayloads = dataLines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return line;
    }
  });
  const bodyObj = parsedPayloads.length === 1 ? parsedPayloads[0] : parsedPayloads;
  const headers = new Headers(res.headers);
  headers.set('Content-Type', 'application/json');
  headers.delete('Content-Length');
  return new Response(JSON.stringify(bodyObj), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function createMcpOptionsResponse(): Response {
  const res = new NextResponse(null, { status: 204 });
  applyMcpHeaders(res.headers, getOrCreateCorrelationId());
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
  const startMs = Date.now();
  const correlationId = getOrCreateCorrelationId(request);
  const endpoint = getMcpPathForTarget(serverTarget);
  const ip = getClientIp(request);
  const resourceMetadataUrl = getProtectedResourceMetadataUrlForRequest(request, serverTarget);

  let authInfo: AuthInfo | undefined;
  try {
    authInfo = await authenticateMcpHttpRequest(request, serverTarget);
  } catch (err) {
    const failureCategory = getAuthFailureCategory(err);
    const challenge = bearerAuthChallengeResponse(err, { resourceMetadataUrl });
    logMcpDiagnostic({
      correlationId,
      httpMethod: request.method,
      endpoint,
      httpStatus: challenge.status,
      durationMs: Date.now() - startMs,
      serverTarget,
      authOutcome: 'rejected',
      failureCategory,
      authorizationResult: 'denied',
    });
    return finalizeResponse(challenge, correlationId);
  }

  if (!authInfo && shouldRequireAuthAllMcpRequests(serverTarget, opts.requireAuthAllRequests)) {
    const challenge = bearerAuthChallengeResponse(
      new OAuthError(OAuthErrorCode.InvalidToken, 'Authentication required'),
      { resourceMetadataUrl }
    );
    logMcpDiagnostic({
      correlationId,
      httpMethod: request.method,
      endpoint,
      httpStatus: challenge.status,
      durationMs: Date.now() - startMs,
      serverTarget,
      authOutcome: 'anonymous',
      failureCategory: 'MISSING_BEARER_TOKEN',
      authorizationResult: 'challenge',
    });
    return finalizeResponse(challenge, correlationId);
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
    applyMcpHeaders(res.headers, correlationId, rl);
    res.headers.set('Retry-After', String(rl.retryAfter));
    logMcpDiagnostic({
      correlationId,
      httpMethod: request.method,
      endpoint,
      httpStatus: 429,
      durationMs: Date.now() - startMs,
      serverTarget,
      authOutcome: authInfo ? 'authenticated' : 'anonymous',
      failureCategory: 'RATE_LIMITED',
      authorizationResult: 'denied',
    });
    return res;
  }

  let parsedBody: unknown;
  let forwardRequest = request;
  let jsonRpcMethod: string | undefined;
  let unwrapSseToJson = false;

  if (request.method === 'POST') {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredSize = Number(contentLengthHeader);
      if (Number.isFinite(declaredSize) && declaredSize > maxBodyBytes) {
        logMcpDiagnostic({
          correlationId,
          httpMethod: request.method,
          endpoint,
          httpStatus: 413,
          durationMs: Date.now() - startMs,
          serverTarget,
          authOutcome: authInfo ? 'authenticated' : 'anonymous',
          failureCategory: 'PAYLOAD_TOO_LARGE',
        });
        return finalizeResponse(
          NextResponse.json(
            {
              jsonrpc: '2.0',
              error: { code: -32600, message: 'Request payload exceeds 1 MiB limit.' },
              id: null,
            },
            { status: 413 }
          ),
          correlationId,
          rl
        );
      }
    }

    const rawText = await request.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBodyBytes) {
      logMcpDiagnostic({
        correlationId,
        httpMethod: request.method,
        endpoint,
        httpStatus: 413,
        durationMs: Date.now() - startMs,
        serverTarget,
        authOutcome: authInfo ? 'authenticated' : 'anonymous',
        failureCategory: 'PAYLOAD_TOO_LARGE',
      });
      return finalizeResponse(
        NextResponse.json(
          {
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Request payload exceeds 1 MiB limit.' },
            id: null,
          },
          { status: 413 }
        ),
        correlationId,
        rl
      );
    }

    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      parsedBody = undefined;
    }
    jsonRpcMethod = extractJsonRpcMethod(parsedBody);

    // Ensure Streamable HTTP compatibility for MCP clients that send `Accept: application/json`,
    // `Accept: */*`, or omit `Accept` on JSON-RPC POST / notifications/initialized calls.
    const rawAccept = request.headers.get('accept') || '';
    const clientWantsSse = /\btext\/event-stream\b/i.test(rawAccept);
    const clientAcceptsJsonOrAny =
      !rawAccept.trim() || /\bapplication\/json\b/i.test(rawAccept) || /\*\/\*/.test(rawAccept);
    const forwardHeaders = new Headers(request.headers);
    if (!clientWantsSse && clientAcceptsJsonOrAny) {
      forwardHeaders.set('accept', 'application/json, text/event-stream');
      unwrapSseToJson = /\bapplication\/json\b/i.test(rawAccept) || !rawAccept.trim();
    }

    forwardRequest = new Request(request.url, {
      method: request.method,
      headers: forwardHeaders,
      body: rawText,
    });

    if (Array.isArray(parsedBody) && parsedBody.length > 10) {
      logMcpDiagnostic({
        correlationId,
        httpMethod: request.method,
        endpoint,
        httpStatus: 400,
        durationMs: Date.now() - startMs,
        serverTarget,
        authOutcome: authInfo ? 'authenticated' : 'anonymous',
        jsonRpcMethod,
      });
      return finalizeResponse(
        NextResponse.json(
          {
            jsonrpc: '2.0',
            error: { code: -32600, message: 'JSON-RPC batch size cannot exceed 10 requests.' },
            id: null,
          },
          { status: 400 }
        ),
        correlationId,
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
        logMcpDiagnostic({
          correlationId,
          httpMethod: request.method,
          endpoint,
          httpStatus: challenge.status,
          durationMs: Date.now() - startMs,
          serverTarget,
          authOutcome: 'anonymous',
          failureCategory: 'MISSING_BEARER_TOKEN',
          authorizationResult: 'challenge',
          jsonRpcMethod: `tools/call:${calledTool}`,
        });
        return finalizeResponse(challenge, correlationId, rl);
      }

      if (authInfo && opts.isForbiddenToolForPrincipal(calledTool, authInfo)) {
        const principal = authInfo.extra?.principal as { userId?: string; role?: string } | undefined;
        logger.security(`[MCP Gateway:${serverTarget}] Denied unauthorized tool invocation`, {
          toolName: calledTool,
          userId: principal?.userId,
          role: principal?.role,
          ip,
        });
        logMcpDiagnostic({
          correlationId,
          httpMethod: request.method,
          endpoint,
          httpStatus: 403,
          durationMs: Date.now() - startMs,
          serverTarget,
          authOutcome: 'authenticated',
          failureCategory: 'INSUFFICIENT_ROLE',
          authorizationResult: 'denied',
          jsonRpcMethod: `tools/call:${calledTool}`,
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
          correlationId,
          rl
        );
      }
    }
  }

  try {
    const rawMcpResponse = await handler.fetch(forwardRequest, {
      authInfo,
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    });
    const mcpResponse = await maybeUnwrapSseForJsonClient(rawMcpResponse, unwrapSseToJson);
    logMcpDiagnostic({
      correlationId,
      httpMethod: request.method,
      endpoint,
      httpStatus: mcpResponse.status,
      durationMs: Date.now() - startMs,
      serverTarget,
      authOutcome: authInfo ? 'authenticated' : 'anonymous',
      authorizationResult: mcpResponse.status < 400 ? 'allowed' : 'denied',
      jsonRpcMethod,
    });
    return finalizeResponse(mcpResponse, correlationId, rl);
  } catch (err) {
    logger.error(`[MCP Route:${serverTarget}] Unhandled transport error`, err);
    logMcpDiagnostic({
      correlationId,
      httpMethod: request.method,
      endpoint,
      httpStatus: 500,
      durationMs: Date.now() - startMs,
      serverTarget,
      authOutcome: authInfo ? 'authenticated' : 'anonymous',
      failureCategory: 'INTERNAL_SERVER_ERROR',
      jsonRpcMethod,
    });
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
      correlationId,
      rl
    );
  }
}
