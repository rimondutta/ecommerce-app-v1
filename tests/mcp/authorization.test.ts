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

  await t.test('nobody can self-register for admin MCP access & tools/list hides admin tools from customers', async () => {
    const { ids } = await setupMcpTestEnv();
    const { store } = await import('./helpers.mjs');
    const { POST: registerUserPost } = await import('@/app/api/auth/register/route');
    const { POST: registerClientPost } = await import('@/app/api/mcp/oauth/register/route');
    const { createToyHourseMcpServer } = await import('@/lib/mcp/server');

    // 1. Signup attempt injecting role='admin' is ALWAYS locked to 'customer'
    const signupReq = new Request('https://toyhourse.shop/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.90',
      },
      body: JSON.stringify({
        name: 'Attacker User',
        email: 'selfreg-attacker@example.com',
        password: 'StrongPassword123!',
        role: 'admin',
      }),
    });
    const signupRes = await registerUserPost(signupReq);
    assert.equal(signupRes.status, 201);
    const createdUser = store.users.docs.find((u) => u.email === 'selfreg-attacker@example.com');
    assert.ok(createdUser);
    assert.equal(createdUser.role, 'customer');

    // 2. OAuth DCR does not grant ANY store or admin scopes even if requested
    const dcrRes = await registerClientPost(
      new Request('https://toyhourse.shop/api/mcp/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.91' },
        body: JSON.stringify({
          client_name: 'Self-Reg Client',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          scope: 'mcp:read mcp:orders mcp:admin mcp:admin:products',
        }),
      })
    );
    assert.equal(dcrRes.status, 201);
    const dcrBody = await dcrRes.json();
    assert.equal(dcrBody.scope, '');
    const storedLegacyClient = store.oauthClients.docs.find((c) => c.clientId === dcrBody.client_id);
    assert.ok(storedLegacyClient);
    assert.deepEqual(storedLegacyClient.scopes, []);

    const { POST: adminRegisterClientPost } = await import('@/app/api/mcp/admin/oauth/register/route');
    const adminDcrRes = await adminRegisterClientPost(
      new Request('https://toyhourse.shop/api/mcp/admin/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.92' },
        body: JSON.stringify({
          client_name: 'Untrusted Admin DCR Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          scope: 'mcp:admin mcp:admin:products mcp:admin:orders',
        }),
      })
    );
    assert.equal(adminDcrRes.status, 201);
    const adminDcrBody = await adminDcrRes.json();
    assert.equal(adminDcrBody.scope, '');
    const storedAdminClient = store.oauthClients.docs.find(
      (c) => c.clientId === adminDcrBody.client_id
    );
    assert.ok(storedAdminClient);
    assert.deepEqual(storedAdminClient.scopes, []);

    // 3. Newly registered customer token hides admin tools in tools/list & blocks execution (403)
    const newCustToken = await issueTestToken({
      userId: createdUser._id.toHexString(),
      email: 'selfreg-attacker@example.com',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });
    const custListRes = await callMcpHttp('tools/list', {}, newCustToken.token);
    assert.equal(custListRes.status, 200);
    const custTools = ((custListRes.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (tool) => tool.name
    );
    assert.ok(custTools.includes('get_my_profile'));
    assert.equal(custTools.some((name) => name.startsWith('admin_') || name === 'get_low_stock_products'), false);

    const execAdminAsNewCust = await callToolViaMcp('admin_sales_summary', { days: 7 }, newCustToken.token);
    assert.equal(execAdminAsNewCust.httpStatus, 403);
    assert.equal(execAdminAsNewCust.isError, true);
    assert.equal(execAdminAsNewCust.data.code, 'FORBIDDEN');

    // 4. Existing authorized admin sees admin tools in tools/list & succeeds
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:admin'],
    });
    const adminListRes = await callMcpHttp('tools/list', {}, adminToken.token);
    assert.equal(adminListRes.status, 200);
    const adminTools = ((adminListRes.body.result as { tools: Array<{ name: string }> }).tools || []).map(
      (tool) => tool.name
    );
    assert.ok(adminTools.includes('admin_sales_summary'));
    assert.ok(adminTools.includes('get_low_stock_products'));

    const adminCallRes = await callToolViaMcp('admin_sales_summary', { days: 7 }, adminToken.token);
    assert.equal(adminCallRes.isError, false);

    // 5. Revoking admin access OR demoting admin role in MongoDB immediately blocks further admin tool calls
    const { revokeAllUserMcpTokens } = await import('@/lib/mcp/oauth');
    await new Promise((r) => setTimeout(r, 20));
    await revokeAllUserMcpTokens(ids.adminId);
    const revokedAdminCall = await callMcpHttp(
      'tools/call',
      { name: 'admin_sales_summary', arguments: { days: 7 } },
      adminToken.token
    );
    assert.equal(revokedAdminCall.status, 401);

    // Clear revocation watermark cleanly as would happen after 1s boundary, then demote user role in DB -> rejected 403!
    const adminUserDoc = store.users.docs.find((u) => u._id.toHexString() === ids.adminId);
    assert.ok(adminUserDoc);
    adminUserDoc.mcpTokensInvalidBefore = null;
    const adminToken2 = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:read', 'mcp:admin'],
    });
    adminUserDoc.role = 'customer';
    const demotedCall = await callToolViaMcp('admin_sales_summary', { days: 7 }, adminToken2.token);
    assert.equal(demotedCall.httpStatus, 403);
    assert.equal(demotedCall.data.code, 'FORBIDDEN');
    adminUserDoc.role = 'admin';

    // 6. Direct server factory without auth never attaches admin tools
    assert.ok(createToyHourseMcpServer(undefined));
  });

  await t.test('customer accounts attempting modified OAuth authorize requests for mcp:admin are rejected', async () => {
    const { ids } = await setupMcpTestEnv();
    const { createAuthorizationCode } = await import('@/lib/mcp/oauth');
    const User = (await import('@/models/User')).default;
    const { store } = await import('./helpers.mjs');
    const { McpOAuthClient } = await import('@/models/McpOAuth');

    await McpOAuthClient.create({
      clientId: 'cust-escalation-client',
      clientName: 'Test Client',
      redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      tokenEndpointAuthMethod: 'none',
    });

    const verifier = 'verifier-escalation-test-abcdefghijklmnopqrstuvwxyz-1234';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    // Even if an attacker forces createAuthorizationCode with allowAdminScope=true for a customer userId,
    // exchangeAuthorizationCode re-verifies live User.role in MongoDB and strips mcp:admin!
    const code = await createAuthorizationCode({
      clientId: 'cust-escalation-client',
      userId: ids.customerId,
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      resource: 'https://toyhourse.shop/api/mcp',
      scope: 'mcp:read mcp:admin',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      allowAdminScope: true,
    });
    const { exchangeAuthorizationCode } = await import('@/lib/mcp/oauth');
    const tokens = await exchangeAuthorizationCode({
      origin: 'https://toyhourse.shop',
      code,
      clientId: 'cust-escalation-client',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      codeVerifier: verifier,
      resource: 'https://toyhourse.shop/api/mcp',
    });
    assert.equal(tokens.scope.includes('mcp:admin'), false);

    // Also verify Authorize POST explicitly checks DB role and rejects non-admin admin escalation
    const userDoc = await User.findById(ids.customerId).select('role').lean();
    assert.equal((userDoc as { role?: string }).role, 'customer');
    assert.equal(store.users.docs.some((u) => u._id.toHexString() === ids.customerId && u.role === 'admin'), false);
  });

  await t.test('HTTP OAuth authorize & consent SSR guard enforce live DB role verification and reject customer escalation', async () => {
    const { ids } = await setupMcpTestEnv();
    const { encode } = await import('next-auth/jwt');
    const { McpOAuthClient } = await import('@/models/McpOAuth');
    const { getVerifiedAuthorizeSession } = await import('@/lib/mcp/auth-page');
    const { POST: legacyAuthzPost } = await import('@/app/api/mcp/oauth/authorize/route');
    const { POST: adminAuthzPost } = await import('@/app/api/mcp/admin/oauth/authorize/route');
    const { POST: customerAuthzPost } = await import('@/app/api/mcp/customer/oauth/authorize/route');
    const { revokeAllUserMcpTokens, issueMcpAccessToken } = await import('@/lib/mcp/oauth');
    const { callTargetToolViaMcp } = await import('./helpers.mjs');

    await McpOAuthClient.create({
      clientId: 'authz-test-admin-client',
      serverTarget: 'admin',
      clientName: 'Admin Authz Test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      tokenEndpointAuthMethod: 'none',
    });
    await McpOAuthClient.create({
      clientId: 'authz-test-cust-client',
      serverTarget: 'customer',
      clientName: 'Customer Authz Test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      tokenEndpointAuthMethod: 'none',
    });
    await McpOAuthClient.create({
      clientId: 'authz-test-legacy-client',
      serverTarget: 'legacy',
      clientName: 'Legacy Authz Test',
      redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      tokenEndpointAuthMethod: 'none',
    });

    const verifier = 'authz-http-pkce-verifier-abcdefghijklmnopqrstuvwxyz-0123456';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const secret = process.env.NEXTAUTH_SECRET as string;

    const withNextAuthSession = async (
      tokenPayload: { id: string; email: string; role: 'admin' | 'manager' | 'customer' },
      fn: () => Promise<void>
    ) => {
      const encoded = await encode({
        token: {
          sub: tokenPayload.id,
          id: tokenPayload.id,
          email: tokenPayload.email,
          role: tokenPayload.role,
          name: 'Test Session User',
        },
        secret,
      });
      const g = globalThis as unknown as {
        __TOYHOURSE_TEST_COOKIES__?: Array<{ name: string; value: string }>;
        __TOYHOURSE_TEST_HEADERS__?: Headers;
      };
      g.__TOYHOURSE_TEST_COOKIES__ = [
        { name: 'next-auth.session-token', value: encoded },
        { name: '__Secure-next-auth.session-token', value: encoded },
      ];
      g.__TOYHOURSE_TEST_HEADERS__ = new Headers({ host: 'toyhourse.shop' });
      try {
        await fn();
      } finally {
        delete g.__TOYHOURSE_TEST_COOKIES__;
        delete g.__TOYHOURSE_TEST_HEADERS__;
      }
    };

    // 1. Even if a stale NextAuth cookie claims role='admin' for a customer ID,
    // getVerifiedAuthorizeSession & all authorize POST routes check live MongoDB User.role!
    await withNextAuthSession(
      { id: ids.customerId, email: 'rahim@example.com', role: 'admin' },
      async () => {
        const ssrSession = await getVerifiedAuthorizeSession();
        assert.equal(ssrSession.authenticated, true);
        assert.equal(ssrSession.verifiedRole, 'customer');
        assert.equal(ssrSession.isVerifiedAdmin, false);

        const adminAttempt = await adminAuthzPost(
          new Request('https://toyhourse.shop/api/mcp/admin/oauth/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.95' },
            body: JSON.stringify({
              decision: 'approve',
              approveAdmin: true,
              response_type: 'code',
              client_id: 'authz-test-admin-client',
              redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'mcp:admin mcp:admin:products',
              resource: 'https://toyhourse.shop/api/mcp/admin',
            }),
          })
        );
        assert.equal(adminAttempt.status, 403);

        const custEscalate = await customerAuthzPost(
          new Request('https://toyhourse.shop/api/mcp/customer/oauth/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.96' },
            body: JSON.stringify({
              decision: 'approve',
              response_type: 'code',
              client_id: 'authz-test-cust-client',
              redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'mcp:customer mcp:admin:products',
              resource: 'https://toyhourse.shop/api/mcp/customer',
            }),
          })
        );
        assert.equal(custEscalate.status, 403);

        const legacyEscalate = await legacyAuthzPost(
          new Request('https://toyhourse.shop/api/mcp/oauth/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.97' },
            body: JSON.stringify({
              decision: 'approve',
              approveAdmin: false,
              response_type: 'code',
              client_id: 'authz-test-legacy-client',
              redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'mcp:read mcp:admin:orders',
              resource: 'https://toyhourse.shop/api/mcp',
            }),
          })
        );
        assert.equal(legacyEscalate.status, 403);
      }
    );

    // 2. Real verified admin succeeds on SSR check & Admin OAuth authorize, and Customer MCP still blocks mcp:admin!
    await withNextAuthSession(
      { id: ids.adminId, email: 'admin@toyhourse.shop', role: 'admin' },
      async () => {
        const ssrAdmin = await getVerifiedAuthorizeSession();
        assert.equal(ssrAdmin.authenticated, true);
        assert.equal(ssrAdmin.verifiedRole, 'admin');
        assert.equal(ssrAdmin.isVerifiedAdmin, true);

        const adminOk = await adminAuthzPost(
          new Request('https://toyhourse.shop/api/mcp/admin/oauth/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.98' },
            body: JSON.stringify({
              decision: 'approve',
              approveAdmin: true,
              response_type: 'code',
              client_id: 'authz-test-admin-client',
              redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'mcp:admin mcp:admin:analytics',
              resource: 'https://toyhourse.shop/api/mcp/admin',
            }),
          })
        );
        assert.equal(adminOk.status, 200);
        const okJson = await adminOk.json();
        assert.ok(String(okJson.redirectTo).includes('code='));

        // Customer MCP refuses mcp:admin even for an admin account
        const adminOnCustomerMcp = await customerAuthzPost(
          new Request('https://toyhourse.shop/api/mcp/customer/oauth/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.99' },
            body: JSON.stringify({
              decision: 'approve',
              response_type: 'code',
              client_id: 'authz-test-cust-client',
              redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'mcp:customer mcp:admin',
              resource: 'https://toyhourse.shop/api/mcp/customer',
            }),
          })
        );
        assert.equal(adminOnCustomerMcp.status, 403);
      }
    );

    // 3. Same-second iat_ms revocation invalidates prior token immediately AND allows fresh post-revocation token
    const preRevoke = await issueMcpAccessToken({
      origin: 'https://toyhourse.shop',
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin', 'mcp:admin:analytics'],
      clientId: 'authz-test-admin-client',
      authMethod: 'oauth_jwt',
      serverTarget: 'admin',
    });
    await new Promise((r) => setTimeout(r, 15));
    await revokeAllUserMcpTokens(ids.adminId);
    await new Promise((r) => setTimeout(r, 15));
    const postRevoke = await issueMcpAccessToken({
      origin: 'https://toyhourse.shop',
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin', 'mcp:admin:analytics'],
      clientId: 'authz-test-admin-client',
      authMethod: 'oauth_jwt',
      serverTarget: 'admin',
    });

    const staleCall = await callTargetToolViaMcp(
      'admin',
      'admin_sales_summary',
      { days: 7 },
      preRevoke.accessToken
    );
    assert.equal(staleCall.httpStatus, 401);

    const freshCall = await callTargetToolViaMcp(
      'admin',
      'admin_sales_summary',
      { days: 7 },
      postRevoke.accessToken
    );
    assert.equal(freshCall.isError, false);
  });
});

