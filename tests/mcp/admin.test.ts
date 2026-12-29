import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMcpTestEnv, issueTestToken, callToolViaMcp, store } from './helpers.mjs';

test('MCP Admin Product, Order & Analytics Administration', async (t) => {
  await t.test('admin product lifecycle (create, update, unpublish, publish, confirm-guarded delete)', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders', 'mcp:admin'],
    });

    const created = await callToolViaMcp(
      'admin_create_product',
      {
        title: 'LEGO Speed Car',
        slug: 'lego-speed-car',
        description: 'Build your own racing car.',
        price: 1450,
        categoryId: ids.catStemId,
        inventory: 15,
        isPublished: false,
      },
      adminToken.token
    );
    assert.equal(created.isError, false);
    const newId = String(created.data.productId);

    const published = await callToolViaMcp(
      'admin_publish_product',
      { productId: newId },
      adminToken.token
    );
    assert.equal(published.data.isPublished, true);

    const updated = await callToolViaMcp(
      'admin_update_product',
      { productId: newId, price: 1390 },
      adminToken.token
    );
    assert.equal(updated.data.price, 1390);

    const unconfirmedDel = await callToolViaMcp(
      'admin_delete_product',
      { productId: newId, confirm: false },
      adminToken.token
    );
    assert.equal(unconfirmedDel.isError, true);
    assert.equal(unconfirmedDel.data.code, 'CONFIRMATION_REQUIRED');

    const deleted = await callToolViaMcp(
      'admin_delete_product',
      { productId: newId, confirm: true, reason: 'Cleanup test item' },
      adminToken.token
    );
    assert.equal(deleted.data.deleted, true);
    assert.ok(store.auditLogs.docs.length >= 4);
  });

  await t.test('admin order management & analytics summaries return accurate MongoDB aggregates', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:admin'],
    });

    const ordersList = await callToolViaMcp('admin_list_orders', {}, adminToken.token);
    assert.equal(ordersList.isError, false);
    assert.equal((ordersList.data.orders as unknown[]).length, 3);

    const orderDetail = await callToolViaMcp(
      'admin_get_order',
      { orderId: ids.order1Id },
      adminToken.token
    );
    assert.equal(orderDetail.isError, false);
    assert.equal(orderDetail.data.invoiceNumber, 'INV-1001');

    const salesSummary = await callToolViaMcp('admin_sales_summary', { days: 30 }, adminToken.token);
    assert.equal(salesSummary.isError, false);
    assert.equal(salesSummary.data.totalOrders, 3);
    assert.equal(salesSummary.data.grossRevenue, 3620); // 1700 + 1000 + 920
    assert.equal(salesSummary.data.paidRevenue, 1000);

    const topProducts = await callToolViaMcp('admin_top_products', { days: 30 }, adminToken.token);
    assert.equal(topProducts.isError, false);
    const top = topProducts.data.topProducts as Array<{ unitsSold: number }>;
    assert.equal(top[0].unitsSold, 4);

    const invSummary = await callToolViaMcp('admin_inventory_summary', {}, adminToken.token);
    assert.equal(invSummary.isError, false);
    assert.equal(invSummary.data.totalProducts, 4);

    const stats = await callToolViaMcp('admin_order_statistics', { days: 30 }, adminToken.token);
    assert.equal(stats.isError, false);

    const revReport = await callToolViaMcp('admin_revenue_report', { days: 30 }, adminToken.token);
    assert.equal(revReport.isError, false);
    assert.ok(Array.isArray(revReport.data.dailyBreakdown));
  });
});

