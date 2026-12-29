import { getServerSession } from 'next-auth';
import mongoose from 'mongoose';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';

export interface VerifiedAuthorizeSession {
  authenticated: boolean;
  userId: string | null;
  email: string | null;
  verifiedRole: 'admin' | 'manager' | 'customer' | null;
  isVerifiedAdmin: boolean;
}

/**
 * Resolves the current NextAuth session and verifies the user's live role directly
 * against MongoDB so stale JWT cookies cannot unlock admin authorization UI.
 */
export async function getVerifiedAuthorizeSession(): Promise<VerifiedAuthorizeSession> {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;

  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return {
      authenticated: false,
      userId: null,
      email: null,
      verifiedRole: null,
      isVerifiedAdmin: false,
    };
  }

  try {
    await connectToDatabase();
    const liveUser = (await User.findById(userId)
      .select('email role isDisabled')
      .lean()) as { email?: string; role?: string; isDisabled?: boolean } | null;

    if (!liveUser?.email || liveUser.isDisabled) {
      return {
        authenticated: false,
        userId: null,
        email: null,
        verifiedRole: null,
        isVerifiedAdmin: false,
      };
    }

    const verifiedRole =
      liveUser.role === 'admin'
        ? 'admin'
        : liveUser.role === 'manager'
        ? 'manager'
        : 'customer';

    return {
      authenticated: true,
      userId,
      email: liveUser.email,
      verifiedRole,
      isVerifiedAdmin: verifiedRole === 'admin' || verifiedRole === 'manager',
    };
  } catch {
    return {
      authenticated: false,
      userId: null,
      email: null,
      verifiedRole: null,
      isVerifiedAdmin: false,
    };
  }
}
