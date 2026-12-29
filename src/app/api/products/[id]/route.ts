interface ProductImageItem { url?: string; alt?: string; [key: string]: unknown; }
import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import { requireActiveStaffSession } from '@/lib/admin-auth';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { touchProductsTimestamp } from '@/lib/lastUpdated';
import { deleteImage, isCloudinaryUrl } from '@/lib/cloudinary';
import { NextRequest } from 'next/server';
import { invalidateProduct } from '@/lib/cache/invalidation';

const PUBLIC_GET_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// ─────────────────────────────────────────────────────────────
// GET /api/products/[id]
// Public — no auth required. Accepts MongoDB _id OR slug.
// Returns the full product with all variation data populated.
// Response: { success: true, data: Product }
// ─────────────────────────────────────────────────────────────
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await connectToDatabase();

    // Accept both MongoDB ObjectId and slug (for flexibility)
    const isMongoId = /^[0-9a-fA-F]{24}$/.test(id);

    const populateConfig = [
      { path: 'category', select: 'name slug image' },
      { path: 'variationTypes' },
      { path: 'variants.combination.variationType' },
      { path: 'variants.combination.variationValue' },
    ];

    const product = isMongoId
      ? await Product.findOne({ _id: id, isPublished: true })
          .populate(populateConfig)
          .select('-__v')
          .lean()
      : await Product.findOne({ slug: id, isPublished: true })
          .populate(populateConfig)
          .select('-__v')
          .lean();

    if (!product) {
      return NextResponse.json(
        { success: false, error: 'Product not found' },
        { status: 404, headers: PUBLIC_GET_CORS_HEADERS }
      );
    }

    return NextResponse.json(
      { success: true, data: product },
      {
        headers: {
          ...PUBLIC_GET_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=3600',
        },
      }
    );
  } catch (error: unknown) {
    console.error('[GET /api/products/[id]]', error);
    return NextResponse.json(
      { success: false, error: 'Internal Server Error' },
      { status: 500, headers: PUBLIC_GET_CORS_HEADERS }
    );
  }
}

// ─────────────────────────────────────────────────────────────
// PUT /api/products/[id] — Update product (admin / manager only)
// ─────────────────────────────────────────────────────────────
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const cors = getCorsHeaders(req, 'GET, PUT, DELETE, OPTIONS');
  try {
    const auth = await requireActiveStaffSession({
      req,
      allowMobileBearer: true,
      corsHeaders: cors,
    });
    if (!auth.ok) return auth.response;

    const { id } = await params;
    const raw = (await req.json()) as Record<string, unknown>;
    const ALLOWED_FIELDS = new Set([
      'title',
      'slug',
      'description',
      'longDescription',
      'descriptionHeading',
      'keyFeatures',
      'specifications',
      'price',
      'compareAtPrice',
      'category',
      'attributes',
      'tags',
      'images',
      'badge',
      'ageRange',
      'inventory',
      'isPublished',
      'isFreeShipping',
      'shippingRate',
      'hasVariations',
      'variationTypes',
      'variants',
    ]);
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (ALLOWED_FIELDS.has(k)) {
        data[k] = v;
      }
    }

    // Sanitize image URLs
    if (data.images && Array.isArray(data.images)) {
      data.images = data.images.filter(
        (img: ProductImageItem) => Boolean(img?.url && (img.url.startsWith('http') || img.url.startsWith('/')))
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

    const existingProduct = await Product.findById(id);
    if (!existingProduct) {
      return NextResponse.json(
        { success: false, error: 'Product not found' },
        { status: 404, headers: cors }
      );
    }

    // Delete Cloudinary images that were removed in this update
    const existingUrls = existingProduct.images?.map((img: ProductImageItem) => img.url) || [];
    const newUrls = (data.images as ProductImageItem[] | undefined)?.map((img: ProductImageItem) => img.url) || [];
    const urlsToDelete = existingUrls.filter(
      (url: string) => !newUrls.includes(url) && isCloudinaryUrl(url)
    );
    for (const url of urlsToDelete) {
      try {
        await deleteImage(url);
      } catch (err) {
        console.error(`[PUT /api/products/${id}] Cloudinary delete failed:`, err);
      }
    }

    const product = await Product.findByIdAndUpdate(id, { $set: data }, {
      new: true,
      runValidators: true,
    });

    // Bump last-updated so mobile polling detects this change
    await touchProductsTimestamp();

    // Invalidate Redis caches + trigger Next.js ISR revalidate
    await invalidateProduct(id, product?.slug);

    return NextResponse.json(
      { success: true, data: product },
      { headers: cors }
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

// ─────────────────────────────────────────────────────────────
// DELETE /api/products/[id] — Delete product (admin / manager only)
// ─────────────────────────────────────────────────────────────
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const cors = getCorsHeaders(req, 'GET, PUT, DELETE, OPTIONS');
  try {
    const auth = await requireActiveStaffSession({
      req,
      allowMobileBearer: true,
      corsHeaders: cors,
    });
    if (!auth.ok) return auth.response;

    const { id } = await params;
    await connectToDatabase();

    const product = await Product.findById(id);
    if (!product) {
      return NextResponse.json(
        { success: false, error: 'Product not found' },
        { status: 404, headers: cors }
      );
    }

    // Delete Cloudinary images
    if (product.images && Array.isArray(product.images)) {
      for (const img of product.images) {
        if (isCloudinaryUrl(img.url)) {
          try {
            await deleteImage(img.url);
          } catch (err) {
            console.error(`[DELETE /api/products/${id}] Cloudinary delete failed:`, err);
          }
        }
      }
    }

    await Product.findByIdAndDelete(id);

    // Bump last-updated so mobile polling detects this deletion
    await touchProductsTimestamp();

    // Invalidate Redis caches + trigger Next.js ISR revalidate
    await invalidateProduct(id, product.slug);

    return NextResponse.json(
      { success: true, data: { message: 'Product deleted' } },
      { headers: cors }
    );
  } catch (error: unknown) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? (error as Error).message : String(error) },
      { status: 500, headers: cors }
    );
  }
}

export async function OPTIONS(req: NextRequest) {
  return handleCorsPreflight(req, 'GET, PUT, DELETE, OPTIONS');
}
