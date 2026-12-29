import { NextResponse } from 'next/server';
import { createHash } from 'crypto';
import bcrypt from 'bcryptjs';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';

/**
 * POST /api/auth/accept-invite
 *
 * Atomically consumes a single-use, expiring staff invitation token and sets
 * the account password (minimum 8 characters).
 */
export async function POST(req: Request) {
  try {
    const rateResult = await checkRateLimit(`route:accept_invite:${getClientIp(req)}`, 'auth');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const body = await req.json();
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!token || token.length < 16) {
      return NextResponse.json(
        { success: false, error: 'Valid invitation token is required.' },
        { status: 400 }
      );
    }

    if (password.length < 8) {
      return NextResponse.json(
        { success: false, error: 'Password must be at least 8 characters long.' },
        { status: 400 }
      );
    }

    await connectToDatabase();

    const tokenHash = createHash('sha256').update(token).digest('hex');
    const hashedPassword = await bcrypt.hash(password, 12);

    const updated = await User.findOneAndUpdate(
      {
        inviteTokenHash: tokenHash,
        inviteTokenExpiresAt: { $gt: new Date() },
      },
      {
        $inc: {
          mcpTokenVersion: 1,
        },
        $set: {
          password: hashedPassword,
          mcpTokensInvalidBefore: new Date(),
        },
        $unset: {
          inviteTokenHash: 1,
          inviteTokenExpiresAt: 1,
        },
      },
      { new: true }
    );

    if (!updated) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invitation link is invalid, expired, or has already been used.',
        },
        { status: 401 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Password set successfully. You can now sign in to the dashboard.',
    });
  } catch (err) {
    console.error('[accept-invite]', err);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
