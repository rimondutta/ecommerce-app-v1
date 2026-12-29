import test from 'node:test';
import assert from 'node:assert/strict';
import { setupMcpTestEnv, callToolViaMcp, callMcpHttp } from './helpers.mjs';

test('MCP Public Product Discovery, Categories, Resources & Prompts', async (t) => {
  await t.test('search_products filters by query, category, price range, and availability', async () => {
    await setupMcpTestEnv();

    const allRes = await callToolViaMcp('search_products', {});
    assert.equal(allRes.isError, false);
    const items = allRes.data.items as Array<{ slug: string }>;
    // Unpublished product MUST NOT appear
    assert.equal(items.some((p) => p.slug === 'draft-secret-toy'), false);
    assert.equal(items.length, 3);

    const availRes = await callToolViaMcp('search_products', { availableOnly: true });
    const availItems = availRes.data.items as Array<{ slug: string }>;
    assert.equal(availItems.some((p) => p.slug === 'sold-out-drone'), false);
    assert.equal(availItems.length, 2);

    const catRes = await callToolViaMcp('search_products', {
      category: 'stem-kits',
      minPrice: 800,
      maxPrice: 1000,
    });
    const catItems = catRes.data.items as Array<{ slug: string; price: number }>;
    assert.equal(catItems.length, 1);
    assert.equal(catItems[0].slug, 'solar-robot-stem-kit');
    assert.equal(catItems[0].price, 850);
  });

  await t.test('get_product returns full public product info + discount + URL and hides unpublished drafts', async () => {
    await setupMcpTestEnv();

    const prodRes = await callToolViaMcp('get_product', { slug: 'wall-climber-spider-car' });
    assert.equal(prodRes.isError, false);
    assert.equal(prodRes.data.title, 'Wall Climber Spider Car');
    assert.equal(prodRes.data.discountPercentage, 20);
    assert.equal(prodRes.data.url, 'https://toyhourse.shop/products/wall-climber-spider-car');
    assert.equal(prodRes.data.availableStock, 10);

    const draftRes = await callToolViaMcp('get_product', { slug: 'draft-secret-toy' });
    assert.equal(draftRes.isError, true);
    assert.equal(draftRes.data.code, 'NOT_FOUND');
  });

  await t.test('get_categories returns categories with live product counts', async () => {
    await setupMcpTestEnv();
    const res = await callToolViaMcp('get_categories', {});
    assert.equal(res.isError, false);
    const categories = res.data.categories as Array<{ slug: string; totalProducts: number; inStockProducts: number }>;
    const rc = categories.find((c) => c.slug === 'rc-toys');
    assert.ok(rc);
    assert.equal(rc.totalProducts, 2);
    assert.equal(rc.inStockProducts, 1);
  });

  await t.test('get_recommendations never returns out-of-stock or unpublished items', async () => {
    await setupMcpTestEnv();
    const res = await callToolViaMcp('get_recommendations', { category: 'rc-toys', limit: 5 });
    assert.equal(res.isError, false);
    const recs = res.data.recommendations as Array<{ inStock: boolean; slug: string }>;
    assert.ok(recs.length >= 1);
    assert.ok(recs.every((r) => r.inStock === true));
    assert.equal(recs.some((r) => r.slug === 'sold-out-drone'), false);
  });

  await t.test('exposes all store:// resources and shopping/support prompts over MCP', async () => {
    await setupMcpTestEnv();

    const listRes = await callMcpHttp('resources/list', {});
    assert.equal(listRes.status, 200);
    const resources = ((listRes.body.result as { resources: Array<{ uri: string }> }).resources || []).map(
      (r) => r.uri
    );
    for (const expectedUri of [
      'store://information',
      'store://shipping-policy',
      'store://return-policy',
      'store://payment-methods',
      'store://categories',
      'store://customer-support',
    ]) {
      assert.ok(resources.includes(expectedUri), `Missing resource ${expectedUri}`);
    }

    const shippingRead = await callMcpHttp('resources/read', { uri: 'store://shipping-policy' });
    const shippingText = (shippingRead.body.result as { contents: Array<{ text: string }> }).contents[0].text;
    const shippingJson = JSON.parse(shippingText);
    assert.equal(shippingJson.zones[0].rate, 70);
    assert.equal(shippingJson.zones[1].rate, 150);

    const promptList = await callMcpHttp('prompts/list', {});
    const promptNames = ((promptList.body.result as { prompts: Array<{ name: string }> }).prompts || []).map(
      (p) => p.name
    );
    for (const expectedPrompt of [
      'shopping-assistant',
      'product-comparison',
      'product-discovery',
      'order-support',
      'shopping-recommendations',
      'customer-service',
    ]) {
      assert.ok(promptNames.includes(expectedPrompt), `Missing prompt ${expectedPrompt}`);
    }
  });
});

