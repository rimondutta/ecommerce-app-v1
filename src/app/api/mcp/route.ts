import {
  MCP_MAX_REQUEST_BODY_BYTES,
  isAdminMcpTool,
  isProtectedMcpTool,
  isVerifiedAdminAuthInfo,
  toyHourseMcpHandler,
} from '@/lib/mcp/server';
import { createMcpOptionsResponse, executeMcpHttpGateway } from '@/lib/mcp/http-gateway';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function OPTIONS() {
  return createMcpOptionsResponse();
}

async function handleMcpRequest(request: Request): Promise<Response> {
  return executeMcpHttpGateway({
    request,
    serverTarget: 'legacy',
    handler: toyHourseMcpHandler,
    maxBodyBytes: MCP_MAX_REQUEST_BODY_BYTES,
    requireAuthAllRequests: false,
    isProtectedTool: isProtectedMcpTool,
    isForbiddenToolForPrincipal: (toolName, authInfo) =>
      isAdminMcpTool(toolName) && !isVerifiedAdminAuthInfo(authInfo),
  });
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
