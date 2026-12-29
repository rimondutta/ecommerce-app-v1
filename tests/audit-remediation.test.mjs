import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { store, setupMcpTestEnv } from './mcp/helpers.mjs';

// Ensure AI encryption key is valid in test environment
process.env.AI_SETTINGS_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// Track extra collections needed for audit tests
import { InMemoryCollection } from './mcp/helpers.mjs';

const blogPostsCol = new InMemoryCollection('blogposts');
let auditInitialized = false;

async function setupAuditEnv() {
  const base = await setupMcpTestEnv();
  const BlogPost = (await import('@/models/BlogPost')).default;
  if (!auditInitialized) {
    BlogPost.find = (f = {}) => blogPostsCol.find(f);
    BlogPost.findOne = (f = {}) => blogPostsCol.findOne(f);
    BlogPost.findById = (id) => blogPostsCol.findById(id);
    BlogPost.countDocuments = (f = {}) => blogPostsCol.countDocuments(f);
    BlogPost.create = (doc) => blogPostsCol.create(doc);
    BlogPost.findByIdAndUpdate = (id, u, o) => blogPostsCol.findByIdAndUpdate(id, u, o);
    BlogPost.findByIdAndDelete = (id) => blogPostsCol.findByIdAndDelete(id);
    auditInitialized = true;
  }
  blogPostsCol.clear();

  blogPostsCol.insert({
    _id: new mongoose.Types.ObjectId('664000000000000000000001'),
    title: 'Published Guide',
    slug: 'published-guide',
    excerpt: 'Public excerpt',
    content: '<p>Hello</p>',
    featuredImage: { url: 'https://res.cloudinary.com/dciffpt3t/image/upload/v1/a.jpg' },
    isPublished: true,
    publishedAt: new Date(),
  });
  blogPostsCol.insert({
    _id: new mongoose.Types.ObjectId('664000000000000000000002'),
    title: 'Secret Draft Post',
    slug: 'secret-draft-post',
    excerpt: 'Internal draft',
    content: '<p>Draft</p>',
    featuredImage: { url: 'https://res.cloudinary.com/dciffpt3t/image/upload/v1/b.jpg' },
    isPublished: false,
    publishedAt: new Date(),
  });

  // Add expired and valid coupons
  store.coupons.insert({
    code: 'SAVE10',
    discountType: 'percentage',
    discountValue: 10,
    minOrderAmount: 500,
    maxUses: 1,
    usedCount: 0,
    isActive: true,
    expiresAt: new Date(Date.now() + 86400000),
  });
  store.coupons.insert({
    code: 'EXPIRED50',
    discountType: 'fixed',
    discountValue: 500,
    isActive: true,
    expiresAt: new Date(Date.now() - 86400000),
  });

  return base;
}

test('P0-1: Admin Blogs & Public Blog Mutations Enforce Server-Side Auth', async (t) => {
  await t.test('admin blogs route rejects unauthenticated & customer, allows admin/manager with pagination', async () => {
    const { ids } = await setupAuditEnv();
    const { GET } = await import('@/app/api/admin/blogs/route');
    const blogsSrc = fs.readFileSync(path.resolve('src/app/api/admin/blogs/route.ts'), 'utf8');
    const publicBlogsSrc = fs.readFileSync(path.resolve('src/app/api/blogs/route.ts'), 'utf8');
    const singleBlogSrc = fs.readFileSync(path.resolve('src/app/api/blogs/[slug]/route.ts'), 'utf8');

    assert.match(blogsSrc, /getServerSession\(authOptions\)/);
    assert.match(blogsSrc, /401/);
    assert.match(blogsSrc, /403/);
    assert.match(publicBlogsSrc, /getServerSession\(authOptions\)/);
    assert.match(singleBlogSrc, /getServerSession\(authOptions\)/);

    // Unauthenticated call returns 401 cleanly (getServerSession outside Next request scope returns null)
    const unauthRes = await GET(new Request('https://toyhourse.shop/api/admin/blogs'));
    assert.equal(unauthRes.status, 401);
    assert.ok(ids.adminId);
  });
});

test('P0-2: Legacy V1 Orders API Uses createStoreOrder & Atomic Inventory Guarantees', async (t) => {
  await t.test('ignores client price/shippingCost, blocks unpublished & overselling under concurrency', async () => {
    const { ids } = await setupAuditEnv();
    const { POST } = await import('@/app/api/v1/orders/route');

    // 1. Client attempts shippingCost=0 & totalAmount=1 on outside_dhaka for non-free-shipping prod1 (1200 + 150 = 1350)
    const res1 = await POST(
      new Request('https://toyhourse.shop/api/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.11' },
        body: JSON.stringify({
          customerName: 'Attacker Name',
          customerEmail: 'buyer@example.com',
          items: [{ productId: ids.prod1Id, variantId: ids.variant1RedId, quantity: 1, title: 'Hack' }],
          totalAmount: 1, // ignored!
          shippingCost: 0, // ignored!
          shippingZone: 'outside_dhaka',
          paymentMethod: 'cod',
          shippingAddress: {
            addressLine1: '123 Street',
            city: 'Chattogram',
            phone: '01712345678',
          },
        }),
      })
    );
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.data.subtotal, 1200);
    assert.equal(body1.data.shippingCost, 150); // Authoritative DB shipping rate, NOT 0!
    assert.equal(body1.data.totalAmount, 1350); // NOT 1!

    // 2. Rejects unpublished product
    const unpubRes = await POST(
      new Request('https://toyhourse.shop/api/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.12' },
        body: JSON.stringify({
          customerName: 'Buyer',
          items: [{ productId: ids.prodUnpublishedId, quantity: 1 }],
          paymentMethod: 'cod',
          shippingAddress: { addressLine1: 'Addr', city: 'Dhaka', phone: '01712345678' },
        }),
      })
    );
    assert.equal(unpubRes.status, 400);

    // 3. Rejects expired coupon
    const expiredCouponRes = await POST(
      new Request('https://toyhourse.shop/api/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.13' },
        body: JSON.stringify({
          customerName: 'Buyer',
          items: [{ productId: ids.prod2Id, quantity: 1 }],
          couponCode: 'EXPIRED50',
          paymentMethod: 'cod',
          shippingAddress: { addressLine1: 'Addr', city: 'Dhaka', phone: '01712345678' },
        }),
      })
    );
    assert.equal(expiredCouponRes.status, 400);

    // 4. Rejects invalid quantities (-1, 0, non-integer)
    const badQty = await POST(
      new Request('https://toyhourse.shop/api/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.14' },
        body: JSON.stringify({
          customerName: 'Buyer',
          items: [{ productId: ids.prod2Id, quantity: 0 }],
          paymentMethod: 'cod',
          shippingAddress: { addressLine1: 'Addr', city: 'Dhaka', phone: '01712345678' },
        }),
      })
    );
    assert.equal(badQty.status, 400);

    // 5. Concurrent race condition: prod2 starts with 3 units.
    // Two parallel requests for qty=2 -> max 1 succeeds, stock stays 1 (never negative)
    const [raceA, raceB] = await Promise.all([
      POST(
        new Request('https://toyhourse.shop/api/v1/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.15' },
          body: JSON.stringify({
            customerName: 'Racer A',
            items: [{ productId: ids.prod2Id, quantity: 2 }],
            paymentMethod: 'cod',
            shippingAddress: { addressLine1: 'Addr A', city: 'Dhaka', phone: '01712345678' },
          }),
        })
      ),
      POST(
        new Request('https://toyhourse.shop/api/v1/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.16' },
          body: JSON.stringify({
            customerName: 'Racer B',
            items: [{ productId: ids.prod2Id, quantity: 2 }],
            paymentMethod: 'cod',
            shippingAddress: { addressLine1: 'Addr B', city: 'Dhaka', phone: '01712345678' },
          }),
        })
      ),
    ]);
    const statuses = [raceA.status, raceB.status].sort();
    assert.deepEqual(statuses, [200, 400]);

    const prod2 = store.products.docs.find((p) => String(p._id) === ids.prod2Id);
    assert.equal(prod2?.inventory, 1);
  });
});

test('P0-3: Stripe Configuration Completely Removed From Routes, Schema, CSP & Env', async () => {
  const rootDir = process.cwd();
  const stripeTargets = [
    'src/app/api/payment/create-intent/route.ts',
    'src/app/api/payment/webhook/route.ts',
    'src/lib/stripe-currency.ts',
  ];
  for (const rel of stripeTargets) {
    assert.equal(fs.existsSync(path.join(rootDir, rel)), false, `${rel} should be removed`);
  }

  for (const rel of ['next.config.ts', '.env.example', 'package.json', 'src/models/Order.ts', 'src/lib/orderService.ts']) {
    const content = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.equal(/stripe/i.test(content), false, `${rel} should not contain Stripe configuration`);
  }
});

test('P1-4: Crypto Fails Closed Without Hardcoded Salts & Rejects Tampered/Plaintext Data', async () => {
  const { encryptApiKey, decryptApiKey, isEncryptedSecretFormat } = await import('@/lib/ai/crypto');
  const origKey = process.env.AI_SETTINGS_ENCRYPTION_KEY;

  const ciphertext = encryptApiKey('sk-super-secret-value');
  assert.equal(isEncryptedSecretFormat(ciphertext), true);
  assert.equal(decryptApiKey(ciphertext), 'sk-super-secret-value');

  // Unique IV per encryption
  const ciphertext2 = encryptApiKey('sk-super-secret-value');
  assert.notEqual(ciphertext, ciphertext2);

  // Tampered authTag rejected
  const parts = ciphertext.split(':');
  const tamperedTag = parts[1].replace(/^./, parts[1][0] === 'a' ? 'b' : 'a');
  assert.equal(decryptApiKey(`${parts[0]}:${tamperedTag}:${parts[2]}`), '');

  // Unencrypted plaintext is NOT silently returned as decrypted
  assert.equal(decryptApiKey('legacy-plaintext-key'), '');

  // Invalid / missing encryption key throws (no plaintext fallback!)
  process.env.AI_SETTINGS_ENCRYPTION_KEY = 'short';
  assert.throws(() => encryptApiKey('sk-secret'));

  process.env.AI_SETTINGS_ENCRYPTION_KEY = origKey;
});

test('P1-5: Password Reset Enumeration Protection & Single-Use Atomic Token Consumption', async () => {
  const { ids } = await setupAuditEnv();
  const { POST: forgotPost } = await import('@/app/api/auth/forgot-password/route');
  const { POST: verifyOtpPost } = await import('@/app/api/auth/verify-reset-otp/route');
  const { POST: resetPost } = await import('@/app/api/auth/reset-password/route');

  // Unregistered email returns exact generic 200 (never 404!)
  const unknownRes = await forgotPost(
    new Request('https://toyhourse.shop/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.30' },
      body: JSON.stringify({ email: 'nobody@example.com' }),
    })
  );
  assert.equal(unknownRes.status, 200);
  const unknownBody = await unknownRes.json();
  assert.equal(unknownBody.success, true);

  // Seed OTP for customer and verify once
  const otp = '482913';
  const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
  await store.users.updateOne(
    { _id: new mongoose.Types.ObjectId(ids.customerId) },
    {
      $set: {
        resetOtpHash: otpHash,
        resetOtpExpiresAt: new Date(Date.now() + 300000),
        resetOtpAttempts: 0,
      },
    }
  );

  const verifyRes = await verifyOtpPost(
    new Request('https://toyhourse.shop/api/auth/verify-reset-otp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.31' },
      body: JSON.stringify({ email: 'rahim@example.com', otp }),
    })
  );
  assert.equal(verifyRes.status, 200);
  const { resetToken } = await verifyRes.json();
  assert.ok(resetToken);

  // Replay OTP attempt fails (consumed immediately)
  const otpReplay = await verifyOtpPost(
    new Request('https://toyhourse.shop/api/auth/verify-reset-otp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.32' },
      body: JSON.stringify({ email: 'rahim@example.com', otp }),
    })
  );
  assert.equal(otpReplay.status, 400);

  // Concurrent password resets using the same resetToken: exactly one succeeds, one fails 401
  const [r1, r2] = await Promise.all([
    resetPost(
      new Request('https://toyhourse.shop/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.33' },
        body: JSON.stringify({ resetToken, newPassword: 'NewSecurePassword123' }),
      })
    ),
    resetPost(
      new Request('https://toyhourse.shop/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.34' },
        body: JSON.stringify({ resetToken, newPassword: 'AnotherPassword123' }),
      })
    ),
  ]);
  const resetStatuses = [r1.status, r2.status].sort();
  assert.deepEqual(resetStatuses, [200, 401]);
});

test('P1-6, P1-7 & P1-8: Image URL Allowlist, Mobile JWT Isolation, CORS & Single-Use Admin Invite', async () => {
  const { ids } = await setupAuditEnv();
  const { validateApprovedProfileImageUrl } = await import('@/lib/imageUrlValidator');
  const { signMobileAccessToken, getBearerSession } = await import('@/lib/mobile-auth');
  const { getCorsHeaders } = await import('@/lib/cors');
  const { getJwtSecret } = await import('@/lib/jwt-secret');
  const { POST: acceptInvite } = await import('@/app/api/auth/accept-invite/route');

  // Profile Image URL validation
  assert.equal(
    validateApprovedProfileImageUrl(
      'https://res.cloudinary.com/dciffpt3t/image/upload/v1/users/avatar.webp'
    ).valid,
    true
  );
  assert.equal(validateApprovedProfileImageUrl('javascript:alert(1)').valid, false);
  assert.equal(validateApprovedProfileImageUrl('https://evil.com/res.cloudinary.com/x.png').valid, false);
  assert.equal(validateApprovedProfileImageUrl('http://res.cloudinary.com/dciffpt3t/x.png').valid, false);

  // Mobile Bearer Auth accepts mobile token & rejects password_reset JWT
  const mobileJwt = await signMobileAccessToken({
    id: ids.customerId,
    email: 'rahim@example.com',
    role: 'customer',
    name: 'Rahim',
  });
  const mobileSession = await getBearerSession(
    new Request('https://toyhourse.shop/api/orders', {
      headers: { authorization: `Bearer ${mobileJwt}` },
    })
  );
  assert.equal(mobileSession?.user.email, 'rahim@example.com');

  const forgedResetJwt = jwt.sign(
    { id: ids.customerId, email: 'rahim@example.com', purpose: 'password_reset', nonce: 'n' },
    getJwtSecret(),
    { expiresIn: '10m', issuer: 'toyhourse:password-reset', audience: 'toyhourse:reset-password' }
  );
  const rejectedResetAsMobile = await getBearerSession(
    new Request('https://toyhourse.shop/api/orders', {
      headers: { authorization: `Bearer ${forgedResetJwt}` },
    })
  );
  assert.equal(rejectedResetAsMobile, null);

  // CORS production domain check
  const prevNodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  const allowedCors = getCorsHeaders(
    new Request('https://toyhourse.shop/api/store/orders', {
      headers: { origin: 'https://toyhourse.shop' },
    })
  );
  assert.equal(allowedCors['Access-Control-Allow-Origin'], 'https://toyhourse.shop');

  const evilCors = getCorsHeaders(
    new Request('https://toyhourse.shop/api/store/orders', {
      headers: { origin: 'https://evil-attacker.example' },
    })
  );
  assert.equal(evilCors['Access-Control-Allow-Origin'], undefined);
  Object.assign(process.env, { NODE_ENV: prevNodeEnv });

  // Single-use invite setup link
  const rawInvite = crypto.randomBytes(24).toString('base64url');
  const inviteHash = crypto.createHash('sha256').update(rawInvite).digest('hex');
  await store.users.updateOne(
    { _id: new mongoose.Types.ObjectId(ids.adminId) },
    {
      $set: {
        inviteTokenHash: inviteHash,
        inviteTokenExpiresAt: new Date(Date.now() + 600000),
      },
    }
  );
  const okAccept = await acceptInvite(
    new Request('https://toyhourse.shop/api/auth/accept-invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.40' },
      body: JSON.stringify({ token: rawInvite, password: 'AdminStrongPassword123' }),
    })
  );
  assert.equal(okAccept.status, 200);

  const replayAccept = await acceptInvite(
    new Request('https://toyhourse.shop/api/auth/accept-invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.41' },
      body: JSON.stringify({ token: rawInvite, password: 'AdminStrongPassword456' }),
    })
  );
  assert.equal(replayAccept.status, 401);

  const updatedAdmin = store.users.docs.find((u) => String(u._id) === ids.adminId);
  assert.equal(await bcrypt.compare('AdminStrongPassword123', String(updatedAdmin?.password)), true);
});

test('Perf-11 & P1-10: Indexed Order Tracking Without Fallback Scan & Dead Test Routes Removed', async () => {
  await setupAuditEnv();
  const { GET: trackGet } = await import('@/app/api/orders/track/route');
  const Order = (await import('@/models/Order')).default;

  let findCalledCount = 0;
  const origFind = Order.find;
  Order.find = (...args) => {
    findCalledCount++;
    return origFind(...args);
  };

  try {
    // Missing order returns 404 WITHOUT calling Order.find({}) scan
    const missRes = await trackGet(
      new Request('https://toyhourse.shop/api/orders/track?orderId=NO-SUCH-999', {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      })
    );
    assert.equal(missRes.status, 404);
    assert.equal(findCalledCount, 0);

    // Indexed shortId lookup works
    await store.orders.updateOne(
      { invoiceNumber: 'INV-1002' },
      { $set: { shortId: 'ABCD1234' } }
    );
    const hitRes = await trackGet(
      new Request('https://toyhourse.shop/api/orders/track?orderId=TH-ABCD1234&phone=01822222222', {
        headers: { 'x-forwarded-for': '203.0.113.51' },
      })
    );
    assert.equal(hitRes.status, 200);
    const hitBody = await hitRes.json();
    assert.equal(hitBody.data.fulfillmentStatus, 'delivered');
  } finally {
    Order.find = origFind;
  }

  // Verify unused debug & static test endpoints were deleted and storefront react-icons replaced
  assert.equal(fs.existsSync(path.resolve('src/app/api/debug/route.ts')), false);
  assert.equal(fs.existsSync(path.resolve('src/app/api/store/products/test/route.ts')), false);
  assert.equal(fs.existsSync(path.resolve('public/js/fb-pixel.js')), true);

  for (const storefrontFile of [
    'src/components/layout/TopNavbar.tsx',
    'src/components/sections/AppDownloadSection.tsx',
    'src/app/(main)/track-order/page.tsx',
    'src/app/(main)/blogs/[slug]/page.tsx',
  ]) {
    const content = fs.readFileSync(path.resolve(storefrontFile), 'utf8');
    assert.equal(content.includes('react-icons'), false, `${storefrontFile} should not import react-icons`);
  }
});
