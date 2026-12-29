import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import { setupMcpTestEnv, issueTestToken, callToolViaMcp, callMcpHttp } from './helpers.mjs';

test('MCP Role-Based Authorization & Privilege Escalation Prevention', async (t) => {
  await t.test('blocks unauthenticated HTTP call to customer & admin tools with 401 Bearer challenge', async () => {
    await setupMcpTestEnv();

    const custRes = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} });
    assert.equal(custRes.status, 401);
    assert.match(custRes.headers.get('www-authenticate') || '', /resource_metadata/);

    const adminRes = await callMcpHttp('tools/call', {
      name: 'admin_list_orders',
      arguments: {},
    });
    assert.equal(adminRes.status, 401);
  });

  await t.test('denies customer JWT from calling any admin tool (FORBIDDEN)', async () => {
    const { ids } = await setupMcpTestEnv();
    const customerToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    const adminCalls: Array<[string, Record<string, unknown>]> = [
      ['get_low_stock_products', {}],
      ['admin_list_orders', {}],
      ['admin_create_product', { title: 'Evil', slug: 'evil-slug', price: 100 }],
      ['admin_update_stock', { productId: ids.prod2Id, stock: 999 }],
      ['admin_sales_summary', { days: 30 }],
    ];

    for (const [name, args] of adminCalls) {
      const res = await callToolViaMcp(name, args, customerToken.token);
      assert.equal(res.isError, true, `${name} should fail for customer`);
      assert.equal(res.data.code, 'FORBIDDEN', `${name} must return FORBIDDEN`);
    }
  });

  await t.test('strips mcp:admin if forged into customer JWT or oauth_jwt token', async () => {
    const { ids } = await setupMcpTestEnv();
    const { getMcpSigningSecretBytes } = await import('@/lib/mcp/oauth');

    // Even if a token somehow carried role='admin' + mcp:admin via oauth_jwt for a customer,
    // auth.ts re-verifies User.role in MongoDB and strips mcp:admin!
    const forgedCustomerToken = await new SignJWT({
      scope: 'mcp:read mcp:cart mcp:orders mcp:admin',
      role: 'admin',
      client_id: 'test-client',
      auth_method: 'admin_session_token',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(ids.customerId)
      .setIssuer('https://toyhourse.shop')
      .setAudience('https://toyhourse.shop/api/mcp')
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(getMcpSigningSecretBytes());

    const res = await callToolViaMcp('admin_sales_summary', { days: 7 }, forgedCustomerToken);
    assert.equal(res.isError, true);
    assert.equal(res.data.code, 'FORBIDDEN');
  });

  await t.test('enforces missing scope checks for scoped customer tokens', async () => {
    const { ids } = await setupMcpTestEnv();
    const readOnlyToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read'],
    });

    const profileRes = await callToolViaMcp('get_my_profile', {}, readOnlyToken.token);
    assert.equal(profileRes.isError, false);

    const cartRes = await callToolViaMcp('get_my_cart', {}, readOnlyToken.token);
    assert.equal(cartRes.isError, true);
    assert.equal(cartRes.data.code, 'FORBIDDEN');

    const ordersRes = await callToolViaMcp('get_my_orders', {}, readOnlyToken.token);
    assert.equal(ordersRes.isError, true);
    assert.equal(ordersRes.data.code, 'FORBIDDEN');
  });

  await t.test('prevents customer IDOR: ignores arbitrary customer IDs and blocks other customer orders', async () => {
    const { ids } = await setupMcpTestEnv();
    const rahimToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    const otherOrderRes = await callToolViaMcp(
      'get_my_order',
      { orderId: ids.orderOtherId },
      rahimToken.token
    );
    assert.equal(otherOrderRes.isError, true);
    assert.equal(otherOrderRes.data.code, 'ORDER_NOT_FOUND');
  });
});

