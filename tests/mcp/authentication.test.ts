import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import { setupMcpTestEnv, issueTestToken, callMcpHttp } from './helpers.mjs';

test('MCP Authentication & OAuth 2.1 Security', async (t) => {
  await t.test('accepts valid JWT issued for ToyHourse resource & verifies claims', async () => {
    const { ids } = await setupMcpTestEnv();
    const { authenticateMcpHttpRequest } = await import('@/lib/mcp/auth');
    const issued = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      name: 'Rahim Customer',
      role: 'customer',
      scopes: ['mcp:read', 'mcp:cart', 'mcp:orders'],
    });

    const req = new Request('https://toyhourse.shop/api/mcp', {
      headers: { authorization: `Bearer ${issued.token}`, host: 'toyhourse.shop' },
    });
    const authInfo = await authenticateMcpHttpRequest(req);
    assert.ok(authInfo);
    assert.equal(authInfo.clientId, 'test-client');
    assert.deepEqual(authInfo.scopes, ['mcp:read', 'mcp:cart', 'mcp:orders']);
  });

  await t.test('rejects expired JWT token with OAuthError / 401', async () => {
    const { ids } = await setupMcpTestEnv();
    const { getMcpSigningSecretBytes } = await import('@/lib/mcp/oauth');

    const expiredJwt = await new SignJWT({
      scope: 'mcp:read mcp:cart',
      client_id: 'test-client',
      auth_method: 'oauth_jwt',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(ids.customerId)
      .setIssuer('https://toyhourse.shop')
      .setAudience('https://toyhourse.shop/api/mcp')
      .setJti(crypto.randomUUID())
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(getMcpSigningSecretBytes());

    const res = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} }, expiredJwt);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') || '', /Bearer/i);
  });

  await t.test('rejects JWT signed with wrong secret or wrong audience', async () => {
    const { ids } = await setupMcpTestEnv();
    const { getMcpSigningSecretBytes } = await import('@/lib/mcp/oauth');

    const wrongAudienceJwt = await new SignJWT({
      scope: 'mcp:read',
      client_id: 'test-client',
      auth_method: 'oauth_jwt',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(ids.customerId)
      .setIssuer('https://toyhourse.shop')
      .setAudience('https://evil.example/api/mcp')
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(getMcpSigningSecretBytes());

    const res = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} }, wrongAudienceJwt);
    assert.equal(res.status, 401);

    const wrongSecretJwt = await new SignJWT({
      scope: 'mcp:read',
      client_id: 'test-client',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(ids.customerId)
      .setIssuer('https://toyhourse.shop')
      .setAudience('https://toyhourse.shop/api/mcp')
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode('attacker-forged-secret-key-00000000'));

    const res2 = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} }, wrongSecretJwt);
    assert.equal(res2.status, 401);
  });

  await t.test('revoked JTI and account-level invalidation immediately reject tokens', async () => {
    const { ids } = await setupMcpTestEnv();
    const { revokeMcpToken, revokeAllUserMcpTokens } = await import('@/lib/mcp/oauth');

    const token1 = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read'],
    });
    await revokeMcpToken({ token: token1.token });
    const res1 = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} }, token1.token);
    assert.equal(res1.status, 401);

    const token2 = await issueTestToken({
      userId: ids.customerId,
      email: 'rahim@example.com',
      role: 'customer',
      scopes: ['mcp:read'],
    });
    // Simulate token issued 5s before revocation cutoff
    await new Promise((r) => setTimeout(r, 20));
    await revokeAllUserMcpTokens(ids.customerId);
    const res2 = await callMcpHttp('tools/call', { name: 'get_my_profile', arguments: {} }, token2.token);
    assert.equal(res2.status, 401);
  });

  await t.test('OAuth 2.1 PKCE S256 code exchange, refresh rotation, and mcp:admin strip work end-to-end', async () => {
    const { ids } = await setupMcpTestEnv();
    const {
      registerOAuthClient,
      createAuthorizationCode,
      exchangeAuthorizationCode,
      exchangeRefreshToken,
    } = await import('@/lib/mcp/oauth');

    const client = await registerOAuthClient({
      client_name: 'Claude Desktop Test',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    });

    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-secret-verifier-string';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    // Attempt to smuggle mcp:admin scope via public OAuth authorize — MUST be stripped!
    const code = await createAuthorizationCode({
      clientId: client.client_id,
      userId: ids.adminId, // even for an admin user, public OAuth never grants mcp:admin
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'mcp:read mcp:cart mcp:admin',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      resource: 'https://toyhourse.shop/api/mcp',
    });

    // Wrong verifier fails PKCE validation
    await assert.rejects(() =>
      exchangeAuthorizationCode({
        origin: 'https://toyhourse.shop',
        code,
        clientId: client.client_id,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: 'wrong-verifier-value-that-fails-pkce-check',
        resource: 'https://toyhourse.shop/api/mcp',
      })
    );

    const code2 = await createAuthorizationCode({
      clientId: client.client_id,
      userId: ids.customerId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'mcp:read mcp:cart mcp:admin',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      resource: 'https://toyhourse.shop/api/mcp',
    });

    const tokens = await exchangeAuthorizationCode({
      origin: 'https://toyhourse.shop',
      code: code2,
      clientId: client.client_id,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeVerifier: verifier,
      resource: 'https://toyhourse.shop/api/mcp',
    });

    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);
    assert.equal(tokens.scope.includes('mcp:admin'), false);

    // Code replay must fail
    await assert.rejects(() =>
      exchangeAuthorizationCode({
        origin: 'https://toyhourse.shop',
        code: code2,
        clientId: client.client_id,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: verifier,
      })
    );

    // Refresh token rotates and rejects reuse of old refresh token
    const rotated = await exchangeRefreshToken({
      origin: 'https://toyhourse.shop',
      refreshToken: tokens.refresh_token,
      clientId: client.client_id,
    });
    assert.ok(rotated.access_token);
    assert.notEqual(rotated.refresh_token, tokens.refresh_token);

    await assert.rejects(() =>
      exchangeRefreshToken({
        origin: 'https://toyhourse.shop',
        refreshToken: tokens.refresh_token,
        clientId: client.client_id,
      })
    );
  });

  await t.test('ChatGPT CIMD + private_key_jwt + DCR client_secret_basic + www/apex resource aliases work cleanly', async () => {
    const http = await import('node:http');
    const { exportJWK, generateKeyPair, SignJWT: SignJwtClient } = await import('jose');
    const { ids } = await setupMcpTestEnv();
    const { POST: registerPost } = await import('@/app/api/mcp/oauth/register/route');
    const { GET: authorizeGet } = await import('@/app/api/mcp/oauth/authorize/route');
    const { POST: tokenPost } = await import('@/app/api/mcp/oauth/token/route');
    const { createAuthorizationCode } = await import('@/lib/mcp/oauth');

    // 1. DCR with client_secret_basic + Basic Auth header exchange (e.g. ChatGPT DCR fallback)
    const regRes = await registerPost(
      new Request('https://toyhourse.shop/api/mcp/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.71' },
        body: JSON.stringify({
          client_name: 'ChatGPT Custom Connector',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          token_endpoint_auth_method: 'client_secret_basic',
          client_uri: '',
        }),
      })
    );
    assert.equal(regRes.status, 201);
    const dcrClient = await regRes.json();
    assert.ok(dcrClient.client_id);
    assert.ok(dcrClient.client_secret);

    const basicVerifier = 'basic-verifier-string-abcdefghijklmnopqrstuvwxyz-0123456';
    const basicChallenge = crypto.createHash('sha256').update(basicVerifier).digest('base64url');
    const authCodeBasic = await createAuthorizationCode({
      clientId: dcrClient.client_id,
      userId: ids.customerId,
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      scope: 'mcp:read mcp:cart',
      codeChallenge: basicChallenge,
      codeChallengeMethod: 'S256',
      resource: 'https://toyhourse.shop/api/mcp',
    });

    const basicCreds = Buffer.from(`${dcrClient.client_id}:${dcrClient.client_secret}`).toString('base64');
    const tokenBasicRes = await tokenPost(
      new Request('https://www.toyhourse.shop/api/mcp/oauth/token', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${basicCreds}`,
          host: 'www.toyhourse.shop',
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '203.0.113.72',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCodeBasic,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_verifier: basicVerifier,
          resource: 'https://toyhourse.shop/api/mcp',
        }).toString(),
      })
    );
    assert.equal(tokenBasicRes.status, 200);
    const basicTokens = await tokenBasicRes.json();
    assert.ok(basicTokens.access_token);

    // Token issued for toyhourse.shop is accepted on www.toyhourse.shop alias
    const mcpViaWww = await callMcpHttp(
      'tools/call',
      { name: 'get_my_profile', arguments: {} },
      basicTokens.access_token
    );
    assert.equal(mcpViaWww.status, 200);

    // 2. CIMD + private_key_jwt over local HTTP mock metadata server
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    jwk.kid = 'chatgpt-test-key-1';
    jwk.use = 'sig';
    jwk.alg = 'RS256';

    let serverPort = 0;
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/oauth/jwks.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (req.url === '/oauth/client.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: `http://127.0.0.1:${serverPort}/oauth/client.json`,
            client_name: 'ChatGPT CIMD Mock',
            redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'private_key_jwt',
            token_endpoint_auth_signing_alg: 'RS256',
            jwks_uri: `http://127.0.0.1:${serverPort}/oauth/jwks.json`,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address() as { port: number };
        serverPort = addr.port;
        resolve();
      });
    });

    try {
      const cimdClientId = `http://127.0.0.1:${serverPort}/oauth/client.json`;
      const cimdVerifier = 'cimd-pkce-verifier-string-abcdefghijklmnopqrstuvwxyz-0123';
      const cimdChallenge = crypto.createHash('sha256').update(cimdVerifier).digest('base64url');

      // GET authorize resolves CIMD client metadata & redirects to consent page
      const authzUrl = new URL('https://toyhourse.shop/api/mcp/oauth/authorize');
      authzUrl.searchParams.set('response_type', 'code');
      authzUrl.searchParams.set('client_id', cimdClientId);
      authzUrl.searchParams.set('redirect_uri', 'https://chatgpt.com/connector_platform_oauth_redirect');
      authzUrl.searchParams.set('code_challenge', cimdChallenge);
      authzUrl.searchParams.set('code_challenge_method', 'S256');
      authzUrl.searchParams.set('state', 'chatgpt-state-123');

      const authzRes = await authorizeGet(new Request(authzUrl.toString(), { headers: { host: 'toyhourse.shop' } }));
      assert.equal(authzRes.status, 307);
      assert.match(authzRes.headers.get('location') || '', /ChatGPT\+CIMD\+Mock|ChatGPT%20CIMD%20Mock/);

      // Admin user explicitly permitted admin scope vs customer cannot receive admin scope
      const adminCode = await createAuthorizationCode({
        clientId: cimdClientId,
        userId: ids.adminId,
        redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        scope: 'mcp:read mcp:cart mcp:orders mcp:admin',
        codeChallenge: cimdChallenge,
        codeChallengeMethod: 'S256',
        resource: 'https://toyhourse.shop/api/mcp',
        allowAdminScope: true,
      });

      const clientAssertion = await new SignJwtClient({})
        .setProtectedHeader({ alg: 'RS256', kid: 'chatgpt-test-key-1', typ: 'JWT' })
        .setIssuer(cimdClientId)
        .setSubject(cimdClientId)
        .setAudience('https://toyhourse.shop/api/mcp/oauth/token')
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(privateKey);

      const cimdTokenRes = await tokenPost(
        new Request('https://toyhourse.shop/api/mcp/oauth/token', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            host: 'toyhourse.shop',
            'x-forwarded-for': '203.0.113.73',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: adminCode,
            redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
            code_verifier: cimdVerifier,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: clientAssertion,
            resource: 'https://toyhourse.shop/api/mcp',
          }).toString(),
        })
      );
      assert.equal(cimdTokenRes.status, 200);
      const cimdTokens = await cimdTokenRes.json();
      assert.ok(cimdTokens.scope.includes('mcp:admin'));

      // Invalid private_key_jwt assertion MUST be rejected 401
      const { privateKey: evilKey } = await generateKeyPair('RS256');
      const evilAssertion = await new SignJwtClient({})
        .setProtectedHeader({ alg: 'RS256', kid: 'chatgpt-test-key-1', typ: 'JWT' })
        .setIssuer(cimdClientId)
        .setSubject(cimdClientId)
        .setAudience('https://toyhourse.shop/api/mcp/oauth/token')
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(evilKey);

      const badCimdRes = await tokenPost(
        new Request('https://toyhourse.shop/api/mcp/oauth/token', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            host: 'toyhourse.shop',
            'x-forwarded-for': '203.0.113.74',
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: cimdTokens.refresh_token,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: evilAssertion,
          }).toString(),
        })
      );
      assert.equal(badCimdRes.status, 401);
    } finally {
      mockServer.close();
    }
  });
});

