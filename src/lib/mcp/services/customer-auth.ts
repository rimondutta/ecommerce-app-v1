import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import * as z from 'zod/v4';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { CustomerOtpChallenge } from '@/models/McpOAuth';
import { sendCustomerOtpEmail } from '@/lib/nodemailer';
import { validateApprovedProfileImageUrl } from '@/lib/imageUrlValidator';
import { CUSTOMER_MCP_SCOPES, type McpPrincipal } from '@/lib/mcp/context';
import { issueMcpAccessToken, sha256Hex } from '@/lib/mcp/oauth';
import {
  CustomerEmailOnlyInputSchema,
  StartCustomerLoginInputSchema,
  StartCustomerRegistrationInputSchema,
  UpdateMyProfileInputSchema,
  VerifyCustomerLoginInputSchema,
  VerifyCustomerRegistrationInputSchema,
  sanitizeUntrustedCatalogText,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Starts customer signup by emailing a single-use 6-digit OTP.
 * Active User account is NOT created until verify_customer_registration succeeds.
 */
export async function startCustomerRegistrationService(
  rawInput: z.infer<typeof StartCustomerRegistrationInputSchema>
) {
  await dbConnectHelper();
  const input = StartCustomerRegistrationInputSchema.parse(rawInput);

  const existingUser = await User.findOne({ email: input.email }).select('_id').lean();
  if (existingUser) {
    throw new McpDomainError(
      'CONFLICT',
      'An account with this email already exists. Please use start_customer_login instead.',
      409
    );
  }

  const existingPending = (await CustomerOtpChallenge.findOne({
    email: input.email,
    purpose: 'register',
    consumed: false,
    expiresAt: { $gt: new Date() },
  }).lean()) as { lastSentAt?: Date } | null;

  if (existingPending?.lastSentAt) {
    const elapsedMs = Date.now() - new Date(existingPending.lastSentAt).getTime();
    if (elapsedMs < OTP_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000);
      throw new McpDomainError(
        'RATE_LIMIT_EXCEEDED',
        `Verification code already sent. Please wait ${waitSec} seconds before requesting another.`,
        429,
        { retryAfterSeconds: waitSec }
      );
    }
  }

  const passwordHash = await bcrypt.hash(input.password, 12);
  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = sha256Hex(otp);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  await CustomerOtpChallenge.deleteMany({ email: input.email, purpose: 'register' });
  await CustomerOtpChallenge.create({
    email: input.email,
    purpose: 'register',
    name: input.name,
    phone: input.phone || undefined,
    passwordHash,
    otpHash,
    attempts: 0,
    lastSentAt: new Date(),
    consumed: false,
    expiresAt,
  });

  const mailRes = await sendCustomerOtpEmail({
    toEmail: input.email,
    toName: input.name,
    otp,
    purpose: 'register',
  });

  await AuditLog.create({
    category: 'auth',
    action: 'customer_registration_started',
    actorId: input.email,
    actorRole: 'customer',
    targetType: 'CustomerOtpChallenge',
    targetId: input.email,
    newValue: { emailDelivered: mailRes.success },
    source: 'mcp_customer',
  }).catch(() => undefined);

  return {
    status: 'pending_verification',
    email: input.email,
    verificationChannel: 'email',
    emailDispatched: mailRes.success,
    expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
    message: mailRes.success
      ? `A 6-digit verification code was sent to ${input.email}. Submit verify_customer_registration with the code to activate your customer account.`
      : 'Registration challenge created, but SMTP email delivery is unavailable on this environment. Verify SMTP configuration before completing live email verification.',
  };
}

/**
 * Verifies the 6-digit email OTP and atomically creates a verified `customer` account
 * (hardcoded `role: 'customer'`, never grants admin role or `mcp:admin` scope).
 */
export async function verifyCustomerRegistrationService(
  rawInput: z.infer<typeof VerifyCustomerRegistrationInputSchema>,
  origin: string
) {
  await dbConnectHelper();
  const input = VerifyCustomerRegistrationInputSchema.parse(rawInput);

  const existingUser = await User.findOne({ email: input.email }).select('_id').lean();
  if (existingUser) {
    throw new McpDomainError('CONFLICT', 'This email is already registered.', 409);
  }

  const challenge = (await CustomerOtpChallenge.findOne({
    email: input.email,
    purpose: 'register',
    consumed: false,
    expiresAt: { $gt: new Date() },
  }).lean()) as {
    _id: { toString(): string };
    name?: string;
    phone?: string;
    passwordHash?: string;
    otpHash: string;
    attempts: number;
  } | null;

  if (!challenge || !challenge.passwordHash) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'No active registration verification code found. Please call start_customer_registration or resend_registration_otp.',
      400
    );
  }

  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    await CustomerOtpChallenge.updateOne({ _id: challenge._id }, { $set: { consumed: true } });
    throw new McpDomainError(
      'RATE_LIMIT_EXCEEDED',
      'Too many invalid verification attempts. Please request a new verification code.',
      429
    );
  }

  const candidateHash = sha256Hex(input.otp);
  if (!timingSafeHexEqual(candidateHash, challenge.otpHash)) {
    await CustomerOtpChallenge.updateOne({ _id: challenge._id }, { $inc: { attempts: 1 } });
    throw new McpDomainError('UNAUTHORIZED', 'Invalid verification code.', 401);
  }

  // Atomically consume OTP before creating account (prevents single-use replay under concurrency)
  const consumedChallenge = await CustomerOtpChallenge.findOneAndUpdate(
    { _id: challenge._id, consumed: false },
    { $set: { consumed: true } },
    { new: true }
  );
  if (!consumedChallenge) {
    throw new McpDomainError('CONFLICT', 'Verification code has already been used.', 409);
  }

  const createdUser = await User.create({
    name: challenge.name || 'Customer',
    email: input.email,
    password: challenge.passwordHash,
    phone: challenge.phone,
    isVerified: true,
    role: 'customer', // Security invariant: customer registration strictly locks role to customer
  });

  const issued = await issueMcpAccessToken({
    userId: createdUser._id.toString(),
    email: createdUser.email,
    role: 'customer',
    scopes: [...CUSTOMER_MCP_SCOPES],
    clientId: 'mcp-customer-self-service',
    origin,
    serverTarget: 'customer',
    authMethod: 'customer_otp_token',
  });

  await AuditLog.create({
    category: 'auth',
    action: 'customer_registration_verified',
    actorId: createdUser._id.toString(),
    actorRole: 'customer',
    targetType: 'User',
    targetId: createdUser._id.toString(),
    newValue: { email: createdUser.email, role: 'customer', isVerified: true },
    source: 'mcp_customer',
  });

  return {
    registered: true,
    verified: true,
    role: 'customer',
    userId: createdUser._id.toString(),
    name: sanitizeUntrustedCatalogText(createdUser.name, 100),
    email: createdUser.email,
    accessToken: issued.accessToken,
    tokenType: issued.tokenType,
    expiresIn: issued.expiresIn,
    scope: issued.scope,
    note: 'Include this Bearer token in Authorization header or authenticate via OAuth 2.1 to access shopping, cart, and order tools.',
  };
}

export async function getRegistrationStatusService(
  rawInput: z.infer<typeof CustomerEmailOnlyInputSchema>
) {
  await dbConnectHelper();
  const input = CustomerEmailOnlyInputSchema.parse(rawInput);

  const user = (await User.findOne({ email: input.email })
    .select('_id isVerified role')
    .lean()) as { _id: unknown; isVerified?: boolean; role?: string } | null;

  if (user) {
    return {
      email: input.email,
      status: 'registered',
      verified: user.isVerified !== false,
    };
  }

  const pending = (await CustomerOtpChallenge.findOne({
    email: input.email,
    purpose: 'register',
    consumed: false,
    expiresAt: { $gt: new Date() },
  })
    .select('expiresAt lastSentAt attempts')
    .lean()) as { expiresAt: Date; lastSentAt?: Date; attempts: number } | null;

  if (!pending) {
    return {
      email: input.email,
      status: 'not_started',
      verified: false,
    };
  }

  const cooldownRemainingSeconds = pending.lastSentAt
    ? Math.max(
        0,
        Math.ceil((OTP_RESEND_COOLDOWN_MS - (Date.now() - new Date(pending.lastSentAt).getTime())) / 1000)
      )
    : 0;

  return {
    email: input.email,
    status: 'pending_verification',
    verified: false,
    expiresAt: pending.expiresAt,
    resendCooldownSeconds: cooldownRemainingSeconds,
    attemptsRemaining: Math.max(0, MAX_OTP_ATTEMPTS - (pending.attempts || 0)),
  };
}

export async function resendRegistrationOtpService(
  rawInput: z.infer<typeof CustomerEmailOnlyInputSchema>
) {
  await dbConnectHelper();
  const input = CustomerEmailOnlyInputSchema.parse(rawInput);

  const existingUser = await User.findOne({ email: input.email }).select('_id').lean();
  if (existingUser) {
    throw new McpDomainError('CONFLICT', 'Account is already registered and verified.', 409);
  }

  const pending = (await CustomerOtpChallenge.findOne({
    email: input.email,
    purpose: 'register',
    consumed: false,
    expiresAt: { $gt: new Date() },
  }).lean()) as { _id: unknown; name?: string; lastSentAt?: Date } | null;

  if (!pending) {
    throw new McpDomainError(
      'NOT_FOUND',
      'No active pending registration found. Please call start_customer_registration first.',
      404
    );
  }

  if (pending.lastSentAt) {
    const elapsedMs = Date.now() - new Date(pending.lastSentAt).getTime();
    if (elapsedMs < OTP_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000);
      throw new McpDomainError(
        'RATE_LIMIT_EXCEEDED',
        `Please wait ${waitSec} seconds before resending verification code.`,
        429,
        { retryAfterSeconds: waitSec }
      );
    }
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const mailRes = await sendCustomerOtpEmail({
    toEmail: input.email,
    toName: pending.name || 'Customer',
    otp,
    purpose: 'register',
  });

  await CustomerOtpChallenge.updateOne(
    { _id: pending._id },
    {
      $set: {
        otpHash: sha256Hex(otp),
        attempts: 0,
        lastSentAt: new Date(),
        expiresAt: new Date(Date.now() + OTP_TTL_MS),
      },
    }
  );

  return {
    resent: true,
    email: input.email,
    emailDispatched: mailRes.success,
    expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
  };
}

/**
 * Initiates customer login on Customer MCP:
 * - If password is provided: validates bcrypt hash against existing account and issues Customer MCP token (never admin scopes).
 * - If password is omitted / mode='otp': sends a 6-digit single-use OTP to the existing email.
 */
export async function startCustomerLoginService(
  rawInput: z.infer<typeof StartCustomerLoginInputSchema>,
  origin: string
) {
  await dbConnectHelper();
  const input = StartCustomerLoginInputSchema.parse(rawInput);

  const user = (await User.findOne({ email: input.email })
    .select('+password name email role phone isVerified isDisabled')
    .lean()) as {
    _id: { toString(): string };
    name?: string;
    email: string;
    password?: string;
    role?: string;
    isVerified?: boolean;
    isDisabled?: boolean;
  } | null;

  if (input.password && input.mode !== 'otp') {
    if (!user || !user.password || user.isDisabled) {
      throw new McpDomainError('UNAUTHORIZED', 'Invalid email or password.', 401);
    }
    const validPassword = await bcrypt.compare(input.password, user.password);
    if (!validPassword) {
      throw new McpDomainError('UNAUTHORIZED', 'Invalid email or password.', 401);
    }

    // Even if user is staff in web dashboard, Customer MCP ONLY issues customer scopes & role='customer'
    const issued = await issueMcpAccessToken({
      userId: user._id.toString(),
      email: user.email,
      role: 'customer',
      scopes: [...CUSTOMER_MCP_SCOPES],
      clientId: 'mcp-customer-login',
      origin,
      serverTarget: 'customer',
      authMethod: 'customer_otp_token',
    });

    return {
      authenticated: true,
      method: 'password',
      userId: user._id.toString(),
      name: sanitizeUntrustedCatalogText(user.name, 100),
      email: user.email,
      role: 'customer',
      accessToken: issued.accessToken,
      tokenType: issued.tokenType,
      expiresIn: issued.expiresIn,
      scope: issued.scope,
    };
  }

  // Email OTP login mode (generic response style prevents enumeration when account doesn't exist or is disabled)
  if (!user || user.isDisabled) {
    return {
      authenticated: false,
      status: 'otp_sent_if_registered',
      email: input.email,
      message: 'If this email is registered, a 6-digit sign-in code has been sent.',
    };
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  await CustomerOtpChallenge.deleteMany({ email: input.email, purpose: 'login' });
  await CustomerOtpChallenge.create({
    email: input.email,
    purpose: 'login',
    name: user.name,
    otpHash: sha256Hex(otp),
    attempts: 0,
    lastSentAt: new Date(),
    consumed: false,
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
  });

  const mailRes = await sendCustomerOtpEmail({
    toEmail: user.email,
    toName: user.name || 'Customer',
    otp,
    purpose: 'login',
  });

  return {
    authenticated: false,
    status: 'otp_sent_if_registered',
    email: input.email,
    emailDispatched: mailRes.success,
    expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
    message: 'If this email is registered, a 6-digit sign-in code has been sent. Complete sign-in via verify_customer_login.',
  };
}

export async function verifyCustomerLoginService(
  rawInput: z.infer<typeof VerifyCustomerLoginInputSchema>,
  origin: string
) {
  await dbConnectHelper();
  const input = VerifyCustomerLoginInputSchema.parse(rawInput);

  const challenge = (await CustomerOtpChallenge.findOne({
    email: input.email,
    purpose: 'login',
    consumed: false,
    expiresAt: { $gt: new Date() },
  }).lean()) as {
    _id: { toString(): string };
    otpHash: string;
    attempts: number;
  } | null;

  if (!challenge) {
    throw new McpDomainError('UNAUTHORIZED', 'Invalid or expired login code.', 401);
  }

  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    await CustomerOtpChallenge.updateOne({ _id: challenge._id }, { $set: { consumed: true } });
    throw new McpDomainError('RATE_LIMIT_EXCEEDED', 'Too many failed login code attempts.', 429);
  }

  if (!timingSafeHexEqual(sha256Hex(input.otp), challenge.otpHash)) {
    await CustomerOtpChallenge.updateOne({ _id: challenge._id }, { $inc: { attempts: 1 } });
    throw new McpDomainError('UNAUTHORIZED', 'Invalid or expired login code.', 401);
  }

  const consumed = await CustomerOtpChallenge.findOneAndUpdate(
    { _id: challenge._id, consumed: false },
    { $set: { consumed: true } },
    { new: true }
  );
  if (!consumed) {
    throw new McpDomainError('UNAUTHORIZED', 'Login code has already been used.', 401);
  }

  const user = (await User.findOne({ email: input.email })
    .select('name email isDisabled')
    .lean()) as { _id: { toString(): string }; name?: string; email: string; isDisabled?: boolean } | null;

  if (!user || user.isDisabled) {
    throw new McpDomainError('UNAUTHORIZED', 'Account not found or disabled.', 401);
  }

  const issued = await issueMcpAccessToken({
    userId: user._id.toString(),
    email: user.email,
    role: 'customer',
    scopes: [...CUSTOMER_MCP_SCOPES],
    clientId: 'mcp-customer-otp-login',
    origin,
    serverTarget: 'customer',
    authMethod: 'customer_otp_token',
  });

  return {
    authenticated: true,
    method: 'otp',
    userId: user._id.toString(),
    name: sanitizeUntrustedCatalogText(user.name, 100),
    email: user.email,
    role: 'customer',
    accessToken: issued.accessToken,
    tokenType: issued.tokenType,
    expiresIn: issued.expiresIn,
    scope: issued.scope,
  };
}

export async function updateMyProfileService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof UpdateMyProfileInputSchema>
) {
  await dbConnectHelper();
  const input = UpdateMyProfileInputSchema.parse(rawInput);

  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.phone !== undefined) patch.phone = input.phone;
  if (input.image !== undefined) {
    const check = validateApprovedProfileImageUrl(input.image);
    if (!check.valid || !check.url) {
      throw new McpDomainError('INVALID_INPUT', check.error || 'Image URL is not permitted.', 400);
    }
    patch.image = check.url;
  }

  if (Object.keys(patch).length === 0) {
    throw new McpDomainError('INVALID_INPUT', 'Provide at least one profile field to update.', 400);
  }

  const updated = (await User.findByIdAndUpdate(
    principal.userId,
    { $set: patch },
    { new: true }
  )
    .select('name email phone image isVerified')
    .lean()) as {
    _id: { toString(): string };
    name?: string;
    email: string;
    phone?: string;
    image?: string;
    isVerified?: boolean;
  } | null;

  if (!updated) {
    throw new McpDomainError('NOT_FOUND', 'User profile not found.', 404);
  }

  return {
    updated: true,
    userId: String(updated._id),
    name: sanitizeUntrustedCatalogText(updated.name, 100),
    email: updated.email,
    phone: updated.phone || null,
    image: updated.image || null,
    isVerified: Boolean(updated.isVerified),
  };
}

async function dbConnectHelper() {
  await connectToDatabase();
}
