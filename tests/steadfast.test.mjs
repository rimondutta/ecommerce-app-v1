import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import module from 'node:module';
import { pathToFileURL } from 'node:url';

// Register synchronous TypeScript & `@/` alias resolver for Node test runner
const srcRoot = path.resolve('src');
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@/')) {
        const base = path.join(srcRoot, specifier.slice(2));
        const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
        for (const candidate of candidates) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return nextResolve(pathToFileURL(candidate).href, context);
          }
        }
      }
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        const parentFile = new URL(context.parentURL).pathname.replace(/^\/([A-Za-z]:)/, '$1');
        const parentDir = path.dirname(parentFile);
        if (parentDir.startsWith(srcRoot)) {
          const base = path.resolve(parentDir, specifier);
          const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
          for (const candidate of candidates) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return nextResolve(pathToFileURL(candidate).href, context);
            }
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const steadfastMod = await import('../src/lib/steadfast.ts');
const courierMod = await import('../src/lib/courier.ts');

const {
  validateAndBuildSteadfastPayload,
  bookOrderWithSteadfast,
  bookOrdersInBulk,
  verifySteadfastWebhook,
  normalizeBdPhone,
  computeSteadfastEstimatedDelivery,
  syncOrderWithSteadfast,
} = steadfastMod;

const { mapSteadfastStatus } = courierMod;

const MOCK_CONFIG = {
  apiKey: 'test-api-key',
  secretKey: 'test-secret-key',
  baseUrl: 'https://portal.packzy.com/api/v1',
  webhookBearerToken: 'wh-bearer-secret-123',
  webhookSecret: 'wh-hmac-secret-456',
  timeoutMs: 200,
};

function makeOrder(overrides = {}) {
  return {
    _id: '65f000000000000000000101',
    invoiceNumber: 'INV-1001',
    customerName: 'Customer A',
    totalAmount: 1500,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    fulfillmentStatus: 'processing',
    notes: 'Handle carefully',
    items: [{ title: 'Wooden Puzzle', quantity: 2 }],
    shippingAddress: {
      name: 'Customer A',
      phone: '01712345678',
      addressLine1: 'House 12, Road 4, Dhanmondi',
      city: 'Dhaka',
      postcode: '1209',
    },
    trackingTimeline: [],
    async save() {
      this._saved = true;
      return this;
    },
    ...overrides,
  };
}

test('Steadfast: Phone normalization & payload validation', async (t) => {
  await t.test('normalizes +880 and 880 BD phone formats', () => {
    assert.equal(normalizeBdPhone('+8801712345678'), '01712345678');
    assert.equal(normalizeBdPhone('8801812345678'), '01812345678');
    assert.equal(normalizeBdPhone('01912-345678'), '01912345678');
    assert.equal(normalizeBdPhone('12345'), null);
  });

  await t.test('rejects invalid customer phone or missing address', () => {
    const badPhoneOrder = makeOrder({
      shippingAddress: { name: 'Test', phone: '99999', addressLine1: 'Dhaka', city: 'Dhaka' },
    });
    const res1 = validateAndBuildSteadfastPayload(badPhoneOrder);
    assert.equal(res1.valid, false);

    const badAddrOrder = makeOrder({
      shippingAddress: { name: 'Test', phone: '01712345678', addressLine1: '', city: '' },
    });
    const res2 = validateAndBuildSteadfastPayload(badAddrOrder);
    assert.equal(res2.valid, false);
  });

  await t.test('rejects negative COD amount', () => {
    const order = makeOrder();
    const res = validateAndBuildSteadfastPayload(order, { codAmount: -100 });
    assert.equal(res.valid, false);
  });
});

test('Steadfast: Single booking, duplicate prevention, timeout & safe retry', async (t) => {
  await t.test('books a single order and stores consignment metadata', async () => {
    const order = makeOrder();
    let capturedHeaders = null;

    const mockFetch = async (_url, init) => {
      capturedHeaders = init.headers;
      return new Response(
        JSON.stringify({
          status: 200,
          message: 'Consignment has been created successfully.',
          consignment: {
            consignment_id: 1424107,
            invoice: 'INV-1001',
            tracking_code: '15BA267C',
            recipient_name: 'Customer A',
            recipient_phone: '01712345678',
            recipient_address: 'House 12, Road 4, Dhanmondi, Dhaka, 1209',
            cod_amount: 1500,
            status: 'in_review',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await bookOrderWithSteadfast(order, undefined, {
      config: MOCK_CONFIG,
      fetchImpl: mockFetch,
    });

    assert.equal(result.success, true);
    assert.equal(result.consignmentId, '1424107');
    assert.equal(result.trackingCode, '15BA267C');
    assert.equal(order.courier.bookingStatus, 'booked');
    assert.equal(order.courier.consignmentId, '1424107');
    assert.equal(capturedHeaders['Api-Key'], 'test-api-key');
    assert.equal(capturedHeaders['Secret-Key'], 'test-secret-key');
  });

  await t.test('prevents duplicate booking when order is already booked', async () => {
    let fetchCalled = false;
    const bookedOrder = makeOrder({
      courier: {
        name: 'Steadfast',
        code: 'steadfast',
        bookingStatus: 'booked',
        consignmentId: '999001',
        trackingCode: 'TRK999',
        trackingUrl: 'https://steadfast.com.bd/tracking/TRK999',
        codAmount: 1500,
      },
    });

    const result = await bookOrderWithSteadfast(bookedOrder, undefined, {
      config: MOCK_CONFIG,
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('Should not call API');
      },
    });

    assert.equal(result.success, true);
    assert.equal(result.alreadyBooked, true);
    assert.equal(result.consignmentId, '999001');
    assert.equal(fetchCalled, false);
  });

  await t.test('handles API timeout gracefully and marks booking failed', async () => {
    const order = makeOrder();
    const slowFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const result = await bookOrderWithSteadfast(order, undefined, {
      config: { ...MOCK_CONFIG, timeoutMs: 30 },
      fetchImpl: slowFetch,
    });

    assert.equal(result.success, false);
    assert.match(result.error, /timed out/i);
    assert.equal(order.courier.bookingStatus, 'failed');
  });

  await t.test('safe retry reconciles existing shipment without creating duplicate', async () => {
    const failedOrder = makeOrder({
      courier: {
        name: 'Steadfast',
        code: 'steadfast',
        bookingStatus: 'failed',
      },
    });

    const calledUrls = [];
    const reconcileFetch = async (url) => {
      calledUrls.push(url);
      if (url.includes('/status_by_invoice/')) {
        return new Response(
          JSON.stringify({
            status: 200,
            consignment: {
              consignment_id: 555777,
              invoice: 'INV-1001',
              tracking_code: 'RECONCILED1',
              cod_amount: 1500,
              status: 'in_review',
            },
          }),
          { status: 200 }
        );
      }
      throw new Error('create_order must not be called when invoice already exists on Steadfast');
    };

    const result = await bookOrderWithSteadfast(failedOrder, undefined, {
      config: MOCK_CONFIG,
      fetchImpl: reconcileFetch,
    });

    assert.equal(result.success, true);
    assert.equal(result.alreadyBooked, true);
    assert.equal(result.consignmentId, '555777');
    assert.equal(calledUrls.length, 1);
    assert.match(calledUrls[0], /\/status_by_invoice\/INV-1001$/);
  });
});

test('Steadfast: Bulk booking with partial failures and concurrency control', async () => {
  const order1 = makeOrder({ _id: '65f000000000000000000201', invoiceNumber: 'INV-201', totalAmount: 1500 });
  const order2 = makeOrder({
    _id: '65f000000000000000000202',
    invoiceNumber: 'INV-202',
    totalAmount: 2000,
    shippingAddress: { name: 'Bad Phone User', phone: '123', addressLine1: 'Dhaka' },
  });
  const order3 = makeOrder({ _id: '65f000000000000000000203', invoiceNumber: 'INV-203', totalAmount: 800 });

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.invoice === 'INV-203') {
      return new Response(JSON.stringify({ status: 400, message: 'Duplicate invoice' }), { status: 400 });
    }
    return new Response(
      JSON.stringify({
        status: 200,
        consignment: {
          consignment_id: 888001,
          invoice: body.invoice,
          tracking_code: 'TRK201',
          cod_amount: body.cod_amount,
          status: 'in_review',
        },
      }),
      { status: 200 }
    );
  };

  const summary = await bookOrdersInBulk([order1, order2, order3], {}, {
    concurrency: 2,
    config: MOCK_CONFIG,
    fetchImpl: mockFetch,
  });

  assert.equal(summary.total, 3);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.results[0].success, true);
  assert.equal(summary.results[0].consignmentId, '888001');
  assert.equal(summary.results[1].success, false);
  assert.equal(summary.results[2].success, false);
  assert.match(summary.results[2].error, /Duplicate invoice/);
});

test('Steadfast: Webhook Bearer + X-Signature verification & status synchronization', async (t) => {
  const payload = JSON.stringify({
    consignment_id: 1424107,
    invoice: 'INV-1001',
    status: 'delivered',
    tracking_message: 'Delivered to recipient',
  });

  const validSig = crypto
    .createHmac('sha256', MOCK_CONFIG.webhookSecret)
    .update(payload)
    .digest('hex');

  await t.test('accepts valid Bearer token and HMAC X-Signature', () => {
    const res = verifySteadfastWebhook({
      authHeader: `Bearer ${MOCK_CONFIG.webhookBearerToken}`,
      signatureHeader: validSig,
      rawBody: payload,
      config: MOCK_CONFIG,
    });
    assert.equal(res.valid, true);
  });

  await t.test('rejects invalid Bearer token or invalid X-Signature', () => {
    const badBearer = verifySteadfastWebhook({
      authHeader: 'Bearer wrong-token',
      signatureHeader: validSig,
      rawBody: payload,
      config: MOCK_CONFIG,
    });
    assert.equal(badBearer.valid, false);

    const badSig = verifySteadfastWebhook({
      authHeader: `Bearer ${MOCK_CONFIG.webhookBearerToken}`,
      signatureHeader: '0'.repeat(64),
      rawBody: payload,
      config: MOCK_CONFIG,
    });
    assert.equal(badSig.valid, false);
  });

  await t.test('maps Steadfast statuses to internal order lifecycle', () => {
    assert.deepEqual(
      {
        courier: mapSteadfastStatus('in_review').courierStatus,
        fulfillment: mapSteadfastStatus('in_review').fulfillmentStatus,
      },
      { courier: 'in_review', fulfillment: 'processing' }
    );
    assert.deepEqual(
      {
        courier: mapSteadfastStatus('pending').courierStatus,
        fulfillment: mapSteadfastStatus('pending').fulfillmentStatus,
      },
      { courier: 'pending', fulfillment: 'processing' }
    );
    assert.deepEqual(
      {
        courier: mapSteadfastStatus('delivered').courierStatus,
        fulfillment: mapSteadfastStatus('delivered').fulfillmentStatus,
      },
      { courier: 'delivered', fulfillment: 'delivered' }
    );
    assert.deepEqual(
      {
        courier: mapSteadfastStatus('partial_delivered').courierStatus,
        fulfillment: mapSteadfastStatus('partial_delivered').fulfillmentStatus,
      },
      { courier: 'partial_delivered', fulfillment: 'delivered' }
    );
    assert.deepEqual(
      {
        courier: mapSteadfastStatus('cancelled').courierStatus,
        fulfillment: mapSteadfastStatus('cancelled').fulfillmentStatus,
      },
      { courier: 'cancelled', fulfillment: 'cancelled' }
    );
    assert.equal(mapSteadfastStatus('returned').courierStatus, 'returned');
  });
});

test('Steadfast: Automatic estimated delivery date & live status sync', async (t) => {
  await t.test('computes +2 days for Dhaka and +4 days outside Dhaka', () => {
    const base = new Date('2026-12-16T10:00:00Z');
    const dhakaOrder = makeOrder({ shippingZone: 'inside_dhaka' });
    const outsideOrder = makeOrder({
      shippingZone: 'outside_dhaka',
      shippingAddress: { name: 'B', phone: '01712345678', addressLine1: 'Chittagong', city: 'Chittagong' },
    });

    assert.equal(
      computeSteadfastEstimatedDelivery(dhakaOrder, base).toISOString().slice(0, 10),
      '2026-12-18'
    );
    assert.equal(
      computeSteadfastEstimatedDelivery(outsideOrder, base).toISOString().slice(0, 10),
      '2026-12-20'
    );
  });

  await t.test('syncOrderWithSteadfast updates status and backfills estimatedDeliveryDate', async () => {
    const order = makeOrder({
      shippingZone: 'inside_dhaka',
      courier: {
        name: 'Steadfast',
        code: 'steadfast',
        consignmentId: '1424107',
        bookingStatus: 'booked',
        bookedAt: '2026-12-16T00:00:00.000Z',
      },
    });

    const mockFetch = async () =>
      new Response(JSON.stringify({ status: 200, delivery_status: 'delivered' }), { status: 200 });

    const res = await syncOrderWithSteadfast(order, {
      config: MOCK_CONFIG,
      fetchImpl: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(order.courierStatus, 'delivered');
    assert.equal(order.fulfillmentStatus, 'delivered');
    assert.equal(new Date(order.estimatedDeliveryDate).toISOString().slice(0, 10), '2026-12-18');
  });
});

test('Steadfast: Admin route authorization guard verification', async () => {
  const routeSrc = fs.readFileSync(
    path.resolve('src/app/api/admin/orders/courier/steadfast/route.ts'),
    'utf8'
  );
  assert.match(routeSrc, /getServerSession\(authOptions\)/);
  assert.match(routeSrc, /\['admin',\s*'manager'\]\.includes\(session\.user\.role\)/);
  assert.match(routeSrc, /status:\s*401/);
});
