import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import { resolveSteadfastConfig, testSteadfastConnection } from '@/lib/steadfast';

export async function POST() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();
    const config = await resolveSteadfastConfig();
    const result = await testSteadfastConnection(config);

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: result.status === 401 || result.status === 403 ? 400 : result.status }
      );
    }

    return NextResponse.json({
      ok: true,
      currentBalance: result.currentBalance,
      baseUrl: config.baseUrl,
    });
  } catch (error: unknown) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : 'Connection test failed' },
      { status: 500 }
    );
  }
}
