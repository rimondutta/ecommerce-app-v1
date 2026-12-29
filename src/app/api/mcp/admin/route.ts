import {
  ADMIN_MCP_MAX_BODY_BYTES,
  isVerifiedAdminServerAuthInfo,
  toyHourseAdminMcpHandler,
} from '@/lib/mcp/servers/admin-server';
import { createMcpOptionsResponse, executeMcpHttpGateway } from '@/lib/mcp/http-gateway';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function OPTIONS() {
  return createMcpOptionsResponse();
}

async function handleAdminMcp(request: Request): Promise<Response> {
  return executeMcpHttpGateway({
    request,
    serverTarget: 'admin',
    handler: toyHourseAdminMcpHandler,
    maxBodyBytes: ADMIN_MCP_MAX_BODY_BYTES,
    requireAuthAllRequests: true, // Strictly require verified admin Bearer JWT for ALL Admin MCP calls
    isProtectedTool: () => true,
    isForbiddenToolForPrincipal: (_toolName, authInfo) => !isVerifiedAdminServerAuthInfo(authInfo),
  });
}

export async function POST(request: Request) {
  return handleAdminMcp(request);
}

export async function GET(request: Request) {
  return handleAdminMcp(request);
}

export async function DELETE(request: Request) {
  return handleAdminMcp(request);
}
