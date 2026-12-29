/**
 * POST /api/auth/forgot-password
 *
 * Generates a 6-digit OTP, hashes it, stores it on the user, and sends
 * a branded email. Always returns the same generic success response to prevent
 * account enumeration, and enforces IP + per-account rate limiting.
 */
import { NextResponse } from 'next/server';
import { createHash, randomInt } from 'crypto';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { sendPasswordResetOtpEmail } from '@/lib/nodemailer';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';

const GENERIC_OK = {
  success: true,
  message: 'If this email is registered, a reset code has been sent.',
};

export async function POST(req: Request) {
  const cors = getCorsHeaders(req, 'POST, OPTIONS');
  try {
    const rateResult = await checkRateLimit(`route:forgot_password:${getClientIp(req)}`, 'auth');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult, cors);
    }

    const body = await req.json();
    const email = (body.email ?? '').trim().toLowerCase();

    if (!email || !email.includes('@') || email.length > 254) {
      return NextResponse.json(
        { success: false, error: 'A valid email address is required.' },
        { status: 400, headers: cors }
      );
    }

    await connectToDatabase();

    // Select hidden OTP fields explicitly
    const user = await User.findOne({ email }).select(
      '+resetOtpHash +resetOtpExpiresAt +resetOtpAttempts +resetOtpRequestedAt'
    );

    // Account enumeration protection: never return 404 or distinguish unregistered emails
    if (!user) {
      return NextResponse.json(GENERIC_OK, { status: 200, headers: cors });
    }

    // Per-account cooldown: max 1 OTP request per 60 seconds
    if (user.resetOtpRequestedAt) {
      const secondsSinceLast =
        (Date.now() - new Date(user.resetOtpRequestedAt).getTime()) / 1000;
      if (secondsSinceLast < 60) {
        return NextResponse.json(GENERIC_OK, { status: 200, headers: cors });
      }
    }

    // Generate cryptographically random 6-digit OTP
    const otp = String(randomInt(100000, 1000000));
    const otpHash = createHash('sha256').update(otp).digest('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Save OTP fields and invalidate any prior single-use reset nonce
    user.resetOtpHash = otpHash;
    user.resetOtpExpiresAt = expiresAt;
    user.resetOtpAttempts = 0;
    user.resetOtpRequestedAt = new Date();
    user.resetTokenNonceHash = undefined;
    user.resetTokenExpiresAt = undefined;
    await user.save();

    // Send email — if delivery fails, clear OTP silently and still avoid enumeration
    const emailResult = await sendPasswordResetOtpEmail(user.email, user.name, otp);
    if (!emailResult.success) {
      user.resetOtpHash = undefined;
      user.resetOtpExpiresAt = undefined;
      user.resetOtpRequestedAt = undefined;
      await user.save();
    }

    return NextResponse.json(GENERIC_OK, { status: 200, headers: cors });
  } catch (err) {
    console.error('[forgot-password]', err);
    return NextResponse.json(
      { success: false, error: 'Internal server error.' },
      { status: 500, headers: cors }
    );
  }
}

export async function OPTIONS(req: Request) {
  return handleCorsPreflight(req, 'POST, OPTIONS');
}
