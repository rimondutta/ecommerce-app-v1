import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import Category from '@/models/Category';
import Product from '@/models/Product';
import { requireActiveStaffSession } from '@/lib/admin-auth';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { touchProductsTimestamp } from '@/lib/lastUpdated';
import { invalidateCache } from '@/lib/cache';
import { NextRequest } from 'next/server';

const PUBLIC_GET_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// ─────────────────────────────────────────────────────────────
// GET /api/products
// Public product list — safe for mobile, no auth required.
// Query params:
//   category   (slug string)
//   search     (text)
//   sort       newest | price-asc | price-desc  (default: newest)
//   page       (default: 1)
//   limit      (default: 20, max: 100)
//   minPrice   (number)
//   maxPrice   (number)
// Response: { success, data: Product[], meta: { page, limit, total, totalPages } }
// ─────────────────────────────────────────────────────────────
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);

    // — Pagination —
    const page  = Math.max(1, parseInt(searchParams.get('page')  || '1'));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '20')));
    const skip  = (page - 1) * limit;

    // — Filters —
    const categorySlug = searchParams.get('category');
    const tag          = searchParams.get('tag');
    const searchQuery  = searchParams.get('search');
    const sort         = searchParams.get('sort') || 'newest';
    const minPrice     = parseFloat(searchParams.get('minPrice') || '0') || 0;
    const maxPrice     = parseFloat(searchParams.get('maxPrice') || '0') || 0;

    await connectToDatabase();

    // Build the base filter
    const filter: Record<string, unknown> = { isPublished: true };

    if (tag) {
      filter.tags = tag;
    }

    if (searchQuery) {
      // Use MongoDB text index for high-performance searching instead of slow regex
      filter.$text = { $search: searchQuery };
    }

    const priceFilter: { $gte?: number; $lte?: number } = {};
    if (minPrice > 0) priceFilter.$gte = minPrice;
    if (maxPrice > 0) priceFilter.$lte = maxPrice;
    if (Object.keys(priceFilter).length > 0) {
      filter.price = priceFilter;
    }

    // Sort mapping
    const sortMap: Record<string, Record<string, 1 | -1>> = {
      newest:    { createdAt: -1 },
      'price-asc':  { price: 1 },
      'price-desc': { price: -1 },
    };
    const sortObj = sortMap[sort] ?? sortMap.newest;

    // Generate a unique cache key based on query params
    const cacheKey = `api:products:list:${categorySlug || 'all'}-${tag || 'all'}-${searchQuery || 'none'}-${sort}-${page}-${limit}-${minPrice}-${maxPrice}`;

    // Wrap the entire data fetching block in Redis cache (60s TTL)
    const { withCache } = await import('@/lib/cache');
    const { products, total } = await withCache(cacheKey, 60, async () => {
      // Resolve category slug once so product lookup uses { isPublished: 1, category: 1 } index
      if (categorySlug) {
        const cat = (await Category.findOne({ slug: categorySlug }).select('_id').lean()) as {
          _id: unknown;
        } | null;
        if (!cat) {
          return { products: [], total: 0 };
        }
        const catFilter = { ...filter, category: cat._id };
        const [catProducts, catTotal] = await Promise.all([
          Product.find(catFilter)
            .populate('category', 'name slug image')
            .populate('variationTypes')
            .select('-__v')
            .sort(sortObj)
            .skip(skip)
            .limit(limit)
            .lean(),
          Product.countDocuments(catFilter),
        ]);
        return { products: catProducts, total: catTotal };
      }

      // Standard query path (no category filter)
      const [fetchedProducts, fetchedTotal] = await Promise.all([
        Product.find(filter)
          .populate('category', 'name slug image')
          .populate('variationTypes')
          .select('-__v')
          .sort(sortObj)
          .skip(skip)
          .limit(limit)
          .lean(),
        Product.countDocuments(filter),
      ]);
      
      return { products: fetchedProducts, total: fetchedTotal };
    });

    return NextResponse.json(
      {
        success: true,
        data: products,
        meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      },
      { headers: { ...PUBLIC_GET_CORS_HEADERS, 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120' } }
    );
  } catch (error: unknown) {
    console.error('[GET /api/products]', error);
    return NextResponse.json(
      { success: false, error: 'Internal Server Error' },
      { status: 500, headers: PUBLIC_GET_CORS_HEADERS }
    );
  }
}

// ─────────────────────────────────────────────────────────────
// POST /api/products — Create product (admin / manager only)
// Auth: NextAuth session (web) OR Bearer JWT (mobile admin)
// ─────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  const cors = getCorsHeaders(req, 'GET, POST, OPTIONS');
  try {
    const auth = await requireActiveStaffSession({
      req,
      allowMobileBearer: true,
      corsHeaders: cors,
    });
    if (!auth.ok) return auth.response;

    const data = await req.json();

    // Sanitize image URLs
    if (data.images && Array.isArray(data.images)) {
      data.images = data.images.filter(
        (img: { url?: string }) => Boolean(img?.url && (img.url.startsWith('http') || img.url.startsWith('/')))
      );
    }

    // Auto-calculate inventory and pricing from variants if hasVariations is true
    if (data.hasVariations && Array.isArray(data.variants)) {
      data.inventory = data.variants.reduce(
        (sum: number, v: { stock?: number; isActive?: boolean }) =>
          sum + (v.isActive !== false ? (Number(v.stock) || 0) : 0),
        0
      );

      const activeVariants = data.variants.filter((v: { isActive?: boolean }) => v.isActive !== false);
      const vList = activeVariants.length > 0 ? activeVariants : data.variants;
      const minVariant = vList.reduce((min: { price?: number; comparePrice?: number }, curr: { price?: number; comparePrice?: number }) =>
        (Number(curr.price || 0) < Number(min.price || 0) ? curr : min), vList[0]
      );
      if (minVariant) {
        if (!data.price || Number(data.price) === 0) data.price = Number(minVariant.price) || 0;
        if (!data.compareAtPrice && minVariant.comparePrice) data.compareAtPrice = Number(minVariant.comparePrice);
      }
    }

    await connectToDatabase();
    const product = await Product.create(data);

    // Bump the last-updated timestamp so mobile apps detect the change
    await touchProductsTimestamp();
    await invalidateCache('products:*', 'product:*', 'home:*', 'api:products:*');

    return NextResponse.json(
      { success: true, data: product },
      { status: 201, headers: cors }
    );
  } catch (error: unknown) {
    if ((error as { code?: number })?.code === 11000) {
      return NextResponse.json(
        { success: false, error: 'Product with this slug already exists' },
        { status: 400, headers: cors }
      );
    }
    return NextResponse.json(
      { success: false, error: error instanceof Error ? (error as Error).message : String(error) },
      { status: 500, headers: cors }
    );
  }
}

// Handle CORS preflight
export async function OPTIONS(req: NextRequest) {
  return handleCorsPreflight(req, 'GET, POST, OPTIONS');
}
