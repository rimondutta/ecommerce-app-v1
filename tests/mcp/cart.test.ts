import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMcpTestEnv, issueTestToken, callToolViaMcp } from './helpers.mjs';

test('MCP Persistent Shopping Cart Operations & Isolation', async (t) => {
  await t.test('add_to_cart, update_cart_item, remove_from_cart enforce stock and user isolation', async () => {
    const { ids } = await setupMcpTestEnv();
    const rahimToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });
    const karimToken = await issueTestToken({
      userId: ids.otherCustomerId,
      email: 'karim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    // Reject adding out-of-stock or excessive quantity
    const overStock = await callToolViaMcp(
      'add_to_cart',
      { productId: ids.prod2Id, quantity: 10 },
      rahimToken.token
    );
    assert.equal(overStock.isError, true);
    assert.equal(overStock.data.code, 'INSUFFICIENT_INVENTORY');

    // Add valid variant & standalone product
    const added1 = await callToolViaMcp(
      'add_to_cart',
      {
        productId: ids.prod1Id,
        variantId: ids.variant1RedId,
        quantity: 2,
        variantOptions: { Color: 'Red' },
      },
      rahimToken.token
    );
    assert.equal(added1.isError, false);
    assert.equal(added1.data.itemCount, 2);
    assert.equal(added1.data.subtotal, 2400);

    // Other customer cart remains strictly isolated
    const karimCart = await callToolViaMcp('get_my_cart', {}, karimToken.token);
    assert.equal(karimCart.isError, false);
    assert.equal(karimCart.data.itemCount, 0);

    // Update quantity
    const updated = await callToolViaMcp(
      'update_cart_item',
      { productId: ids.prod1Id, variantId: ids.variant1RedId, quantity: 3 },
      rahimToken.token
    );
    assert.equal(updated.isError, false);
    assert.equal(updated.data.itemCount, 3);
    assert.equal(updated.data.subtotal, 3600);

    // Remove item cleanly
    const removed = await callToolViaMcp(
      'remove_from_cart',
      { productId: ids.prod1Id, variantId: ids.variant1RedId },
      rahimToken.token
    );
    assert.equal(removed.isError, false);
    assert.equal(removed.data.itemCount, 0);
    assert.equal(removed.data.subtotal, 0);
  });
});

