import Homepage from "@/components/sections/Homepage";
import connectToDatabase from "@/lib/db";
import Product from "@/models/Product";
import Category from "@/models/Category";
import BlogPost from "@/models/BlogPost";

// Set ISR Revalidation window to 60 seconds.
export const revalidate = 60;

interface HomeProduct {
  _id: string;
  title: string;
  slug: string;
  price: number;
  compareAtPrice?: number;
  images: { url: string; alt?: string }[];
  badge?: string;
  ageRange?: string;
  rating?: number;
  reviewCount?: number;
  category?: string;
  inventory?: number;
  hasVariations?: boolean;
  isFreeShipping?: boolean;
  tags?: string[];
  variants?: { stock?: number; isActive?: boolean }[];
}

interface HomeCategory {
  name: string;
  slug: string;
  image: string;
}

interface HomeBlog {
  _id: string | { toString(): string };
  title: string;
  slug: string;
  category?: string;
  excerpt?: string;
  publishedAt?: string | Date;
  createdAt?: string | Date;
  featuredImage?: { url?: string; alt?: string };
}

interface HomePayload {
  trendingProducts: HomeProduct[];
  categories: HomeCategory[];
  latestBlogs: HomeBlog[];
  specialOfferProducts: HomeProduct[];
  bestsellingProducts: HomeProduct[];
  discountProducts: HomeProduct[];
  freeDeliveryProducts: HomeProduct[];
}

export default async function Home() {
  let payload: HomePayload = {
    trendingProducts: [],
    categories: [],
    latestBlogs: [],
    specialOfferProducts: [],
    bestsellingProducts: [],
    discountProducts: [],
    freeDeliveryProducts: [],
  };

  try {
    const { withCache } = await import("@/lib/cache");

    // Cache serialized homepage shelves cleanly once; consolidate 4 tag/shipping queries into 1
    payload = await withCache<HomePayload>("home:isr:data:v2", 60, async () => {
      await connectToDatabase();

      const productFields =
        "title price compareAtPrice slug images badge rating reviewCount tags category inventory hasVariations isFreeShipping variants.stock variants.isActive";

      const [dbTrending, dbCategories, dbBlogs, taggedPool] = await Promise.all([
        Product.find({ isPublished: true })
          .select(productFields)
          .sort({ createdAt: -1 })
          .limit(4)
          .lean(),
        Category.find({ isActive: true })
          .select("name slug description image isActive")
          .sort({ createdAt: -1 })
          .limit(40)
          .lean(),
        BlogPost.find({ isPublished: true })
          .select("_id title slug category excerpt publishedAt createdAt featuredImage")
          .sort({ publishedAt: -1 })
          .limit(3)
          .lean(),
        Product.find({
          isPublished: true,
          $or: [
            { tags: { $in: ["specialoffer", "bestselling", "discount", "freedelivery", "freeshipping"] } },
            { isFreeShipping: true },
          ],
        })
          .select(productFields)
          .sort({ createdAt: -1 })
          .limit(50)
          .lean(),
      ]);

      const serializedPool = JSON.parse(JSON.stringify(taggedPool || [])) as HomeProduct[];

      return {
        trendingProducts: JSON.parse(JSON.stringify(dbTrending || [])) as HomeProduct[],
        categories: JSON.parse(JSON.stringify(dbCategories || [])) as HomeCategory[],
        latestBlogs: JSON.parse(JSON.stringify(dbBlogs || [])) as HomeBlog[],
        specialOfferProducts: serializedPool
          .filter((p) => Array.isArray(p.tags) && p.tags.includes("specialoffer"))
          .slice(0, 12),
        bestsellingProducts: serializedPool
          .filter((p) => Array.isArray(p.tags) && p.tags.includes("bestselling"))
          .slice(0, 10),
        discountProducts: serializedPool
          .filter((p) => Array.isArray(p.tags) && p.tags.includes("discount"))
          .slice(0, 10),
        freeDeliveryProducts: serializedPool
          .filter(
            (p) =>
              p.isFreeShipping === true ||
              (Array.isArray(p.tags) &&
                (p.tags.includes("freedelivery") || p.tags.includes("freeshipping")))
          )
          .slice(0, 10),
      };
    });
  } catch (error) {
    console.warn("Could not load initial homepage data (DB offline or build-time prerender):", error);
  }

  return (
    <Homepage
      initialTrendingProducts={payload.trendingProducts}
      initialCategories={payload.categories}
      initialBlogs={payload.latestBlogs}
      initialSpecialOfferProducts={payload.specialOfferProducts}
      initialBestsellingProducts={payload.bestsellingProducts}
      initialDiscountProducts={payload.discountProducts}
      initialFreeDeliveryProducts={payload.freeDeliveryProducts}
    />
  );
}
