import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifyLiveStaffSession } from '@/lib/admin-auth';
import dbConnect from '@/lib/db';
import BlogPost from '@/models/BlogPost';

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions).catch(() => null);
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    const staffCheck = await verifyLiveStaffSession(session);
    if (!staffCheck.ok) {
      return staffCheck.response;
    }

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(searchParams.get('limit') || '20', 10) || 20));
    const skip = (page - 1) * limit;
    const statusParam = searchParams.get('status');

    const filter: Record<string, unknown> = {};
    if (statusParam === 'published') filter.isPublished = true;
    if (statusParam === 'draft') filter.isPublished = false;

    await dbConnect();

    const [posts, total] = await Promise.all([
      BlogPost.find(filter)
        .select('_id title slug excerpt category isPublished publishedAt createdAt featuredImage')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BlogPost.countDocuments(filter),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const headers = {
      'Cache-Control': 'private, no-store',
      'X-Total-Count': String(total),
      'X-Page': String(page),
      'X-Limit': String(limit),
      'X-Total-Pages': String(totalPages),
    };

    if (searchParams.get('format') === 'paginated') {
      return NextResponse.json(
        {
          blogs: posts,
          pagination: { page, limit, total, totalPages },
        },
        { headers }
      );
    }

    return NextResponse.json(posts, { headers });
  } catch {
    return NextResponse.json(
      { error: 'Failed to fetch blog posts' },
      { status: 500 }
    );
  }
}
