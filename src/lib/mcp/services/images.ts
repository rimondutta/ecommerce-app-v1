import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import mongoose from 'mongoose';
import * as z from 'zod/v4';
import dbConnect from '@/lib/db';
import Product from '@/models/Product';
import AuditLog from '@/models/AuditLog';
import cloudinary, { deleteImage, isCloudinaryUrl, uploadImage } from '@/lib/cloudinary';
import { sanitizeFilename, validateImageBuffer } from '@/lib/imageValidator';
import { invalidateProduct, invalidateProductListings } from '@/lib/cache/invalidation';
import { isPrivateOrReservedIp } from '@/lib/mcp/oauth';
import type { McpPrincipal } from '@/lib/mcp/context';
import {
  AdminAttachProductImagesInputSchema,
  AdminCreateImageUploadInputSchema,
  AdminProductIdInputSchema,
  AdminRemoveProductImageInputSchema,
  AdminReplaceProductImageInputSchema,
  AdminUploadProductImageInputSchema,
  sanitizeUntrustedCatalogText,
} from '@/lib/mcp/schemas';
import { McpDomainError } from '@/lib/mcp/errors';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 10_000;

function resolveCloudinaryCredentials(): {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
} {
  let cloudName =
    process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME?.trim() ||
    process.env.CLOUDINARY_CLOUD_NAME?.trim() ||
    '';
  let apiKey = process.env.CLOUDINARY_API_KEY?.trim() || '';
  let apiSecret = process.env.CLOUDINARY_API_SECRET?.trim() || '';

  const rawUrl = process.env.CLOUDINARY_URL?.trim();
  if (rawUrl && rawUrl.startsWith('cloudinary://')) {
    try {
      const parsed = new URL(rawUrl);
      if (!cloudName && parsed.hostname) cloudName = parsed.hostname;
      if (!apiKey && parsed.username) apiKey = decodeURIComponent(parsed.username);
      if (!apiSecret && parsed.password) apiSecret = decodeURIComponent(parsed.password);
    } catch {
      // Ignore malformed CLOUDINARY_URL
    }
  }

  if (!cloudName || !apiKey || !apiSecret) {
    throw new McpDomainError(
      'INTERNAL_ERROR',
      'Cloudinary storage credentials are not configured on the server.',
      500
    );
  }

  return { cloudName, apiKey, apiSecret };
}

/**
 * Validates that an image URL is safe to fetch server-side (SSRF protection) or attach.
 */
export async function assertSafeRemoteImageUrl(
  rawUrl: string,
  options?: { verifyDns?: boolean }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new McpDomainError('INVALID_INPUT', 'Malformed image URL.', 400);
  }

  if (parsed.protocol !== 'https:') {
    throw new McpDomainError('INVALID_INPUT', 'Image URL must use HTTPS.', 400);
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'Image URL cannot include credentials or non-standard ports.',
      400
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === 'localhost.localdomain' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new McpDomainError('INVALID_INPUT', 'Private or internal image hosts are forbidden.', 400);
  }

  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    throw new McpDomainError('INVALID_INPUT', 'Private IP image URLs are forbidden.', 400);
  }

  if (options?.verifyDns !== false) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await dns.lookup(hostname, { all: true });
    } catch {
      throw new McpDomainError('INVALID_INPUT', 'Unable to resolve remote image hostname.', 400);
    }
    if (!addresses.length || addresses.some((entry) => isPrivateOrReservedIp(entry.address))) {
      throw new McpDomainError(
        'INVALID_INPUT',
        'Image host resolves to a restricted private or reserved network address.',
        400
      );
    }
  }

  return parsed;
}

/**
 * Fetches an external HTTPS image safely with byte caps and magic-byte validation.
 */
export async function fetchAndValidateRemoteImage(rawUrl: string): Promise<{
  buffer: Buffer;
  mimeType: string;
  format: 'jpeg' | 'png' | 'webp' | 'avif';
  width?: number;
  height?: number;
}> {
  const safeUrl = await assertSafeRemoteImageUrl(rawUrl, { verifyDns: true });

  const response = await fetch(safeUrl.href, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*' },
    signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
  }).catch((err) => {
    throw new McpDomainError(
      'INVALID_INPUT',
      `Failed to fetch remote image cleanly: ${err instanceof Error ? err.message : 'network error'}`,
      400
    );
  });

  if (!response.ok) {
    throw new McpDomainError(
      'INVALID_INPUT',
      `Remote image server returned HTTP ${response.status}.`,
      400
    );
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
    throw new McpDomainError('INVALID_INPUT', 'Remote image exceeds maximum 5 MB size limit.', 400);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const validation = validateImageBuffer(buffer, MAX_IMAGE_BYTES);
  if (!validation.valid || !validation.mimeType || !validation.format) {
    throw new McpDomainError(
      'INVALID_INPUT',
      validation.error || 'Remote file is not a valid supported image.',
      400
    );
  }

  return {
    buffer,
    mimeType: validation.mimeType,
    format: validation.format,
    width: validation.width,
    height: validation.height,
  };
}

/**
 * Generates short-lived signed Cloudinary direct-upload parameters without exposing API secrets.
 */
export async function adminCreateImageUploadService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminCreateImageUploadInputSchema>
) {
  const input = AdminCreateImageUploadInputSchema.parse(rawInput);
  const { cloudName, apiKey, apiSecret } = resolveCloudinaryCredentials();

  const safeName = sanitizeFilename(input.filename);
  const publicId = safeName.replace(/\.[^.]+$/, '') + '_' + crypto.randomBytes(4).toString('hex');
  const timestamp = Math.floor(Date.now() / 1000);

  const paramsToSign: Record<string, string | number> = {
    folder: input.folder,
    public_id: publicId,
    timestamp,
  };
  const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

  await dbConnect();
  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_create_image_upload',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: input.productId ? 'Product' : 'MediaUpload',
    targetId: input.productId || publicId,
    newValue: { folder: input.folder, publicId, timestamp },
    reason: 'Generated signed Cloudinary upload parameters via MCP',
    source: 'mcp',
  }).catch(() => undefined);

  return {
    provider: 'cloudinary',
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    cloudName,
    apiKey,
    timestamp,
    signature,
    folder: input.folder,
    publicId,
    maxFileSizeBytes: MAX_IMAGE_BYTES,
    allowedFormats: ['jpg', 'jpeg', 'png', 'webp', 'avif'],
    note: 'Direct upload via HTTPS multipart/form-data (file, api_key, timestamp, signature, folder, public_id). Attach resulting secure_url with admin_attach_product_images.',
  };
}

interface MutableImageProductDoc {
  _id: mongoose.Types.ObjectId;
  title: string;
  slug: string;
  images?: Array<{ url?: string; alt?: string }>;
  save: () => Promise<unknown>;
}

/**
 * Uploads an image via SSRF-safe HTTPS URL or base64 buffer to Cloudinary after magic-byte inspection,
 * and optionally attaches it to a product.
 */
export async function adminUploadProductImageService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminUploadProductImageInputSchema>
) {
  await dbConnect();
  const input = AdminUploadProductImageInputSchema.parse(rawInput);

  let product: MutableImageProductDoc | null = null;

  if (input.productId) {
    product = (await Product.findById(input.productId)) as MutableImageProductDoc | null;
    if (!product) {
      throw new McpDomainError('NOT_FOUND', 'Target product not found.', 404);
    }
  }

  let validated: {
    buffer: Buffer;
    mimeType: string;
    format: 'jpeg' | 'png' | 'webp' | 'avif';
    width?: number;
    height?: number;
  };

  if (input.imageUrl) {
    validated = await fetchAndValidateRemoteImage(input.imageUrl);
  } else {
    const rawBase64 = (input.imageBase64 || '').replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
    const buffer = Buffer.from(rawBase64, 'base64');
    const check = validateImageBuffer(buffer, MAX_IMAGE_BYTES);
    if (!check.valid || !check.mimeType || !check.format) {
      throw new McpDomainError('INVALID_INPUT', check.error || 'Invalid image payload.', 400);
    }
    validated = {
      buffer,
      mimeType: check.mimeType,
      format: check.format,
      width: check.width,
      height: check.height,
    };
  }

  const safeFilename = sanitizeFilename(input.filename || `product.${validated.format}`);
  const dataUri = `data:${validated.mimeType};base64,${validated.buffer.toString('base64')}`;
  const secureUrl = await uploadImage(dataUri, 'products');

  if (product) {
    try {
      const existing = Array.isArray(product.images) ? [...product.images] : [];
      const entry = {
        url: secureUrl,
        alt: sanitizeUntrustedCatalogText(input.alt || product.title || safeFilename, 120),
      };
      product.images = input.attachPosition === 'prepend' ? [entry, ...existing] : [...existing, entry];
      await product.save();
    } catch (err) {
      // Clean up abandoned uploaded image if attaching fails
      if (isCloudinaryUrl(secureUrl)) {
        await deleteImage(secureUrl).catch(() => undefined);
      }
      throw err;
    }

    await Promise.all([
      invalidateProduct(String(product._id), product.slug),
      invalidateProductListings(),
    ]);
  }

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_upload_product_image',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: product ? 'Product' : 'MediaUpload',
    targetId: product ? String(product._id) : safeFilename,
    newValue: {
      url: secureUrl,
      format: validated.format,
      width: validated.width,
      height: validated.height,
      attachedToProduct: Boolean(product),
    },
    reason: 'Uploaded validated product image via Admin MCP',
    source: 'mcp',
  });

  return {
    uploaded: true,
    url: secureUrl,
    format: validated.format,
    width: validated.width ?? null,
    height: validated.height ?? null,
    sanitizedFilename: safeFilename,
    attachedToProductId: product ? String(product._id) : null,
    totalProductImages: product?.images?.length ?? null,
  };
}

/**
 * Attaches verified HTTPS images to an existing product while preserving existing images by default.
 */
export async function adminAttachProductImagesService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminAttachProductImagesInputSchema>
) {
  await dbConnect();
  const input = AdminAttachProductImagesInputSchema.parse(rawInput);

  if (input.replaceAll && !input.confirmReplaceAll) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Replacing all existing product images requires confirmReplaceAll=true.',
      400
    );
  }

  const product = await Product.findById(input.productId);
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  const verifiedEntries: Array<{ url: string; alt: string }> = [];
  for (const img of input.images) {
    const safeUrl = await assertSafeRemoteImageUrl(img.url, { verifyDns: false });
    verifiedEntries.push({
      url: safeUrl.href,
      alt: sanitizeUntrustedCatalogText(img.alt || product.title || '', 120),
    });
  }

  const currentImages: Array<{ url?: string; alt?: string }> = Array.isArray(product.images)
    ? [...product.images]
    : [];

  if (input.replaceAll) {
    product.images = verifiedEntries;
  } else {
    const existingSet = new Set(currentImages.map((i) => i.url).filter(Boolean));
    const additions = verifiedEntries.filter((entry) => !existingSet.has(entry.url));
    product.images = [...currentImages, ...additions];
  }

  await product.save();

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_attach_product_images',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(product._id),
    newValue: { addedCount: verifiedEntries.length, replaceAll: input.replaceAll },
    reason: 'Attached product images via Admin MCP',
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(product._id), product.slug),
    invalidateProductListings(),
  ]);

  return {
    productId: String(product._id),
    images: product.images,
    totalImages: product.images?.length ?? 0,
  };
}

/**
 * Replaces a single product image cleanly and optionally removes the old Cloudinary asset.
 */
export async function adminReplaceProductImageService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminReplaceProductImageInputSchema>
) {
  await dbConnect();
  const input = AdminReplaceProductImageInputSchema.parse(rawInput);
  const safeNewUrl = await assertSafeRemoteImageUrl(input.newUrl, { verifyDns: false });

  const product = await Product.findById(input.productId);
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  const images: Array<{ url?: string; alt?: string }> = Array.isArray(product.images)
    ? [...product.images]
    : [];

  const targetIdx =
    input.index !== undefined
      ? input.index
      : images.findIndex((i) => i.url === input.oldUrl);

  if (targetIdx < 0 || targetIdx >= images.length) {
    throw new McpDomainError('NOT_FOUND', 'Target image index or URL not found on product.', 404);
  }

  const replacedUrl = images[targetIdx]?.url;
  images[targetIdx] = {
    url: safeNewUrl.href,
    alt: sanitizeUntrustedCatalogText(
      input.newAlt || images[targetIdx]?.alt || product.title || '',
      120
    ),
  };

  product.images = images;
  await product.save();

  if (
    input.deleteOldFromStorage &&
    replacedUrl &&
    replacedUrl !== safeNewUrl.href &&
    isCloudinaryUrl(replacedUrl)
  ) {
    await deleteImage(replacedUrl).catch(() => undefined);
  }

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_replace_product_image',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(product._id),
    previousValue: { url: replacedUrl },
    newValue: { url: safeNewUrl.href, index: targetIdx },
    reason: 'Replaced product image via Admin MCP',
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(product._id), product.slug),
    invalidateProductListings(),
  ]);

  return {
    replaced: true,
    productId: String(product._id),
    replacedUrl: replacedUrl || null,
    newUrl: safeNewUrl.href,
    images: product.images,
  };
}

/**
 * Removes an image from a product (requires confirm=true if also deleting from Cloudinary).
 */
export async function adminRemoveProductImageService(
  principal: McpPrincipal,
  rawInput: z.infer<typeof AdminRemoveProductImageInputSchema>
) {
  await dbConnect();
  const input = AdminRemoveProductImageInputSchema.parse(rawInput);

  if (input.deleteFromStorage && !input.confirm) {
    throw new McpDomainError(
      'CONFIRMATION_REQUIRED',
      'Deleting an image from Cloudinary storage requires confirm=true.',
      400
    );
  }

  const product = await Product.findById(input.productId);
  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  const images: Array<{ url?: string; alt?: string }> = Array.isArray(product.images)
    ? [...product.images]
    : [];

  const targetIdx =
    input.index !== undefined
      ? input.index
      : images.findIndex((i) => i.url === input.url);

  if (targetIdx < 0 || targetIdx >= images.length) {
    throw new McpDomainError('NOT_FOUND', 'Target image index or URL not found on product.', 404);
  }

  const [removed] = images.splice(targetIdx, 1);
  product.images = images;
  await product.save();

  if (input.deleteFromStorage && removed?.url && isCloudinaryUrl(removed.url)) {
    await deleteImage(removed.url).catch(() => undefined);
  }

  await AuditLog.create({
    category: 'admin_product',
    action: 'admin_remove_product_image',
    actorId: principal.userId,
    actorRole: principal.role,
    targetType: 'Product',
    targetId: String(product._id),
    previousValue: { url: removed?.url || null },
    newValue: { remainingImages: product.images.length },
    reason: 'Removed product image via Admin MCP',
    source: 'mcp',
  });

  await Promise.all([
    invalidateProduct(String(product._id), product.slug),
    invalidateProductListings(),
  ]);

  return {
    removed: true,
    productId: String(product._id),
    removedUrl: removed?.url || null,
    remainingImages: product.images,
  };
}

/**
 * Retrieves product and variant image URLs cleanly.
 */
export async function adminGetProductImagesService(
  rawInput: z.infer<typeof AdminProductIdInputSchema>
) {
  await dbConnect();
  const input = AdminProductIdInputSchema.parse(rawInput);

  const product = (await Product.findById(input.productId)
    .select('title slug images variants._id variants.sku variants.combinationLabel variants.images')
    .lean()) as {
    _id: mongoose.Types.ObjectId;
    title: string;
    slug: string;
    images?: Array<{ url?: string; alt?: string }>;
    variants?: Array<{
      _id: mongoose.Types.ObjectId;
      sku?: string;
      combinationLabel?: string;
      images?: string[];
    }>;
  } | null;

  if (!product) {
    throw new McpDomainError('NOT_FOUND', 'Product not found.', 404);
  }

  return {
    productId: String(product._id),
    title: sanitizeUntrustedCatalogText(product.title, 180),
    slug: product.slug,
    images: (product.images || []).map((img, idx) => ({
      index: idx,
      url: img.url || '',
      alt: sanitizeUntrustedCatalogText(img.alt || '', 120),
    })),
    variantImages: (product.variants || []).map((v) => ({
      variantId: String(v._id),
      sku: v.sku || null,
      label: v.combinationLabel || null,
      images: v.images || [],
    })),
  };
}
