import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import User from '@/models/User';
import '@/models/Order';

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(searchParams.get('limit') || '50', 10) || 50));
    const skip = (page - 1) * limit;
    const rawSearch = (searchParams.get('search') || '').trim().slice(0, 80);

    const matchStage: Record<string, unknown> = { role: 'customer' };
    if (rawSearch) {
      const escaped = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      matchStage.$or = [{ name: rx }, { email: rx }];
    }

    await connectToDatabase();

    // Paginate BEFORE executing $lookup onto the orders collection
    const [agg] = (await User.aggregate([
      { $match: matchStage },
      {
        $facet: {
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
              $lookup: {
                from: 'orders',
                let: { customerEmail: '$email' },
                pipeline: [
                  { $match: { $expr: { $eq: ['$customerEmail', '$$customerEmail'] } } },
                  {
                    $group: {
                      _id: null,
                      ordersCount: { $sum: 1 },
                      totalSpent: { $sum: '$totalAmount' },
                      lastOrderDate: { $max: '$createdAt' },
                    },
                  },
                ],
                as: 'orderStats',
              },
            },
            {
              $project: {
                _id: 1,
                name: 1,
                email: 1,
                createdAt: 1,
                ordersCount: { $ifNull: [{ $arrayElemAt: ['$orderStats.ordersCount', 0] }, 0] },
                totalSpent: { $ifNull: [{ $arrayElemAt: ['$orderStats.totalSpent', 0] }, 0] },
                lastOrderDate: { $arrayElemAt: ['$orderStats.lastOrderDate', 0] },
              },
            },
          ],
          meta: [{ $count: 'total' }],
        },
      },
    ])) as Array<{ data: unknown[]; meta: Array<{ total: number }> }>;

    const customers = agg?.data ?? [];
    const total = agg?.meta?.[0]?.total ?? 0;

    return NextResponse.json(
      {
        customers,
        currentUserRole: session.user.role,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error: unknown) {
    console.error('[admin/customers GET]', error);
    return NextResponse.json({ error: 'Failed to load customers' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (session.user.role !== 'admin') {
      return NextResponse.json(
        { error: 'Permission denied: Managers are not allowed to remove customers.' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Customer ID required' }, { status: 400 });
    }

    await connectToDatabase();

    const customer = await User.findById(id);
    if (!customer) {
      return NextResponse.json({ success: true, message: 'Customer already removed' });
    }

    if (customer.role !== 'customer') {
      return NextResponse.json(
        { error: 'Cannot delete staff or administrator accounts from the customers list.' },
        { status: 400 }
      );
    }

    await User.findByIdAndDelete(id);

    return NextResponse.json({
      success: true,
      message: `Customer ${customer.name || customer.email} deleted successfully.`,
    });
  } catch (error: unknown) {
    console.error('[admin/customers DELETE]', error);
    return NextResponse.json({ error: 'Failed to delete customer' }, { status: 500 });
  }
}
