import type { Metadata } from "next";
import AdminMcpDocsClient from "@/components/admin/AdminMcpDocsClient";

export const metadata: Metadata = {
  title: "Admin MCP Connect Docs | Toy Hourse",
  description:
    "Connection documentation, OAuth 2.1 endpoints, short-lived token management, and tool reference for ToyHourse Admin MCP.",
};

export default function AdminMcpDocsPage() {
  return <AdminMcpDocsClient />;
}
