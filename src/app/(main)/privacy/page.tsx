import Link from "next/link";

export const metadata = {
  title: "Privacy Policy",
  description: "How Toy Hourse collects, uses, and protects your personal information.",
};

export default function PrivacyPage() {
  return (
    <div className="max-w-3xl mx-auto px-5 py-14 space-y-6 text-gray-700">
      <h1 className="text-3xl font-bold text-gray-900">Privacy Policy</h1>
      <p className="text-sm text-gray-500">Last updated: 2026</p>
      <p className="leading-relaxed">
        Toy Hourse respects your privacy. We collect only the information needed to process your
        orders, arrange courier delivery, and provide customer support (such as your name, phone
        number, delivery address, and optional email address).
      </p>
      <p className="leading-relaxed">
        We never sell your personal data to third parties. Order delivery details are shared only
        with our authorized courier partners to complete your shipment.
      </p>
      <p className="leading-relaxed">
        Questions about your data?{" "}
        <Link href="/contact" className="text-[#6B32E4] font-medium hover:underline">
          Contact Support
        </Link>
        .
      </p>
    </div>
  );
}
