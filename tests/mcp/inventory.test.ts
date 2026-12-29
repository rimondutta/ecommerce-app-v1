import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMcpTestEnv, issueTestToken, callToolViaMcp, store } from './helpers.mjs';

test('MCP Inventory Validation & Atomic Admin Inventory Controls', async (t) => {
  await t.test('check_stock and get_available_products read authoritative MongoDB stock', async () => {
    const { ids } = await setupMcpTestEnv();

    const prodStock = await callToolViaMcp('check_stock', { productId: ids.prod1Id });
    assert.equal(prodStock.isError, false);
    assert.equal(prodStock.data.availableStock, 10);

    const variantStock = await callToolViaMcp('check_stock', {
      productId: ids.prod1Id,
      variantId: ids.variant1RedId,
    });
    assert.equal(variantStock.isError, false);
    assert.equal(variantStock.data.availableStock, 6);

    const avail = await callToolViaMcp('get_available_products', {});
    const list = avail.data.items as Array<{ slug: string }>;
    assert.equal(list.length, 2);
    assert.equal(list.some((i) => i.slug === 'sold-out-drone'), false);
  });

  await t.test('get_low_stock_products & admin_update_stock enforce confirmation and write audit logs', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:admin'],
    });

    const low = await callToolViaMcp('get_low_stock_products', { threshold: 5 }, adminToken.token);
    assert.equal(low.isError, false);
    const lowItems = low.data.items as Array<{ slug: string }>;
    assert.ok(lowItems.some((p) => p.slug === 'solar-robot-stem-kit'));

    // Setting stock to 0 requires explicit confirmZeroStock=true
    const unconfirmedZero = await callToolViaMcp(
      'admin_update_stock',
      { productId: ids.prod2Id, stock: 0, reason: 'Zero out test' },
      adminToken.token
    );
    assert.equal(unconfirmedZero.isError, true);
    assert.equal(unconfirmedZero.data.code, 'CONFIRMATION_REQUIRED');

    const updated = await callToolViaMcp(
      'admin_update_stock',
      { productId: ids.prod2Id, stock: 12, reason: 'Restocked warehouse' },
      adminToken.token
    );
    assert.equal(updated.isError, false);
    assert.equal(updated.data.stock, 12);
    assert.equal(store.auditLogs.docs.length, 1);
    assert.equal(store.auditLogs.docs[0].action, 'admin_update_stock');
  });

  await t.test('admin_adjust_inventory prevents negative stock under concurrent decrements and syncs variants', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:admin'],
    });

    // prod2 starts with 3 units; simulate 5 concurrent -1 adjustments -> max 3 succeed, 2 rejected
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        callToolViaMcp(
          'admin_adjust_inventory',
          { productId: ids.prod2Id, delta: -1, reason: `Concurrent adjustment #${idx}` },
          adminToken.token
        )
      )
    );

    const successes = results.filter((r) => !r.isError);
    const failures = results.filter((r) => r.isError);
    assert.equal(successes.length, 3);
    assert.equal(failures.length, 2);
    assert.ok(failures.every((f) => f.data.code === 'INSUFFICIENT_INVENTORY'));

    // Variant update syncs aggregate parent inventory
    const varAdj = await callToolViaMcp(
      'admin_adjust_inventory',
      {
        productId: ids.prod1Id,
        variantId: ids.variant1RedId,
        delta: 4,
        reason: 'Variant red shipment arrived',
      },
      adminToken.token
    );
    assert.equal(varAdj.isError, false);
    assert.equal(varAdj.data.newStock, 10);
    assert.equal(varAdj.data.totalInventory, 14); // 10 Red + 4 Blue
  });
});

