import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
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

export interface VerifiedRemoteAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family?: number }>>;

export interface PinnedRemoteFetchResult {
  statusCode: number;
  contentType: string;
  contentLength: number;
  buffer: Buffer;
  pinnedIp: string;
}

export type PinnedTransportFn = (opts: {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
  timeoutMs: number;
  maxBytes: number;
}) => Promise<PinnedRemoteFetchResult>;

const defaultDnsLookup: DnsLookupFn = (hostname: string) =>
  dns.lookup(hostname, { all: true });

/**
 * Validates that an image URL is safe to fetch server-side (SSRF protection) or attach,
 * returning the verified URL and validated public IP addresses to pin subsequent sockets.
 */
export async function resolveSafeRemoteImageUrl(
  rawUrl: string,
  options?: { verifyDns?: boolean; dnsLookup?: DnsLookupFn }
): Promise<{ url: URL; addresses: VerifiedRemoteAddress[] }> {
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

  const ipVersion = net.isIP(hostname);
  if (ipVersion) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new McpDomainError('INVALID_INPUT', 'Private IP image URLs are forbidden.', 400);
    }
    return {
      url: parsed,
      addresses: [{ address: hostname, family: ipVersion === 6 ? 6 : 4 }],
    };
  }

  if (options?.verifyDns !== false) {
    const lookupFn = options?.dnsLookup || defaultDnsLookup;
    let rawAddresses: Array<{ address: string; family?: number }>;
    try {
      rawAddresses = await lookupFn(hostname);
    } catch {
      throw new McpDomainError('INVALID_INPUT', 'Unable to resolve remote image hostname.', 400);
    }
    if (!rawAddresses.length || rawAddresses.some((entry) => isPrivateOrReservedIp(entry.address))) {
      throw new McpDomainError(
        'INVALID_INPUT',
        'Image host resolves to a restricted private or reserved network address.',
        400
      );
    }
    const verified: VerifiedRemoteAddress[] = rawAddresses.map((entry) => ({
      address: entry.address,
      family: entry.family === 6 || net.isIPv6(entry.address) ? 6 : 4,
    }));
    return { url: parsed, addresses: verified };
  }

  return { url: parsed, addresses: [] };
}

/**
 * Validates that an image URL is safe to fetch server-side (SSRF protection) or attach.
 */
export async function assertSafeRemoteImageUrl(
  rawUrl: string,
  options?: { verifyDns?: boolean; dnsLookup?: DnsLookupFn }
): Promise<URL> {
  const { url } = await resolveSafeRemoteImageUrl(rawUrl, options);
  return url;
}

const DISALLOWED_IMAGE_CONTENT_TYPES = ['svg', 'xml', 'html', 'javascript'];

/**
 * Executes a strict TLS HTTPS GET pinned directly to the pre-validated IP address
 * with SNI & certificate hostname verification preserved, no redirects, and
 * incremental byte-cap enforcement to prevent DNS rebinding and memory abuse.
 */
export function executePinnedHttpsGet(opts: {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
  timeoutMs: number;
  maxBytes: number;
}): Promise<PinnedRemoteFetchResult> {
  const { url, pinnedIp, family, timeoutMs, maxBytes } = opts;

  if (isPrivateOrReservedIp(pinnedIp)) {
    return Promise.reject(
      new McpDomainError('INVALID_INPUT', 'Pinned IP resolved to private or reserved range.', 400)
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (err: McpDomainError) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        servername: net.isIP(url.hostname) ? undefined : url.hostname,
        rejectUnauthorized: true,
        headers: {
          Host: url.host,
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*',
          'User-Agent': 'ToyHourse-ImageFetcher/1.0',
        },
        lookup: (_hostname, lookupOpts, cb) => {
          // Always return the previously validated public IP — eliminates TOCTOU DNS rebinding
          if (typeof lookupOpts === 'object' && lookupOpts?.all) {
            cb(null, [{ address: pinnedIp, family }]);
            return;
          }
          cb(null, pinnedIp, family);
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;

        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          req.destroy();
          finishError(
            new McpDomainError('INVALID_INPUT', 'HTTP redirects are forbidden for remote image imports.', 400)
          );
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          req.destroy();
          finishError(
            new McpDomainError('INVALID_INPUT', `Remote image server returned HTTP ${statusCode}.`, 400)
          );
          return;
        }

        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        if (DISALLOWED_IMAGE_CONTENT_TYPES.some((bad) => contentType.includes(bad))) {
          res.destroy();
          req.destroy();
          finishError(
            new McpDomainError(
              'INVALID_INPUT',
              'Remote response content type is not an allowed raster image.',
              400
            )
          );
          return;
        }

        const contentLength = Number(res.headers['content-length'] || 0);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          res.destroy();
          req.destroy();
          finishError(
            new McpDomainError('INVALID_INPUT', 'Remote image exceeds maximum 5 MB size limit.', 400)
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            finishError(
              new McpDomainError('INVALID_INPUT', 'Remote image exceeds maximum 5 MB size limit.', 400)
            );
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            contentType,
            contentLength,
            buffer: Buffer.concat(chunks, totalBytes),
            pinnedIp,
          });
        });

        res.on('error', (err) => {
          finishError(
            new McpDomainError(
              'INVALID_INPUT',
              `Failed to read remote image stream: ${err.message}`,
              400
            )
          );
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Remote image fetch timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      finishError(
        new McpDomainError(
          'INVALID_INPUT',
          `Failed to fetch remote image cleanly: ${err instanceof Error ? err.message : 'network error'}`,
          400
        )
      );
    });

    req.end();
  });
}

/**
 * Fetches an external HTTPS image safely with IP-pinned TLS, byte caps, and magic-byte validation.
 */
export async function fetchAndValidateRemoteImage(
  rawUrl: string,
  options?: {
    dnsLookup?: DnsLookupFn;
    transport?: PinnedTransportFn;
    timeoutMs?: number;
  }
): Promise<{
  buffer: Buffer;
  mimeType: string;
  format: 'jpeg' | 'png' | 'webp' | 'avif';
  width?: number;
  height?: number;
}> {
  const { url: safeUrl, addresses } = await resolveSafeRemoteImageUrl(rawUrl, {
    verifyDns: true,
    dnsLookup: options?.dnsLookup,
  });

  const primary = addresses[0];
  if (!primary || isPrivateOrReservedIp(primary.address)) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'Image host did not resolve to a valid public IP address.',
      400
    );
  }

  const transportFn = options?.transport || executePinnedHttpsGet;
  const fetched = await transportFn({
    url: safeUrl,
    pinnedIp: primary.address,
    family: primary.family,
    timeoutMs: options?.timeoutMs ?? IMAGE_FETCH_TIMEOUT_MS,
    maxBytes: MAX_IMAGE_BYTES,
  });

  if (fetched.statusCode >= 300 && fetched.statusCode < 400) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'HTTP redirects are forbidden for remote image imports.',
      400
    );
  }
  if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
    throw new McpDomainError(
      'INVALID_INPUT',
      `Remote image server returned HTTP ${fetched.statusCode}.`,
      400
    );
  }
  if (DISALLOWED_IMAGE_CONTENT_TYPES.some((bad) => fetched.contentType.includes(bad))) {
    throw new McpDomainError(
      'INVALID_INPUT',
      'Remote response content type is not an allowed raster image.',
      400
    );
  }
  if (fetched.buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new McpDomainError('INVALID_INPUT', 'Remote image exceeds maximum 5 MB size limit.', 400);
  }

  const validation = validateImageBuffer(fetched.buffer, MAX_IMAGE_BYTES);
  if (!validation.valid || !validation.mimeType || !validation.format) {
    throw new McpDomainError(
      'INVALID_INPUT',
      validation.error || 'Remote file is not a valid supported image.',
      400
    );
  }

  return {
    buffer: fetched.buffer,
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
    const rawBase64 = (input.imageBase64 || '')
      .replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '')
      .replace(/\s+/g, '')
      .trim();
    if (!rawBase64 || !/^[A-Za-z0-9+/]+=*$/.test(rawBase64)) {
      throw new McpDomainError('INVALID_INPUT', 'Malformed base64 image payload.', 400);
    }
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
