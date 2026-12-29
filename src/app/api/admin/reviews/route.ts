import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import mongoose from 'mongoose';
import { revalidatePath } from 'next/cache';

interface ReviewItem {
  _id?: { toString(): string } | string;
  id?: string;
  name: string;
  rating: number;
  text: string;
  status?: string;
  date: string | Date;
}

interface FlattenedReview {
  _id: string;
  productId: {
    _id: unknown;
    title: string;
    images?: Array<{ url?: string }>;
  };
  userName: string;
  rating: number;
  comment: string;
  status: string;
  createdAt: string | Date;
}

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(searchParams.get('limit') || '50', 10) || 50));
    const skip = (page - 1) * limit;
    const statusFilter = searchParams.get('status');

    await connectToDatabase();

    const reviewMatch: Record<string, unknown> = {};
    if (statusFilter === 'pending') {
      reviewMatch['reviews.status'] = 'pending';
    } else if (statusFilter === 'published') {
      reviewMatch.$or = [
        { 'reviews.status': 'published' },
        { 'reviews.status': { $exists: false } },
      ];
    }

    const pipeline: mongoose.PipelineStage[] = [
      { $match: { 'reviews.0': { $exists: true } } },
      {
        $project: {
          title: 1,
          images: { $slice: ['$images', 1] },
          reviews: 1,
        },
      },
      { $unwind: '$reviews' },
    ];

    if (Object.keys(reviewMatch).length > 0) {
      pipeline.push({ $match: reviewMatch });
    }

    pipeline.push({
      $facet: {
        data: [
          { $sort: { 'reviews.date': -1 } },
          { $skip: skip },
          { $limit: limit },
          {
            $project: {
              _id: { $toString: '$reviews._id' },
              productId: {
                _id: '$_id',
                title: '$title',
                images: '$images',
              },
              userName: '$reviews.name',
              rating: '$reviews.rating',
              comment: '$reviews.text',
              status: { $ifNull: ['$reviews.status', 'published'] },
              createdAt: '$reviews.date',
            },
          },
        ],
        meta: [{ $count: 'total' }],
      },
    });

    const [agg] = (await Product.aggregate(pipeline)) as Array<{
      data: FlattenedReview[];
      meta: Array<{ total: number }>;
    }>;

    const reviews = agg?.data ?? [];
    const total = agg?.meta?.[0]?.total ?? 0;

    return NextResponse.json(
      {
        reviews,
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
    console.error('[admin/reviews GET]', error);
    return NextResponse.json({ error: 'Failed to load reviews' }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { id, productId, status } = body;

    if (!id || !productId || !status || !['pending', 'published'].includes(status)) {
      return NextResponse.json({ error: 'Invalid data' }, { status: 400 });
    }

    await connectToDatabase();
    
    const product = await Product.findById(productId);
    if (!product) {
      return NextResponse.json({ error: 'Product not found' }, { status: 404 });
    }

    const review = product.reviews.id ? product.reviews.id(id) : (product.reviews || []).find((r: ReviewItem) => r._id?.toString() === id);
    if (!review) {
      return NextResponse.json({ error: 'Review not found' }, { status: 404 });
    }

    review.status = status;

    // Recalculate rating from strictly published reviews only
    const publishedReviews = (product.reviews || []).filter(
      (r: ReviewItem) => r.status === 'published'
    );
    const reviewCount = publishedReviews.length;
    const totalRating = publishedReviews.reduce((sum: number, r: ReviewItem) => sum + r.rating, 0);

    product.rating = reviewCount > 0 ? Number((totalRating / reviewCount).toFixed(1)) : 0;
    product.reviewCount = reviewCount;

    await product.save();

    revalidatePath('/');
    revalidatePath('/products');
    if (product.slug) {
      revalidatePath(`/products/${product.slug}`);
    }

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? (error as Error).message : String(error) }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    const productId = searchParams.get('productId');

    if (!id || !productId) {
      return NextResponse.json({ error: 'Review ID and Product ID are required' }, { status: 400 });
    }

    await connectToDatabase();
    
    const product = await Product.findById(productId);
    if (!product) {
      return NextResponse.json({ error: 'Product not found' }, { status: 404 });
    }

    // Pull the review
    if (product.reviews.pull) {
      product.reviews.pull({ _id: id });
    } else {
      product.reviews = product.reviews.filter((r: ReviewItem) => r._id?.toString() !== id);
    }

    // Recalculate average rating using strictly published reviews
    const publishedReviews = (product.reviews || []).filter(
      (r: ReviewItem) => r.status === 'published'
    );
    const reviewCount = publishedReviews.length;
    const totalRating = publishedReviews.reduce((sum: number, r: ReviewItem) => sum + r.rating, 0);

    product.rating = reviewCount > 0 ? Number((totalRating / reviewCount).toFixed(1)) : 0;
    product.reviewCount = reviewCount;

    await product.save();

    revalidatePath('/');
    revalidatePath('/products');
    if (product.slug) {
      revalidatePath(`/products/${product.slug}`);
    }

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? (error as Error).message : String(error) }, { status: 500 });
  }
}
