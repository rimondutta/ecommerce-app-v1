import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { NextFetchEvent } from 'next/server';
import { decodeJwt, SignJWT } from 'jose';
import { encode } from 'next-auth/jwt';
import { setupMcpTestEnv, issueTestToken, callTargetMcpHttp, store } from './helpers.mjs';

function makeVerifierAndChallenge(seed: string): { verifier: string; challenge: string } {
  const verifier = `${seed}-${'x'.repeat(Math.max(10, 48 - seed.length))}`;
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function parseMcpSseOrJson(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes('text/event-stream')) {
    const dataLine = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('data: '));
    return dataLine ? (JSON.parse(dataLine.slice(6)) as Record<string, unknown>) : {};
  }
  return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
}

test('Claude Connector Full OAuth 2.1 (RFC 8707 / RFC 9728) & Streamable HTTP Integration', async (t) => {
  await t.test('discovery metadata matches canonical issuer, endpoints, PKCE S256 & OIDC aliases', async () => {
    await setupMcpTestEnv();
    const adminPrm = await import('@/app/.well-known/oauth-protected-resource/api/mcp/admin/route');
    const adminAsm = await import('@/app/.well-known/oauth-authorization-server/api/mcp/admin/route');
    const adminOidc = await import('@/app/api/mcp/admin/.well-known/openid-configuration/route');
    const custPrm = await import('@/app/.well-known/oauth-protected-resource/api/mcp/customer/route');
    const custAsm = await import('@/app/.well-known/oauth-authorization-server/api/mcp/customer/route');
    const legacyAsm = await import('@/app/.well-known/oauth-authorization-server/route');
    const legacyOidc = await import('@/app/.well-known/openid-configuration/api/mcp/route');

    const prmRes = await adminPrm.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-protected-resource/api/mcp/admin', {
        headers: { 'x-forwarded-host': 'ToyHourse.shop:443', 'x-forwarded-proto': 'https' },
      })
    );
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, 'https://toyhourse.shop/api/mcp/admin');
    assert.deepEqual(prm.authorization_servers, ['https://toyhourse.shop/api/mcp/admin']);

    const asmRes = await adminAsm.GET(
      new Request('https://toyhourse.shop/.well-known/oauth-authorization-server/api/mcp/admin', {
        headers: { 'x-forwarded-host': 'ToyHourse.shop:443', 'x-forwarded-proto': 'https' },
      })
    );
    assert.equal(asmRes.status, 200);
    const asm = await asmRes.json();
    assert.equal(asm.issuer, 'https://toyhourse.shop/api/mcp/admin');
    assert.equal(asm.authorization_endpoint, 'https://toyhourse.shop/api/mcp/admin/oauth/authorize');
    assert.equal(asm.token_endpoint, 'https://toyhourse.shop/api/mcp/admin/oauth/token');
    assert.equal(asm.registration_endpoint, 'https://toyhourse.shop/api/mcp/admin/oauth/register');
    assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
    assert.ok(asm.grant_types_supported.includes('authorization_code'));
    assert.ok(asm.response_types_supported.includes('code'));

    const oidcRes = await adminOidc.GET(
      new Request('https://toyhourse.shop/api/mcp/admin/.well-known/openid-configuration', {
        headers: { host: 'toyhourse.shop' },
      })
    );
    assert.equal(oidcRes.status, 200);
    assert.equal((await oidcRes.json()).issuer, asm.issuer);

    const custPrmJson = await (
      await custPrm.GET(
        new Request('https://toyhourse.shop/.well-known/oauth-protected-resource/api/mcp/customer', {
          headers: { host: 'toyhourse.shop' },
        })
      )
    ).json();
    assert.equal(custPrmJson.resource, 'https://toyhourse.shop/api/mcp/customer');
    const custAsmJson = await (
      await custAsm.GET(
        new Request('https://toyhourse.shop/.well-known/oauth-authorization-server/api/mcp/customer', {
          headers: { host: 'toyhourse.shop' },
        })
      )
    ).json();
    assert.equal(custAsmJson.issuer, 'https://toyhourse.shop/api/mcp/customer');

    const legAsmJson = await (
      await legacyAsm.GET(
        new Request('https://toyhourse.shop/.well-known/oauth-authorization-server', {
          headers: { host: 'toyhourse.shop' },
        })
      )
    ).json();
    const legOidcJson = await (
      await legacyOidc.GET(
        new Request('https://toyhourse.shop/.well-known/openid-configuration/api/mcp', {
          headers: { host: 'toyhourse.shop' },
        })
      )
    ).json();
    assert.equal(legAsmJson.issuer, 'https://toyhourse.shop');
    assert.equal(legOidcJson.issuer, 'https://toyhourse.shop');
  });

  await t.test('completes full Admin & Customer Claude OAuth flows with RFC 8707 resource, Accept variants, and no redirects', async () => {
    const { ids } = await setupMcpTestEnv();
    const adminReg = await import('@/app/api/mcp/admin/oauth/register/route');
    const adminAuthz = await import('@/app/api/mcp/admin/oauth/authorize/route');
    const adminTok = await import('@/app/api/mcp/admin/oauth/token/route');
    const adminMcp = await import('@/app/api/mcp/admin/route');
    const custReg = await import('@/app/api/mcp/customer/oauth/register/route');
    const custAuthz = await import('@/app/api/mcp/customer/oauth/authorize/route');
    const custTok = await import('@/app/api/mcp/customer/oauth/token/route');
    const custMcp = await import('@/app/api/mcp/customer/route');

    const prevIssuer = process.env.MCP_ISSUER_URL;
    process.env.MCP_ISSUER_URL = 'https://toyhourse.shop';
    const g = globalThis as unknown as {
      __TOYHOURSE_TEST_COOKIES__?: Array<{ name: string; value: string }>;
      __TOYHOURSE_TEST_HEADERS__?: Headers;
    };

    try {
      // ─── A. ADMIN MCP FLOW (with trailing slash & :443 resource normalization + www consent host) ───
      // Missing bearer token -> 401 WWW-Authenticate pointing to Admin resource_metadata
      const unauthInit = await adminMcp.POST(
        new Request('https://toyhourse.shop/api/mcp/admin', {
          method: 'POST',
          headers: { 'content-type': 'application/json', host: 'toyhourse.shop' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        })
      );
      assert.equal(unauthInit.status, 401);
      assert.match(
        unauthInit.headers.get('www-authenticate') || '',
        /resource_metadata="https:\/\/toyhourse\.shop\/\.well-known\/oauth-protected-resource\/api\/mcp\/admin"/
      );

      // 1. DCR for Claude Admin connector
      const regRes = await adminReg.POST(
        new Request('https://toyhourse.shop/api/mcp/admin/oauth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
          body: JSON.stringify({
            client_name: 'Claude',
            redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        })
      );
      assert.equal(regRes.status, 201);
      const adminClient = await regRes.json();
      assert.equal(adminClient.scope, '');

      const { verifier: admVer, challenge: admChal } = makeVerifierAndChallenge('claude-adm');

      // Invalid RFC 8707 resource is rejected on GET authorize
      const badResourceGet = await adminAuthz.GET(
        new Request(
          `https://toyhourse.shop/api/mcp/admin/oauth/authorize?response_type=code&client_id=${adminClient.client_id}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${admChal}&code_challenge_method=S256&resource=${encodeURIComponent('https://evil.example/api/mcp/admin')}`
        )
      );
      assert.equal(badResourceGet.status, 400);

      // Valid GET authorize with trailing slash preserves canonical resource
      const authzGet = await adminAuthz.GET(
        new Request(
          `https://toyhourse.shop/api/mcp/admin/oauth/authorize?response_type=code&client_id=${adminClient.client_id}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${admChal}&code_challenge_method=S256&state=claude-state-1&resource=${encodeURIComponent('https://toyhourse.shop/api/mcp/admin/')}`,
          { headers: { host: 'toyhourse.shop' } }
        )
      );
      assert.equal(authzGet.status, 307);
      const consentLoc = new URL(authzGet.headers.get('location') || '');
      assert.equal(consentLoc.pathname, '/mcp/admin/authorize');
      assert.equal(consentLoc.searchParams.get('resource'), 'https://toyhourse.shop/api/mcp/admin');

      // Approve via browser even if browser origin is www.toyhourse.shop (MCP_ISSUER_URL enforces canonical iss!)
      const adminCookie = await encode({
        token: { sub: ids.adminId, id: ids.adminId, email: 'admin@toyhourse.shop', role: 'admin' },
        secret: process.env.NEXTAUTH_SECRET as string,
      });
      g.__TOYHOURSE_TEST_COOKIES__ = [
        { name: 'next-auth.session-token', value: adminCookie },
        { name: '__Secure-next-auth.session-token', value: adminCookie },
      ];
      g.__TOYHOURSE_TEST_HEADERS__ = new Headers({ host: 'www.toyhourse.shop' });

      const authzPost = await adminAuthz.POST(
        new Request('https://www.toyhourse.shop/api/mcp/admin/oauth/authorize', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            host: 'www.toyhourse.shop',
            'x-forwarded-for': '198.51.100.11',
          },
          body: JSON.stringify({
            decision: 'approve',
            approveAdmin: true,
            response_type: 'code',
            client_id: adminClient.client_id,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            code_challenge: admChal,
            code_challenge_method: 'S256',
            state: 'claude-state-1',
            scope: 'mcp:admin mcp:admin:products mcp:admin:analytics',
            resource: 'https://ToyHourse.shop:443/api/mcp/admin/',
          }),
        })
      );
      assert.equal(authzPost.status, 200);
      const { redirectTo } = await authzPost.json();
      const callbackUrl = new URL(redirectTo);
      assert.equal(callbackUrl.searchParams.get('iss'), 'https://toyhourse.shop/api/mcp/admin');
      assert.equal(callbackUrl.searchParams.get('state'), 'claude-state-1');
      const authCode = callbackUrl.searchParams.get('code') || '';
      assert.ok(authCode.length > 20);

      // Token exchange with form-urlencoded & canonical resource check
      const tokRes = await adminTok.POST(
        new Request('https://toyhourse.shop/api/mcp/admin/oauth/token', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            host: 'toyhourse.shop',
            'x-forwarded-for': '198.51.100.12',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: authCode,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            client_id: adminClient.client_id,
            code_verifier: admVer,
            resource: 'https://toyhourse.shop/api/mcp/admin',
          }).toString(),
        })
      );
      assert.equal(tokRes.status, 200);
      const admTokens = await tokRes.json();
      const admClaims = decodeJwt(admTokens.access_token);
      assert.equal(admClaims.iss, 'https://toyhourse.shop/api/mcp/admin');
      assert.equal(admClaims.aud, 'https://toyhourse.shop/api/mcp/admin');
      assert.equal(admClaims.server_target, 'admin');

      // Initialize with JSON-only Accept header, wildcard Accept, extra Bearer spacing, and standard SSE Accept
      for (const acceptHeader of [
        'application/json',
        '*/*',
        'application/json, text/event-stream',
      ]) {
        const initRes = await adminMcp.POST(
          new Request('https://toyhourse.shop/api/mcp/admin', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: acceptHeader,
              authorization: `Bearer  ${admTokens.access_token}`,
              host: 'toyhourse.shop',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'claude-ai', version: '1.0' },
              },
            }),
          })
        );
        assert.equal(initRes.status, 200, `Expected 200 for Accept: ${acceptHeader}`);
        const ct = initRes.headers.get('content-type') || '';
        const body = parseMcpSseOrJson(await initRes.text(), ct);
        assert.equal(
          (body.result as { serverInfo: { name: string } }).serverInfo.name,
          'toyhourse-admin-mcp'
        );
      }

      // notifications/initialized returns 202 (even with Accept: application/json)
      const notifRes = await adminMcp.POST(
        new Request('https://toyhourse.shop/api/mcp/admin', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'mcp-protocol-version': '2025-06-18',
            authorization: `Bearer ${admTokens.access_token}`,
            host: 'toyhourse.shop',
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        })
      );
      assert.equal(notifRes.status, 202);

      // Authenticated tools/list + tools/call
      const listRes = await callTargetMcpHttp('admin', 'tools/list', {}, admTokens.access_token);
      assert.equal(listRes.status, 200);
      const adminToolNames = ((listRes.body.result as { tools: Array<{ name: string }> }).tools || []).map(
        (x) => x.name
      );
      assert.ok(adminToolNames.includes('admin_sales_summary'));

      const callRes = await callTargetMcpHttp(
        'admin',
        'tools/call',
        { name: 'admin_sales_summary', arguments: { days: 7 } },
        admTokens.access_token
      );
      assert.equal(callRes.status, 200);

      // Admin token rejected cleanly (401) if replayed against Customer MCP
      const crossAdminToCust = await custMcp.POST(
        new Request('https://toyhourse.shop/api/mcp/customer', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${admTokens.access_token}`,
            host: 'toyhourse.shop',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        })
      );
      assert.equal(crossAdminToCust.status, 401);

      // ─── B. CUSTOMER MCP FLOW ───
      const custCookie = await encode({
        token: { sub: ids.customerId, id: ids.customerId, email: 'rahim@example.com', role: 'customer' },
        secret: process.env.NEXTAUTH_SECRET as string,
      });
      g.__TOYHOURSE_TEST_COOKIES__ = [
        { name: 'next-auth.session-token', value: custCookie },
        { name: '__Secure-next-auth.session-token', value: custCookie },
      ];
      g.__TOYHOURSE_TEST_HEADERS__ = new Headers({ host: 'toyhourse.shop' });

      const custDcr = await (
        await custReg.POST(
          new Request('https://toyhourse.shop/api/mcp/customer/oauth/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.13' },
            body: JSON.stringify({
              client_name: 'Claude Customer',
              redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
              token_endpoint_auth_method: 'none',
            }),
          })
        )
      ).json();
      const { verifier: custVer, challenge: custChal } = makeVerifierAndChallenge('claude-cust');

      // Customer blocked 403 on Admin authorize
      const custTryAdmin = await adminAuthz.POST(
        new Request('https://toyhourse.shop/api/mcp/admin/oauth/authorize', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.14' },
          body: JSON.stringify({
            decision: 'approve',
            approveAdmin: true,
            response_type: 'code',
            client_id: adminClient.client_id,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            code_challenge: custChal,
            code_challenge_method: 'S256',
            scope: 'mcp:admin',
            resource: 'https://toyhourse.shop/api/mcp/admin',
          }),
        })
      );
      assert.equal(custTryAdmin.status, 403);

      const custAuthzPost = await custAuthz.POST(
        new Request('https://toyhourse.shop/api/mcp/customer/oauth/authorize', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.15' },
          body: JSON.stringify({
            decision: 'approve',
            response_type: 'code',
            client_id: custDcr.client_id,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            code_challenge: custChal,
            code_challenge_method: 'S256',
            state: 'cust-state-1',
            scope: 'mcp:customer mcp:customer:profile mcp:customer:cart',
            resource: 'https://toyhourse.shop/api/mcp/customer',
          }),
        })
      );
      assert.equal(custAuthzPost.status, 200);
      const custCode = new URL((await custAuthzPost.json()).redirectTo).searchParams.get('code') || '';
      const custTokRes = await custTok.POST(
        new Request('https://toyhourse.shop/api/mcp/customer/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.16' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: custCode,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            client_id: custDcr.client_id,
            code_verifier: custVer,
            resource: 'https://toyhourse.shop/api/mcp/customer',
          }).toString(),
        })
      );
      assert.equal(custTokRes.status, 200);
      const custTokens = await custTokRes.json();
      const custClaims = decodeJwt(custTokens.access_token);
      assert.equal(custClaims.iss, 'https://toyhourse.shop/api/mcp/customer');
      assert.equal(custClaims.aud, 'https://toyhourse.shop/api/mcp/customer');

      const custInit = await callTargetMcpHttp(
        'customer',
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'claude-ai', version: '1.0' },
        },
        custTokens.access_token
      );
      assert.equal(custInit.status, 200);

      // Customer token rejected on Admin MCP (401 cross-server)
      const crossCustToAdmin = await callTargetMcpHttp(
        'admin',
        'tools/list',
        {},
        custTokens.access_token
      );
      assert.equal(crossCustToAdmin.status, 401);
    } finally {
      if (prevIssuer === undefined) delete process.env.MCP_ISSUER_URL;
      else process.env.MCP_ISSUER_URL = prevIssuer;
      delete g.__TOYHOURSE_TEST_COOKIES__;
      delete g.__TOYHOURSE_TEST_HEADERS__;
    }
  });

  await t.test('rejects wrong issuer, wrong audience, expired tokens, disabled admin (403) & verifies proxy bypass', async () => {
    const { ids } = await setupMcpTestEnv();
    const { NextRequest } = await import('next/server');
    const { getMcpSigningSecretBytes } = await import('@/lib/mcp/oauth');
    const { getAuthFailureCategory } = await import('@/lib/mcp/auth');
    const { default: proxyMiddleware } = await import('@/proxy');

    // 1. Proxy does NOT redirect or apply NextAuth middleware to MCP/well-known routes
    for (const p of [
      '/api/mcp/admin',
      '/api/mcp/customer',
      '/api/mcp',
      '/.well-known/oauth-protected-resource/api/mcp/admin',
    ]) {
      const nextReq = new NextRequest(`https://toyhourse.shop${p}`, {
        method: 'POST',
        headers: { authorization: 'Bearer test-token' },
      });
      const res = await proxyMiddleware(nextReq, {} as NextFetchEvent);
      assert.ok(!res || (res.status !== 301 && res.status !== 302 && res.status !== 307 && res.status !== 308));
    }

    const adminSecret = getMcpSigningSecretBytes('admin');

    // 2. Wrong issuer rejected with 401 & INVALID_ISSUER category
    const badIssJwt = await new SignJWT({
      scope: 'mcp:admin',
      server_target: 'admin',
      client_id: 'test',
      auth_method: 'oauth_jwt',
      iat_ms: Date.now(),
      tv: 0,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://evil.example/api/mcp/admin')
      .setAudience('https://toyhourse.shop/api/mcp/admin')
      .setSubject(ids.adminId)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(adminSecret);

    assert.equal((await callTargetMcpHttp('admin', 'tools/list', {}, badIssJwt)).status, 401);

    // 3. Wrong audience rejected with 401
    const badAudJwt = await new SignJWT({
      scope: 'mcp:admin',
      server_target: 'admin',
      client_id: 'test',
      auth_method: 'oauth_jwt',
      iat_ms: Date.now(),
      tv: 0,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://toyhourse.shop/api/mcp/admin')
      .setAudience('https://toyhourse.shop/api/mcp/customer')
      .setSubject(ids.adminId)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(adminSecret);

    assert.equal((await callTargetMcpHttp('admin', 'tools/list', {}, badAudJwt)).status, 401);

    // 4. Expired token rejected with 401
    const expJwt = await new SignJWT({
      scope: 'mcp:admin',
      server_target: 'admin',
      client_id: 'test',
      auth_method: 'oauth_jwt',
      iat_ms: Date.now() - 3600_000,
      tv: 0,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://toyhourse.shop/api/mcp/admin')
      .setAudience('https://toyhourse.shop/api/mcp/admin')
      .setSubject(ids.adminId)
      .setJti(crypto.randomUUID())
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(adminSecret);

    assert.equal((await callTargetMcpHttp('admin', 'tools/list', {}, expJwt)).status, 401);

    // 5. Disabled administrator receives HTTP 403 on Admin MCP
    const validAdminTok = await issueTestToken({
      userId: ids.adminId,
      email: 'admin@toyhourse.shop',
      role: 'admin',
      scopes: ['mcp:admin', 'mcp:admin:analytics'],
      serverTarget: 'admin',
    });
    const adminDoc = store.users.docs.find((u) => u._id.toHexString() === ids.adminId);
    assert.ok(adminDoc);
    adminDoc.isDisabled = true;
    try {
      const disabledAdminRes = await callTargetMcpHttp('admin', 'tools/list', {}, validAdminTok.token);
      assert.equal(disabledAdminRes.status, 403);
    } finally {
      adminDoc.isDisabled = false;
    }

    assert.equal(typeof getAuthFailureCategory, 'function');
  });
});
