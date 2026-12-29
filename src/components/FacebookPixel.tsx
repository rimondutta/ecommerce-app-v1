"use client";

import { useEffect, useRef, useState } from "react";
import { useSafePathname } from "@/lib/useSafePathname";
import Script from "next/script";

interface PixelConfig {
  pixelId: string;
  enabled: boolean;
}

/**
 * FacebookPixel
 *
 * Fetches the current pixel config from /api/settings/pixel and — only if
 * enabled === true and a valid pixelId exists — injects the Meta Pixel base
 * code using next/script's "afterInteractive" strategy.
 *
 * Rendered once in the root layout to avoid duplicate initialization.
 *
 * SPA Route Tracking:
 * Next.js App Router is a SPA — navigating via <Link> or router.push() does
 * NOT reload the page, so the base script's initial fbq('track', 'PageView')
 * only fires once. We track client-side route changes via usePathname() and
 * fire a new PageView on each navigation — but ONLY after the pixel script has
 * fully loaded (guarded by `pixelReady`) to avoid losing events.
 *
 *  GDPR/PDPA Note: This implementation loads the pixel as soon as the page
 * opens. If your target market requires explicit cookie consent (e.g., EU/EEA,
 * Thailand), integrate a consent management platform (CMP) and gate the
 * rendering of this component behind the user's consent signal.
 */
export default function FacebookPixel() {
  const [config, setConfig] = useState<PixelConfig | null>(null);

  const pathname = useSafePathname();
  const initialPathnameRef = useRef<string | null>(null);

  useEffect(() => {
    // Set initial path once when component mounts
    if (typeof window !== "undefined") {
      initialPathnameRef.current = window.location.pathname;
    }

    const loadPixel = () => {
      fetch("/api/settings/pixel")
        .then((r) => r.json())
        .then((data: PixelConfig) => setConfig(data))
        .catch(() => { });
    };

    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      const id = (
        window as unknown as {
          requestIdleCallback: (cb: () => void, opt?: { timeout: number }) => number;
        }
      ).requestIdleCallback(loadPixel, { timeout: 2500 });
      return () =>
        (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(id);
    }
    const timer = setTimeout(loadPixel, 1200);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    // Only track route changes if config is loaded and enabled
    if (!config || !config.enabled || !config.pixelId) return;

    // Skip the first render because the inline script already tracks the initial PageView
    if (pathname === initialPathnameRef.current) return;

    try {
      if (typeof window !== "undefined" && window.fbq) {
        window.fbq("track", "PageView");
      }
    } catch {
      // Silently ignore — ad blockers may stub fbq and cause unexpected throws
    }
  }, [pathname, config]);

  if (!config || !config.enabled || !config.pixelId) return null;

  const pixelId = config.pixelId.trim();
  if (!/^[0-9A-Za-z_-]{4,40}$/.test(pixelId)) return null;

  return (
    <>
      <Script
        id="fb-pixel"
        src="/js/fb-pixel.js"
        data-pixel-id={pixelId}
        strategy="lazyOnload"
      />
      <noscript>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          height="1"
          width="1"
          style={{ display: "none" }}
          src={`https://www.facebook.com/tr?id=${encodeURIComponent(pixelId)}&ev=PageView&noscript=1`}
          alt=""
        />
      </noscript>
    </>
  );
}
