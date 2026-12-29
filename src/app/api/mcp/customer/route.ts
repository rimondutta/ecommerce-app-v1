import {
  CUSTOMER_MCP_MAX_BODY_BYTES,
  CUSTOMER_PROTECTED_TOOLS,
  toyHourseCustomerMcpHandler,
} from '@/lib/mcp/servers/customer-server';
import { createMcpOptionsResponse, executeMcpHttpGateway } from '@/lib/mcp/http-gateway';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function OPTIONS() {
  return createMcpOptionsResponse();
}

async function handleCustomerMcp(request: Request): Promise<Response> {
  return executeMcpHttpGateway({
    request,
    serverTarget: 'customer',
    handler: toyHourseCustomerMcpHandler,
    maxBodyBytes: CUSTOMER_MCP_MAX_BODY_BYTES,
    requireAuthAllRequests: false,
    isProtectedTool: (toolName) => CUSTOMER_PROTECTED_TOOLS.has(toolName),
    isForbiddenToolForPrincipal: (toolName) =>
      toolName.startsWith('admin_') || toolName === 'get_low_stock_products',
  });
}

export async function POST(request: Request) {
  return handleCustomerMcp(request);
}

export async function GET(request: Request) {
  return handleCustomerMcp(request);
}

export async function DELETE(request: Request) {
  return handleCustomerMcp(request);
}
