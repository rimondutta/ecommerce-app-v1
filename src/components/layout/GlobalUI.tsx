"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useSearch } from "@/components/providers/SearchProvider";
import { useCart } from "@/components/providers/CartProvider";
import { useQuickLookStore } from "@/store/quickLookStore";
import { useUIStore } from "@/store/uiStore";

const CartDrawer = dynamic(() => import("@/components/playshelf/CartDrawer"), { ssr: false });
const SearchDrawer = dynamic(() => import("@/components/ui/SearchDrawer"), { ssr: false });
const QuickLookDrawer = dynamic(() => import("@/components/ui/QuickLookDrawer"), { ssr: false });
const MobileMenu = dynamic(() => import("@/components/layout/MobileMenu"), { ssr: false });
const Chatbot = dynamic(() => import("@/components/Chatbot"), { ssr: false });
const AuthModal = dynamic(() => import("@/components/auth/AuthModal"), { ssr: false });

function useMountOnceOpen(isOpen: boolean): boolean {
  const [mounted, setMounted] = useState(isOpen);
  if (isOpen && !mounted) {
    setMounted(true);
  }
  return mounted;
}

export default function GlobalUI() {
  const { isOpen: isSearchOpen, closeSearch } = useSearch();
  const isCartOpen = useCart().isOpen;
  const isQuickLookOpen = useQuickLookStore((s) => s.isOpen);
  const isMobileMenuOpen = useUIStore((s) => s.isMobileMenuOpen);
  const isAuthModalOpen = useUIStore((s) => s.isAuthModalOpen);

  const showCart = useMountOnceOpen(isCartOpen);
  const showSearch = useMountOnceOpen(isSearchOpen);
  const showQuickLook = useMountOnceOpen(isQuickLookOpen);
  const showMobileMenu = useMountOnceOpen(isMobileMenuOpen);
  const showAuthModal = useMountOnceOpen(isAuthModalOpen);

  const [showChatbot, setShowChatbot] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      const id = (
        window as unknown as {
          requestIdleCallback: (cb: () => void, opt?: { timeout: number }) => number;
        }
      ).requestIdleCallback(() => setShowChatbot(true), { timeout: 2500 });
      return () =>
        (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(id);
    }
    const timer = setTimeout(() => setShowChatbot(true), 1500);
    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      {showCart && <CartDrawer />}
      {showSearch && <SearchDrawer isOpen={isSearchOpen} onClose={closeSearch} />}
      {showQuickLook && <QuickLookDrawer />}
      {showMobileMenu && <MobileMenu />}
      {showAuthModal && <AuthModal />}
      {showChatbot && <Chatbot />}
    </>
  );
}
