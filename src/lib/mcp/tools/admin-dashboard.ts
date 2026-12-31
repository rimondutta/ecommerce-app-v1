import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enforceContextRateLimit, requireAdminPrincipal } from '@/lib/mcp/context';
import { toToolErrorResult, toToolSuccessResult } from '@/lib/mcp/errors';
import {
  AdminCreateBlogInputSchema,
  AdminCreateCategoryInputSchema,
  AdminCreateCouponInputSchema,
  AdminCreateVariationTypeInputSchema,
  AdminCreateVariationValueInputSchema,
  AdminDeleteBlogInputSchema,
  AdminDeleteCategoryInputSchema,
  AdminDeleteCouponInputSchema,
  AdminDeleteMenuItemInputSchema,
  AdminDeleteReviewInputSchema,
  AdminDeleteVariationTypeInputSchema,
  AdminDeleteVariationValueInputSchema,
  AdminDispatchSteadfastInputSchema,
  AdminGetAuditLogsInputSchema,
  AdminGetBlogInputSchema,
  AdminGetStoreSettingsInputSchema,
  AdminListBlogsInputSchema,
  AdminListCategoriesInputSchema,
  AdminListCouponsInputSchema,
  AdminListMenuInputSchema,
  AdminListReviewsInputSchema,
  AdminListStaffInputSchema,
  AdminListVariationsInputSchema,
  AdminModerateReviewInputSchema,
  AdminReorderMenuInputSchema,
  AdminUpdateAiSettingsInputSchema,
  AdminUpdateBlogInputSchema,
  AdminUpdateCategoryInputSchema,
  AdminUpdateCouponInputSchema,
  AdminUpdatePaymentSettingsInputSchema,
  AdminUpdatePixelSettingsInputSchema,
  AdminUpdateShippingSettingsInputSchema,
  AdminUpdateStaffAccessInputSchema,
  AdminUpsertMenuItemInputSchema,
  OrderIdInputSchema,
} from '@/lib/mcp/schemas';
import {
  adminCreateBlogService,
  adminCreateCategoryService,
  adminCreateCouponService,
  adminCreateVariationTypeService,
  adminCreateVariationValueService,
  adminDeleteBlogService,
  adminDeleteCategoryService,
  adminDeleteCouponService,
  adminDeleteMenuItemService,
  adminDeleteReviewService,
  adminDeleteVariationTypeService,
  adminDeleteVariationValueService,
  adminDispatchSteadfastService,
  adminGetAuditLogsService,
  adminGetBlogService,
  adminGetStoreSettingsService,
  adminListBlogsService,
  adminListCategoriesService,
  adminListCouponsService,
  adminListMenuService,
  adminListReviewsService,
  adminListStaffService,
  adminListVariationsService,
  adminModerateReviewService,
  adminReorderMenuService,
  adminSyncSteadfastOrderService,
  adminUpdateAiSettingsService,
  adminUpdateBlogService,
  adminUpdateCategoryService,
  adminUpdateCouponService,
  adminUpdatePaymentSettingsService,
  adminUpdatePixelSettingsService,
  adminUpdateShippingSettingsService,
  adminUpdateStaffAccessService,
  adminUpsertMenuItemService,
} from '@/lib/mcp/services/admin-dashboard';

export function registerAdminDashboardTools(server: McpServer): void {
  // ── 1. Categories ──
  server.registerTool(
    'admin_list_categories',
    {
      title: 'Admin: List Categories',
      description: 'List all store categories (active & inactive) with product counts.',
      inputSchema: AdminListCategoriesInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListCategoriesInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListCategoriesService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_categories');
      }
    }
  );

  server.registerTool(
    'admin_create_category',
    {
      title: 'Admin: Create Category',
      description: 'Create a new product category and invalidate storefront category caches.',
      inputSchema: AdminCreateCategoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCreateCategoryInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCreateCategoryService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_category');
      }
    }
  );

  server.registerTool(
    'admin_update_category',
    {
      title: 'Admin: Update Category',
      description: 'Update category details, visibility, or image.',
      inputSchema: AdminUpdateCategoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateCategoryInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateCategoryService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_category');
      }
    }
  );

  server.registerTool(
    'admin_delete_category',
    {
      title: 'Admin: Delete Category',
      description: 'Delete an unused category (requires confirm: true; blocked if products reference it).',
      inputSchema: AdminDeleteCategoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteCategoryInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteCategoryService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_category');
      }
    }
  );

  // ── 2. Variations ──
  server.registerTool(
    'admin_list_variations',
    {
      title: 'Admin: List Variations',
      description: 'List all variation types (Color, Size, Pieces, etc.) and their values.',
      inputSchema: AdminListVariationsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof AdminListVariationsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListVariationsService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_variations');
      }
    }
  );

  server.registerTool(
    'admin_create_variation_type',
    {
      title: 'Admin: Create Variation Type',
      description: 'Create a product variation type (swatch, button, dropdown, cards, pcs).',
      inputSchema: AdminCreateVariationTypeInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCreateVariationTypeInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCreateVariationTypeService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_variation_type');
      }
    }
  );

  server.registerTool(
    'admin_create_variation_value',
    {
      title: 'Admin: Create Variation Value',
      description: 'Add a value (e.g., Red, Large) under an existing variation type.',
      inputSchema: AdminCreateVariationValueInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCreateVariationValueInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCreateVariationValueService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_variation_value');
      }
    }
  );

  server.registerTool(
    'admin_delete_variation_type',
    {
      title: 'Admin: Delete Variation Type',
      description: 'Delete an unused variation type and its child values (requires confirm: true).',
      inputSchema: AdminDeleteVariationTypeInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteVariationTypeInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteVariationTypeService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_variation_type');
      }
    }
  );

  server.registerTool(
    'admin_delete_variation_value',
    {
      title: 'Admin: Delete Variation Value',
      description: 'Delete an unused variation value (requires confirm: true).',
      inputSchema: AdminDeleteVariationValueInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteVariationValueInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteVariationValueService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_variation_value');
      }
    }
  );

  // ── 3. Coupons ──
  server.registerTool(
    'admin_list_coupons',
    {
      title: 'Admin: List Coupons',
      description: 'List all discount coupons, usage counts, minimum order amounts, and expiry.',
      inputSchema: AdminListCouponsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListCouponsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListCouponsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_coupons');
      }
    }
  );

  server.registerTool(
    'admin_create_coupon',
    {
      title: 'Admin: Create Coupon',
      description: 'Create a percentage or fixed BDT discount coupon.',
      inputSchema: AdminCreateCouponInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCreateCouponInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCreateCouponService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_coupon');
      }
    }
  );

  server.registerTool(
    'admin_update_coupon',
    {
      title: 'Admin: Update Coupon',
      description: 'Enable/disable or update discount rules for an existing coupon.',
      inputSchema: AdminUpdateCouponInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateCouponInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateCouponService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_coupon');
      }
    }
  );

  server.registerTool(
    'admin_delete_coupon',
    {
      title: 'Admin: Delete Coupon',
      description: 'Permanently delete a coupon (requires confirm: true).',
      inputSchema: AdminDeleteCouponInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteCouponInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteCouponService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_coupon');
      }
    }
  );

  // ── 4. Reviews ──
  server.registerTool(
    'admin_list_reviews',
    {
      title: 'Admin: List Product Reviews',
      description: 'List pending or published customer product reviews for moderation.',
      inputSchema: AdminListReviewsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListReviewsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListReviewsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_reviews');
      }
    }
  );

  server.registerTool(
    'admin_moderate_review',
    {
      title: 'Admin: Moderate Review',
      description: 'Publish or hide (pending) a product review and recalculate product rating.',
      inputSchema: AdminModerateReviewInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminModerateReviewInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminModerateReviewService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_moderate_review');
      }
    }
  );

  server.registerTool(
    'admin_delete_review',
    {
      title: 'Admin: Delete Review',
      description: 'Delete a product review and recalculate rating/count (requires confirm: true).',
      inputSchema: AdminDeleteReviewInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteReviewInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteReviewService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_review');
      }
    }
  );

  // ── 5. Blogs ──
  server.registerTool(
    'admin_list_blogs',
    {
      title: 'Admin: List Blog Posts',
      description: 'List published and draft blog posts with pagination.',
      inputSchema: AdminListBlogsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminListBlogsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListBlogsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_blogs');
      }
    }
  );

  server.registerTool(
    'admin_get_blog',
    {
      title: 'Admin: Get Blog Post',
      description: 'Fetch full details and content of a published or draft blog post.',
      inputSchema: AdminGetBlogInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminGetBlogInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetBlogService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_blog');
      }
    }
  );

  server.registerTool(
    'admin_create_blog',
    {
      title: 'Admin: Create Blog Post',
      description: 'Create a blog article (with safe HTML sanitization and SSRF-checked featuredImage).',
      inputSchema: AdminCreateBlogInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminCreateBlogInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminCreateBlogService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_create_blog');
      }
    }
  );

  server.registerTool(
    'admin_update_blog',
    {
      title: 'Admin: Update Blog Post',
      description: 'Edit blog title, content, image, tags, or publish status.',
      inputSchema: AdminUpdateBlogInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateBlogInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateBlogService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_blog');
      }
    }
  );

  server.registerTool(
    'admin_delete_blog',
    {
      title: 'Admin: Delete Blog Post',
      description: 'Permanently delete a blog post (requires confirm: true).',
      inputSchema: AdminDeleteBlogInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteBlogInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:marketing');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteBlogService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_blog');
      }
    }
  );

  // ── 6. Store Navigation Menu ──
  server.registerTool(
    'admin_list_menu',
    {
      title: 'Admin: List Store Navigation Menu',
      description: 'List ordered header/storefront navigation menu items and sub-menus.',
      inputSchema: AdminListMenuInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof AdminListMenuInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListMenuService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_menu');
      }
    }
  );

  server.registerTool(
    'admin_upsert_menu_item',
    {
      title: 'Admin: Create or Update Menu Item',
      description: 'Create a new navigation menu item or update an existing item by menuItemId.',
      inputSchema: AdminUpsertMenuItemInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpsertMenuItemInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpsertMenuItemService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_upsert_menu_item');
      }
    }
  );

  server.registerTool(
    'admin_reorder_menu',
    {
      title: 'Admin: Reorder Navigation Menu',
      description: 'Update display order indexes of header navigation items.',
      inputSchema: AdminReorderMenuInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminReorderMenuInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminReorderMenuService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_reorder_menu');
      }
    }
  );

  server.registerTool(
    'admin_delete_menu_item',
    {
      title: 'Admin: Delete Menu Item',
      description: 'Remove a navigation menu item (requires confirm: true).',
      inputSchema: AdminDeleteMenuItemInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminDeleteMenuItemInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDeleteMenuItemService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_delete_menu_item');
      }
    }
  );

  // ── 7. Steadfast Courier Dispatch & Sync ──
  server.registerTool(
    'admin_dispatch_steadfast_orders',
    {
      title: 'Admin: Book & Dispatch Orders to Steadfast Courier',
      description:
        'Safely dispatch 1 to 50 orders to Steadfast Courier in bulk (idempotent duplicate protection, COD overrides, and per-order results).',
      inputSchema: AdminDispatchSteadfastInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: z.infer<typeof AdminDispatchSteadfastInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminDispatchSteadfastService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_dispatch_steadfast_orders');
      }
    }
  );

  server.registerTool(
    'admin_sync_steadfast_order',
    {
      title: 'Admin: Sync Order with Steadfast Live Status',
      description:
        'Pull latest delivery status and auto-calculated estimated delivery date from Steadfast API for an order.',
      inputSchema: OrderIdInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args: z.infer<typeof OrderIdInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:orders');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminSyncSteadfastOrderService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_sync_steadfast_order');
      }
    }
  );

  // ── 8. Store Settings (Shipping, Payment Methods, Pixel, Couriers, AI) ──
  server.registerTool(
    'admin_get_store_settings',
    {
      title: 'Admin: Get All Store Settings',
      description:
        'Read shipping rates/labels, payment toggles (COD/bKash/Card), Facebook Pixel, courier status (masked), and AI settings (no secrets exposed).',
      inputSchema: AdminGetStoreSettingsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof AdminGetStoreSettingsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetStoreSettingsService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_store_settings');
      }
    }
  );

  server.registerTool(
    'admin_update_shipping_settings',
    {
      title: 'Admin: Update Shipping Rates & Free Shipping',
      description: 'Update inside/outside Chattogram labels, shipping rates, and free shipping threshold.',
      inputSchema: AdminUpdateShippingSettingsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateShippingSettingsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateShippingSettingsService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_shipping_settings');
      }
    }
  );

  server.registerTool(
    'admin_update_payment_settings',
    {
      title: 'Admin: Update Checkout Payment Methods',
      description:
        'Enable/disable or customize Cash on Delivery (cod), bKash (bkash), and Card (card) checkout options.',
      inputSchema: AdminUpdatePaymentSettingsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdatePaymentSettingsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdatePaymentSettingsService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_payment_settings');
      }
    }
  );

  server.registerTool(
    'admin_update_pixel_settings',
    {
      title: 'Admin: Update Meta / Facebook Pixel Settings',
      description: 'Enable/disable Meta Pixel tracking and configure Pixel ID & testEventCode.',
      inputSchema: AdminUpdatePixelSettingsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdatePixelSettingsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdatePixelSettingsService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_pixel_settings');
      }
    }
  );

  server.registerTool(
    'admin_update_ai_settings',
    {
      title: 'Admin: Update Chatbot & AI Order Agent Settings',
      description:
        'Configure AI chatbot, order agent, active/fallback providers, prompts, delivery notes, and widget text (never touches secret API keys).',
      inputSchema: AdminUpdateAiSettingsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateAiSettingsInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:settings');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateAiSettingsService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_ai_settings');
      }
    }
  );

  // ── 9. Staff & Audit Logs ──
  server.registerTool(
    'admin_list_staff',
    {
      title: 'Admin: List Staff Accounts',
      description: 'List all administrator and manager accounts and their active/disabled state.',
      inputSchema: AdminListStaffInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args: z.infer<typeof AdminListStaffInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:staff');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminListStaffService());
      } catch (err) {
        return toToolErrorResult(err, 'admin_list_staff');
      }
    }
  );

  server.registerTool(
    'admin_update_staff_access',
    {
      title: 'Admin: Manage Staff Role & Access (Admin Only)',
      description:
        'Full administrators only: promote/demote staff role (admin/manager) or disable/enable account (requires confirm: true; automatically revokes active MCP tokens).',
      inputSchema: AdminUpdateStaffAccessInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminUpdateStaffAccessInputSchema>, ctx: ServerContext) => {
      try {
        const principal = requireAdminPrincipal(ctx, 'mcp:admin:staff');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminUpdateStaffAccessService(principal, args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_update_staff_access');
      }
    }
  );

  server.registerTool(
    'admin_get_audit_logs',
    {
      title: 'Admin: Inspect Security & Store Audit Logs',
      description: 'Query recent admin product, order, inventory, auth, and MCP audit log events.',
      inputSchema: AdminGetAuditLogsInputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: z.infer<typeof AdminGetAuditLogsInputSchema>, ctx: ServerContext) => {
      try {
        requireAdminPrincipal(ctx, 'mcp:admin:staff');
        await enforceContextRateLimit(ctx, 'admin');
        return toToolSuccessResult(await adminGetAuditLogsService(args));
      } catch (err) {
        return toToolErrorResult(err, 'admin_get_audit_logs');
      }
    }
  );
}
