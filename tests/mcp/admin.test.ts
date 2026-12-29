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

  await t.test('extended admin CRUD, image SSRF guards, order transitions, customers, inventory & analytics tools work', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders', 'mcp:admin'],
    });
    const customerToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    // Non-admin rejected from admin image/customer/bulk tools
    const unauthBulk = await callToolViaMcp(
      'admin_list_customers',
      {},
      customerToken.token
    );
    assert.equal(unauthBulk.isError, true);
    assert.equal(unauthBulk.data.code, 'FORBIDDEN');

    // Product CRUD extended tools
    const listed = await callToolViaMcp('admin_list_products', { limit: 10 }, adminToken.token);
    assert.equal(listed.isError, false);
    assert.ok((listed.data.products as unknown[]).length >= 4);

    const searched = await callToolViaMcp('admin_search_products', { query: 'Robot' }, adminToken.token);
    assert.equal(searched.isError, false);
    assert.ok((searched.data.products as unknown[]).length >= 1);

    const gotProduct = await callToolViaMcp(
      'admin_get_product',
      { productId: ids.prod2Id },
      adminToken.token
    );
    assert.equal(gotProduct.isError, false);
    assert.equal(gotProduct.data.slug, 'solar-robot-stem-kit');

    // Attach image preserves existing images + SSRF private IP image URL rejected
    const ssrfAttempt = await callToolViaMcp(
      'admin_upload_product_image',
      {
        productId: ids.prod2Id,
        imageUrl: 'https://169.254.169.254/latest/meta-data/',
      },
      adminToken.token
    );
    assert.equal(ssrfAttempt.isError, true);
    assert.equal(ssrfAttempt.data.code, 'INVALID_INPUT');

    const attached = await callToolViaMcp(
      'admin_attach_product_images',
      {
        productId: ids.prod2Id,
        images: [{ url: 'https://res.cloudinary.com/dciffpt3t/image/upload/v1/products/sample.webp', alt: 'Robot Side' }],
      },
      adminToken.token
    );
    assert.equal(attached.isError, false);
    assert.ok((attached.data.totalImages as number) >= 2);

    const imgs = await callToolViaMcp(
      'admin_get_product_images',
      { productId: ids.prod2Id },
      adminToken.token
    );
    assert.equal(imgs.isError, false);
    assert.ok((imgs.data.images as unknown[]).length >= 2);

    // Order lifecycle workflow: already-delivered order cannot transition back to cancelled
    const badCancelDelivered = await callToolViaMcp(
      'admin_cancel_order',
      { orderId: ids.orderOtherId, reason: 'Too late', confirm: true },
      adminToken.token
    );
    assert.equal(badCancelDelivered.isError, true);
    assert.equal(badCancelDelivered.data.code, 'CONFLICT');

    // Confirm -> Ship -> Deliver lifecycle on order1Id
    const confirmed = await callToolViaMcp(
      'admin_confirm_order',
      { orderId: ids.order1Id, note: 'Verified via phone' },
      adminToken.token
    );
    assert.equal(confirmed.isError, false);
    assert.equal(confirmed.data.fulfillmentStatus, 'processing');

    const shipped = await callToolViaMcp(
      'admin_ship_order',
      { orderId: ids.order1Id, courierName: 'Steadfast', trackingId: 'ST-998877' },
      adminToken.token
    );
    assert.equal(shipped.isError, false);
    assert.equal(shipped.data.fulfillmentStatus, 'shipped');
    assert.equal(shipped.data.trackingId, 'ST-998877');

    const delivered = await callToolViaMcp(
      'admin_deliver_order',
      { orderId: ids.order1Id, markCodPaid: true },
      adminToken.token
    );
    assert.equal(delivered.isError, false);
    assert.equal(delivered.data.fulfillmentStatus, 'delivered');
    assert.equal(delivered.data.paymentStatus, 'paid');

    const history = await callToolViaMcp(
      'admin_get_order_history',
      { orderId: ids.order1Id },
      adminToken.token
    );
    assert.equal(history.isError, false);
    assert.ok((history.data.auditHistory as unknown[]).length >= 3);

    // Customer management (sanitized output without password)
    const customers = await callToolViaMcp('admin_list_customers', {}, adminToken.token);
    assert.equal(customers.isError, false);
    assert.equal('password' in ((customers.data.customers as Array<Record<string, unknown>>)[0] || {}), false);

    const custOrders = await callToolViaMcp(
      'admin_get_customer_orders',
      { customerId: ids.customerId },
      adminToken.token
    );
    assert.equal(custOrders.isError, false);

    // Inventory & Bulk Stock & Reports
    const invReport = await callToolViaMcp('admin_inventory_report', { threshold: 5 }, adminToken.token);
    assert.equal(invReport.isError, false);

    const bulkStock = await callToolViaMcp(
      'admin_bulk_update_stock',
      {
        idempotencyKey: 'bulk-stock-test-1',
        updates: [
          { productId: ids.prod2Id, delta: 5, reason: 'Restock' },
          { productId: '660000000000000000009999', stock: 10 }, // partial failure item
        ],
      },
      adminToken.token
    );
    assert.equal(bulkStock.isError, false);
    assert.equal(bulkStock.data.succeededCount, 1);
    assert.equal(bulkStock.data.failedCount, 1);

    // Daily / Monthly / Pending analytics
    const daily = await callToolViaMcp('admin_daily_sales', { days: 7 }, adminToken.token);
    assert.equal(daily.isError, false);
    const monthly = await callToolViaMcp('admin_monthly_sales', { months: 6 }, adminToken.token);
    assert.equal(monthly.isError, false);
    const pendingReport = await callToolViaMcp('admin_pending_orders_report', {}, adminToken.token);
    assert.equal(pendingReport.isError, false);
  });
});

