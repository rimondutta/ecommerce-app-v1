import crypto from 'node:crypto';
import { logger } from '@/lib/logger';
import type { McpServerTarget } from '@/lib/mcp/context';

export type McpAuthFailureCategory =
  | 'INVALID_ISSUER'
  | 'INVALID_AUDIENCE'
  | 'INVALID_SERVER_TARGET'
  | 'INVALID_SCOPE'
  | 'TOKEN_REVOKED'
  | 'ACCOUNT_DISABLED'
  | 'INSUFFICIENT_ROLE'
  | 'MISSING_BEARER_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'INVALID_SIGNATURE'
  | 'INVALID_TOKEN_CLAIMS'
  | 'MALFORMED_AUTHORIZATION_HEADER';

export interface McpDiagnosticEvent {
  correlationId: string;
  httpMethod: string;
  endpoint: string;
  httpStatus: number;
  durationMs: number;
  serverTarget: McpServerTarget;
  authOutcome: 'authenticated' | 'anonymous' | 'rejected' | 'not_applicable';
  failureCategory?: McpAuthFailureCategory | string;
  resourceValidation?: 'valid' | 'invalid' | 'defaulted' | 'not_provided';
  scopeValidation?: 'valid' | 'rejected' | 'not_provided';
  authorizationResult?: 'allowed' | 'denied' | 'challenge';
  jsonRpcMethod?: string;
}

export function getOrCreateCorrelationId(req?: Request): string {
  const existing =
    req?.headers.get('x-request-id')?.trim() || req?.headers.get('x-vercel-id')?.trim();
  if (existing && existing.length <= 128) {
    return existing;
  }
  return crypto.randomUUID();
}

export function logMcpDiagnostic(event: McpDiagnosticEvent): void {
  const payload = {
    correlationId: event.correlationId,
    method: event.httpMethod,
    endpoint: event.endpoint,
    status: event.httpStatus,
    durationMs: event.durationMs,
    serverTarget: event.serverTarget,
    authOutcome: event.authOutcome,
    ...(event.failureCategory ? { failureCategory: event.failureCategory } : {}),
    ...(event.resourceValidation ? { resourceValidation: event.resourceValidation } : {}),
    ...(event.scopeValidation ? { scopeValidation: event.scopeValidation } : {}),
    ...(event.authorizationResult ? { authorizationResult: event.authorizationResult } : {}),
    ...(event.jsonRpcMethod ? { jsonRpcMethod: event.jsonRpcMethod } : {}),
  };

  if (event.httpStatus === 401 || event.httpStatus === 403 || event.failureCategory) {
    logger.security(`[MCP Diagnostic:${event.serverTarget}] Request rejected/challenged`, payload);
  } else if (event.httpStatus >= 500) {
    logger.error(`[MCP Diagnostic:${event.serverTarget}] Server failure`, payload);
  } else {
    logger.info(`[MCP Diagnostic:${event.serverTarget}] Request completed`, payload);
  }
}
