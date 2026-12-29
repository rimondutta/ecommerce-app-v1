import TopNavbar from "@/components/layout/TopNavbar";
import Footer from "@/components/layout/Footer";
import connectToDatabase from "@/lib/db";
import Category from "@/models/Category";
import MenuItem from "@/models/MenuItem";
import { withCache } from "@/lib/cache";
import { DEFAULT_MENU_ITEMS } from "@/lib/defaultMenu";

async function getNavData() {
  try {
    const [initialCategories, initialMenuItems] = await Promise.all([
      withCache("api:categories:serialized:v1", 300, async () => {
        await connectToDatabase();
        const docs = await Category.find({ isActive: true })
          .select("name slug description image")
          .sort({ name: 1 })
          .limit(100)
          .lean();
        return JSON.parse(JSON.stringify(docs || []));
      }),
      withCache("api:menu:serialized:v1", 120, async () => {
        await connectToDatabase();
        const selectFields = "_id label url icon badge openInNewTab isActive order children";
        let dbItems = await MenuItem.find({ isActive: true })
          .select(selectFields)
          .sort({ order: 1 })
          .limit(50)
          .lean();
        if (!dbItems || dbItems.length === 0) {
          const count = await MenuItem.countDocuments();
          if (count === 0) {
            await MenuItem.insertMany(DEFAULT_MENU_ITEMS);
            dbItems = await MenuItem.find({ isActive: true })
              .select(selectFields)
              .sort({ order: 1 })
              .limit(50)
              .lean();
          }
        }
        return JSON.parse(JSON.stringify(dbItems || []));
      }),
    ]);

    return { initialCategories, initialMenuItems };
  } catch {
    return { initialCategories: undefined, initialMenuItems: undefined };
  }
}

export default async function MainLayout({ children }: { children: React.ReactNode }) {
  const { initialCategories, initialMenuItems } = await getNavData();

  return (
    <div className="relative min-h-screen w-full bg-white text-gray-900" suppressHydrationWarning>
      <div className="flex flex-col min-h-screen" suppressHydrationWarning>
        <TopNavbar
          initialCategories={initialCategories}
          initialMenuItems={initialMenuItems}
        />
        <main className="flex-1 flex flex-col" suppressHydrationWarning>{children}</main>
        <Footer />
      </div>
    </div>
  );
}
