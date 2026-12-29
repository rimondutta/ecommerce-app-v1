/**
 * POST /api/auth/verify-reset-otp
 *
 * Verifies the 6-digit OTP sent to the customer's email.
 * Issues a short-lived, single-use reset token (JWT + stored nonce hash, 10 min,
 * purpose: "password_reset") on success and immediately consumes the OTP.
 */
import { NextResponse } from 'next/server';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { getJwtSecret, RESET_JWT_ISSUER, RESET_JWT_AUDIENCE } from '@/lib/jwt-secret';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';

const MAX_ATTEMPTS = 5;

export async function POST(req: Request) {
  const cors = getCorsHeaders(req, 'POST, OPTIONS');
  try {
    const rateResult = await checkRateLimit(`route:verify_reset_otp:${getClientIp(req)}`, 'auth');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult, cors);
    }

    const body = await req.json();
    const email = (body.email ?? '').trim().toLowerCase();
    const otp = String(body.otp ?? '').trim();

    if (!email || !/^\d{6}$/.test(otp)) {
      return NextResponse.json(
        { success: false, error: 'Email and a 6-digit code are required.' },
        { status: 400, headers: cors }
      );
    }

    await connectToDatabase();

    const user = await User.findOne({ email }).select(
      '+resetOtpHash +resetOtpExpiresAt +resetOtpAttempts +resetOtpRequestedAt'
    );

    if (!user || !user.resetOtpHash || !user.resetOtpExpiresAt) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired code. Please request a new one.' },
        { status: 400, headers: cors }
      );
    }

    if ((user.resetOtpAttempts ?? 0) >= MAX_ATTEMPTS) {
      return NextResponse.json(
        {
          success: false,
          error: 'Too many failed attempts. Please request a new code.',
          locked: true,
        },
        { status: 429, headers: cors }
      );
    }

    if (new Date() > new Date(user.resetOtpExpiresAt)) {
      return NextResponse.json(
        { success: false, error: 'Code has expired. Please request a new one.' },
        { status: 400, headers: cors }
      );
    }

    const submittedHash = createHash('sha256').update(otp).digest('hex');
    const storedHash = String(user.resetOtpHash);
    const otpMatches =
      submittedHash.length === storedHash.length &&
      timingSafeEqual(Buffer.from(submittedHash, 'utf8'), Buffer.from(storedHash, 'utf8'));

    if (!otpMatches) {
      user.resetOtpAttempts = (user.resetOtpAttempts ?? 0) + 1;
      await user.save();

      const remaining = Math.max(0, MAX_ATTEMPTS - user.resetOtpAttempts);
      return NextResponse.json(
        {
          success: false,
          error: `Incorrect code. ${remaining > 0 ? `${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.` : 'Please request a new code.'}`,
          attemptsRemaining: remaining,
        },
        { status: 400, headers: cors }
      );
    }

    // Consume OTP immediately and persist single-use reset nonce hash
    const rawNonce = randomBytes(32).toString('base64url');
    const nonceHash = createHash('sha256').update(rawNonce).digest('hex');
    const nonceExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    user.resetOtpHash = undefined;
    user.resetOtpExpiresAt = undefined;
    user.resetOtpAttempts = 0;
    user.resetTokenNonceHash = nonceHash;
    user.resetTokenExpiresAt = nonceExpiresAt;
    await user.save();

    const resetToken = jwt.sign(
      {
        id: user._id.toString(),
        email: user.email,
        purpose: 'password_reset',
        nonce: rawNonce,
      },
      getJwtSecret(),
      {
        expiresIn: '10m',
        issuer: RESET_JWT_ISSUER,
        audience: RESET_JWT_AUDIENCE,
      }
    );

    return NextResponse.json(
      { success: true, resetToken },
      { status: 200, headers: { ...cors, 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    console.error('[verify-reset-otp]', err);
    return NextResponse.json(
      { success: false, error: 'Internal server error.' },
      { status: 500, headers: cors }
    );
  }
}

export async function OPTIONS(req: Request) {
  return handleCorsPreflight(req, 'POST, OPTIONS');
}
