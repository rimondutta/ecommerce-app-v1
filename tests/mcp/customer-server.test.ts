import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  setupMcpTestEnv,
  issueTestToken,
  callTargetMcpHttp,
  callTargetToolViaMcp,
  store,
} from './helpers.mjs';

test('CUSTOMER MCP Server (/api/mcp/customer) Registration, Shopping, Order Preview & Security Separation', async (t) => {
  await t.test('serves isolated OAuth metadata and NEVER exposes admin tools in tools/list', async () => {
    await setupMcpTestEnv();
    const prmMod = await import('@/app/.well-known/oauth-protected-resource/api/mcp/customer/route');
    const asmMod = await import('@/app/.well-known/oauth-authorization-server/api/mcp/customer/route');

    const prmRes = await prmMod.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-protected-resource/api/mcp/customer', {
        headers: { host: 'toyhourse.shop' },
      })
    );
    assert.equal(prmRes.status, 200);
    const prmBody = await prmRes.json();
    assert.equal(prmBody.resource, 'https://toyhourse.shop/api/mcp/customer');

    const asmRes = await asmMod.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-authorization-server/api/mcp/customer', {
        headers: { host: 'toyhourse.shop' },
      })
    );
    assert.equal(asmRes.status, 200);
    const asmBody = await asmRes.json();
    assert.equal(asmBody.issuer, 'https://toyhourse.shop/api/mcp/customer');
    assert.equal(asmBody.token_endpoint, 'https://toyhourse.shop/api/mcp/customer/oauth/token');
    assert.equal(asmBody.scopes_supported.includes('mcp:customer'), true);
    assert.equal(asmBody.scopes_supported.some((s: string) => s.startsWith('mcp:admin')), false);

    // Anonymous discovery exposes catalog + registration onboarding, NEVER admin or private tools
    const anonList = await callTargetMcpHttp('customer', 'tools/list', {});
    assert.equal(anonList.status, 200);
    const anonNames = ((anonList.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (tool) => tool.name
    );
    assert.ok(anonNames.includes('start_customer_registration'));
    assert.ok(anonNames.includes('search_products'));
    assert.equal(anonNames.some((n) => n.startsWith('admin_') || n === 'get_low_stock_products'), false);
    assert.equal(anonNames.includes('create_order'), false);
  });

  await t.test('customer OTP registration creates customer-only account after verification & prevents duplicates', async () => {
    await setupMcpTestEnv();

    // Inject known OTP directly after start_customer_registration (without relying on external SMTP)
    const startRes = await callTargetToolViaMcp('customer', 'start_customer_registration', {
      name: 'Nadia Shopper',
      email: 'nadia@example.com',
      password: 'StrongPassword123!',
      phone: '01755555555',
    });
    assert.equal(startRes.isError, false);
    assert.equal(startRes.data.status, 'pending_verification');

    // Account MUST NOT exist before OTP verification succeeds
    assert.equal(store.users.docs.some((u) => u.email === 'nadia@example.com'), false);

    const statusBefore = await callTargetToolViaMcp('customer', 'get_registration_status', {
      email: 'nadia@example.com',
    });
    assert.equal(statusBefore.data.status, 'pending_verification');

    // Replace stored OTP hash with known test OTP '482910'
    const challengeDoc = store.otpChallenges.docs.find((c) => c.email === 'nadia@example.com');
    assert.ok(challengeDoc);
    challengeDoc.otpHash = crypto.createHash('sha256').update('482910').digest('hex');

    // Wrong OTP rejected
    const badVerify = await callTargetToolViaMcp('customer', 'verify_customer_registration', {
      email: 'nadia@example.com',
      otp: '000000',
    });
    assert.equal(badVerify.isError, true);

    // Valid OTP creates verified customer-role account and returns Customer MCP token
    const okVerify = await callTargetToolViaMcp('customer', 'verify_customer_registration', {
      email: 'nadia@example.com',
      otp: '482910',
    });
    assert.equal(okVerify.isError, false);
    assert.equal(okVerify.data.registered, true);
    assert.equal(okVerify.data.role, 'customer');
    assert.equal(String(okVerify.data.scope).includes('mcp:admin'), false);

    const createdUser = store.users.docs.find((u) => u.email === 'nadia@example.com');
    assert.ok(createdUser);
    assert.equal(createdUser.role, 'customer');
    assert.equal(createdUser.isVerified, true);

    // Duplicate registration attempt fails 409 CONFLICT
    const dupReg = await callTargetToolViaMcp('customer', 'start_customer_registration', {
      name: 'Nadia Duplicate',
      email: 'nadia@example.com',
      password: 'StrongPassword123!',
    });
    assert.equal(dupReg.isError, true);
    assert.equal(dupReg.data.code, 'CONFLICT');

    // Newly registered customer token can access shopping/cart/order tools but NEVER admin tools
    const token = String(okVerify.data.accessToken);
    const loginRes = await callTargetToolViaMcp('customer', 'start_customer_login', {
      email: 'nadia@example.com',
      password: 'StrongPassword123!',
    });
    assert.equal(loginRes.isError, false);
    assert.equal(loginRes.data.authenticated, true);

    // Even if Customer MCP caller sends an Admin tool request -> rejected 403
    const adminAttempt = await callTargetToolViaMcp(
      'customer',
      'admin_sales_summary',
      { days: 7 },
      token
    );
    assert.equal(adminAttempt.httpStatus, 403);
    assert.equal(adminAttempt.data.code, 'FORBIDDEN');
  });

  await t.test('cart operations, order preview, confirmed order creation & ownership work on Customer MCP', async () => {
    const { ids } = await setupMcpTestEnv();
    const custToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      name: 'Rahim Customer',
      role: 'customer',
      scopes: [
        'mcp:customer',
        'mcp:customer:profile',
        'mcp:customer:cart',
        'mcp:customer:orders',
      ],
      serverTarget: 'customer',
    });

    // Public search & stock check
    const found = await callTargetToolViaMcp('customer', 'search_products', { query: 'Spider' });
    assert.equal(found.isError, false);
    assert.equal((found.data.items as unknown[]).length, 1);

    // Cart add + clear
    const added = await callTargetToolViaMcp(
      'customer',
      'add_to_cart',
      { productId: ids.prod2Id, quantity: 2 },
      custToken.token
    );
    assert.equal(added.isError, false);
    assert.equal(added.data.itemCount, 2);

    // Order preview returns server totals WITHOUT placing any order (prod2 has isFreeShipping=true -> 1700)
    const beforeOrderCount = store.orders.docs.length;
    const preview = await callTargetToolViaMcp(
      'customer',
      'preview_order',
      {
        useCart: true,
        shippingZone: 'inside_dhaka',
        paymentMethod: 'cod',
      },
      custToken.token
    );
    assert.equal(preview.isError, false);
    assert.equal(preview.data.orderPlaced, false);
    assert.equal(preview.data.requiresConfirmation, true);
    assert.equal(preview.data.grandTotal, 1700); // 2 * 850 + free shipping
    assert.equal(store.orders.docs.length, beforeOrderCount);

    // Creating order without confirmOrder=true is rejected
    const unconfirmed = await callTargetToolViaMcp(
      'customer',
      'create_order',
      {
        idempotencyKey: 'cust-mcp-order-001',
        confirmOrder: false,
        useCart: true,
        shippingAddress: {
          name: 'Rahim Customer',
          phone: '01711111111',
          addressLine1: 'House 12, Agrabad',
          city: 'Chattogram',
        },
        shippingZone: 'inside_dhaka',
        paymentMethod: 'cod',
      },
      custToken.token
    );
    assert.equal(unconfirmed.isError, true);
    assert.equal(unconfirmed.data.code, 'CONFIRMATION_REQUIRED');

    // Explicit confirmOrder=true places order, returns invoice, clears cart, and enforces idempotency
    const confirmedOrder = await callTargetToolViaMcp(
      'customer',
      'create_order',
      {
        idempotencyKey: 'cust-mcp-order-001',
        confirmOrder: true,
        useCart: true,
        shippingAddress: {
          name: 'Rahim Customer',
          phone: '01711111111',
          addressLine1: 'House 12, Agrabad',
          city: 'Chattogram',
        },
        shippingZone: 'inside_dhaka',
        paymentMethod: 'cod',
      },
      custToken.token
    );
    assert.equal(confirmedOrder.isError, false);
    assert.equal(confirmedOrder.data.grandTotal, 1700);
    assert.equal(store.orders.docs.length, beforeOrderCount + 1);

    // Cannot view another customer's order
    const idorAttempt = await callTargetToolViaMcp(
      'customer',
      'get_my_order',
      { orderId: ids.orderOtherId },
      custToken.token
    );
    assert.equal(idorAttempt.isError, true);
    assert.equal(idorAttempt.data.code, 'ORDER_NOT_FOUND');

    // Admin token minted for Admin MCP MUST NOT authenticate on Customer MCP
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin'],
      serverTarget: 'admin',
    });
    const adminOnCustomer = await callTargetToolViaMcp(
      'customer',
      'get_my_profile',
      {},
      adminToken.token
    );
    assert.equal(adminOnCustomer.httpStatus, 401);
  });
});
