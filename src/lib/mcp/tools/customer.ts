import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  enforceContextRateLimit,
  requireCustomerPrincipal,
} from '@/lib/mcp/context';
import {
  CustomerEmailOnlyInputSchema,
  CustomerOrdersListInputSchema,
  OrderIdInputSchema,
  StartCustomerLoginInputSchema,
  StartCustomerRegistrationInputSchema,
  UpdateMyProfileInputSchema,
  VerifyCustomerLoginInputSchema,
  VerifyCustomerRegistrationInputSchema,
} from '@/lib/mcp/schemas';
import {
  getMyProfileService,
  getMyOrdersService,
  getMyOrderService,
} from '@/lib/mcp/services/orders';
import {
  getRegistrationStatusService,
  resendRegistrationOtpService,
  startCustomerLoginService,
  startCustomerRegistrationService,
  updateMyProfileService,
  verifyCustomerLoginService,
  verifyCustomerRegistrationService,
} from '@/lib/mcp/services/customer-auth';
import { resolveCanonicalOrigin } from '@/lib/mcp/oauth';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';

const EmptyInputSchema = z.object({});

/**
 * Registers public customer onboarding & login tools (strictly customer-role locked, zero admin privileges).
 */
export function registerCustomerAuthTools(server: McpServer): void {
  server.registerTool(
    'start_customer_registration',
    {
      title: 'Start Customer Account Registration',
      description:
        'Initiates registration for a new normal customer account by sending a 6-digit email verification code. Never creates an active account before OTP verification.',
      inputSchema: StartCustomerRegistrationInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof StartCustomerRegistrationInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'oauth');
        return toToolSuccessResult(await startCustomerRegistrationService(args));
      } catch (err) {
        return toToolErrorResult(err, 'start_customer_registration');
      }
    }
  );

  server.registerTool(
    'verify_customer_registration',
    {
      title: 'Verify Customer Registration OTP',
      description:
        'Verifies the 6-digit email verification code, creates the verified ToyHourse customer account, and returns a scoped customer access token.',
      inputSchema: VerifyCustomerRegistrationInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof VerifyCustomerRegistrationInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'oauth');
        const origin = resolveCanonicalOrigin(ctx?.http?.req);
        return toToolSuccessResult(await verifyCustomerRegistrationService(args, origin));
      } catch (err) {
        return toToolErrorResult(err, 'verify_customer_registration');
      }
    }
  );

  server.registerTool(
    'get_registration_status',
    {
      title: 'Get Customer Registration Status',
      description: 'Checks whether an email registration is not started, pending verification, or registered.',
      inputSchema: CustomerEmailOnlyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof CustomerEmailOnlyInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'public');
        return toToolSuccessResult(await getRegistrationStatusService(args));
      } catch (err) {
        return toToolErrorResult(err, 'get_registration_status');
      }
    }
  );

  server.registerTool(
    'resend_registration_otp',
    {
      title: 'Resend Customer Verification Code',
      description: 'Resends a fresh 6-digit email verification code (rate limited with 60s cooldown).',
      inputSchema: CustomerEmailOnlyInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof CustomerEmailOnlyInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'oauth');
        return toToolSuccessResult(await resendRegistrationOtpService(args));
      } catch (err) {
        return toToolErrorResult(err, 'resend_registration_otp');
      }
    }
  );

  server.registerTool(
    'start_customer_login',
    {
      title: 'Start Customer Sign-In',
      description:
        'Authenticates an existing ToyHourse customer via password or sends a single-use 6-digit sign-in code to their verified email.',
      inputSchema: StartCustomerLoginInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof StartCustomerLoginInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'oauth');
        const origin = resolveCanonicalOrigin(ctx?.http?.req);
        return toToolSuccessResult(await startCustomerLoginService(args, origin));
      } catch (err) {
        return toToolErrorResult(err, 'start_customer_login');
      }
    }
  );

  server.registerTool(
    'verify_customer_login',
    {
      title: 'Verify Customer Sign-In OTP',
      description: 'Completes customer OTP sign-in and issues a short-lived Customer MCP Bearer token.',
      inputSchema: VerifyCustomerLoginInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof VerifyCustomerLoginInputSchema>, ctx: ServerContext) => {
      try {
        await enforceContextRateLimit(ctx, 'oauth');
        const origin = resolveCanonicalOrigin(ctx?.http?.req);
        return toToolSuccessResult(await verifyCustomerLoginService(args, origin));
      } catch (err) {
        return toToolErrorResult(err, 'verify_customer_login');
      }
    }
  );
}

/**
 * Registers authenticated customer profile & order history tools.
 */
export function registerCustomerTools(server: McpServer): void {
  server.registerTool(
    'get_my_profile',
    {
      title: 'Get Authenticated Customer Profile',
      description:
        'Get the verified authenticated customer profile (never exposes password hashes or sensitive tokens).',
      inputSchema: EmptyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof EmptyInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:customer:profile');
        await enforceContextRateLimit(ctx, 'customer');
        return toToolSuccessResult(await getMyProfileService(principal));
      } catch (err) {
        return toToolErrorResult(err, 'get_my_profile');
      }
    }
  );

  server.registerTool(
    'update_my_profile',
    {
      title: 'Update Authenticated Customer Profile',
      description: 'Update the authenticated customer name, phone, or approved HTTPS avatar URL.',
      inputSchema: UpdateMyProfileInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof UpdateMyProfileInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:customer:profile');
        await enforceContextRateLimit(ctx, 'write');
        return toToolSuccessResult(await updateMyProfileService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'update_my_profile');
      }
    }
  );

  server.registerTool(
    'get_my_orders',
    {
      title: 'List My Orders',
      description:
        'List orders placed by the authenticated customer with optional fulfillment status filtering and pagination.',
      inputSchema: CustomerOrdersListInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof CustomerOrdersListInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:customer:orders');
        await enforceContextRateLimit(ctx, 'customer');
        return toToolSuccessResult(await getMyOrdersService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'get_my_orders');
      }
    }
  );

  server.registerTool(
    'get_my_order',
    {
      title: 'Get My Order',
      description:
        'Retrieve full order summary for a specific order owned by the authenticated customer.',
      inputSchema: OrderIdInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireCustomerPrincipal(ctx, 'mcp:customer:orders');
        await enforceContextRateLimit(ctx, 'customer');
        return toToolSuccessResult(await getMyOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'get_my_order');
      }
    }
  );
}
