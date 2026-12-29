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
});

