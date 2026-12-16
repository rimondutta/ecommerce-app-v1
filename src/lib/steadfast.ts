import crypto from 'crypto';
import { cleanEnv } from '@/lib/env';
import { getCourierTrackingUrl, mapSteadfastStatus } from '@/lib/courier';
import { decryptApiKey } from '@/lib/ai/crypto';
import Settings from '@/models/Settings';

export interface SteadfastConfig {
  apiKey: string;
  secretKey: string;
  baseUrl: string;
  webhookBearerToken: string;
  webhookSecret: string;
  timeoutMs: number;
}

export interface SteadfastCreateOrderInput {
  invoice: string;
  recipient_name: string;
  recipient_phone: string;
  recipient_address: string;
  cod_amount: number;
  note?: string;
  item_description?: string;
}

export interface SteadfastConsignmentResponse {
  consignment_id: number | string;
  invoice: string;
  tracking_code: string;
  recipient_name: string;
  recipient_phone: string;
  recipient_address: string;
  cod_amount: number;
  status: string;
  note?: string | null;
  created_at?: string;
  updated_at?: string;
  estimated_delivery_date?: string;
}

export interface SteadfastApiResponse {
  status: number;
  message?: string;
  current_balance?: number;
  consignment?: SteadfastConsignmentResponse;
  delivery_status?: string;
  errors?: Record<string, string[]>;
}

export interface OrderLike {
  _id: { toString(): string } | string;
  invoiceNumber?: string;
  customerName?: string;
  totalAmount?: number;
  paymentMethod?: string;
  paymentStatus?: string;
  shippingZone?: string;
  estimatedDeliveryDate?: Date | string;
  createdAt?: Date | string;
  notes?: string;
  items?: Array<{ title?: string; quantity?: number }>;
  shippingAddress?: {
    name?: string;
    phone?: string;
    addressLine1?: string;
    city?: string;
    postcode?: string;
  };
  courier?: {
    name?: string;
    code?: string;
    consignmentId?: string;
    trackingCode?: string;
    trackingId?: string;
    trackingUrl?: string;
    codAmount?: number;
    bookingStatus?: string;
    bookedAt?: Date | string;
    lastTrackingUpdate?: Date | string;
    apiResponseRef?: Record<string, unknown>;
    lastError?: string;
  };
}

export interface BookingResultItem {
  orderId: string;
  invoice: string;
  success: boolean;
  alreadyBooked?: boolean;
  consignmentId?: string;
  trackingCode?: string;
  trackingUrl?: string;
  codAmount?: number;
  status?: string;
  error?: string;
}

export type FetchLike = typeof fetch;

export function getSteadfastConfig(): SteadfastConfig {
  return {
    apiKey: cleanEnv(process.env.STEADFAST_API_KEY),
    secretKey: cleanEnv(process.env.STEADFAST_SECRET_KEY),
    baseUrl: (cleanEnv(process.env.STEADFAST_API_BASE_URL) || 'https://portal.packzy.com/api/v1').replace(/\/+$/, ''),
    webhookBearerToken: cleanEnv(process.env.STEADFAST_WEBHOOK_BEARER_TOKEN),
    webhookSecret: cleanEnv(process.env.STEADFAST_WEBHOOK_SECRET),
    timeoutMs: Number(cleanEnv(process.env.STEADFAST_TIMEOUT_MS) || '15000'),
  };
}

/**
 * Resolve Steadfast credentials from environment variables first, falling back
 * to encrypted admin Settings (`couriers` entry with code "steadfast").
 */
export async function resolveSteadfastConfig(): Promise<SteadfastConfig> {
  const envCfg = getSteadfastConfig();
  if (envCfg.apiKey && envCfg.secretKey && (envCfg.webhookBearerToken || envCfg.webhookSecret)) {
    return envCfg;
  }

  try {
    const settings = (await Settings.findOne({ key: 'global' }).lean()) as {
      couriers?: Array<{
        code?: string;
        apiKey?: string;
        apiSecret?: string;
        webhookSecret?: string;
        enabled?: boolean;
      }>;
    } | null;

    const entry =
      settings?.couriers?.find((c) => c.code === 'steadfast' && c.enabled) ||
      settings?.couriers?.find((c) => c.code === 'steadfast');

    if (!entry) return envCfg;

    const dbApiKey = entry.apiKey ? decryptApiKey(entry.apiKey) : '';
    const dbSecretKey = entry.apiSecret ? decryptApiKey(entry.apiSecret) : '';
    const dbWebhookSecret = entry.webhookSecret ? decryptApiKey(entry.webhookSecret) : '';

    return {
      apiKey: envCfg.apiKey || dbApiKey,
      secretKey: envCfg.secretKey || dbSecretKey,
      baseUrl: envCfg.baseUrl,
      webhookBearerToken: envCfg.webhookBearerToken || dbWebhookSecret,
      webhookSecret: envCfg.webhookSecret || dbWebhookSecret,
      timeoutMs: envCfg.timeoutMs,
    };
  } catch {
    return envCfg;
  }
}

/**
 * Normalize Bangladeshi mobile number to 11-digit 01XXXXXXXXX format.
 */
export function normalizeBdPhone(raw?: string): string | null {
  if (!raw) return null;
  let digits = raw.replace(/[^\d]/g, '');
  if (digits.startsWith('880') && digits.length === 13) {
    digits = '0' + digits.slice(3);
  } else if (digits.startsWith('88') && digits.length === 13) {
    digits = digits.slice(2);
  }
  if (!/^01[3-9]\d{8}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function buildOrderInvoiceRef(order: OrderLike): string {
  const id = typeof order._id === 'string' ? order._id : order._id.toString();
  const raw = (order.invoiceNumber || `ORD-${id.slice(-8).toUpperCase()}`).trim();
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function computeDefaultCodAmount(order: OrderLike): number {
  if (order.paymentStatus === 'paid') return 0;
  return Math.max(0, Math.round(Number(order.totalAmount || 0)));
}

export function buildProductSummary(order: OrderLike): string {
  if (!order.items || order.items.length === 0) return 'E-commerce parcel';
  return order.items
    .map((item) => `${item.title || 'Item'} x${item.quantity || 1}`)
    .join(', ')
    .slice(0, 200);
}

export function validateAndBuildSteadfastPayload(
  order: OrderLike,
  overrides?: { codAmount?: number; note?: string }
): { valid: true; payload: SteadfastCreateOrderInput } | { valid: false; error: string } {
  const recipientName = (order.shippingAddress?.name || order.customerName || '').trim();
  if (!recipientName || recipientName.length < 2) {
    return { valid: false, error: 'Recipient name is required.' };
  }

  const normalizedPhone = normalizeBdPhone(order.shippingAddress?.phone);
  if (!normalizedPhone) {
    return {
      valid: false,
      error: 'Valid 11-digit Bangladeshi phone number (01XXXXXXXXX) is required.',
    };
  }

  const addressParts = [
    order.shippingAddress?.addressLine1,
    order.shippingAddress?.city,
    order.shippingAddress?.postcode,
  ]
    .map((p) => (p || '').trim())
    .filter(Boolean);

  const recipientAddress = addressParts.join(', ').slice(0, 250);
  if (!recipientAddress || recipientAddress.length < 5) {
    return { valid: false, error: 'Complete delivery address is required.' };
  }

  const codAmount =
    overrides?.codAmount !== undefined
      ? Number(overrides.codAmount)
      : computeDefaultCodAmount(order);

  if (!Number.isFinite(codAmount) || codAmount < 0) {
    return { valid: false, error: 'COD amount must be a valid non-negative number.' };
  }

  const note = (overrides?.note ?? order.notes ?? '').trim().slice(0, 250);

  return {
    valid: true,
    payload: {
      invoice: buildOrderInvoiceRef(order),
      recipient_name: recipientName.slice(0, 100),
      recipient_phone: normalizedPhone,
      recipient_address: recipientAddress,
      cod_amount: Math.round(codAmount),
      note: note || undefined,
      item_description: buildProductSummary(order),
    },
  };
}

async function steadfastFetch(
  path: string,
  options: RequestInit,
  config: SteadfastConfig,
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; status: number; data: SteadfastApiResponse | null; error?: string }> {
  if (!config.apiKey || !config.secretKey) {
    return {
      ok: false,
      status: 500,
      data: null,
      error: 'Steadfast API credentials are not configured on the server.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const res = await fetchImpl(`${config.baseUrl}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        'Api-Key': config.apiKey,
        'Secret-Key': config.secretKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(options.headers || {}),
      },
    });

    const data = (await res.json().catch(() => null)) as SteadfastApiResponse | null;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: res.status,
          data,
          error:
            data?.message ||
            `Steadfast API authentication failed (${res.status}). Check your Steadfast API Key and Secret Key.`,
        };
      }
      const validationMsg = data?.errors
        ? Object.values(data.errors).flat().join('; ')
        : undefined;
      return {
        ok: false,
        status: res.status,
        data,
        error: validationMsg || data?.message || `Steadfast API error (${res.status})`,
      };
    }

    return { ok: true, status: res.status, data };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, status: 504, data: null, error: 'Steadfast API request timed out.' };
    }
    return {
      ok: false,
      status: 502,
      data: null,
      error: err instanceof Error ? err.message : 'Network error calling Steadfast API.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function computeSteadfastEstimatedDelivery(
  order: Pick<OrderLike, 'shippingZone' | 'shippingAddress' | 'courier' | 'createdAt'>,
  referenceDate?: Date | string | null,
  explicitApiDate?: string | null
): Date {
  if (explicitApiDate) {
    const parsed = new Date(explicitApiDate);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  const base = referenceDate
    ? new Date(referenceDate)
    : order.courier?.bookedAt
    ? new Date(order.courier.bookedAt)
    : new Date();

  const validBase = Number.isNaN(base.getTime()) ? new Date() : base;
  const isInsideDhaka =
    order.shippingZone === 'inside_dhaka' ||
    Boolean(order.shippingAddress?.city && /dhaka/i.test(order.shippingAddress.city));

  const transitDays = isInsideDhaka ? 2 : 4;
  const estimated = new Date(validBase);
  estimated.setDate(estimated.getDate() + transitDays);
  return estimated;
}

export async function getSteadfastStatusByInvoice(
  invoice: string,
  config: SteadfastConfig = getSteadfastConfig(),
  fetchImpl: FetchLike = fetch
) {
  return steadfastFetch(
    `/status_by_invoice/${encodeURIComponent(invoice)}`,
    { method: 'GET' },
    config,
    fetchImpl
  );
}

export async function getSteadfastStatusByCid(
  consignmentId: string | number,
  config: SteadfastConfig = getSteadfastConfig(),
  fetchImpl: FetchLike = fetch
) {
  return steadfastFetch(
    `/status_by_cid/${encodeURIComponent(String(consignmentId))}`,
    { method: 'GET' },
    config,
    fetchImpl
  );
}

export async function syncOrderWithSteadfast(
  order: OrderLike & {
    courierStatus?: string;
    fulfillmentStatus?: string;
    trackingTimeline?: Array<Record<string, unknown>>;
    save?: () => Promise<unknown>;
  },
  deps?: { config?: SteadfastConfig; fetchImpl?: FetchLike }
): Promise<{
  ok: boolean;
  courierStatus?: string;
  estimatedDeliveryDate?: Date;
  error?: string;
}> {
  const cid = order.courier?.consignmentId || order.courier?.trackingId;
  const invoice = buildOrderInvoiceRef(order);
  const config = deps?.config || getSteadfastConfig();
  const fetchImpl = deps?.fetchImpl || fetch;

  const res = cid
    ? await getSteadfastStatusByCid(cid, config, fetchImpl)
    : await getSteadfastStatusByInvoice(invoice, config, fetchImpl);

  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || 'Failed to fetch status from Steadfast.' };
  }

  const rawStatus = res.data.delivery_status || res.data.consignment?.status;
  if (!rawStatus) {
    return { ok: false, error: 'Steadfast did not return a delivery status.' };
  }

  const mapped = mapSteadfastStatus(rawStatus);
  const lastEntry = order.trackingTimeline?.[order.trackingTimeline.length - 1];
  const isDuplicateEvent =
    order.courierStatus === mapped.courierStatus &&
    lastEntry?.status === mapped.courierStatus;

  order.courierStatus = mapped.courierStatus;
  if (mapped.fulfillmentStatus && order.fulfillmentStatus !== 'delivered') {
    order.fulfillmentStatus = mapped.fulfillmentStatus;
  }

  if (!order.estimatedDeliveryDate) {
    order.estimatedDeliveryDate = computeSteadfastEstimatedDelivery(
      order,
      order.courier?.bookedAt || order.createdAt,
      res.data.consignment?.estimated_delivery_date
    );
  }

  order.courier = {
    ...(order.courier || {}),
    name: order.courier?.name || 'Steadfast',
    code: 'steadfast',
    lastTrackingUpdate: new Date(),
  };

  if (!isDuplicateEvent) {
    order.trackingTimeline = [
      ...(order.trackingTimeline || []),
      {
        status: mapped.courierStatus,
        title: mapped.title,
        description: mapped.description,
        timestamp: new Date(),
      },
    ];
  }

  if (order.save) await order.save();

  return {
    ok: true,
    courierStatus: order.courierStatus,
    estimatedDeliveryDate:
      order.estimatedDeliveryDate instanceof Date
        ? order.estimatedDeliveryDate
        : new Date(order.estimatedDeliveryDate),
  };
}

export async function testSteadfastConnection(
  config: SteadfastConfig = getSteadfastConfig(),
  fetchImpl: FetchLike = fetch
) {
  const result = await steadfastFetch(
    '/get_balance',
    { method: 'GET' },
    config,
    fetchImpl
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error || 'Failed to authenticate with Steadfast API.',
    };
  }

  return {
    ok: true,
    status: result.status,
    currentBalance: result.data?.current_balance ?? 0,
  };
}

export async function createSteadfastOrder(
  payload: SteadfastCreateOrderInput,
  config: SteadfastConfig = getSteadfastConfig(),
  fetchImpl: FetchLike = fetch
) {
  const result = await steadfastFetch(
    '/create_order',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    config,
    fetchImpl
  );

  if (!result.ok) {
    return result;
  }

  if (!result.data || result.data.status !== 200 || !result.data.consignment) {
    return {
      ok: false,
      status: result.data?.status || 502,
      data: result.data,
      error: result.data?.message || 'Steadfast API did not return a valid consignment.',
    };
  }

  return result;
}

/**
 * Book a single order with duplicate prevention & safe retry reconciliation.
 */
export async function bookOrderWithSteadfast(
  order: OrderLike & {
    courierStatus?: string;
    fulfillmentStatus?: string;
    trackingTimeline?: Array<Record<string, unknown>>;
    save?: () => Promise<unknown>;
  },
  overrides?: { codAmount?: number; note?: string },
  deps?: { config?: SteadfastConfig; fetchImpl?: FetchLike }
): Promise<BookingResultItem> {
  const orderId = typeof order._id === 'string' ? order._id : order._id.toString();
  const invoice = buildOrderInvoiceRef(order);

  // Duplicate prevention: already booked
  if (order.courier?.bookingStatus === 'booked' && order.courier?.consignmentId) {
    return {
      orderId,
      invoice,
      success: true,
      alreadyBooked: true,
      consignmentId: String(order.courier.consignmentId),
      trackingCode: order.courier.trackingCode || order.courier.trackingId,
      trackingUrl: order.courier.trackingUrl,
      codAmount: order.courier.codAmount,
      status: order.courierStatus || 'in_review',
    };
  }

  const validation = validateAndBuildSteadfastPayload(order, overrides);
  if (!validation.valid) {
    return {
      orderId,
      invoice,
      success: false,
      error: validation.error,
    };
  }

  const config = deps?.config || getSteadfastConfig();
  const fetchImpl = deps?.fetchImpl || fetch;

  // Safe retry: if a previous attempt failed or timed out, check if Steadfast already created it
  if (order.courier?.bookingStatus === 'failed' || order.courier?.bookingStatus === 'pending') {
    const existing = await getSteadfastStatusByInvoice(invoice, config, fetchImpl);
    if (existing.ok && existing.data?.consignment?.consignment_id) {
      const c = existing.data.consignment;
      const consignmentId = String(c.consignment_id);
      const trackingCode = c.tracking_code || consignmentId;
      const trackingUrl = getCourierTrackingUrl('steadfast', trackingCode);
      const mapped = mapSteadfastStatus(c.status || 'in_review');

      order.courier = {
        name: 'Steadfast',
        code: 'steadfast',
        consignmentId,
        trackingCode,
        trackingId: trackingCode,
        trackingUrl,
        codAmount: c.cod_amount ?? validation.payload.cod_amount,
        bookingStatus: 'booked',
        bookedAt: new Date(),
        lastTrackingUpdate: new Date(),
        apiResponseRef: {
          consignment_id: c.consignment_id,
          tracking_code: c.tracking_code,
          invoice: c.invoice || invoice,
          status: c.status,
        },
        lastError: undefined,
      };
      order.courierStatus = mapped.courierStatus;
      if (mapped.fulfillmentStatus && order.fulfillmentStatus === 'unfulfilled') {
        order.fulfillmentStatus = mapped.fulfillmentStatus;
      }
      if (!order.estimatedDeliveryDate) {
        order.estimatedDeliveryDate = computeSteadfastEstimatedDelivery(
          order,
          c.created_at || order.courier.bookedAt,
          c.estimated_delivery_date
        );
      }
      if (order.save) await order.save();

      return {
        orderId,
        invoice,
        success: true,
        alreadyBooked: true,
        consignmentId,
        trackingCode,
        trackingUrl,
        codAmount: c.cod_amount ?? validation.payload.cod_amount,
        status: mapped.courierStatus,
      };
    }
  }

  const res = await createSteadfastOrder(validation.payload, config, fetchImpl);
  if (!res.ok || !res.data?.consignment) {
    order.courier = {
      ...(order.courier || {}),
      name: 'Steadfast',
      code: 'steadfast',
      bookingStatus: 'failed',
      codAmount: validation.payload.cod_amount,
      lastError: res.error || 'Failed to create Steadfast consignment.',
    };
    if (order.save) await order.save();

    return {
      orderId,
      invoice,
      success: false,
      error: res.error || 'Failed to create Steadfast consignment.',
    };
  }

  const consignment = res.data.consignment;
  const consignmentId = String(consignment.consignment_id);
  const trackingCode = consignment.tracking_code || consignmentId;
  const trackingUrl = getCourierTrackingUrl('steadfast', trackingCode);
  const mapped = mapSteadfastStatus(consignment.status || 'in_review');

  order.courier = {
    name: 'Steadfast',
    code: 'steadfast',
    consignmentId,
    trackingCode,
    trackingId: trackingCode,
    trackingUrl,
    codAmount: consignment.cod_amount ?? validation.payload.cod_amount,
    bookingStatus: 'booked',
    bookedAt: new Date(),
    lastTrackingUpdate: new Date(),
    apiResponseRef: {
      consignment_id: consignment.consignment_id,
      tracking_code: consignment.tracking_code,
      invoice: consignment.invoice || invoice,
      status: consignment.status,
    },
    lastError: undefined,
  };
  order.courierStatus = mapped.courierStatus;
  if (mapped.fulfillmentStatus && (!order.fulfillmentStatus || order.fulfillmentStatus === 'unfulfilled')) {
    order.fulfillmentStatus = mapped.fulfillmentStatus;
  }
  if (!order.estimatedDeliveryDate) {
    order.estimatedDeliveryDate = computeSteadfastEstimatedDelivery(
      order,
      consignment.created_at || order.courier.bookedAt,
      consignment.estimated_delivery_date
    );
  }
  order.trackingTimeline = [
    ...(order.trackingTimeline || []),
    {
      status: mapped.courierStatus,
      title: 'Booked with Steadfast Courier',
      description: `Consignment ${consignmentId} created (Tracking: ${trackingCode}).`,
      timestamp: new Date(),
    },
  ];

  if (order.save) await order.save();

  return {
    orderId,
    invoice,
    success: true,
    consignmentId,
    trackingCode,
    trackingUrl,
    codAmount: consignment.cod_amount ?? validation.payload.cod_amount,
    status: mapped.courierStatus,
  };
}

/**
 * Process bulk bookings with controlled concurrency.
 */
export async function bookOrdersInBulk<T extends OrderLike>(
  orders: T[],
  overridesByOrderId: Record<string, { codAmount?: number; note?: string }> = {},
  options: { concurrency?: number; config?: SteadfastConfig; fetchImpl?: FetchLike } = {}
): Promise<{
  total: number;
  succeeded: number;
  failed: number;
  results: BookingResultItem[];
}> {
  const concurrency = Math.max(1, Math.min(options.concurrency || 4, 10));
  const results: BookingResultItem[] = new Array(orders.length);
  let cursor = 0;

  async function worker() {
    while (cursor < orders.length) {
      const idx = cursor++;
      const order = orders[idx];
      const id = typeof order._id === 'string' ? order._id : order._id.toString();
      results[idx] = await bookOrderWithSteadfast(order, overridesByOrderId[id], {
        config: options.config,
        fetchImpl: options.fetchImpl,
      });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, orders.length) }, () => worker()));

  const succeeded = results.filter((r) => r.success).length;
  return {
    total: orders.length,
    succeeded,
    failed: orders.length - succeeded,
    results,
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verify Steadfast webhook Bearer token and optional X-Signature (HMAC-SHA256).
 */
export function verifySteadfastWebhook(params: {
  authHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  config?: SteadfastConfig;
}): { valid: boolean; reason?: string } {
  const config = params.config || getSteadfastConfig();

  if (config.webhookBearerToken) {
    const expected = `Bearer ${config.webhookBearerToken}`;
    if (!params.authHeader || !timingSafeEqualStr(params.authHeader.trim(), expected)) {
      return { valid: false, reason: 'Invalid or missing Bearer token.' };
    }
  }

  if (config.webhookSecret) {
    if (!params.signatureHeader) {
      return { valid: false, reason: 'Missing X-Signature header.' };
    }
    const expectedSig = crypto
      .createHmac('sha256', config.webhookSecret)
      .update(params.rawBody)
      .digest('hex');
    const provided = params.signatureHeader.trim().replace(/^sha256=/i, '');
    if (!timingSafeEqualStr(provided.toLowerCase(), expectedSig.toLowerCase())) {
      return { valid: false, reason: 'Invalid X-Signature.' };
    }
  }

  if (!config.webhookBearerToken && !config.webhookSecret) {
    return { valid: false, reason: 'Webhook authentication is not configured.' };
  }

  return { valid: true };
}
