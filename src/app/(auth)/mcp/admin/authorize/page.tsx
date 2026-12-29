import React, { Suspense } from "react";
import { Loader2 } from "lucide-react";
import { getVerifiedAuthorizeSession } from "@/lib/mcp/auth-page";
import AdminAuthorizeClient from "./AdminAuthorizeClient";

export const dynamic = "force-dynamic";

export default async function AdminMcpAuthorizePage() {
  const verified = await getVerifiedAuthorizeSession();

  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-[#FAF7F2]">
          <Loader2 className="w-7 h-7 animate-spin text-[#5428D8]" />
        </div>
      }
    >
      <AdminAuthorizeClient
        authenticated={verified.authenticated}
        email={verified.email}
        verifiedRole={verified.verifiedRole}
        isVerifiedAdmin={verified.isVerifiedAdmin}
      />
    </Suspense>
  );
}
