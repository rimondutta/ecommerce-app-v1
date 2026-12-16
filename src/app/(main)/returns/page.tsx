import Link from "next/link";

export const metadata = {
  title: "Returns & Exchanges",
  description: "Easy 7-day return and replacement policy at Toy Hourse.",
};

export default function ReturnsPage() {
  return (
    <div className="max-w-3xl mx-auto px-5 py-14 space-y-6 text-gray-700">
      <h1 className="text-3xl font-bold text-gray-900">Returns &amp; Exchanges</h1>
      <p className="leading-relaxed">
        We stand behind the quality and safety of every item we deliver. If your order arrives
        damaged, defective, or incorrect, you can request a return or replacement within 7 days of
        delivery.
      </p>
      <ul className="list-disc pl-5 space-y-2 text-sm">
        <li>Keep original packaging and tags intact where possible.</li>
        <li>Inspect your parcel upon delivery and share photos if an item is damaged.</li>
        <li>
          Reach out via our{" "}
          <Link href="/contact" className="text-[#6B32E4] font-medium hover:underline">
            Contact page
          </Link>{" "}
          with your order number for fast resolution.
        </li>
      </ul>
    </div>
  );
}
