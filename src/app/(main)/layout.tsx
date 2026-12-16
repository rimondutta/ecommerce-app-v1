import TopNavbar from "@/components/layout/TopNavbar";
import Footer from "@/components/layout/Footer";
import connectToDatabase from "@/lib/db";
import Category from "@/models/Category";
import MenuItem from "@/models/MenuItem";
import { withCache } from "@/lib/cache";
import { DEFAULT_MENU_ITEMS } from "@/lib/defaultMenu";

async function getNavData() {
  try {
    const [categories, menuItems] = await Promise.all([
      withCache("api:categories:list", 300, async () => {
        await connectToDatabase();
        return await Category.find({ isActive: true })
          .select("name slug description image")
          .sort({ name: 1 })
          .limit(100)
          .lean();
      }),
      withCache("api:menu:list", 120, async () => {
        await connectToDatabase();
        let dbItems = await MenuItem.find({ isActive: true }).sort({ order: 1 }).lean();
        if (!dbItems || dbItems.length === 0) {
          const count = await MenuItem.countDocuments();
          if (count === 0) {
            await MenuItem.insertMany(DEFAULT_MENU_ITEMS);
            dbItems = await MenuItem.find({ isActive: true }).sort({ order: 1 }).lean();
          }
        }
        return dbItems;
      }),
    ]);

    return {
      initialCategories: JSON.parse(JSON.stringify(categories || [])),
      initialMenuItems: JSON.parse(JSON.stringify(menuItems || [])),
    };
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
