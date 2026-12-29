# ToyHourse E-Commerce MCP Server (`https://toyhourse.shop/api/mcp`)

ToyHourse integrates a stateless, production-grade **Model Context Protocol (MCP)** server directly inside its Next.js 16 application using `@modelcontextprotocol/server` v2 (`@modelcontextprotocol/server@^2.6.0`), MongoDB/Mongoose, Upstash Redis, NextAuth v4, Cloudinary, and JOSE.

## Architecture

```
AI Clients (ChatGPT Custom Connector, Claude, Cursor, MCP Inspector)
   │  Streamable HTTP (POST / GET / DELETE) + OAuth 2.1 (PKCE S256, CIMD, DCR)
   ▼
https://toyhourse.shop/api/mcp  (src/app/api/mcp/route.ts)
   ├── RFC 9728 Protected Resource Metadata:
   │     /.well-known/oauth-protected-resource
   │     /.well-known/oauth-protected-resource/api/mcp
   ├── RFC 8414 / OIDC Authorization Server Metadata:
   │     /.well-known/oauth-authorization-server
   │     /.well-known/oauth-authorization-server/api/mcp
   │     /.well-known/openid-configuration
   ├── OAuth 2.1 Endpoints:
   │     /api/mcp/oauth/{register,authorize,token,revoke} + /mcp/authorize UI
   │     Supports CIMD (HTTPS client_id URL), private_key_jwt (JWKS),
   │     client_secret_basic, client_secret_post, and none + PKCE S256
   ├── Admin Token Endpoint: /api/admin/mcp/token (NextAuth session mint)
   ▼
MCP Gateway Middleware (Auth + Rate Limit + 1 MiB Body Guard + CORS)
   ▼
Stateless McpServer Factory (src/lib/mcp/server.ts)
   ├── Public & Customer Tools (Products, Categories, Stock, Cart, Orders)
   ├── Admin Store Management Tools (CRUD, Images, Lifecycle, Inventory, Customers, Analytics)
   ├── Resources (store://information, store://shipping-policy, ...)
   └── Prompts (shopping-assistant, product-comparison, ...)
   ▼
ToyHourse Domain Services & MongoDB/Redis/Cloudinary
```

---

## Complete MCP Tool Surface

### Public & Inventory Tools
| Tool | Auth | Description |
|---|---|---|
| `search_products` | Public | Filter published products by query, category, min/max BDT price, availability, and pagination |
| `get_product` | Public | Full product details (title, price, discount, variants, live stock, URL) by slug or ID |
| `get_categories` | Public | Store categories with live published & in-stock product counts |
| `get_recommendations` | Public | Recommend verified in-stock toys by preferences, category, price, or related product |
| `check_stock` | Public | Real-time MongoDB inventory check for a product or variant |
| `get_available_products` | Public | Paginated list of currently purchasable in-stock products |

### Authenticated Customer & Order Tools
| Tool | Required Scope | Description |
|---|---|---|
| `get_my_profile` | `mcp:read` | Sanitized profile of the verified authenticated user |
| `get_my_cart` | `mcp:cart` | Persistent MongoDB shopping cart hydrated with live prices & stock |
| `add_to_cart` | `mcp:cart` | Add published product/variant to cart after real-time stock validation |
| `update_cart_item` | `mcp:cart` | Update cart quantity (`0` removes item) with stock check |
| `remove_from_cart` | `mcp:cart` | Remove a product/variant from the cart |
| `create_order` | `mcp:orders` | Idempotent order creation (validates live DB prices, shipping rates, atomic inventory) |
| `get_my_orders` | `mcp:orders` | Paginated customer order history scoped strictly to verified email |
| `get_my_order` | `mcp:orders` | Full customer order summary scoped to owner |
| `get_order_status` | `mcp:orders` | Fulfillment, payment, and courier status for customer's order |
| `get_order_details` | `mcp:orders` | Detailed line items and totals for customer's order |
| `track_order` | Owner / Phone verified | Track order by Order ID or Invoice Number (`INV-...`); non-owners require matching phone |
| `cancel_order` | `mcp:orders` | Cancel eligible (`unfulfilled`/`processing`) order with `confirm=true` and restore stock |

### Admin Tools (`mcp:admin` + Live MongoDB `admin` / `manager` Role Required)
- **Product Management (10 tools)**:
  - `admin_create_product`, `admin_update_product`, `admin_delete_product` (`confirm=true`), `admin_get_product`, `admin_list_products`, `admin_search_products`, `admin_publish_product`, `admin_unpublish_product`, `admin_bulk_update_products`, `admin_import_products`
- **Product Image Management (6 tools)**:
  - `admin_create_image_upload` (signed Cloudinary direct upload payload; never exposes `CLOUDINARY_API_SECRET`)
  - `admin_upload_product_image` (SSRF-safe HTTPS fetch or base64 payload validated via magic bytes/dimensions/5 MB limit and uploaded to Cloudinary)
  - `admin_attach_product_images` (appends verified HTTPS image URLs preserving existing images)
  - `admin_replace_product_image` (replaces image by index or `oldUrl`, optionally cleaning old Cloudinary storage)
  - `admin_remove_product_image` (removes image from product; requires `confirm=true` for Cloudinary deletion)
  - `admin_get_product_images` (lists product and variant images)
- **Order Lifecycle Management (13 tools)**:
  - `admin_list_orders`, `admin_search_orders`, `admin_get_order`, `admin_get_order_details`, `admin_update_order_status`, `admin_confirm_order`, `admin_process_order`, `admin_ship_order`, `admin_deliver_order`, `admin_cancel_order` (`confirm=true` + atomic inventory restoration), `admin_get_order_history`, `admin_get_pending_orders`, `admin_get_order_statistics`
  - *Note on refunds*: `admin_refund_order` is intentionally omitted because ToyHourse operates Cash on Delivery (`cod`) and manual `bkash` (Stripe is not used), so no automated payment-provider refund API exists. Refunds are never simulated.
- **Inventory Management (7 tools)**:
  - `get_low_stock_products`, `admin_get_low_stock_products`, `admin_get_inventory`, `admin_update_stock`, `admin_adjust_inventory`, `admin_get_out_of_stock_products`, `admin_inventory_report`, `admin_bulk_update_stock`
- **Customer Management (5 tools)**:
  - `admin_list_customers`, `admin_search_customers`, `admin_get_customer`, `admin_get_customer_orders`, `admin_get_customer_statistics`
- **Business Analytics (8 tools)**:
  - `admin_sales_summary`, `admin_daily_sales`, `admin_monthly_sales`, `admin_top_products`, `admin_revenue_report`, `admin_order_statistics`, `admin_inventory_summary`, `admin_pending_orders_report`

---

## Product Image Upload Architecture

1. **SSRF-Safe Server-Side URL Import (`admin_upload_product_image`)**:
   - Accepts HTTPS URLs only (`http://`, `file://`, credentials, and non-443 ports are rejected).
   - Performs DNS resolution via `dns.lookup` and blocks loopback, link-local (`169.254.0.0/16`), RFC 1918 private, CGNAT, and multicast IPs before fetching with `redirect: 'error'`.
   - Enforces <= 5 MB byte limit and runs `validateImageBuffer()` magic-byte checks (JPEG, PNG, WebP, AVIF), blocking SVGs/XML and decompression bombs (`>6000x6000`).
2. **Signed Direct Upload (`admin_create_image_upload`)**:
   - Generates time-bounded Cloudinary upload signatures using `cloudinary.utils.api_sign_request` so binary files can upload directly to `https://api.cloudinary.com/v1_1/<cloudName>/image/upload` without exposing `CLOUDINARY_API_SECRET` or hitting Next.js serverless 1 MiB body limits.
3. **MCP Client Binary Limitations**:
   - Standard MCP text-based clients (ChatGPT, Claude) typically pass public HTTPS image URLs (`imageUrl`) rather than raw binary attachments over JSON-RPC. Base64 uploads (`imageBase64`) are supported for payloads fitting within the 1 MiB JSON-RPC body guard; larger binaries should use signed direct uploads (`admin_create_image_upload`) or HTTPS URLs.

---

## Authentication & OAuth 2.1 Security (ChatGPT & Claude Compatible)

1. **Metadata Discovery**:
   - Requests arriving on `toyhourse.shop` or `www.toyhourse.shop` dynamically resolve matching `issuer` and `resource` URLs (so apex -> `www` Vercel redirects do not cause issuer/resource mismatches).
   - Declares `client_id_metadata_document_supported: true`, `authorization_response_iss_parameter_supported: true`, `code_challenge_methods_supported: ["S256"]`, and `token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic", "private_key_jwt"]`.
2. **Client Authentication**:
   - **CIMD (`draft-ietf-oauth-client-id-metadata-document`)**: HTTPS `client_id` URLs (such as ChatGPT's metadata document URL) are fetched SSRF-safely, validated (`client_id` self-match + `redirect_uris`), cached per `Cache-Control`, and verified against `jwks_uri` / `jwks` for `private_key_jwt` assertions (RFC 7523).
   - **DCR (`RFC 7591`)**: Registered dynamically at `POST /api/mcp/oauth/register` supporting `none`, `client_secret_post`, `client_secret_basic`, and `private_key_jwt`.
3. **Strict Privilege Separation**:
   - Ordinary customer accounts **never** receive `mcp:admin` scope regardless of requested OAuth parameters or client claims.
   - `mcp:admin` is issued ONLY when: (1) the user's live MongoDB `User.role` is `'admin'` or `'manager'`, AND (2) the signed-in staff user explicitly checks **"Grant Store Management Admin Access (mcp:admin)"** on `/mcp/authorize` (or mints a token via `POST /api/admin/mcp/token`).
   - Every `/api/mcp` tool call verifies JWT `iss`, `aud` (`https://toyhourse.shop/api/mcp` / `https://www.toyhourse.shop/api/mcp`), `exp`, Redis + MongoDB JTI revocation, `User.mcpTokensInvalidBefore`, and live `User.role`.

---

## Connecting ChatGPT & Claude

### 1. Vercel Environment Variables Check
Ensure these variables are set for Production in **Vercel -> Project -> Settings -> Environment Variables**:
- `NEXT_PUBLIC_SITE_URL=https://toyhourse.shop` (or `https://www.toyhourse.shop`)
- `NEXTAUTH_URL=https://toyhourse.shop`
- `MCP_ISSUER_URL=https://toyhourse.shop`
- `MCP_ALLOWED_HOSTS=toyhourse.shop,www.toyhourse.shop`
- `NEXTAUTH_SECRET` (32+ chars)
- `MCP_JWT_SECRET` (optional 32+ chars)
- `MONGODB_URI`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `CLOUDINARY_URL` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET`

*(Important: Do not leave `NEXTAUTH_URL` or `MCP_ISSUER_URL` pointing to `*.vercel.app` when connecting via `toyhourse.shop`, otherwise external OAuth clients may reject the mismatched domain.)*

### 2. Reconnecting Toyhourse MCP in ChatGPT
1. Deploy latest `main` to Vercel.
2. Delete the existing failing **"Toyhourse MCP"** custom connector in ChatGPT Settings -> Connectors (or Apps/Developer mode).
3. Create a fresh custom connector:
   - **Name**: `Toyhourse MCP`
   - **Connector URL**: `https://www.toyhourse.shop/api/mcp` (recommended canonical URL matching Vercel's primary `www` domain; `https://toyhourse.shop/api/mcp` also works once redeployed).
   - **Authentication**: `OAuth`
4. Click **Connect / Sign in** — ChatGPT discovers metadata, authenticates via CIMD or DCR, opens `https://www.toyhourse.shop/mcp/authorize`, lets you sign in with your ToyHourse account (and optionally approve `mcp:admin` if signing in as `admin`/`manager`), and redirects back cleanly.

### 3. Connecting Claude
Add remote MCP connector URL `https://www.toyhourse.shop/api/mcp` in Claude Connectors (`claude.ai`) or via `mcpServers` config:
```json
{
  "mcpServers": {
    "toyhourse": {
      "type": "http",
      "url": "https://www.toyhourse.shop/api/mcp"
    }
  }
}
```
