import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import crypto from 'crypto';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import { logger } from '@/lib/logger';
import { cleanEnv } from '@/lib/env';

const INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function getAppBaseUrl(): string {
  const configured =
    cleanEnv(process.env.NEXTAUTH_URL) ||
    cleanEnv(process.env.NEXT_PUBLIC_SITE_URL) ||
    'https://toyhourse.shop';
  return configured.replace(/\/+$/, '');
}

function generateSecureInviteToken(): { rawToken: string; tokenHash: string; expiresAt: Date } {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  return { rawToken, tokenHash, expiresAt };
}

// GET: List all admin/manager users
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();

    const admins = await User.find({ role: { $in: ['admin', 'manager'] } })
      .select('name email role createdAt')
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json(
      { admins },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error: unknown) {
    logger.error('[admin/invite GET] failed', error);
    return NextResponse.json({ error: 'Failed to list admin accounts' }, { status: 500 });
  }
}

// POST: Invite a new admin/manager via single-use expiring setup token (no plaintext temp password)
export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { email, name, role } = await req.json();

    if (!email || typeof email !== 'string' || !name || typeof name !== 'string') {
      return NextResponse.json(
        { error: 'Name and email are required' },
        { status: 400 }
      );
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim().slice(0, 120);
    const assignedRole = role === 'admin' ? 'admin' : 'manager';

    await connectToDatabase();

    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      return NextResponse.json(
        { error: 'A user with this email already exists' },
        { status: 409 }
      );
    }

    // Store an unguessable placeholder password hash until invitee completes setup
    const lockedPlaceholderPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
    const { rawToken, tokenHash, expiresAt } = generateSecureInviteToken();

    const newUser = await User.create({
      name: cleanName,
      email: cleanEmail,
      password: lockedPlaceholderPassword,
      role: assignedRole,
      inviteTokenHash: tokenHash,
      inviteTokenExpiresAt: expiresAt,
    });

    const baseUrl = getAppBaseUrl();
    const setupUrl = `${baseUrl}/accept-invite?token=${encodeURIComponent(rawToken)}`;

    try {
      await sendInviteEmail({
        toEmail: cleanEmail,
        toName: cleanName,
        role: assignedRole,
        setupUrl,
        mode: 'invite',
      });
    } catch (emailError) {
      logger.error('[admin/invite POST] SMTP delivery failed for invited admin', emailError, {
        userId: newUser._id.toString(),
      });
      return NextResponse.json(
        {
          success: false,
          emailSent: false,
          error:
            'Admin account created, but invitation email could not be delivered. Please verify SMTP configuration and resend the invitation.',
          admin: {
            id: newUser._id,
            name: newUser.name,
            email: newUser.email,
            role: newUser.role,
          },
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      emailSent: true,
      message: `Invitation link sent to ${cleanEmail}`,
      admin: {
        id: newUser._id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
      },
    });
  } catch (error: unknown) {
    logger.error('[admin/invite POST] failed', error);
    return NextResponse.json({ error: 'Failed to create invitation' }, { status: 500 });
  }
}

// PATCH: Resend / regenerate single-use setup token for an admin/manager (no plaintext password)
export async function PATCH(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { userId } = await req.json();

    if (!userId) {
      return NextResponse.json({ error: 'User ID required' }, { status: 400 });
    }

    await connectToDatabase();

    const user = await User.findById(userId);
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const { rawToken, tokenHash, expiresAt } = generateSecureInviteToken();
    user.inviteTokenHash = tokenHash;
    user.inviteTokenExpiresAt = expiresAt;
    user.mcpTokensInvalidBefore = new Date();
    await user.save();

    const baseUrl = getAppBaseUrl();
    const setupUrl = `${baseUrl}/accept-invite?token=${encodeURIComponent(rawToken)}`;

    try {
      await sendInviteEmail({
        toEmail: user.email,
        toName: user.name,
        role: user.role,
        setupUrl,
        mode: 'reset',
      });
    } catch (emailError) {
      logger.error('[admin/invite PATCH] SMTP delivery failed', emailError, {
        userId: user._id.toString(),
      });
      return NextResponse.json(
        {
          success: false,
          emailSent: false,
          error: 'Setup link email could not be sent. Verify SMTP settings and retry.',
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      emailSent: true,
      message: `Password setup link sent to ${user.email}`,
    });
  } catch (error: unknown) {
    logger.error('[admin/invite PATCH] failed', error);
    return NextResponse.json({ error: 'Failed to issue setup link' }, { status: 500 });
  }
}

// DELETE: Remove an admin user
export async function DELETE(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const userId = searchParams.get('id');

    if (!userId) {
      return NextResponse.json({ error: 'User ID required' }, { status: 400 });
    }

    if (userId === session.user.id) {
      return NextResponse.json(
        { error: 'You cannot remove yourself' },
        { status: 400 }
      );
    }

    await connectToDatabase();
    await User.findByIdAndDelete(userId);

    return NextResponse.json({ success: true, message: 'Admin removed' });
  } catch (error: unknown) {
    logger.error('[admin/invite DELETE] failed', error);
    return NextResponse.json({ error: 'Failed to delete admin user' }, { status: 500 });
  }
}

function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendInviteEmail(opts: {
  toEmail: string;
  toName: string;
  role: string;
  setupUrl: string;
  mode: 'invite' | 'reset';
}) {
  const host = cleanEnv(process.env.EMAIL_HOST);
  const user = cleanEnv(process.env.EMAIL_USER);
  const pass = cleanEnv(process.env.EMAIL_PASS);
  if (!host || !user || !pass) {
    throw new Error('SMTP credentials are not configured');
  }

  const transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.EMAIL_PORT) || 465,
    secure: (Number(process.env.EMAIL_PORT) || 465) === 465,
    auth: { user, pass },
  });

  const fromEmail = cleanEnv(process.env.EMAIL_FROM) || user;
  const safeName = escapeHtml(opts.toName);
  const safeRole = opts.role === 'admin' ? 'Administrator' : 'Manager';
  const safeSetupUrl = escapeHtml(opts.setupUrl);
  const isInvite = opts.mode === 'invite';

  const html = `
    <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333333; line-height: 1.6;">
      <div style="padding: 36px 20px; text-align: center; background-color: #6B32E4; color: #ffffff;">
        <h1 style="margin: 0; letter-spacing: 2px; font-size: 22px;">TOYHOURSE ADMIN</h1>
        <p style="margin: 8px 0 0; font-size: 12px; opacity: 0.85;">${isInvite ? 'STAFF INVITATION' : 'PASSWORD SETUP'}</p>
      </div>

      <div style="padding: 36px 24px; background-color: #ffffff;">
        <h2 style="font-size: 18px; font-weight: bold; margin-bottom: 16px;">${
          isInvite ? "You've Been Invited!" : 'Set Your Admin Password'
        }</h2>
        <p>Hi ${safeName},</p>
        <p>${
          isInvite
            ? `You have been invited to join the <strong>ToyHourse</strong> dashboard as a <strong>${safeRole}</strong>.`
            : 'An administrator has issued a single-use password setup link for your <strong>ToyHourse</strong> dashboard account.'
        }</p>
        <p>Click the button below within <strong>24 hours</strong> to set your password and activate access:</p>

        <div style="text-align: center; margin: 32px 0;">
          <a href="${safeSetupUrl}" style="display: inline-block; padding: 14px 28px; background-color: #6B32E4; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 13px; border-radius: 8px;">Set Your Password</a>
        </div>

        <p style="font-size: 12px; color: #666;">This link can only be used once and expires automatically after 24 hours. If you did not expect this email, you may safely ignore it.</p>
      </div>

      <div style="padding: 16px; text-align: center; font-size: 12px; color: #999999; border-top: 1px solid #eeeeee;">
        <p>&copy; ${new Date().getFullYear()} ToyHourse. All rights reserved.</p>
      </div>
    </div>
  `;

  await transporter.sendMail({
    from: fromEmail,
    to: opts.toEmail,
    subject: isInvite
      ? 'Invitation to ToyHourse Admin Dashboard'
      : 'Set Your ToyHourse Admin Dashboard Password',
    html,
  });
}
