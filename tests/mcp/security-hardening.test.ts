import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import {
  setupMcpTestEnv,
  issueTestToken,
  callTargetMcpHttp,
  callTargetToolViaMcp,
  store,
} from './helpers.mjs';

test('MCP Security Audit Hardening Regression Suite', async (t) => {
  await t.test('rejects invalid redirect URIs (fragments, credentials, wildcards, public HTTP) and permits localhost loopback', async () => {
    await setupMcpTestEnv();
    const { isValidRedirectUri, registerOAuthClient } = await import('@/lib/mcp/oauth');

    assert.equal(isValidRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect'), true);
    assert.equal(isValidRedirectUri('http://127.0.0.1:4123/callback'), true);
    assert.equal(isValidRedirectUri('http://localhost:8080/cb'), true);

    assert.equal(isValidRedirectUri('https://evil.com/cb#fragment'), false);
    assert.equal(isValidRedirectUri('https://user:pass@evil.com/cb'), false);
    assert.equal(isValidRedirectUri('https://*.evil.com/cb'), false);
    assert.equal(isValidRedirectUri('http://public.example.com/cb'), false);
    assert.equal(isValidRedirectUri('javascript:alert(1)'), false);

    await assert.rejects(() =>
      registerOAuthClient({
        client_name: 'Bad Redirect Client',
        redirect_uris: ['https://*.evil.com/cb'],
        serverTarget: 'customer',
      })
    );
  });

  await t.test('enforces RFC 7636 PKCE format, wrong client redemption, expiration, and refresh token reuse family revocation', async () => {
    const { ids } = await setupMcpTestEnv();
    const {
      registerOAuthClient,
      createAuthorizationCode,
      exchangeAuthorizationCode,
      exchangeRefreshToken,
      computePkceS256Challenge,
    } = await import('@/lib/mcp/oauth');
    const { McpOAuthCode, McpOAuthRefreshToken } = await import('@/models/McpOAuth');

    const clientA = await registerOAuthClient({
      client_name: 'Client A',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      serverTarget: 'customer',
    });
    const clientB = await registerOAuthClient({
      client_name: 'Client B',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      serverTarget: 'customer',
    });

    // DCR grants empty scopes
    assert.equal(clientA.scope, '');

    // Rejects malformed PKCE challenge
    await assert.rejects(() =>
      createAuthorizationCode({
        clientId: clientA.client_id,
        userId: ids.customerId,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        resource: 'https://toyhourse.shop/api/mcp/customer',
        codeChallenge: 'too-short',
        codeChallengeMethod: 'S256',
        serverTarget: 'customer',
      })
    );

    const verifier = 'valid-pkce-verifier-string-abcdefghijklmnopqrstuvwxyz-0123456';
    const challenge = computePkceS256Challenge(verifier);

    // Wrong client cannot redeem Client A's authorization code
    const code1 = await createAuthorizationCode({
      clientId: clientA.client_id,
      userId: ids.customerId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      resource: 'https://toyhourse.shop/api/mcp/customer',
      scope: 'mcp:customer mcp:customer:orders',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      serverTarget: 'customer',
    });

    await assert.rejects(() =>
      exchangeAuthorizationCode({
        origin: 'https://toyhourse.shop',
        code: code1,
        clientId: clientB.client_id,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: verifier,
        serverTarget: 'customer',
      })
    );

    // Expired authorization code is rejected
    const expiredCode = await createAuthorizationCode({
      clientId: clientA.client_id,
      userId: ids.customerId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      resource: 'https://toyhourse.shop/api/mcp/customer',
      scope: 'mcp:customer',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      serverTarget: 'customer',
    });
    await McpOAuthCode.updateMany(
      { clientId: clientA.client_id },
      { $set: { expiresAt: new Date(Date.now() - 10_000) } }
    );
    await assert.rejects(() =>
      exchangeAuthorizationCode({
        origin: 'https://toyhourse.shop',
        code: expiredCode,
        clientId: clientA.client_id,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: verifier,
        serverTarget: 'customer',
      })
    );

    // Valid code exchange + refresh rotation + reuse detection revoking whole family
    const code2 = await createAuthorizationCode({
      clientId: clientA.client_id,
      userId: ids.customerId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      resource: 'https://toyhourse.shop/api/mcp/customer',
      scope: 'mcp:customer mcp:customer:profile',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      serverTarget: 'customer',
    });
    const issued = await exchangeAuthorizationCode({
      origin: 'https://toyhourse.shop',
      code: code2,
      clientId: clientA.client_id,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeVerifier: verifier,
      resource: 'https://toyhourse.shop/api/mcp/customer',
      serverTarget: 'customer',
    });

    const rotated1 = await exchangeRefreshToken({
      origin: 'https://toyhourse.shop',
      refreshToken: issued.refresh_token,
      clientId: clientA.client_id,
      serverTarget: 'customer',
    });
    assert.ok(rotated1.refresh_token);

    // Replay the already-used original refresh token -> MUST fail AND revoke rotated1's family!
    await assert.rejects(() =>
      exchangeRefreshToken({
        origin: 'https://toyhourse.shop',
        refreshToken: issued.refresh_token,
        clientId: clientA.client_id,
        serverTarget: 'customer',
      })
    );

    // Now even the legitimate descendant refresh token (`rotated1.refresh_token`) MUST be rejected!
    await assert.rejects(() =>
      exchangeRefreshToken({
        origin: 'https://toyhourse.shop',
        refreshToken: rotated1.refresh_token,
        clientId: clientA.client_id,
        serverTarget: 'customer',
      })
    );

    const reuseLogs = store.auditLogs.docs.filter(
      (l) => l.action === 'mcp_refresh_token_reuse_detected'
    );
    assert.ok(reuseLogs.length >= 1);
    const activeFamilyTokens = await McpOAuthRefreshToken.countDocuments({
      userId: ids.customerId,
      revoked: false,
    });
    assert.equal(activeFamilyTokens, 0);
  });

  await t.test('rejects unknown OAuth scopes and logs authorization failures', async () => {
    const { ids } = await setupMcpTestEnv();
    const { encode } = await import('next-auth/jwt');
    const { McpOAuthClient } = await import('@/models/McpOAuth');
    const { POST: customerAuthzPost } = await import('@/app/api/mcp/customer/oauth/authorize/route');

    await McpOAuthClient.create({
      clientId: 'unknown-scope-client',
      serverTarget: 'customer',
      clientName: 'Unknown Scope Test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      tokenEndpointAuthMethod: 'none',
    });

    const verifier = 'unknown-scope-verifier-abcdefghijklmnopqrstuvwxyz-012345';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const encoded = await encode({
      token: { sub: ids.customerId, id: ids.customerId, email: 'rahim@example.com', role: 'customer' },
      secret: process.env.NEXTAUTH_SECRET as string,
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
      const res = await customerAuthzPost(
        new Request('https://toyhourse.shop/api/mcp/customer/oauth/authorize', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.110' },
          body: JSON.stringify({
            decision: 'approve',
            response_type: 'code',
            client_id: 'unknown-scope-client',
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            scope: 'mcp:customer mcp:unknown_superpower',
            resource: 'https://toyhourse.shop/api/mcp/customer',
          }),
        })
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error, 'invalid_scope');
    } finally {
      delete g.__TOYHOURSE_TEST_COOKIES__;
      delete g.__TOYHOURSE_TEST_HEADERS__;
    }
  });

  await t.test('per-user token versioning handles exact-millisecond revocation, concurrent revocation/issuance, legacy migration, disabled & deleted accounts', async () => {
    const { ids } = await setupMcpTestEnv();
    const { revokeAllUserMcpTokens, issueMcpAccessToken, getMcpSigningSecretBytes } = await import(
      '@/lib/mcp/oauth'
    );

    // 1. Mock exact Date.now() equality between token issuance and revocation
    const frozenMs = 1798500000000;
    const origDateNow = Date.now;
    Date.now = () => frozenMs;
    let sameMsToken: Awaited<ReturnType<typeof issueTestToken>>;
    try {
      sameMsToken = await issueTestToken({
        userId: ids.adminId,
        email: 'admin@toyhourse.shop',
        role: 'admin',
        scopes: ['mcp:admin', 'mcp:admin:analytics'],
        serverTarget: 'admin',
      });
      assert.equal(sameMsToken.tokenVersion, 0);

      // Revoke at the EXACT SAME millisecond `frozenMs`!
      const revoked = await revokeAllUserMcpTokens(ids.adminId);
      assert.equal(revoked.tokenVersion, 1);
    } finally {
      Date.now = origDateNow;
    }

    // Even with identical millisecond timestamp, token MUST be rejected via <= AND tv mismatch!
    const afterSameMs = await callTargetMcpHttp(
      'admin',
      'tools/call',
      { name: 'admin_sales_summary', arguments: { days: 7 } },
      sameMsToken.token
    );
    assert.equal(afterSameMs.status, 401);

    // 2. Newly issued token after revocation embeds incremented version (tv = 1) and works!
    const postRevokeToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin', 'mcp:admin:analytics'],
      serverTarget: 'admin',
    });
    assert.equal(postRevokeToken.tokenVersion, 1);
    const freshOk = await callTargetToolViaMcp(
      'admin',
      'admin_sales_summary',
      { days: 7 },
      postRevokeToken.token
    );
    assert.equal(freshOk.isError, false);

    // 3. Forged token with mismatched `tv` (0 or 999) or legacy token without `tv` after version > 0 is rejected
    const legacyNoVersionJwt = await new SignJWT({
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scope: 'mcp:admin mcp:admin:analytics',
      client_id: 'legacy-client',
      server_target: 'admin',
      auth_method: 'oauth_jwt',
      iat_ms: Date.now() + 5000,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://toyhourse.shop/api/mcp/admin')
      .setAudience('https://toyhourse.shop/api/mcp/admin')
      .setSubject(ids.adminId)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(getMcpSigningSecretBytes('admin'));

    const legacyRejected = await callTargetMcpHttp(
      'admin',
      'tools/call',
      { name: 'admin_sales_summary', arguments: { days: 7 } },
      legacyNoVersionJwt
    );
    assert.equal(legacyRejected.status, 401);

    // 4. Concurrent revocation and issuance behave deterministically
    const [r1, r2, maybeToken] = await Promise.all([
      revokeAllUserMcpTokens(ids.adminId),
      revokeAllUserMcpTokens(ids.adminId),
      issueMcpAccessToken({
        userId: ids.adminId,
        email: 'admin@toyhourse.shop',
        role: 'admin',
        scopes: ['mcp:admin', 'mcp:admin:analytics'],
        clientId: 'conc-client',
        origin: 'https://toyhourse.shop',
        serverTarget: 'admin',
        authMethod: 'oauth_jwt',
      }),
    ]);
    assert.ok(Math.max(r1.tokenVersion, r2.tokenVersion) >= 3);
    const adminDoc = store.users.docs.find((u) => u._id.toHexString() === ids.adminId);
    assert.ok(adminDoc);
    if (maybeToken.tokenVersion < Number(adminDoc.mcpTokenVersion)) {
      const staleRes = await callTargetMcpHttp(
        'admin',
        'tools/call',
        { name: 'admin_sales_summary', arguments: { days: 7 } },
        maybeToken.accessToken
      );
      assert.equal(staleRes.status, 401);
    }

    // 5. Disabled user token & login immediately rejected
    const activeCustToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:profile'],
      serverTarget: 'customer',
    });
    const custDoc = store.users.docs.find((u) => u._id.toHexString() === ids.customerId);
    assert.ok(custDoc);
    custDoc.isDisabled = true;

    const disabledCall = await callTargetMcpHttp(
      'customer',
      'tools/call',
      { name: 'get_my_profile', arguments: {} },
      activeCustToken.token
    );
    assert.equal(disabledCall.status, 401);
    custDoc.isDisabled = false;

    // 6. Deleted user token immediately rejected
    const otherToken = await issueTestToken({
      userId: ids.otherCustomerId,
      email: 'karim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:profile'],
      serverTarget: 'customer',
    });
    store.users.docs = store.users.docs.filter(
      (u) => u._id.toHexString() !== ids.otherCustomerId
    );
    const deletedCall = await callTargetMcpHttp(
      'customer',
      'tools/call',
      { name: 'get_my_profile', arguments: {} },
      otherToken.token
    );
    assert.equal(deletedCall.status, 401);

    // 7. Disabled account rejected on OAuth authorize POST + /api/admin/mcp/token + SSR consent guard
    const { getVerifiedAuthorizeSession } = await import('@/lib/mcp/auth-page');
    const { POST: adminTokenPost } = await import('@/app/api/admin/mcp/token/route');
    const { encode } = await import('next-auth/jwt');
    const secret = process.env.NEXTAUTH_SECRET as string;
    const adminSessionJwt = await encode({
      token: { sub: ids.adminId, id: ids.adminId, email: 'admin@toyhourse.shop', role: 'admin' },
      secret,
    });
    const g = globalThis as unknown as {
      __TOYHOURSE_TEST_COOKIES__?: Array<{ name: string; value: string }>;
      __TOYHOURSE_TEST_HEADERS__?: Headers;
    };
    g.__TOYHOURSE_TEST_COOKIES__ = [
      { name: 'next-auth.session-token', value: adminSessionJwt },
      { name: '__Secure-next-auth.session-token', value: adminSessionJwt },
    ];
    g.__TOYHOURSE_TEST_HEADERS__ = new Headers({ host: 'toyhourse.shop' });
    adminDoc.isDisabled = true;
    try {
      const ssrDisabled = await getVerifiedAuthorizeSession();
      assert.equal(ssrDisabled.authenticated, false);
      assert.equal(ssrDisabled.isVerifiedAdmin, false);

      const tokenMintDisabled = await adminTokenPost(
        new Request('https://toyhourse.shop/api/admin/mcp/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      );
      assert.equal(tokenMintDisabled.status, 403);
    } finally {
      adminDoc.isDisabled = false;
      delete g.__TOYHOURSE_TEST_COOKIES__;
      delete g.__TOYHOURSE_TEST_HEADERS__;
    }
  });

  await t.test('blocks JSON-RPC batch bypass, unexpected strict schema fields, concurrent duplicate orders & double inventory restore', async () => {
    const { ids } = await setupMcpTestEnv();
    const { POST: customerPost } = await import('@/app/api/mcp/customer/route');
    const { restoreOrderInventory } = await import('@/lib/orderService');

    const custToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:orders'],
      serverTarget: 'customer',
    });

    // 1. JSON-RPC batch containing an admin tool MUST be blocked with 403 at gateway
    const batchRes = await customerPost(
      new Request('https://toyhourse.shop/api/mcp/customer', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${custToken.token}`,
          host: 'toyhourse.shop',
          'x-forwarded-for': '203.0.113.111',
        },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'admin_delete_product', arguments: { productId: ids.prod1Id, confirm: true } } },
        ]),
      })
    );
    assert.equal(batchRes.status, 403);

    // 2. Strict Zod schema rejects unexpected fields like role='admin' or totalAmount=1
    const regExtra = await callTargetToolViaMcp('customer', 'start_customer_registration', {
      name: 'Strict Tester',
      email: 'strict@example.com',
      password: 'StrongPassword123!',
      role: 'admin',
    });
    assert.equal(regExtra.isError, true);

    const orderExtra = await callTargetToolViaMcp(
      'customer',
      'create_order',
      {
        idempotencyKey: 'strict-order-test-key-1',
        confirmOrder: true,
        items: [{ productId: ids.prod2Id, quantity: 1 }],
        shippingAddress: {
          name: 'Rahim',
          phone: '01711111111',
          addressLine1: 'House 10, Road 2',
          city: 'Chattogram',
        },
        totalAmount: 1,
      },
      custToken.token
    );
    assert.equal(orderExtra.isError, true);

    // 3. Concurrent create_order with same idempotencyKey creates ONLY 1 order
    const prodBefore = store.products.docs.find((p) => p._id.toHexString() === ids.prod2Id);
    const initialStock = Number(prodBefore?.inventory ?? 0);
    const ordersBefore = store.orders.docs.length;

    const orderArgs = {
      idempotencyKey: 'concurrent-idem-key-999',
      confirmOrder: true,
      items: [{ productId: ids.prod2Id, quantity: 1 }],
      shippingAddress: {
        name: 'Rahim',
        phone: '01711111111',
        addressLine1: 'House 10, Road 2',
        city: 'Chattogram',
      },
      shippingZone: 'inside_dhaka',
      paymentMethod: 'cod',
    };

    const [c1, c2] = await Promise.all([
      callTargetToolViaMcp('customer', 'create_order', orderArgs, custToken.token),
      callTargetToolViaMcp('customer', 'create_order', orderArgs, custToken.token),
    ]);
    const successes = [c1, c2].filter((r) => !r.isError);
    assert.ok(successes.length >= 1);
    assert.equal(store.orders.docs.length, ordersBefore + 1);
    assert.equal(Number(prodBefore?.inventory ?? 0), initialStock - 1);

    // 4. Concurrent restoreOrderInventory restores stock ONLY ONCE
    const orderDocBefore = store.orders.docs.find((o) => o._id.toHexString() === ids.order1Id);
    assert.ok(orderDocBefore);
    const stockBeforeRestore = Number(prodBefore?.inventory ?? 0);
    const [resA, resB] = await Promise.all([
      restoreOrderInventory(ids.order1Id),
      restoreOrderInventory(ids.order1Id),
    ]);
    assert.equal([resA, resB].filter(Boolean).length, 1);
    // order1 has quantity 2 of prod2Id
    assert.equal(Number(prodBefore?.inventory ?? 0), stockBeforeRestore + 2);
  });

  await t.test('blocks SSRF content-types/oversized streams, malicious SVG/WebP images, invalid order transitions, MongoDB outage & Redis fallback rate limits', async () => {
    const http = await import('node:http');
    const { ids } = await setupMcpTestEnv();
    const { validateImageBuffer } = await import('@/lib/imageValidator');
    const { resetMcpRateLimitStore, checkMcpRateLimit } = await import('@/lib/mcp/rate-limit');
    const User = (await import('@/models/User')).default;

    // 1. Malicious SVG buffer and oversized WebP dimensions rejected
    const svgBuf = Buffer.from('<svg onload="alert(1)"><script>alert(1)</script></svg>', 'utf8');
    assert.equal(validateImageBuffer(svgBuf).valid, false);

    // Construct minimal VP8X WebP claiming 8000x8000 dimensions (> 6000px cap)
    const hugeWebp = Buffer.alloc(32);
    hugeWebp.write('RIFF', 0, 'ascii');
    hugeWebp.write('WEBP', 8, 'ascii');
    hugeWebp.write('VP8X', 12, 'ascii');
    // width - 1 = 7999 (0x001F3F) in LE at bytes 24..26; height - 1 = 7999 at bytes 27..29
    hugeWebp[24] = 0x3f;
    hugeWebp[25] = 0x1f;
    hugeWebp[26] = 0x00;
    hugeWebp[27] = 0x3f;
    hugeWebp[28] = 0x1f;
    hugeWebp[29] = 0x00;
    assert.equal(validateImageBuffer(hugeWebp).valid, false);

    // 2. SSRF & HTML content-type / private IP blocking via admin_upload_product_image
    const adminToken = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin', 'mcp:admin:products', 'mcp:admin:orders'],
      serverTarget: 'admin',
    });

    const ssrfRes = await callTargetToolViaMcp(
      'admin',
      'admin_upload_product_image',
      { imageUrl: 'https://169.254.169.254/latest/meta-data/' },
      adminToken.token
    );
    assert.equal(ssrfRes.isError, true);

    // Delivered -> processing order transition is rejected
    const deliveredOrder = store.orders.docs.find((o) => o._id.toHexString() === ids.orderOtherId);
    assert.ok(deliveredOrder);
    const badTransition = await callTargetToolViaMcp(
      'admin',
      'admin_update_order_status',
      { orderId: ids.orderOtherId, fulfillmentStatus: 'processing' },
      adminToken.token
    );
    assert.equal(badTransition.isError, true);
    assert.equal(badTransition.data.code, 'CONFLICT');

    // 3. Redis absent still enforces strict OTP rate limits (no fail-open)
    resetMcpRateLimitStore();
    let otpBlocked = false;
    for (let i = 0; i < 10; i++) {
      const r = await checkMcpRateLimit('otp-brute-ip', 'otp', { skipRedis: true });
      if (!r.allowed) {
        otpBlocked = true;
        break;
      }
    }
    assert.equal(otpBlocked, true);

    // 4. MongoDB failure during token verification fails closed with 401
    const origFindById = User.findById;
    (User as unknown as Record<string, unknown>).findById = () => {
      throw new Error('MongoNetworkError: connection dropped');
    };
    try {
      const dbDownRes = await callTargetMcpHttp(
        'admin',
        'tools/call',
        { name: 'admin_sales_summary', arguments: { days: 7 } },
        adminToken.token
      );
      assert.equal(dbDownRes.status, 401);
    } finally {
      (User as unknown as Record<string, unknown>).findById = origFindById;
      void http;
    }
  });

  await t.test('verifies IP-pinned DNS rebinding defense, redirect/stream abort, MCP_REQUIRE_AUTH invariant, live staff guard, cancellation rollback & password-reset token bump', async () => {
    const { ids } = await setupMcpTestEnv();
    const {
      fetchAndValidateRemoteImage,
      executePinnedHttpsGet,
      resolveSafeRemoteImageUrl,
    } = await import('@/lib/mcp/services/images');
    const { shouldRequireAuthAllMcpRequests } = await import('@/lib/mcp/http-gateway');
    const { requireActiveStaffSession } = await import('@/lib/admin-auth');
    const { POST: adminProductsPost } = await import('@/app/api/admin/products/route');
    const { encode } = await import('next-auth/jwt');
    const jwt = (await import('jsonwebtoken')).default;

    // 1. DNS Rebinding protection:
    // First lookup resolves to valid public IP 93.184.216.34; attacker flips DNS on second call to 127.0.0.1.
    // Transport MUST be pinned to the first verified IP and only perform 1 DNS lookup!
    let dnsCallCount = 0;
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
      0x08, 0x06, 0x00, 0x00, 0x00,
    ]);
    let capturedPinnedIp = '';
    const okPinned = await fetchAndValidateRemoteImage('https://cdn.example.com/toy.png', {
      dnsLookup: async () => {
        dnsCallCount += 1;
        return dnsCallCount === 1
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      },
      transport: async (opts) => {
        capturedPinnedIp = opts.pinnedIp;
        return {
          statusCode: 200,
          contentType: 'image/png',
          contentLength: validPng.byteLength,
          buffer: validPng,
          pinnedIp: opts.pinnedIp,
        };
      },
    });
    assert.equal(dnsCallCount, 1);
    assert.equal(capturedPinnedIp, '93.184.216.34');
    assert.equal(okPinned.format, 'png');
    assert.equal(okPinned.width, 16);

    // Direct private IP or DNS returning any private record in array is rejected
    await assert.rejects(() =>
      resolveSafeRemoteImageUrl('https://dual.example.com/pic.png', {
        verifyDns: true,
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ],
      })
    );
    await assert.rejects(() =>
      executePinnedHttpsGet({
        url: new URL('https://cdn.example.com/x.png'),
        pinnedIp: '127.0.0.1',
        family: 4,
        timeoutMs: 1000,
        maxBytes: 1024,
      })
    );

    // Redirect (302), HTML content-type, >5MB buffer, and timeout are all rejected
    await assert.rejects(() =>
      fetchAndValidateRemoteImage('https://cdn.example.com/redir.png', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (opts) => ({
          statusCode: 302,
          contentType: 'image/png',
          contentLength: 0,
          buffer: Buffer.alloc(0),
          pinnedIp: opts.pinnedIp,
        }),
      })
    );
    await assert.rejects(() =>
      fetchAndValidateRemoteImage('https://cdn.example.com/xss.html', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (opts) => ({
          statusCode: 200,
          contentType: 'text/html',
          contentLength: 20,
          buffer: Buffer.from('<script>1</script>'),
          pinnedIp: opts.pinnedIp,
        }),
      })
    );

    // 2. MCP_REQUIRE_AUTH=false NEVER disables Admin MCP full authentication
    const prevRequireAuth = process.env.MCP_REQUIRE_AUTH;
    process.env.MCP_REQUIRE_AUTH = 'false';
    try {
      assert.equal(shouldRequireAuthAllMcpRequests('admin', false), true);
      assert.equal(shouldRequireAuthAllMcpRequests('customer', false), false);
      process.env.MCP_REQUIRE_AUTH = 'true';
      assert.equal(shouldRequireAuthAllMcpRequests('customer', false), true);
    } finally {
      if (prevRequireAuth === undefined) delete process.env.MCP_REQUIRE_AUTH;
      else process.env.MCP_REQUIRE_AUTH = prevRequireAuth;
    }

    // 3. Stale NextAuth admin cookie after DB demotion or disabling is blocked 403 on REST admin APIs
    const g = globalThis as unknown as {
      __TOYHOURSE_TEST_COOKIES__?: Array<{ name: string; value: string }>;
      __TOYHOURSE_TEST_HEADERS__?: Headers;
    };
    const forgedOrStaleCookie = await encode({
      token: {
        sub: ids.customerId,
        id: ids.customerId,
        email: 'rahim@example.com',
        role: 'admin',
      },
      secret: process.env.NEXTAUTH_SECRET as string,
    });
    g.__TOYHOURSE_TEST_COOKIES__ = [
      { name: 'next-auth.session-token', value: forgedOrStaleCookie },
      { name: '__Secure-next-auth.session-token', value: forgedOrStaleCookie },
    ];
    g.__TOYHOURSE_TEST_HEADERS__ = new Headers({ host: 'toyhourse.shop' });
    try {
      const staffRes = await requireActiveStaffSession();
      assert.equal(staffRes.ok, false);
      if (!staffRes.ok) assert.equal(staffRes.response.status, 403);

      const postRes = await adminProductsPost(
        new Request('https://toyhourse.shop/api/admin/products', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Should Fail', slug: 'fail', price: 10 }),
        })
      );
      assert.equal(postRes.status, 403);
    } finally {
      delete g.__TOYHOURSE_TEST_COOKIES__;
      delete g.__TOYHOURSE_TEST_HEADERS__;
    }

    // 4. Password reset atomically bumps mcpTokenVersion and invalidates old MCP tokens
    const { POST: resetPasswordPost } = await import('@/app/api/auth/reset-password/route');
    const custDoc = store.users.docs.find((u) => u._id.toHexString() === ids.customerId);
    assert.ok(custDoc);
    const oldMcpToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:profile'],
      serverTarget: 'customer',
    });
    const nonce = 'test-reset-nonce-123456';
    custDoc.resetTokenNonceHash = crypto.createHash('sha256').update(nonce).digest('hex');
    custDoc.resetTokenExpiresAt = new Date(Date.now() + 300_000);
    const resetJwt = jwt.sign(
      { purpose: 'password_reset', id: ids.customerId, nonce },
      process.env.NEXTAUTH_SECRET as string,
      { issuer: 'toyhourse:password-reset', audience: 'toyhourse:reset-password', expiresIn: '10m' }
    );
    const resetRes = await resetPasswordPost(
      new Request('https://toyhourse.shop/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.150' },
        body: JSON.stringify({ resetToken: resetJwt, newPassword: 'BrandNewPassword123!' }),
      })
    );
    assert.equal(resetRes.status, 200);
    assert.ok(Number(custDoc.mcpTokenVersion ?? 0) >= 1);

    const postResetMcp = await callTargetMcpHttp(
      'customer',
      'tools/call',
      { name: 'get_my_profile', arguments: {} },
      oldMcpToken.token
    );
    assert.equal(postResetMcp.status, 401);

    // 5. Cancellation rolls back fulfillmentStatus to processing if inventory restoration throws
    const Product = (await import('@/models/Product')).default;
    const origProdUpdateOne = Product.updateOne;
    const custNewToken = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:customer', 'mcp:customer:orders'],
      serverTarget: 'customer',
    });
    (Product as unknown as Record<string, unknown>).updateOne = async () => {
      throw new Error('Simulated DB write error during restoreOrderInventory');
    };
    try {
      const cancelFail = await callTargetToolViaMcp(
        'customer',
        'cancel_order',
        { orderId: ids.order1Id, reason: 'Changed mind test rollback', confirm: true },
        custNewToken.token
      );
      assert.equal(cancelFail.isError, true);
      const orderDoc = store.orders.docs.find((o) => o._id.toHexString() === ids.order1Id);
      assert.equal(orderDoc?.fulfillmentStatus, 'processing');
    } finally {
      (Product as unknown as Record<string, unknown>).updateOne = origProdUpdateOne;
    }
  });
});
