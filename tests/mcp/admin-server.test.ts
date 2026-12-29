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

test('ADMIN MCP Server (/api/mcp/admin) Isolation, OAuth Discovery & Operations', async (t) => {
  await t.test('serves isolated OAuth Protected Resource & Authorization Server metadata for Admin MCP', async () => {
    await setupMcpTestEnv();
    const prmMod = await import('@/app/.well-known/oauth-protected-resource/api/mcp/admin/route');
    const asmMod = await import('@/app/.well-known/oauth-authorization-server/api/mcp/admin/route');

    const prmRes = await prmMod.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-protected-resource/api/mcp/admin', {
        headers: { host: 'toyhourse.shop' },
      })
    );
    assert.equal(prmRes.status, 200);
    const prmBody = await prmRes.json();
    assert.equal(prmBody.resource, 'https://toyhourse.shop/api/mcp/admin');
    assert.deepEqual(prmBody.authorization_servers, ['https://toyhourse.shop/api/mcp/admin']);

    const asmRes = await asmMod.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-authorization-server/api/mcp/admin', {
        headers: { host: 'toyhourse.shop' },
      })
    );
    assert.equal(asmRes.status, 200);
    const asmBody = await asmRes.json();
    assert.equal(asmBody.issuer, 'https://toyhourse.shop/api/mcp/admin');
    assert.equal(asmBody.token_endpoint, 'https://toyhourse.shop/api/mcp/admin/oauth/token');
    assert.equal(asmBody.registration_endpoint, 'https://toyhourse.shop/api/mcp/admin/oauth/register');
    assert.ok(asmBody.scopes_supported.includes('mcp:admin'));
    assert.equal(asmBody.scopes_supported.includes('mcp:customer'), false);
  });

  await t.test('blocks anonymous requests, customer tokens, and customer OAuth tokens from Admin MCP', async () => {
    const { ids } = await setupMcpTestEnv();

    // Anonymous initialize on /api/mcp/admin MUST return 401 + Admin resource_metadata challenge
    const anonInit = await callTargetMcpHttp('admin', 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'anon', version: '1.0' },
    });
    assert.equal(anonInit.status, 401);
    assert.match(
      anonInit.headers.get('www-authenticate') || '',
      /oauth-protected-resource\/api\/mcp\/admin/
    );

    // Token issued for Customer MCP MUST fail audience/key validation on Admin MCP
    const custToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:cart'],
      serverTarget: 'customer',
    });
    const custOnAdmin = await callTargetMcpHttp('admin', 'tools/list', {}, custToken.token);
    assert.equal(custOnAdmin.status, 401);

    // Even if a customer user holds an Admin-targeted token without admin role in DB -> rejected 403
    const bogusCustToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'admin',
      scopes: ['mcp:admin'],
      serverTarget: 'admin',
    });
    const execBogus = await callTargetMcpHttp(
      'admin',
      'tools/call',
      { name: 'admin_sales_summary', arguments: { days: 7 } },
      bogusCustToken.token
    );
    assert.equal(execBogus.status, 403);
  });

  await t.test('supports full Admin product, image SSRF validation, order, inventory, analytics & revocation', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: [
        'mcp:admin',
        'mcp:admin:products',
        'mcp:admin:orders',
        'mcp:admin:inventory',
        'mcp:admin:customers',
        'mcp:admin:analytics',
      ],
      serverTarget: 'admin',
    });

    const initRes = await callTargetMcpHttp(
      'admin',
      'initialize',
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'admin-client', version: '1.0' },
      },
      adminToken.token
    );
    assert.equal(initRes.status, 200);
    assert.equal(
      (initRes.body.result as { serverInfo: { name: string } }).serverInfo.name,
      'toyhourse-admin-mcp'
    );

    const listRes = await callTargetMcpHttp('admin', 'tools/list', {}, adminToken.token);
    const toolNames = ((listRes.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (tool) => tool.name
    );
    assert.ok(toolNames.includes('admin_create_product'));
    assert.ok(toolNames.includes('admin_upload_product_image'));
    assert.ok(toolNames.includes('admin_sales_summary'));
    // Customer signup/cart tools are NOT part of Admin MCP
    assert.equal(toolNames.includes('start_customer_registration'), false);
    assert.equal(toolNames.includes('add_to_cart'), false);

    // Product CRUD + Image SSRF check
    const createdProd = await callTargetToolViaMcp(
      'admin',
      'admin_create_product',
      {
        title: 'Admin Drone Pro',
        slug: 'admin-drone-pro',
        price: 2200,
        inventory: 12,
        isPublished: true,
      },
      adminToken.token
    );
    assert.equal(createdProd.isError, false);

    const ssrfReject = await callTargetToolViaMcp(
      'admin',
      'admin_upload_product_image',
      {
        productId: String(createdProd.data.productId),
        imageUrl: 'https://127.0.0.1/secret.png',
      },
      adminToken.token
    );
    assert.equal(ssrfReject.isError, true);

    // Order update + Inventory + Analytics
    const shipRes = await callTargetToolViaMcp(
      'admin',
      'admin_ship_order',
      { orderId: ids.order1Id, courierName: 'Steadfast', trackingId: 'ST-ADMIN-01' },
      adminToken.token
    );
    assert.equal(shipRes.isError, false);
    assert.equal(shipRes.data.fulfillmentStatus, 'shipped');

    const adjStock = await callTargetToolViaMcp(
      'admin',
      'admin_adjust_inventory',
      { productId: ids.prod2Id, delta: 4, reason: 'Warehouse delivery' },
      adminToken.token
    );
    assert.equal(adjStock.isError, false);
    assert.equal(adjStock.data.newStock, 7);

    const realKpi = await callTargetToolViaMcp('admin', 'admin_sales_summary', { days: 30 }, adminToken.token);
    assert.equal(realKpi.isError, false);
    assert.equal(realKpi.data.currency, 'BDT');

    // Token revocation immediately blocks Admin MCP calls
    const { POST: revokePost } = await import('@/app/api/mcp/admin/oauth/revoke/route');
    const revRes = await revokePost(
      new Request('https://toyhourse.shop/api/mcp/admin/oauth/revoke', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          host: 'toyhourse.shop',
          'x-forwarded-for': '203.0.113.80',
        },
        body: new URLSearchParams({ token: adminToken.token }).toString(),
      })
    );
    assert.equal(revRes.status, 200);

    const afterRevoke = await callTargetMcpHttp(
      'admin',
      'tools/call',
      { name: 'admin_sales_summary', arguments: { days: 30 } },
      adminToken.token
    );
    assert.equal(afterRevoke.status, 401);
  });

  await t.test('OAuth token endpoint enforces isolated Admin serverTarget audience on code exchange', async () => {
    const { ids } = await setupMcpTestEnv();
    const { POST: regPost } = await import('@/app/api/mcp/customer/oauth/register/route');
    const { createAuthorizationCode, exchangeAuthorizationCode } = await import('@/lib/mcp/oauth');

    // Register a client on CUSTOMER MCP
    const custReg = await regPost(
      new Request('https://toyhourse.shop/api/mcp/customer/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.81' },
        body: JSON.stringify({
          client_name: 'Cust Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      })
    );
    const client = await custReg.json();
    const verifier = 'cross-server-test-verifier-abcdefghijklmnopqrstuvwxyz-012';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    const custCode = await createAuthorizationCode({
      clientId: client.client_id,
      userId: ids.adminId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      resource: 'https://toyhourse.shop/api/mcp/customer',
      scope: 'mcp:customer',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      serverTarget: 'customer',
    });

    // Attempting to redeem a Customer MCP authorization code against Admin MCP MUST fail!
    await assert.rejects(() =>
      exchangeAuthorizationCode({
        origin: 'https://toyhourse.shop',
        code: custCode,
        clientId: client.client_id,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: verifier,
        serverTarget: 'admin',
      })
    );
    assert.ok(store.oauthCodes.docs.length >= 1);
  });
});
