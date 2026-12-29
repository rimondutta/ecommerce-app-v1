/**
 * POST /api/auth/reset-password
 *
 * Accepts the single-use reset token (from verify-reset-otp) and a new password.
 * Verifies the JWT signature, issuer, audience, purpose claim, AND atomically consumes
 * the stored `resetTokenNonceHash` in MongoDB so the token can NEVER be replayed
 * concurrently or sequentially.
 */
import { NextResponse } from 'next/server';
import { createHash } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { getJwtSecret, RESET_JWT_AUDIENCE, RESET_JWT_ISSUER } from '@/lib/jwt-secret';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';

export async function POST(req: Request) {
  const cors = getCorsHeaders(req, 'POST, OPTIONS');
  try {
    const rateResult = await checkRateLimit(`route:reset_password:${getClientIp(req)}`, 'auth');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult, cors);
    }

    const body = await req.json();
    const { resetToken, newPassword } = body;

    if (!resetToken || typeof resetToken !== 'string' || !newPassword || typeof newPassword !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Reset token and new password are required.' },
        { status: 400, headers: cors }
      );
    }

    if (newPassword.length < 8) {
      return NextResponse.json(
        { success: false, error: 'Password must be at least 8 characters.' },
        { status: 400, headers: cors }
      );
    }

    type ResetJwtPayload = import('jsonwebtoken').JwtPayload & {
      purpose?: string;
      id?: string;
      nonce?: string;
    };

    let payload: ResetJwtPayload | null = null;
    try {
      const decoded = jwt.verify(resetToken, getJwtSecret(), {
        issuer: RESET_JWT_ISSUER,
        audience: RESET_JWT_AUDIENCE,
      });
      if (typeof decoded === 'object' && decoded !== null) {
        payload = decoded as ResetJwtPayload;
      }
    } catch {
      return NextResponse.json(
        { success: false, error: 'Reset link has expired or is invalid. Please request a new one.' },
        { status: 401, headers: cors }
      );
    }

    if (!payload || payload.purpose !== 'password_reset' || !payload.id || !payload.nonce) {
      return NextResponse.json(
        { success: false, error: 'Invalid token.' },
        { status: 401, headers: cors }
      );
    }

    await connectToDatabase();

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    const nonceHash = createHash('sha256').update(payload.nonce).digest('hex');

    // Atomic single-use token consumption: fails on replay or concurrent requests
    const updatedUser = await User.findOneAndUpdate(
      {
        _id: payload.id,
        resetTokenNonceHash: nonceHash,
        resetTokenExpiresAt: { $gt: new Date() },
      },
      {
        $inc: {
          mcpTokenVersion: 1,
        },
        $set: {
          password: hashedPassword,
          resetOtpAttempts: 0,
          mcpTokensInvalidBefore: new Date(),
        },
        $unset: {
          resetOtpHash: 1,
          resetOtpExpiresAt: 1,
          resetOtpRequestedAt: 1,
          resetTokenNonceHash: 1,
          resetTokenExpiresAt: 1,
        },
      },
      { new: true }
    );

    if (!updatedUser) {
      return NextResponse.json(
        {
          success: false,
          error: 'Reset token has already been used or expired. Please request a new code.',
        },
        { status: 401, headers: cors }
      );
    }

    return NextResponse.json(
      { success: true, message: 'Password updated successfully. You can now log in.' },
      { headers: cors }
    );
  } catch (err) {
    console.error('[reset-password]', err);
    return NextResponse.json(
      { success: false, error: 'Internal server error.' },
      { status: 500, headers: cors }
    );
  }
}

export async function OPTIONS(req: Request) {
  return handleCorsPreflight(req, 'POST, OPTIONS');
}
