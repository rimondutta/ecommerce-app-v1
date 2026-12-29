import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMcpTestEnv, issueTestToken, callToolViaMcp, store } from './helpers.mjs';

test('MCP Order Creation, Idempotency, Tracking, and Safe Cancellation', async (t) => {
  await t.test('create_order calculates server-side totals, atomically deducts stock, and prevents idempotent duplicates', async () => {
    const { ids } = await setupMcpTestEnv();
    const rahimToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      name: 'Rahim Customer',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    const orderArgs = {
      idempotencyKey: 'order-idem-0001-abcdef',
      items: [{ productId: ids.prod1Id, variantId: ids.variant1RedId, quantity: 2 }],
      shippingAddress: {
        name: 'Rahim Customer',
        phone: '01711111111',
        addressLine1: 'House 12, Agrabad C/A',
        city: 'Chattogram',
      },
      shippingZone: 'inside_dhaka',
      paymentMethod: 'cod',
      confirmOrder: true,
    };

    // Calling create_order without confirmOrder=true must require explicit confirmation
    const unconfirmed = await callToolViaMcp(
      'create_order',
      { ...orderArgs, confirmOrder: false },
      rahimToken.token
    );
    assert.equal(unconfirmed.isError, true);
    assert.equal(unconfirmed.data.code, 'CONFIRMATION_REQUIRED');

    const created = await callToolViaMcp('create_order', orderArgs, rahimToken.token);
    assert.equal(created.isError, false);
    assert.equal(created.data.subtotal, 2400); // 2 * 1200 server DB price
    assert.equal(created.data.shippingTotal, 70); // dynamic inside rate from Settings
    assert.equal(created.data.grandTotal, 2470);
    assert.equal(created.data.paymentStatus, 'pending');
    assert.equal(created.data.idempotentReplay, false);

    // Stock was atomically decremented from 6 -> 4
    const prod = store.products.docs.find((p) => String(p._id) === ids.prod1Id);
    const variants = prod?.variants as Array<{ _id: unknown; stock: number }>;
    const redVar = variants.find((v) => String(v._id) === ids.variant1RedId);
    assert.equal(redVar?.stock, 4);

    // Idempotent replay with same key returns cached confirmation WITHOUT deducting stock twice
    const replayed = await callToolViaMcp('create_order', orderArgs, rahimToken.token);
    assert.equal(replayed.isError, false);
    assert.equal(replayed.data.orderId, created.data.orderId);
    assert.equal(replayed.data.idempotentReplay, true);
    assert.equal(redVar?.stock, 4);

    // Reusing same idempotencyKey with different parameters returns DUPLICATE_ORDER conflict
    const mismatch = await callToolViaMcp(
      'create_order',
      { ...orderArgs, shippingZone: 'outside_dhaka' },
      rahimToken.token
    );
    assert.equal(mismatch.isError, true);
    assert.equal(mismatch.data.code, 'DUPLICATE_ORDER');
  });

  await t.test('rejects unverified online payment methods (card/bkash) via MCP order creation', async () => {
    const { ids } = await setupMcpTestEnv();
    const token = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:orders'],
    });

    const res = await callToolViaMcp(
      'create_order',
      {
        idempotencyKey: 'order-card-attempt-1',
        items: [{ productId: ids.prod2Id, quantity: 1 }],
        shippingAddress: {
          phone: '01711111111',
          addressLine1: 'House 12, Agrabad C/A',
          city: 'Chattogram',
        },
        shippingZone: 'inside_dhaka',
        paymentMethod: 'bkash',
        confirmOrder: true,
      },
      token.token
    );
    assert.equal(res.isError, true);
    assert.equal(res.data.code, 'PAYMENT_VERIFICATION_FAILED');
  });

  await t.test('track_order verifies ownership or phone and get_my_orders scopes strictly to owner', async () => {
    const { ids } = await setupMcpTestEnv();
    const token = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:orders'],
    });

    const myOrders = await callToolViaMcp('get_my_orders', {}, token.token);
    assert.equal(myOrders.isError, false);
    const list = myOrders.data.orders as Array<{ orderId: string }>;
    assert.equal(list.length, 2); // order1 and orderShipped belong to rahim@example.com

    // Guest track_order rejects wrong phone, accepts matching phone
    const wrongPhone = await callToolViaMcp('track_order', {
      orderIdentifier: 'INV-1002',
      phone: '01999999999',
    });
    assert.equal(wrongPhone.isError, true);
    assert.equal(wrongPhone.data.code, 'FORBIDDEN');

    const okPhone = await callToolViaMcp('track_order', {
      orderIdentifier: 'INV-1002',
      phone: '01822222222',
    });
    assert.equal(okPhone.isError, false);
    assert.equal(okPhone.data.fulfillmentStatus, 'delivered');
  });

  await t.test('cancel_order requires confirm, restores inventory atomically, and blocks shipped or double cancellation', async () => {
    const { ids } = await setupMcpTestEnv();
    const token = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:orders'],
    });

    // Unconfirmed cancellation rejected
    const unconfirmed = await callToolViaMcp(
      'cancel_order',
      { orderId: ids.order1Id, reason: 'Changed mind', confirm: false },
      token.token
    );
    assert.equal(unconfirmed.isError, true);
    assert.equal(unconfirmed.data.code, 'CONFIRMATION_REQUIRED');

    // Shipped order cannot be cancelled
    const shippedCancel = await callToolViaMcp(
      'cancel_order',
      { orderId: ids.orderShippedId, reason: 'Too late', confirm: true },
      token.token
    );
    assert.equal(shippedCancel.isError, true);
    assert.equal(shippedCancel.data.code, 'CONFLICT');

    // Eligible processing order (order1: qty 2 of prod2 which currently has 3 units)
    const cancelled = await callToolViaMcp(
      'cancel_order',
      { orderId: ids.order1Id, reason: 'Ordered wrong item', confirm: true },
      token.token
    );
    assert.equal(cancelled.isError, false);
    assert.equal(cancelled.data.fulfillmentStatus, 'cancelled');
    assert.equal(cancelled.data.inventoryRestored, true);

    const prod2 = store.products.docs.find((p) => String(p._id) === ids.prod2Id);
    assert.equal(prod2?.inventory, 5); // 3 + 2 restored

    // Double cancellation MUST fail cleanly without restoring inventory a second time
    const doubleCancel = await callToolViaMcp(
      'cancel_order',
      { orderId: ids.order1Id, reason: 'Retry', confirm: true },
      token.token
    );
    assert.equal(doubleCancel.isError, true);
    assert.equal(prod2?.inventory, 5);
  });
});

