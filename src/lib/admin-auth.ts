import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import mongoose from 'mongoose';
import { authOptions } from '@/lib/auth';
import { getBearerSession } from '@/lib/mobile-auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import { getCorsHeaders } from '@/lib/cors';

export interface ActiveStaffUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'manager';
}

export type StaffGuardResult =
  | { ok: true; user: ActiveStaffUser }
  | { ok: false; response: NextResponse };

export async function verifyLiveStaffSession(
  session: { user?: { id?: string; email?: string | null; name?: string | null; role?: string } } | null,
  options?: {
    adminOnly?: boolean;
    corsHeaders?: Record<string, string>;
  }
): Promise<StaffGuardResult> {
  const headers = options?.corsHeaders;
  const rawUserId = session?.user?.id;
  if (!session?.user || !rawUserId) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers }),
    };
  }

  if (!['admin', 'manager'].includes(session.user.role || '')) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403, headers }),
    };
  }

  await connectToDatabase();

  const liveUser = (
    mongoose.Types.ObjectId.isValid(rawUserId)
      ? await User.findById(rawUserId).select('_id email name role isDisabled').lean()
      : session.user.email
      ? await User.findOne({ email: session.user.email.toLowerCase() })
          .select('_id email name role isDisabled')
          .lean()
      : null
  ) as {
    _id: { toString(): string };
    email?: string;
    name?: string;
    role?: string;
    isDisabled?: boolean;
  } | null;

  if (!liveUser || !liveUser.email || liveUser.isDisabled) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Forbidden: Account is disabled or no longer exists' },
        { status: 403, headers }
      ),
    };
  }

  if (liveUser.role !== 'admin' && liveUser.role !== 'manager') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Forbidden: Active administrator or manager role required' },
        { status: 403, headers }
      ),
    };
  }

  if (options?.adminOnly && liveUser.role !== 'admin') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Forbidden: Administrator role required' },
        { status: 403, headers }
      ),
    };
  }

  return {
    ok: true,
    user: {
      id: liveUser._id.toString(),
      email: liveUser.email,
      name: liveUser.name || session.user.name || '',
      role: liveUser.role,
    },
  };
}

/**
 * Authoritative live-database authorization guard for Admin & Manager API routes.
 * Re-queries MongoDB on every protected API call so demoted or disabled accounts
 * lose administrative access immediately even before NextAuth JWT cookies expire.
 */
export async function requireActiveStaffSession(options?: {
  req?: NextRequest | Request;
  adminOnly?: boolean;
  allowMobileBearer?: boolean;
  corsHeaders?: Record<string, string>;
}): Promise<StaffGuardResult> {
  const headers = options?.corsHeaders || (options?.req ? getCorsHeaders(options.req) : undefined);

  const session =
    (options?.allowMobileBearer && options?.req ? await getBearerSession(options.req) : null) ||
    (await getServerSession(authOptions).catch(() => null));

  return verifyLiveStaffSession(session, {
    adminOnly: options?.adminOnly,
    corsHeaders: headers,
  });
}
