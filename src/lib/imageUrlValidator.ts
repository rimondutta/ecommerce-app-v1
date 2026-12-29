import { cleanEnv } from '@/lib/env';

const MAX_IMAGE_URL_LENGTH = 500;

export function getApprovedProfileImageHosts(): Set<string> {
  return new Set([
    'res.cloudinary.com',
    'lh3.googleusercontent.com',
    'i.pravatar.cc',
  ]);
}

/**
 * Strictly validates user profile image URLs against HTTPS-only and approved image CDN hosts
 * matching `images.remotePatterns` in `next.config.ts`.
 */
export function validateApprovedProfileImageUrl(rawUrl: unknown): {
  valid: boolean;
  url?: string;
  error?: string;
} {
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: 'Image URL must be a string.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Image URL cannot be empty.' };
  }

  if (trimmed.length > MAX_IMAGE_URL_LENGTH) {
    return { valid: false, error: `Image URL exceeds ${MAX_IMAGE_URL_LENGTH} characters.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Malformed image URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Image URL must use HTTPS.' };
  }

  if (parsed.username || parsed.password || parsed.port) {
    return { valid: false, error: 'Image URL cannot contain credentials or non-standard ports.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = getApprovedProfileImageHosts();
  if (!allowedHosts.has(hostname)) {
    return { valid: false, error: 'Image host is not in the approved allowlist.' };
  }

  if (hostname === 'res.cloudinary.com') {
    const cloudName =
      cleanEnv(process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME) ||
      cleanEnv(process.env.CLOUDINARY_CLOUD_NAME) ||
      'dciffpt3t';
    if (!parsed.pathname.startsWith(`/${cloudName}/`)) {
      return { valid: false, error: 'Cloudinary image URL must belong to the store cloud bucket.' };
    }
  }

  return { valid: true, url: parsed.href };
}
