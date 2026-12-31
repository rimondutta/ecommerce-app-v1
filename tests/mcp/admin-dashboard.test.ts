import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  setupMcpTestEnv,
  issueTestToken,
  callTargetMcpHttp,
  callTargetToolViaMcp,
  store,
} from './helpers.mjs';

test('ADMIN MCP Full Admin Dashboard Access & Isolation', async (t) => {
  await t.test('exposes complete dashboard tools to Admin MCP and NEVER to Customer MCP', async () => {
    const { ids } = await setupMcpTestEnv();
    const { ADMIN_MCP_SCOPES } = await import('@/lib/mcp/context');
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: [...ADMIN_MCP_SCOPES],
      serverTarget: 'admin',
    });
    const custToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:profile'],
      serverTarget: 'customer',
    });

    const admList = await callTargetMcpHttp('admin', 'tools/list', {}, adminToken.token);
    assert.equal(admList.status, 200);
    const admTools = ((admList.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (x) => x.name
    );

    const expectedDashboardTools = [
      'admin_list_categories',
      'admin_create_category',
      'admin_update_category',
      'admin_delete_category',
      'admin_list_variations',
      'admin_create_variation_type',
      'admin_create_variation_value',
      'admin_list_coupons',
      'admin_create_coupon',
      'admin_list_reviews',
      'admin_moderate_review',
      'admin_list_blogs',
      'admin_create_blog',
      'admin_list_menu',
      'admin_upsert_menu_item',
      'admin_dispatch_steadfast_orders',
      'admin_sync_steadfast_order',
      'admin_get_store_settings',
      'admin_update_shipping_settings',
      'admin_update_payment_settings',
      'admin_update_pixel_settings',
      'admin_update_ai_settings',
      'admin_list_staff',
      'admin_update_staff_access',
      'admin_get_audit_logs',
    ];
    for (const toolName of expectedDashboardTools) {
      assert.ok(admTools.includes(toolName), `Expected ${toolName} in Admin MCP tools/list`);
    }

    const custList = await callTargetMcpHttp('customer', 'tools/list', {}, custToken.token);
    assert.equal(custList.status, 200);
    const custTools = ((custList.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (x) => x.name
    );
    assert.equal(custTools.some((n) => n.startsWith('admin_')), false);
  });

  await t.test('manages categories, variations, coupons, reviews, blogs, menu, settings & staff safely', async () => {
    const { ids } = await setupMcpTestEnv();
    const { ADMIN_MCP_SCOPES } = await import('@/lib/mcp/context');
    const managerId = new mongoose.Types.ObjectId('660000000000000000000088');
    store.users.insert({
      _id: managerId,
      name: 'Store Manager',
      email: 'manager@toyhourse.shop',
      role: 'manager',
      isVerified: true,
      isDisabled: false,
    });

    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: [...ADMIN_MCP_SCOPES],
      serverTarget: 'admin',
    });
    const managerToken = await issueTestToken({
      userId: managerId.toHexString(),
      email: 'manager@toyhourse.shop',
      role: 'manager',
      scopes: [...ADMIN_MCP_SCOPES],
      serverTarget: 'admin',
    });

    // 1. Categories CRUD
    const catCreate = await callTargetToolViaMcp(
      'admin',
      'admin_create_category',
      { name: 'Puzzles', slug: 'puzzles', isActive: true },
      adminToken.token
    );
    assert.equal(catCreate.isError, false);
    assert.equal(catCreate.data.slug, 'puzzles');

    const catUpdate = await callTargetToolViaMcp(
      'admin',
      'admin_update_category',
      { categoryId: String(catCreate.data.categoryId), isActive: false },
      adminToken.token
    );
    assert.equal(catUpdate.data.isActive, false);

    // 2. Variations CRUD
    const vtRes = await callTargetToolViaMcp(
      'admin',
      'admin_create_variation_type',
      { name: 'Bundle Size', displayType: 'cards' },
      adminToken.token
    );
    assert.equal(vtRes.isError, false);

    const vvRes = await callTargetToolViaMcp(
      'admin',
      'admin_create_variation_value',
      { variationTypeId: String(vtRes.data.variationTypeId), value: '12 Pieces', sortOrder: 1 },
      adminToken.token
    );
    assert.equal(vvRes.isError, false);
    const vList = await callTargetToolViaMcp('admin', 'admin_list_variations', {}, adminToken.token);
    assert.ok((vList.data.variationTypes as unknown[]).length >= 1);

    // 3. Coupons CRUD
    const cpnRes = await callTargetToolViaMcp(
      'admin',
      'admin_create_coupon',
      { code: 'toy15', discountType: 'percentage', discountValue: 15, minOrderAmount: 500 },
      adminToken.token
    );
    assert.equal(cpnRes.isError, false);
    assert.equal(cpnRes.data.code, 'TOY15');

    // 4. Reviews moderation + rating recalculation
    const revId = new mongoose.Types.ObjectId('669000000000000000000001');
    const prod2 = store.products.docs.find((p) => p._id.toHexString() === ids.prod2Id);
    assert.ok(prod2);
    prod2.reviews = [
      { _id: revId, name: 'Tariq', rating: 5, text: 'Great kit!', status: 'pending', date: new Date() },
    ];
    const modRes = await callTargetToolViaMcp(
      'admin',
      'admin_moderate_review',
      { productId: ids.prod2Id, reviewId: revId.toHexString(), status: 'published' },
      adminToken.token
    );
    assert.equal(modRes.isError, false);
    assert.equal(modRes.data.rating, 5);
    assert.equal(modRes.data.reviewCount, 1);

    // 5. Blog creation sanitizes script tags & checks SSRF on featuredImage
    const blogBadImg = await callTargetToolViaMcp(
      'admin',
      'admin_create_blog',
      {
        title: 'SSRF Blog',
        content: '<p>Safe content here</p>',
        featuredImage: { url: 'https://127.0.0.1/bad.png' },
      },
      adminToken.token
    );
    assert.equal(blogBadImg.isError, true);

    const blogOk = await callTargetToolViaMcp(
      'admin',
      'admin_create_blog',
      {
        title: 'Best STEM Toys 2026',
        content: '<h2>Top Picks</h2><script>alert(1)</script><p>Hands-on robotics kits.</p>',
        featuredImage: { url: 'https://res.cloudinary.com/dciffpt3t/image/upload/v1/stem.jpg' },
        isPublished: true,
      },
      adminToken.token
    );
    assert.equal(blogOk.isError, false);
    const blogRead = await callTargetToolViaMcp(
      'admin',
      'admin_get_blog',
      { blogId: String(blogOk.data.blogId) },
      adminToken.token
    );
    assert.equal(String(blogRead.data.content).includes('<script'), false);

    // 6. Store Navigation Menu
    const menuRes = await callTargetToolViaMcp(
      'admin',
      'admin_upsert_menu_item',
      { label: 'STEM Kits', url: '/products?category=stem-kits', order: 1 },
      adminToken.token
    );
    assert.equal(menuRes.isError, false);

    // 7. Store Settings (Shipping, Payment Methods, Pixel, AI) + Secret Redaction Check
    store.settings.docs[0].couriers = [
      {
        name: 'Steadfast',
        code: 'steadfast',
        apiKey: 'enc:secret-api-key-value',
        apiSecret: 'enc:secret-api-secret-value',
        enabled: true,
      },
    ];
    const shipUpd = await callTargetToolViaMcp(
      'admin',
      'admin_update_shipping_settings',
      {
        insideLabel: 'চট্টগ্রামের ভিতরে',
        outsideLabel: 'চট্টগ্রামের বাইরে',
        insideDhakaRate: 60,
        outsideDhakaRate: 140,
        freeShippingEnabled: true,
        freeShippingMinOrder: 2000,
        freeShippingZone: 'all',
      },
      adminToken.token
    );
    assert.equal(shipUpd.isError, false);

    const payRejectAllOff = await callTargetToolViaMcp(
      'admin',
      'admin_update_payment_settings',
      {
        cod: { enabled: false },
        bkash: { enabled: false },
        card: { enabled: false },
      },
      adminToken.token
    );
    assert.equal(payRejectAllOff.isError, true);

    const payOk = await callTargetToolViaMcp(
      'admin',
      'admin_update_payment_settings',
      { bkash: { enabled: true, label: 'bKash Merchant' } },
      adminToken.token
    );
    assert.equal(payOk.isError, false);

    const settingsView = await callTargetToolViaMcp(
      'admin',
      'admin_get_store_settings',
      {},
      adminToken.token
    );
    assert.equal(settingsView.isError, false);
    assert.equal(JSON.stringify(settingsView.data).includes('secret-api-key-value'), false);

    // 8. Staff RBAC: manager CANNOT modify staff access; admin CAN disable manager & revokes tokens
    const managerTry = await callTargetToolViaMcp(
      'admin',
      'admin_update_staff_access',
      { userId: ids.adminId, isDisabled: true, confirm: true },
      managerToken.token
    );
    assert.equal(managerTry.isError, true);
    assert.equal(managerTry.data.code, 'FORBIDDEN');

    const disableManager = await callTargetToolViaMcp(
      'admin',
      'admin_update_staff_access',
      { userId: managerId.toHexString(), isDisabled: true, confirm: true },
      adminToken.token
    );
    assert.equal(disableManager.isError, false);
    assert.equal(disableManager.data.isDisabled, true);

    // Disabled manager token is immediately rejected with 403!
    const disabledAttempt = await callTargetMcpHttp(
      'admin',
      'tools/list',
      {},
      managerToken.token
    );
    assert.equal(disabledAttempt.status, 403);

    // 9. Audit logs readable by admin
    const logs = await callTargetToolViaMcp(
      'admin',
      'admin_get_audit_logs',
      { limit: 10 },
      adminToken.token
    );
    assert.equal(logs.isError, false);
    assert.ok((logs.data.logs as unknown[]).length >= 3);
  });
});
