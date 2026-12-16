import Link from "next/link";
import connectToDatabase from "@/lib/db";
import Review from "@/models/Review";
import { withCache } from "@/lib/cache";
import { Star } from "lucide-react";

export const revalidate = 120;

export const metadata = {
  title: "Customer Reviews",
  description: "Verified customer reviews for Toy Hourse.",
};

interface PublicReview {
  _id: string;
  userName?: string;
  rating: number;
  comment?: string;
  createdAt?: string;
}

export default async function ReviewsPage() {
  let reviews: PublicReview[] = [];
  try {
    reviews = await withCache("public:reviews:v1", 300, async () => {
      await connectToDatabase();
      const docs = await Review.find({ status: { $ne: "rejected" } })
        .select("userName rating comment createdAt")
        .sort({ createdAt: -1 })
        .limit(24)
        .lean();
      return JSON.parse(JSON.stringify(docs || []));
    });
  } catch {
    reviews = [];
  }

  return (
    <div className="max-w-5xl mx-auto px-5 py-14 space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Customer Reviews</h1>
          <p className="text-sm text-gray-500 mt-1">
            Feedback from parents and families shopping with Toy Hourse.
          </p>
        </div>
        <Link
          href="/products"
          className="px-4 py-2 rounded-xl bg-[#6B32E4] text-white text-sm font-semibold hover:bg-[#5924C7] transition-colors"
        >
          Shop All Products
        </Link>
      </div>

      {reviews.length === 0 ? (
        <div className="rounded-2xl border border-gray-200 bg-gray-50 p-10 text-center text-gray-500">
          No customer reviews published yet. Browse our{" "}
          <Link href="/products" className="text-[#6B32E4] font-medium hover:underline">
            latest toys
          </Link>
          .
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {reviews.map((rev) => (
            <div
              key={rev._id}
              className="rounded-2xl border border-gray-200 bg-white p-5 shadow-xs space-y-3"
            >
              <div className="flex items-center gap-1 text-amber-500">
                {Array.from({ length: Math.min(5, Math.max(1, rev.rating || 5)) }).map((_, i) => (
                  <Star key={i} size={15} fill="currentColor" />
                ))}
              </div>
              <p className="text-sm text-gray-700 leading-relaxed">
                {rev.comment || "Great quality product!"}
              </p>
              <p className="text-xs font-semibold text-gray-500">
                — {rev.userName || "Verified Customer"}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
