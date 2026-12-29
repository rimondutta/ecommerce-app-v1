# ToyHourse E-Commerce MCP Server (`https://toyhourse.shop/api/mcp`)

ToyHourse integrates a stateless, production-grade **Model Context Protocol (MCP)** server directly inside its Next.js 16 application using `@modelcontextprotocol/server` v2 (`@modelcontextprotocol/server@^2.6.0`), MongoDB/Mongoose, Upstash Redis, NextAuth v4, and JOSE.

## Architecture

```
AI Clients (Claude Desktop, Cursor, MCP Inspector, Custom Agents)
   │  Streamable HTTP (POST / GET / DELETE) + OAuth 2.1 PKCE S256
   ▼
https://toyhourse.shop/api/mcp  (src/app/api/mcp/route.ts)
   ├── RFC 9728 Protected Resource Metadata (/.well-known/oauth-protected-resource)
   ├── RFC 8414 Authorization Server Metadata (/.well-known/oauth-authorization-server)
   ├── OAuth 2.1 Endpoints (/api/mcp/oauth/{register,authorize,token,revoke} + /mcp/authorize)
   ├── Admin Token Endpoint (/api/admin/mcp/token — NextAuth admin session required)
   ▼
MCP Gateway Middleware (Auth + Rate Limit + 1 MiB Body Guard + CORS)
   ▼
Stateless McpServer Factory (src/lib/mcp/server.ts)
   ├── Tools (Catalog, Inventory, Cart, Orders, Admin)
   ├── Resources (store://information, store://shipping-policy, ...)
   └── Prompts (shopping-assistant, product-comparison, ...)
   ▼
ToyHourse Domain Services & MongoDB/Redis (src/lib/orderService.ts, Pricing, Cache, Models)
```

---

## MCP Surface Reference

### Public & Inventory Tools
| Tool | Auth Required | Description |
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
| `track_order` | Public (owner/phone verified) | Track order by Order ID or Invoice Number (`INV-...`); non-owners require matching phone |
| `cancel_order` | `mcp:orders` | Cancel eligible (`unfulfilled`/`processing`) order with `confirm=true` and restore stock |

### Admin Tools (`mcp:admin` + Verified MongoDB `admin` / `manager` Role Required)
- **Inventory**: `get_low_stock_products`, `admin_get_inventory`, `admin_update_stock`, `admin_adjust_inventory`
- **Products**: `admin_create_product`, `admin_update_product`, `admin_delete_product`, `admin_publish_product`, `admin_unpublish_product`
- **Orders**: `admin_list_orders`, `admin_get_order`, `admin_update_order_status`, `admin_cancel_order`
- **Analytics**: `admin_sales_summary`, `admin_top_products`, `admin_inventory_summary`, `admin_order_statistics`, `admin_revenue_report`

### Resources
- `store://information`
- `store://shipping-policy`
- `store://return-policy`
- `store://payment-methods`
- `store://categories`
- `store://customer-support`

### Prompts
- `shopping-assistant`
- `product-comparison`
- `product-discovery`
- `order-support`
- `shopping-recommendations`
- `customer-service`

---

## Authentication & OAuth 2.1 Security

1. **Public OAuth 2.1 Flow (Customer Clients)**:
   - Protected Resource Metadata: `GET /.well-known/oauth-protected-resource` (and `/api/mcp`)
   - Authorization Server Metadata: `GET /.well-known/oauth-authorization-server`
   - Dynamic Client Registration: `POST /api/mcp/oauth/register`
   - Authorization Endpoint (PKCE `S256` mandatory): `GET /api/mcp/oauth/authorize` -> `/mcp/authorize` NextAuth Consent UI -> `POST /api/mcp/oauth/authorize`
   - Token Endpoint (code exchange + single-use rotating refresh tokens + RFC 8707 `resource` binding): `POST /api/mcp/oauth/token`
   - Revocation Endpoint (RFC 7009): `POST /api/mcp/oauth/revoke`
   - **Security invariant**: Public OAuth flows ALWAYS strip `mcp:admin`. Even an admin user authenticating through public OAuth receives customer scopes only.
2. **Admin MCP Access Tokens**:
   - Administrators signed into `/admin` mint short-lived (15 min) `mcp:admin` Bearer tokens via `POST /api/admin/mcp/token` and can immediately revoke all user MCP tokens via `DELETE /api/admin/mcp/token`.
   - Every Bearer token verification re-checks JWT `iss`, `aud` (`https://toyhourse.shop/api/mcp`), `exp`, `jti` revocation (Upstash Redis + MongoDB `McpRevokedToken`), `User.mcpTokensInvalidBefore`, and live MongoDB `User.role`.

---

## Environment Variables

Add to `.env.local` locally and Vercel Project Settings in production:

```bash
# Optional 32+ char dedicated signing key (if omitted, derives isolated key via HKDF-SHA256 from NEXTAUTH_SECRET)
MCP_JWT_SECRET=your-32-char-random-secret-key-here

# Canonical URL used as OAuth issuer & resource base
MCP_ISSUER_URL=https://toyhourse.shop

# Optional strict mode: set "true" to require Bearer OAuth tokens even for public product search/resources
MCP_REQUIRE_AUTH=false
```

---

## Local Testing & MCP Inspector

1. Start the Next.js development server:
   ```bash
   npm run dev
   ```
2. Launch the official **MCP Inspector**:
   ```bash
   npx @modelcontextprotocol/inspector
   ```
3. In MCP Inspector:
   - **Transport Type**: `Streamable HTTP`
   - **URL**: `http://localhost:3000/api/mcp`
   - Click **Connect** -> Inspector discovers tools, resources, and prompts automatically.
   - To test OAuth 2.1 flow interactively: click **Open Auth Settings** in Inspector or test a protected tool (`get_my_cart`), which triggers the RFC 9728 `WWW-Authenticate` OAuth challenge pointing to `/.well-known/oauth-authorization-server`.
   - To test Admin tools locally: sign in to `http://localhost:3000/admin` and run a `POST /api/admin/mcp/token` fetch from browser DevTools to mint a 15-minute `mcp:admin` Bearer token, then set `Authorization: Bearer <token>` in MCP Inspector headers.

4. For automated unit & integration tests (isolated in-memory store, zero production DB mutations):
   ```bash
   npm test
   ```

---

## Production Verification Checklist (Vercel)

- Endpoint deployed at `https://toyhourse.shop/api/mcp` (`runtime = "nodejs"`, `dynamic = "force-dynamic"`, `maxDuration = 60`).
- Verify discovery metadata in production:
  - `curl https://toyhourse.shop/.well-known/oauth-protected-resource`
  - `curl https://toyhourse.shop/.well-known/oauth-authorization-server`
- Verify unauthenticated public MCP initialize & tool list against production:
  ```bash
  curl -X POST https://toyhourse.shop/api/mcp \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0.0"}}}'
  ```

---

## AI Client Connection Examples

### Claude Desktop / Cursor / Remote MCP Client (`mcp_config`)
```json
{
  "mcpServers": {
    "toyhourse": {
      "type": "http",
      "url": "https://toyhourse.shop/api/mcp"
    }
  }
}
```
Compatible OAuth 2.1 clients automatically discover `https://toyhourse.shop/.well-known/oauth-protected-resource` and `https://toyhourse.shop/.well-known/oauth-authorization-server`, register via `/api/mcp/oauth/register`, prompt the shopper via `https://toyhourse.shop/mcp/authorize`, and obtain scoped Bearer tokens.
