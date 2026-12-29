import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import module from 'node:module';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

const srcRoot = path.resolve('src');
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'next/headers') {
        const shimPath = path.resolve('tests/mcp/next-headers-shim.cjs');
        return nextResolve(
          context.conditions?.includes('require') ? shimPath : pathToFileURL(shimPath).href,
          context
        );
      }
      if (specifier === 'next/server' || specifier === 'next/cache') {
        return nextResolve(`${specifier}.js`, context);
      }
      if (specifier.startsWith('@/')) {
        const base = path.join(srcRoot, specifier.slice(2));
        const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
        for (const candidate of candidates) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return nextResolve(pathToFileURL(candidate).href, context);
          }
        }
      }
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.startsWith('file:')
      ) {
        const parentFile = fileURLToPath(context.parentURL);
        const parentDir = path.dirname(parentFile);
        if (parentDir.toLowerCase().startsWith(srcRoot.toLowerCase())) {
          const base = path.resolve(parentDir, specifier);
          const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
          for (const candidate of candidates) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return nextResolve(pathToFileURL(candidate).href, context);
            }
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function findMongodExecutable(): string | null {
  const candidates = [
    process.env.MONGOD_PATH,
    'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe',
    'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
    'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe',
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPortOpen(host: string, port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, host, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on('error', () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for mongod on ${host}:${port}`);
}

const mongodExe = findMongodExecutable();
const externalReplUri = process.env.MONGODB_TEST_REPLICA_URI;

test(
  'Real MongoDB 8.2 Replica Set: Transactions, Rollbacks, Unique Indexes & Concurrency',
  { skip: !mongodExe && !externalReplUri ? 'mongod binary not available' : false },
  async (t) => {
    let mongodProc: ChildProcess | null = null;
    let dbDir: string | null = null;
    let port = 0;

    if (!externalReplUri && mongodExe) {
      port = await getFreePort();
      dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toyhourse-repl-'));

      mongodProc = spawn(
        mongodExe,
        [
          '--replSet',
          'rs0',
          '--port',
          String(port),
          '--bind_ip',
          '127.0.0.1',
          '--dbpath',
          dbDir,
        ],
        { stdio: 'ignore' }
      );

      await waitForPortOpen('127.0.0.1', port, 20_000);

      // Connect direct to initiate single-node replica set
      await mongoose.connect(`mongodb://127.0.0.1:${port}/admin?directConnection=true`);
      try {
        await mongoose.connection.db!.admin().command({
          replSetInitiate: {
            _id: 'rs0',
            members: [{ _id: 0, host: `127.0.0.1:${port}` }],
          },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('already initialized')) throw err;
      }

      // Poll until node becomes PRIMARY
      const rsDeadline = Date.now() + 20_000;
      while (Date.now() < rsDeadline) {
        const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
        if (hello.isWritablePrimary) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await mongoose.disconnect();
    }

    const replicaUri =
      externalReplUri || `mongodb://127.0.0.1:${port}/toyhourse_integration?replicaSet=rs0`;

    Object.assign(process.env, {
      NODE_ENV: 'test',
      NEXTAUTH_SECRET: 'toyhourse-integration-nextauth-secret-32-bytes!',
      MCP_JWT_SECRET: 'toyhourse-integration-mcp-jwt-secret-32-bytes!',
      NEXT_PUBLIC_SITE_URL: 'https://toyhourse.shop',
      NEXTAUTH_URL: 'https://toyhourse.shop',
      MONGODB_URI: replicaUri,
    });
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    // Reset db.ts singleton cache and connect via replica set URI
    globalThis.mongooseCache = { conn: null, promise: null };
    const { default: connectToDatabase, runMongoTransaction } = await import('@/lib/db');
    await connectToDatabase();

    // Load models & ensure real indexes (unique IdempotencyKey.scopeKey, Product.slug, User.email, etc.)
    const User = (await import('@/models/User')).default;
    const Product = (await import('@/models/Product')).default;
    const Order = (await import('@/models/Order')).default;
    const Settings = (await import('@/models/Settings')).default;
    const IdempotencyKey = (await import('@/models/IdempotencyKey')).default;
    const { McpOAuthClient, McpOAuthCode, McpOAuthRefreshToken } = await import('@/models/McpOAuth');

    await Promise.all([
      User.syncIndexes(),
      Product.syncIndexes(),
      Order.syncIndexes(),
      IdempotencyKey.syncIndexes(),
      McpOAuthClient.syncIndexes(),
      McpOAuthCode.syncIndexes(),
      McpOAuthRefreshToken.syncIndexes(),
    ]);

    try {
      await Settings.create({
        key: 'global',
        paymentMethods: {
          cod: { enabled: true, label: 'Cash on Delivery', description: 'COD' },
          bkash: { enabled: false, label: 'bKash', description: 'bKash' },
        },
        shipping: {
          insideDhakaRate: 70,
          outsideDhakaRate: 150,
          freeShippingEnabled: false,
        },
      });

      const customer = await User.create({
        name: 'Real DB Customer',
        email: 'realdb-customer@example.com',
        password: 'hashed-password',
        role: 'customer',
        isVerified: true,
      });

      const adminUser = await User.create({
        name: 'Real DB Admin',
        email: 'realdb-admin@toyhourse.shop',
        password: 'hashed-password',
        role: 'admin',
        isVerified: true,
      });

      await t.test('real transaction rolls back first item stock when second item fails', async () => {
        const pA = await Product.create({
          title: 'TX Product A',
          slug: `tx-prod-a-${Date.now()}`,
          price: 500,
          inventory: 5,
          isPublished: true,
        });
        const pB = await Product.create({
          title: 'TX Product B (Low Stock)',
          slug: `tx-prod-b-${Date.now()}`,
          price: 900,
          inventory: 1,
          isPublished: true,
        });

        const { createStoreOrder } = await import('@/lib/orderService');
        const ordersBefore = await Order.countDocuments({});

        await assert.rejects(() =>
          createStoreOrder({
            customerName: 'TX Fail',
            customerEmail: 'realdb-customer@example.com',
            items: [
              { productId: pA._id.toString(), quantity: 2 },
              { productId: pB._id.toString(), quantity: 3 }, // Fails stock >= 3
            ],
            shippingAddress: {
              phone: '01711111111',
              addressLine1: 'House 10, Road 5',
              city: 'Chattogram',
            },
            shippingZone: 'inside_dhaka',
            paymentMethod: 'cod',
          })
        );

        const freshA = (await Product.findById(pA._id).lean()) as { inventory: number };
        const freshB = (await Product.findById(pB._id).lean()) as { inventory: number };
        assert.equal(freshA.inventory, 5); // Real WiredTiger transaction rolled back item A!
        assert.equal(freshB.inventory, 1);
        assert.equal(await Order.countDocuments({}), ordersBefore);
      });

      await t.test('concurrent createStoreOrder never oversells last unit & restoreOrderInventory is atomic under concurrency', async () => {
        const scarce = await Product.create({
          title: 'Scarce Last Toy',
          slug: `scarce-toy-${Date.now()}`,
          price: 1200,
          inventory: 1,
          isPublished: true,
        });

        const { createStoreOrder, restoreOrderInventory } = await import('@/lib/orderService');
        const makeReq = () =>
          createStoreOrder({
            customerName: 'Race Buyer',
            customerEmail: 'realdb-customer@example.com',
            items: [{ productId: scarce._id.toString(), quantity: 1 }],
            shippingAddress: {
              phone: '01711111111',
              addressLine1: 'House 20, Agrabad',
              city: 'Chattogram',
            },
            shippingZone: 'inside_dhaka',
            paymentMethod: 'cod',
          });

        const outcomes = await Promise.allSettled([makeReq(), makeReq(), makeReq()]);
        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        assert.equal(fulfilled.length, 1);

        const afterBuy = (await Product.findById(scarce._id).lean()) as { inventory: number };
        assert.equal(afterBuy.inventory, 0);

        const wonOrderId = (fulfilled[0] as PromiseFulfilledResult<{ orderId: string }>).value.orderId;
        const [r1, r2, r3] = await Promise.all([
          restoreOrderInventory(wonOrderId),
          restoreOrderInventory(wonOrderId),
          restoreOrderInventory(wonOrderId),
        ]);
        assert.equal([r1, r2, r3].filter(Boolean).length, 1);

        const afterRestore = (await Product.findById(scarce._id).lean()) as { inventory: number };
        assert.equal(afterRestore.inventory, 1);
      });

      await t.test('real unique IdempotencyKey index blocks concurrent duplicate order creation cleanly', async () => {
        const item = await Product.create({
          title: 'Idem Real Toy',
          slug: `idem-real-${Date.now()}`,
          price: 700,
          inventory: 10,
          isPublished: true,
        });

        const { createMcpOrderService } = await import('@/lib/mcp/services/orders');
        const principal = {
          userId: customer._id.toString(),
          email: customer.email,
          name: customer.name,
          role: 'customer' as const,
          scopes: ['mcp:customer' as const, 'mcp:customer:orders' as const],
          clientId: 'repl-test',
          tokenJti: crypto.randomUUID(),
          serverTarget: 'customer' as const,
          authMethod: 'oauth_jwt' as const,
        };

        const ordersBefore = await Order.countDocuments({ customerEmail: customer.email });
        const input = {
          idempotencyKey: 'real-repl-idem-key-1',
          confirmOrder: true,
          useCart: false,
          items: [{ productId: item._id.toString(), quantity: 2 }],
          shippingAddress: {
            phone: '01711111111',
            addressLine1: 'House 30, Nasirabad',
            city: 'Chattogram',
            country: 'Bangladesh',
          },
          shippingZone: 'inside_dhaka' as const,
          paymentMethod: 'cod' as const,
        };

        const results = await Promise.allSettled([
          createMcpOrderService(principal, input),
          createMcpOrderService(principal, input),
          createMcpOrderService(principal, input),
        ]);
        const wins = results.filter((r) => r.status === 'fulfilled');
        assert.ok(wins.length >= 1);
        assert.equal(
          await Order.countDocuments({ customerEmail: customer.email }),
          ordersBefore + 1
        );

        const freshItem = (await Product.findById(item._id).lean()) as { inventory: number };
        assert.equal(freshItem.inventory, 8);
      });

      await t.test('atomic mcpTokenVersion increments, concurrent OAuth code/refresh exchange, and explicit transaction abort rollback', async () => {
        const {
          registerOAuthClient,
          createAuthorizationCode,
          exchangeAuthorizationCode,
          exchangeRefreshToken,
          revokeAllUserMcpTokens,
          computePkceS256Challenge,
        } = await import('@/lib/mcp/oauth');
        const { createMcpTokenVerifier } = await import('@/lib/mcp/auth');

        const client = await registerOAuthClient({
          client_name: 'Replica Set OAuth Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          serverTarget: 'admin',
        });

        const verifier = 'replica-set-pkce-verifier-abcdefghijklmnopqrstuvwxyz-0123';
        const challenge = computePkceS256Challenge(verifier);
        const code = await createAuthorizationCode({
          clientId: client.client_id,
          userId: adminUser._id.toString(),
          redirectUri: 'https://claude.ai/api/mcp/auth_callback',
          resource: 'https://toyhourse.shop/api/mcp/admin',
          scope: 'mcp:admin mcp:admin:analytics',
          codeChallenge: challenge,
          codeChallengeMethod: 'S256',
          allowAdminScope: true,
          serverTarget: 'admin',
        });

        // Concurrent code redemption: strictly 1 succeeds!
        const redemptions = await Promise.allSettled([
          exchangeAuthorizationCode({
            origin: 'https://toyhourse.shop',
            code,
            clientId: client.client_id,
            redirectUri: 'https://claude.ai/api/mcp/auth_callback',
            codeVerifier: verifier,
            resource: 'https://toyhourse.shop/api/mcp/admin',
            serverTarget: 'admin',
          }),
          exchangeAuthorizationCode({
            origin: 'https://toyhourse.shop',
            code,
            clientId: client.client_id,
            redirectUri: 'https://claude.ai/api/mcp/auth_callback',
            codeVerifier: verifier,
            resource: 'https://toyhourse.shop/api/mcp/admin',
            serverTarget: 'admin',
          }),
        ]);
        const codeWins = redemptions.filter((r) => r.status === 'fulfilled');
        assert.equal(codeWins.length, 1);

        const initialTokens = (
          codeWins[0] as PromiseFulfilledResult<{ access_token: string; refresh_token: string }>
        ).value;

        // Concurrent refresh rotation: strictly 1 succeeds and reuse revokes family!
        const refreshAttempt = await Promise.allSettled([
          exchangeRefreshToken({
            origin: 'https://toyhourse.shop',
            refreshToken: initialTokens.refresh_token,
            clientId: client.client_id,
            serverTarget: 'admin',
          }),
          exchangeRefreshToken({
            origin: 'https://toyhourse.shop',
            refreshToken: initialTokens.refresh_token,
            clientId: client.client_id,
            serverTarget: 'admin',
          }),
        ]);
        const refreshWins = refreshAttempt.filter((r) => r.status === 'fulfilled');
        assert.equal(refreshWins.length, 1);

        // Concurrent revocations increment mcpTokenVersion atomically without lost updates
        const beforeUser = (await User.findById(adminUser._id).select('+mcpTokenVersion').lean()) as {
          mcpTokenVersion?: number;
        };
        const baseVer = Number(beforeUser.mcpTokenVersion ?? 0);

        await Promise.all([
          revokeAllUserMcpTokens(adminUser._id.toString()),
          revokeAllUserMcpTokens(adminUser._id.toString()),
          revokeAllUserMcpTokens(adminUser._id.toString()),
        ]);

        const afterUser = (await User.findById(adminUser._id).select('+mcpTokenVersion').lean()) as {
          mcpTokenVersion?: number;
        };
        assert.equal(Number(afterUser.mcpTokenVersion ?? 0), baseVer + 3);

        // Prior access token is rejected by real MongoDB verifier
        const verifierObj = createMcpTokenVerifier('https://toyhourse.shop', 'admin');
        await assert.rejects(() => verifierObj.verifyAccessToken(initialTokens.access_token));

        // Explicit runMongoTransaction rollback verification
        const pRollback = await Product.create({
          title: 'TX Rollback Probe',
          slug: `tx-probe-${Date.now()}`,
          price: 100,
          inventory: 10,
          isPublished: true,
        });
        await assert.rejects(() =>
          runMongoTransaction(async (session) => {
            assert.ok(session, 'Real replica set transaction must receive active ClientSession');
            await Product.updateOne(
              { _id: pRollback._id },
              { $inc: { inventory: -4 } },
              { session }
            );
            throw new Error('Simulated crash after partial write');
          })
        );
        const probeAfter = (await Product.findById(pRollback._id).lean()) as { inventory: number };
        assert.equal(probeAfter.inventory, 10);
      });
    } finally {
      await mongoose.disconnect().catch(() => undefined);
      if (mongodProc) {
        mongodProc.kill();
        await new Promise((r) => setTimeout(r, 400));
      }
      if (dbDir && fs.existsSync(dbDir)) {
        fs.rmSync(dbDir, { recursive: true, force: true });
      }
    }
  }
);
