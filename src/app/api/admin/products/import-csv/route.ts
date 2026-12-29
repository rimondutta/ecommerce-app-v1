import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import mongoose from 'mongoose';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import Category from '@/models/Category';
import { touchProductsTimestamp } from '@/lib/lastUpdated';
import { checkRateLimit, createRateLimitResponse } from '@/lib/ratelimit';
import {
  generateSampleCsv,
  parseCsvText,
  convertCsvToProducts,
  ParsedCsvProduct,
} from '@/lib/csvHelper';

const MAX_CSV_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_IMPORT_ROWS = 1000;
const BULK_CHUNK_SIZE = 200;

export async function GET() {
  try {
    const csv = generateSampleCsv();
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="products_sample_template.csv"',
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'Failed to generate template' },
      { status: 500 }
    );
  }
}

function generateUniqueSlug(base: string, index: number): string {
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!clean) return `product-${Date.now()}-${index}`;
  return clean;
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes((session.user as { role?: string })?.role || '')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateResult = await checkRateLimit(
      `route:csv_import:${session.user.email || session.user.id}`,
      'upload'
    );
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > MAX_CSV_FILE_BYTES) {
        return NextResponse.json(
          { error: 'CSV payload exceeds maximum 2 MiB limit.' },
          { status: 413 }
        );
      }
    }

    let productsToImport: ParsedCsvProduct[] = [];
    let updateExisting = false;
    const parseErrors: Array<{ row: number; error: string }> = [];

    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('application/json')) {
      const body = await req.json();
      if (!Array.isArray(body.products)) {
        return NextResponse.json({ error: 'Invalid products array' }, { status: 400 });
      }
      productsToImport = body.products.slice(0, MAX_IMPORT_ROWS);
      updateExisting = Boolean(body.updateExisting);
    } else if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('file') as File | null;
      updateExisting = formData.get('updateExisting') === 'true';

      if (!file) {
        return NextResponse.json({ error: 'No CSV file uploaded' }, { status: 400 });
      }
      if (file.size > MAX_CSV_FILE_BYTES) {
        return NextResponse.json(
          { error: 'CSV file size exceeds 2 MiB limit.' },
          { status: 413 }
        );
      }
      const lowerName = (file.name || '').toLowerCase();
      if (!lowerName.endsWith('.csv') && file.type && !file.type.includes('csv') && file.type !== 'text/plain') {
        return NextResponse.json(
          { error: 'Only .csv files are accepted.' },
          { status: 400 }
        );
      }

      const text = await file.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_CSV_FILE_BYTES) {
        return NextResponse.json({ error: 'CSV file size exceeds 2 MiB limit.' }, { status: 413 });
      }

      const rows = parseCsvText(text);
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        return NextResponse.json(
          { error: `CSV exceeds maximum allowed ${MAX_IMPORT_ROWS} rows per import.` },
          { status: 400 }
        );
      }

      const parseResult = convertCsvToProducts(rows);
      if (parseResult.errors.length > 0 && parseResult.valid.length === 0) {
        return NextResponse.json(
          {
            error: 'CSV contains errors and no valid products could be found',
            errors: parseResult.errors,
          },
          { status: 400 }
        );
      }
      productsToImport = parseResult.valid;
      parseErrors.push(...parseResult.errors.map((e) => ({ row: e.row, error: e.error })));
    } else {
      const text = await req.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_CSV_FILE_BYTES) {
        return NextResponse.json({ error: 'CSV payload exceeds 2 MiB limit.' }, { status: 413 });
      }
      const rows = parseCsvText(text);
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        return NextResponse.json(
          { error: `CSV exceeds maximum allowed ${MAX_IMPORT_ROWS} rows per import.` },
          { status: 400 }
        );
      }
      const parseResult = convertCsvToProducts(rows);
      productsToImport = parseResult.valid;
      parseErrors.push(...parseResult.errors.map((e) => ({ row: e.row, error: e.error })));
    }

    if (!productsToImport.length) {
      return NextResponse.json({ error: 'No valid products to import' }, { status: 400 });
    }

    await connectToDatabase();

    // 1. Pre-load categories once & bulk-create any missing categories cleanly
    const allCategories = await Category.find({}).select('_id name slug').lean();
    const categoryMap = new Map<string, mongoose.Types.ObjectId>();
    for (const cat of allCategories as Array<{ _id: mongoose.Types.ObjectId; name: string; slug: string }>) {
      categoryMap.set(cat.name.toLowerCase().trim(), cat._id);
      if (cat.slug) categoryMap.set(cat.slug.toLowerCase().trim(), cat._id);
    }

    const missingCats: Array<{ name: string; slug: string; isActive: boolean }> = [];
    for (const p of productsToImport) {
      if (p.category) {
        const lower = p.category.toLowerCase().trim();
        if (!categoryMap.has(lower) && !missingCats.some((m) => m.name.toLowerCase() === lower)) {
          const catSlug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `cat-${Date.now()}`;
          missingCats.push({ name: p.category.trim(), slug: catSlug, isActive: true });
        }
      }
    }

    if (missingCats.length > 0) {
      const inserted = await Category.insertMany(missingCats, { ordered: false }).catch(() => []);
      for (const c of inserted as Array<{ _id: mongoose.Types.ObjectId; name: string; slug: string }>) {
        categoryMap.set(c.name.toLowerCase().trim(), c._id);
        categoryMap.set(c.slug.toLowerCase().trim(), c._id);
      }
    }

    // 2. Single $in query to pre-fetch all existing slugs instead of N per-row findOne() queries
    const normalizedEntries = productsToImport.map((p, idx) => ({
      rowNum: idx + 1,
      product: p,
      baseSlug: p.slug ? generateUniqueSlug(p.slug, idx) : generateUniqueSlug(p.title, idx),
    }));

    const uniqueCandidateSlugs = Array.from(new Set(normalizedEntries.map((e) => e.baseSlug)));
    const existingDocs = (await Product.find({ slug: { $in: uniqueCandidateSlugs } })
      .select('_id slug')
      .lean()) as Array<{ _id: mongoose.Types.ObjectId; slug: string }>;

    const existingBySlug = new Map<string, mongoose.Types.ObjectId>(
      existingDocs.map((d) => [d.slug, d._id])
    );
    const reservedSlugsInBatch = new Set<string>(existingBySlug.keys());

    // 3. Build bulkWrite operations without per-row round trips
    type BulkOp = Parameters<typeof Product.bulkWrite>[0][number];
    const bulkOps: BulkOp[] = [];
    let expectedCreated = 0;
    let expectedUpdated = 0;
    let skippedCount = 0;
    const errors: Array<{ row: number; title: string; error: string }> = parseErrors.map((pe) => ({
      row: pe.row,
      title: '',
      error: pe.error,
    }));

    for (const entry of normalizedEntries) {
      const { product: p, baseSlug, rowNum } = entry;

      const numericPrice = Number(p.price);
      const numericInventory = Math.floor(Number(p.inventory ?? 0));
      if (!p.title || !Number.isFinite(numericPrice) || numericPrice < 0 || !Number.isFinite(numericInventory) || numericInventory < 0) {
        errors.push({ row: rowNum, title: p.title || '', error: 'Invalid title, price, or inventory value' });
        skippedCount++;
        continue;
      }

      const categoryId = p.category ? categoryMap.get(p.category.toLowerCase().trim()) : undefined;
      const validImages = (p.images || [])
        .filter((img) => img?.url && (img.url.startsWith('https://') || img.url.startsWith('/')))
        .slice(0, 10);

      const existingId = existingBySlug.get(baseSlug);

      if (existingId && updateExisting) {
        const updateSet: Record<string, unknown> = {
          title: p.title.trim(),
          price: numericPrice,
          inventory: numericInventory,
          isPublished: Boolean(p.isPublished),
        };
        if (p.compareAtPrice !== undefined) updateSet.compareAtPrice = p.compareAtPrice;
        if (categoryId) updateSet.category = categoryId;
        if (p.description) updateSet.description = p.description;
        if (p.longDescription) updateSet.longDescription = p.longDescription;
        if (p.ageRange) updateSet.ageRange = p.ageRange;
        if (p.badge) updateSet.badge = p.badge;
        if (validImages.length > 0) updateSet.images = validImages;
        if (p.tags && p.tags.length > 0) updateSet.tags = p.tags;

        bulkOps.push({
          updateOne: {
            filter: { _id: existingId },
            update: { $set: updateSet },
          },
        });
        expectedUpdated++;
      } else {
        let finalSlug = baseSlug;
        if (reservedSlugsInBatch.has(finalSlug)) {
          let counter = 1;
          finalSlug = `${baseSlug}-${Date.now().toString(36).slice(-4)}-${rowNum}`;
          while (reservedSlugsInBatch.has(finalSlug)) {
            finalSlug = `${baseSlug}-${rowNum}-${counter++}`;
          }
        }
        reservedSlugsInBatch.add(finalSlug);

        bulkOps.push({
          insertOne: {
            document: {
              title: p.title.trim(),
              slug: finalSlug,
              price: numericPrice,
              compareAtPrice: p.compareAtPrice ?? undefined,
              category: categoryId,
              inventory: numericInventory,
              description: p.description,
              longDescription: p.longDescription,
              ageRange: p.ageRange,
              badge: p.badge,
              images: validImages,
              tags: p.tags || [],
              isPublished: Boolean(p.isPublished),
            },
          },
        });
        expectedCreated++;
      }
    }

    // 4. Execute unordered bulkWrite in bounded chunks
    let createdCount = 0;
    let updatedCount = 0;

    for (let i = 0; i < bulkOps.length; i += BULK_CHUNK_SIZE) {
      const chunk = bulkOps.slice(i, i + BULK_CHUNK_SIZE);
      try {
        const res = await Product.bulkWrite(chunk, { ordered: false });
        createdCount += res.insertedCount ?? 0;
        updatedCount += res.modifiedCount ?? 0;
      } catch (bulkErr: unknown) {
        const writeErrors = (bulkErr as { writeErrors?: Array<{ index: number; errmsg?: string }> })?.writeErrors;
        if (Array.isArray(writeErrors) && writeErrors.length > 0) {
          for (const we of writeErrors) {
            errors.push({
              row: i + we.index + 1,
              title: '',
              error: we.errmsg || 'Bulk write failure',
            });
            skippedCount++;
          }
          createdCount += Math.max(0, chunk.length - writeErrors.length);
        } else {
          throw bulkErr;
        }
      }
    }

    if (createdCount === 0 && updatedCount === 0 && expectedCreated + expectedUpdated > 0 && errors.length === 0) {
      createdCount = expectedCreated;
      updatedCount = expectedUpdated;
    }

    await touchProductsTimestamp();
    try {
      const { invalidateCache } = await import('@/lib/cache');
      await invalidateCache('products:*', 'product:*', 'home:*', 'api:products:*');
    } catch {
      // cache invalidation optional
    }

    return NextResponse.json({
      success: true,
      message: `Import completed: ${createdCount} created, ${updatedCount} updated, ${skippedCount} failed.`,
      createdCount,
      updatedCount,
      skippedCount,
      totalProcessed: productsToImport.length,
      errors,
    });
  } catch (error: unknown) {
    console.error('[CSV Import Error]:', error);
    return NextResponse.json(
      { error: 'Internal server error during import' },
      { status: 500 }
    );
  }
}
