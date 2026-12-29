import type { CallToolResult } from '@modelcontextprotocol/server';
import { logger } from '@/lib/logger';

export type McpDomainErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'OUT_OF_STOCK'
  | 'INSUFFICIENT_INVENTORY'
  | 'ORDER_NOT_FOUND'
  | 'PAYMENT_VERIFICATION_FAILED'
  | 'DATABASE_UNAVAILABLE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'DUPLICATE_ORDER'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export class McpDomainError extends Error {
  public readonly code: McpDomainErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: McpDomainErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'McpDomainError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const SENSITIVE_PATTERNS = [
  /mongodb(\+srv)?:\/\/[^\s]+/gi,
  /at\s+[^\s]+\s+\([^)]+\)/gi,
  /[A-Z]:\\[^\s]+/g,
  /\/(?:Users|home|var|app|src|node_modules)\/[^\s]+/g,
  /(?:NEXTAUTH_SECRET|MONGODB_URI|UPSTASH_REDIS|CLOUDINARY|MCP_JWT_SECRET)/gi,
];

/**
 * Strips any accidental file paths, URIs, credentials, or stack traces from error messages.
 */
export function sanitizeErrorMessage(raw: string): string {
  let clean = (raw || 'An unexpected error occurred').trim();
  for (const pattern of SENSITIVE_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  return clean.slice(0, 300);
}

/**
 * Maps internal Mongoose / domain errors to standardized, safe MCP errors.
 */
export function normalizeMcpError(err: unknown): McpDomainError {
  if (err instanceof McpDomainError) {
    return err;
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const lower = rawMsg.toLowerCase();

  if (lower.includes('unauthorized') || lower.includes('authentication required')) {
    return new McpDomainError('UNAUTHORIZED', 'Authentication is required for this operation.', 401);
  }
  if (lower.includes('forbidden') || lower.includes('admin privileges')) {
    return new McpDomainError('FORBIDDEN', 'You do not have permission to perform this action.', 403);
  }
  if (lower.includes('insufficient stock') || lower.includes('out of stock') || lower.includes('sold out')) {
    return new McpDomainError('INSUFFICIENT_INVENTORY', sanitizeErrorMessage(rawMsg), 409);
  }
  if (lower.includes('order not found')) {
    return new McpDomainError('ORDER_NOT_FOUND', 'Order not found or not accessible.', 404);
  }
  if (lower.includes('product not found') || lower.includes('not found')) {
    return new McpDomainError('NOT_FOUND', sanitizeErrorMessage(rawMsg), 404);
  }
  if (lower.includes('payment') && (lower.includes('failed') || lower.includes('unavailable'))) {
    return new McpDomainError('PAYMENT_VERIFICATION_FAILED', sanitizeErrorMessage(rawMsg), 402);
  }
  if (lower.includes('duplicate') || lower.includes('idempotency')) {
    return new McpDomainError('DUPLICATE_ORDER', sanitizeErrorMessage(rawMsg), 409);
  }
  if (
    lower.includes('econnrefused') ||
    lower.includes('mongonetworkerror') ||
    lower.includes('server selection timed out') ||
    lower.includes('topology was destroyed')
  ) {
    return new McpDomainError(
      'DATABASE_UNAVAILABLE',
      'Store database is temporarily unavailable. Please try again shortly.',
      503
    );
  }
  if (lower.includes('validation') || lower.includes('invalid') || lower.includes('required')) {
    return new McpDomainError('INVALID_INPUT', sanitizeErrorMessage(rawMsg), 400);
  }

  return new McpDomainError('INTERNAL_ERROR', 'Internal server error while processing MCP request.', 500);
}

/**
 * Formats any caught error as a safe, structured MCP CallToolResult (`isError: true`).
 */
export function toToolErrorResult(err: unknown, toolName?: string): CallToolResult {
  const normalized = normalizeMcpError(err);

  if (normalized.code === 'INTERNAL_ERROR' || normalized.code === 'DATABASE_UNAVAILABLE') {
    logger.error(`[MCP Tool Error] ${toolName || 'unknown'}`, err, {
      errorCode: normalized.code,
    });
  } else {
    logger.warn(`[MCP Tool Rejected] ${toolName || 'unknown'}`, {
      errorCode: normalized.code,
      message: normalized.message,
    });
  }

  const payload: Record<string, unknown> = {
    error: true,
    code: normalized.code,
    message: normalized.message,
  };
  if (normalized.details) {
    payload.details = normalized.details;
  }

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

/** Helper to wrap successful JSON payloads cleanly for MCP tool responses. */
export function toToolSuccessResult<T extends Record<string, unknown>>(data: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data),
      },
    ],
    structuredContent: data,
  };
}
