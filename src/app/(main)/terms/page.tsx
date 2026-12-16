import Link from "next/link";

export const metadata = {
  title: "Terms of Use",
  description: "Terms and conditions for shopping with Toy Hourse.",
};

export default function TermsPage() {
  return (
    <div className="max-w-3xl mx-auto px-5 py-14 space-y-6 text-gray-700">
      <h1 className="text-3xl font-bold text-gray-900">Terms of Use</h1>
      <p className="text-sm text-gray-500">Last updated: 2026</p>
      <p className="leading-relaxed">
        By placing an order on Toy Hourse, you agree to provide accurate contact and delivery
        information so our courier team can reach you cleanly.
      </p>
      <p className="leading-relaxed">
        Product prices, shipping charges, and promotional offers are shown clearly at checkout
        before order confirmation. For any assistance, please visit our{" "}
        <Link href="/contact" className="text-[#6B32E4] font-medium hover:underline">
          Help Center
        </Link>
        .
      </p>
    </div>
  );
}
