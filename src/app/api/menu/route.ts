import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/db';
import MenuItem from '@/models/MenuItem';
import { DEFAULT_MENU_ITEMS } from '@/lib/defaultMenu';
import { withCache } from '@/lib/cache';

export async function GET() {
  try {
    const items = await withCache('api:menu:list', 120, async () => {
      await connectToDatabase();
      let dbItems = await MenuItem.find({ isActive: true }).sort({ order: 1 }).lean();

      // If completely empty, auto-seed defaults so website is never empty
      if (!dbItems || dbItems.length === 0) {
        const count = await MenuItem.countDocuments();
        if (count === 0) {
          await MenuItem.insertMany(DEFAULT_MENU_ITEMS);
          dbItems = await MenuItem.find({ isActive: true }).sort({ order: 1 }).lean();
        }
      }

      return dbItems;
    });

    return NextResponse.json(
      { success: true, data: items },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=600',
        },
      }
    );
  } catch (err: unknown) {
    console.error('[GET /api/menu] Error:', err);
    return NextResponse.json({ success: true, data: DEFAULT_MENU_ITEMS });
  }
}
