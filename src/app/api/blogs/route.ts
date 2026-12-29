import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import dbConnect from '@/lib/db';
import BlogPost from '@/models/BlogPost';

export async function GET() {
  try {
    await dbConnect();

    const posts = await BlogPost.find({ isPublished: true })
      .select('_id title slug excerpt category featuredImage readingTime publishedAt createdAt')
      .sort({ publishedAt: -1 })
      .limit(50)
      .lean();

    return NextResponse.json(posts, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=600',
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'Failed to fetch blog posts' },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await dbConnect();

    const data = await req.json();
    
    if (!data.title || !data.content || !data.featuredImage?.url) {
      return NextResponse.json(
        { error: 'Missing required fields (title, content, featuredImage)' },
        { status: 400 }
      );
    }
    
    // Auto-generate excerpt if missing or empty
    if (!data.excerpt || data.excerpt.trim() === '') {
      data.excerpt = data.content.substring(0, 150) + '...';
    }
    
    // Create slug from title if not provided
    if (!data.slug) {
      data.slug = data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    }

    // Ensure unique slug
    let uniqueSlug = data.slug;
    let counter = 1;
    while (await BlogPost.findOne({ slug: uniqueSlug })) {
      uniqueSlug = `${data.slug}-${counter}`;
      counter++;
    }
    data.slug = uniqueSlug;

    const newPost = await BlogPost.create(data);

    return NextResponse.json(newPost, { status: 201 });
  } catch (error: unknown) {
    console.error("Failed to create blog post:", error);
    return NextResponse.json(
      { error: error instanceof Error ? (error as Error).message : String(error) || 'Failed to create blog post' },
      { status: 500 }
    );
  }
}
