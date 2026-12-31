import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import * as z from 'zod/v4';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import AuditLog from '@/models/AuditLog';
import { ADMIN_MCP_SCOPES, type McpScope } from '@/lib/mcp/context';
import {
  issueMcpAccessToken,
  resolveCanonicalOrigin,
  revokeAllUserMcpTokens,
} from '@/lib/mcp/oauth';

export const dynamic = 'force-dynamic';

const MintAdminTokenSchema = z.object({
  ttlSeconds: z.number().int().min(60).max(900).default(900),
  scopes: z
    .array(
      z.enum([
        'mcp:admin',
        'mcp:admin:products',
        'mcp:admin:orders',
        'mcp:admin:inventory',
        'mcp:admin:customers',
        'mcp:admin:analytics',
        'mcp:admin:marketing',
        'mcp:admin:settings',
        'mcp:admin:staff',
      ])
    )
    .optional(),
  clientName: z.string().trim().min(1).max(80).default('admin-console'),
  serverTarget: z.enum(['admin', 'legacy']).optional().default('admin'),
});

/**
 * POST /api/admin/mcp/token
 * Admin-only endpoint (guarded by NextAuth admin/manager session).
 * Mints scoped Admin MCP Bearer tokens exclusively for existing verified administrators.
 */
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !session.user.email || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized: Administrator session required' }, { status: 401 });
    }

    await connectToDatabase();
    const user = (await User.findById(session.user.id).select('email role isDisabled').lean()) as {
      _id: { toString(): string };
      email: string;
      role?: string;
      isDisabled?: boolean;
    } | null;

    if (!user || user.isDisabled || !['admin', 'manager'].includes(user.role || '')) {
      return NextResponse.json({ error: 'Forbidden: Active admin role required' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const parsed = MintAdminTokenSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request parameters' }, { status: 400 });
    }

    const origin = resolveCanonicalOrigin(req);
    const requestedScopes: McpScope[] = parsed.data.scopes?.length
      ? parsed.data.scopes
      : [...ADMIN_MCP_SCOPES];

    const issued = await issueMcpAccessToken({
      userId: user._id.toString(),
      email: user.email,
      role: user.role === 'manager' ? 'manager' : 'admin',
      scopes: requestedScopes,
      clientId: `admin:${parsed.data.clientName}`,
      origin,
      serverTarget: parsed.data.serverTarget,
      authMethod: 'admin_session_token',
      ttlSeconds: parsed.data.ttlSeconds,
    });

    await AuditLog.create({
      category: 'auth',
      action: 'mcp_admin_token_minted',
      actorId: user._id.toString(),
      actorRole: user.role || 'admin',
      targetType: 'McpToken',
      targetId: issued.jti,
      newValue: { scopes: requestedScopes, expiresAt: issued.expiresAt.toISOString() },
      source: 'admin_api',
    });

    return NextResponse.json(
      {
        access_token: issued.accessToken,
        token_type: issued.tokenType,
        expires_in: issued.expiresIn,
        scope: issued.scope,
        jti: issued.jti,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    console.error('[POST /api/admin/mcp/token]', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

/**
 * DELETE /api/admin/mcp/token
 * Revokes all active MCP tokens for the target user (or self).
 * Revalidates live DB admin/manager role on every call.
 */
export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();
    const actor = (await User.findById(session.user.id).select('role isDisabled').lean()) as {
      role?: string;
      isDisabled?: boolean;
    } | null;

    if (!actor || actor.isDisabled || !['admin', 'manager'].includes(actor.role || '')) {
      return NextResponse.json({ error: 'Forbidden: Active admin role required' }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const targetUserId = searchParams.get('userId') || session.user.id;
    if (targetUserId !== session.user.id && actor.role !== 'admin') {
      return NextResponse.json(
        { error: 'Forbidden: Only administrators can revoke another user account' },
        { status: 403 }
      );
    }

    await revokeAllUserMcpTokens(targetUserId, session.user.id);

    return NextResponse.json({ success: true, revokedUserId: targetUserId });
  } catch (err) {
    console.error('[DELETE /api/admin/mcp/token]', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

