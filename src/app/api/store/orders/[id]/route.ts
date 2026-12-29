import { NextRequest, NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import Order from '@/models/Order';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { getBearerSession } from '@/lib/mobile-auth';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';

export async function OPTIONS(req: NextRequest) {
  return handleCorsPreflight(req, 'GET, OPTIONS');
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const cors = getCorsHeaders(req, 'GET, OPTIONS');
  try {
    const session = (await getBearerSession(req)) || (await getServerSession(authOptions));
    const { id } = await params;

    if (!session?.user?.email) {
      return NextResponse.json(
        { error: 'Unauthorized access' },
        { status: 401, headers: cors }
      );
    }

    await connectToDatabase();

    const order = await Order.findOne({
      _id: id,
      customerEmail: session.user.email,
    }).lean();

    if (!order) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404, headers: cors }
      );
    }

    return NextResponse.json(
      { order },
      { headers: { ...cors, 'Cache-Control': 'private, no-store' } }
    );
  } catch (error: unknown) {
    console.error('Single Order Fetch error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: cors }
    );
  }
}
