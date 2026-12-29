import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import { PRODUCT_CSV_HEADERS, formatProductCsvRow } from '@/lib/csvHelper';

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes((session.user as { role?: string })?.role || '')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();

    // Stream export using a Mongoose cursor so large catalogs never spike server memory
    const cursor = Product.find({})
      .select('title slug price compareAtPrice category inventory description ageRange badge images tags isPublished')
      .populate('category', 'name')
      .sort({ createdAt: -1 })
      .lean()
      .cursor({ batchSize: 100 });

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode(`${PRODUCT_CSV_HEADERS.join(',')}\r\n`));
          for await (const doc of cursor) {
            const line = `${formatProductCsvRow(doc as unknown as Record<string, unknown>)}\r\n`;
            controller.enqueue(encoder.encode(line));
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel() {
        await cursor.close().catch(() => undefined);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="products_export_${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'Failed to export products' },
      { status: 500 }
    );
  }
}
