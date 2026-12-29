# ToyHourse — Two Separate MCP Servers (Admin MCP + Customer MCP)

ToyHourse runs two genuinely separate, stateless Model Context Protocol (MCP) servers directly inside the Next.js 16 application on Vercel (`@modelcontextprotocol/server` v2, MongoDB Atlas, Mongoose, Upstash Redis, Cloudinary, Nodemailer, and JOSE).

---

## 1. Architecture & Endpoints

| Server | Production Endpoint | Purpose | Audience (`aud`) |
|---|---|---|---|
| **Admin MCP** | `https://toyhourse.shop/api/mcp/admin` | Store management for verified ToyHourse administrators (`admin` / `manager`) | `https://toyhourse.shop/api/mcp/admin` |
| **Customer MCP** | `https://toyhourse.shop/api/mcp/customer` | Customer registration/verification, product discovery, cart & confirmed COD checkout | `https://toyhourse.shop/api/mcp/customer` |
| **Legacy Compatibility** | `https://toyhourse.shop/api/mcp` | Backward-compatible MCP gateway | `https://toyhourse.shop/api/mcp` |

### OAuth 2.1 Metadata & Endpoints

**Admin MCP (`serverTarget: "admin"`):**
- Protected Resource Metadata: `GET /.well-known/oauth-protected-resource/api/mcp/admin`
- Authorization Server Metadata: `GET /.well-known/oauth-authorization-server/api/mcp/admin`
- OIDC Alias Metadata: `GET /.well-known/openid-configuration/api/mcp/admin`
- Authorization UI: `https://toyhourse.shop/mcp/admin/authorize` (rejects non-admin accounts server-side)
- OAuth APIs: `/api/mcp/admin/oauth/{register,authorize,token,revoke}`
- Direct Admin Token Mint (NextAuth Admin Session): `POST /api/admin/mcp/token`, `DELETE /api/admin/mcp/token`
- Scopes: `mcp:admin`, `mcp:admin:products`, `mcp:admin:orders`, `mcp:admin:inventory`, `mcp:admin:customers`, `mcp:admin:analytics`

**Customer MCP (`serverTarget: "customer"`):**
- Protected Resource Metadata: `GET /.well-known/oauth-protected-resource/api/mcp/customer`
- Authorization Server Metadata: `GET /.well-known/oauth-authorization-server/api/mcp/customer`
- OIDC Alias Metadata: `GET /.well-known/openid-configuration/api/mcp/customer`
- Authorization UI: `https://toyhourse.shop/mcp/customer/authorize` (customer permissions only; zero admin UI)
- OAuth APIs: `/api/mcp/customer/oauth/{register,authorize,token,revoke}`
- Scopes: `mcp:customer`, `mcp:customer:profile`, `mcp:customer:cart`, `mcp:customer:orders`

---

## 2. Folder Structure

- **Gateways & Routes:**
  - `src/app/api/mcp/admin/route.ts` & `src/app/api/mcp/admin/oauth/{register,authorize,token,revoke}/route.ts`
  - `src/app/api/mcp/customer/route.ts` & `src/app/api/mcp/customer/oauth/{register,authorize,token,revoke}/route.ts`
  - `src/app/.well-known/{oauth-protected-resource,oauth-authorization-server,openid-configuration}/api/mcp/{admin,customer}/route.ts`
  - `src/app/(auth)/mcp/{admin,customer}/authorize/page.tsx`
- **Server Factories & Core Libraries:**
  - `src/lib/mcp/servers/admin-server.ts` (`createToyHourseAdminMcpServer`)
  - `src/lib/mcp/servers/customer-server.ts` (`createToyHourseCustomerMcpServer`)
  - `src/lib/mcp/http-gateway.ts`, `src/lib/mcp/oauth.ts`, `src/lib/mcp/oauth-http.ts`, `src/lib/mcp/auth.ts`, `src/lib/mcp/context.ts`
  - Services: `src/lib/mcp/services/{admin,images,inventory,catalog,cart,orders,customer-auth,store}.ts`
  - Tool modules: `src/lib/mcp/tools/{admin-products,admin-images,admin-orders,admin-inventory,admin-customers,analytics,products,categories,inventory,customer,cart,orders}.ts`

---

## 3. Customer Account Registration & Order Workflow

1. **Customer Email OTP Registration (`Customer MCP` only):**
   - `start_customer_registration` stores a temporary TTL challenge (`CustomerOtpChallenge`) with hashed password and sends a 6-digit single-use email OTP via Nodemailer (`EMAIL_HOST`/`EMAIL_USER`/`EMAIL_PASS`). **The active `User` record is NOT created until OTP verification succeeds.**
   - `verify_customer_registration` verifies the OTP (max 5 attempts, atomic single-use consume), creates `User` with `role: 'customer'` hardcoded, and returns a Customer MCP token scoped exclusively to `https://toyhourse.shop/api/mcp/customer`.
   - `get_registration_status`, `resend_registration_otp` (60s cooldown), `start_customer_login` (password or email OTP), `verify_customer_login`, `get_my_profile`, and `update_my_profile` complete the onboarding lifecycle.
2. **Checkout Preview & Explicit Confirmation:**
   - `preview_order` computes authoritative DB item prices, discounts, shipping rates, and enabled payment methods without mutating database orders.
   - `create_order` strictly requires `confirmOrder: true` + `idempotencyKey`, supports active Cash on Delivery (`cod`), atomically deducts inventory via `createStoreOrder`, and returns full confirmation & `invoiceNumber`.

---

## 4. Security Isolation Guarantees

- Separate HKDF domain-separated HMAC signing keys (`admin` vs `customer`), separate JWT `iss` & `aud` claims, and isolated `McpOAuthClient` / `McpOAuthCode` / `McpOAuthRefreshToken` `serverTarget` bindings.
- `Customer MCP` never registers any `admin_*`, image management, or inventory-mutation tools in `tools/list`.
- `Admin MCP` requires an authenticated `Bearer` token on every request (returns HTTP `401` + `WWW-Authenticate` with `resource_metadata` for discovery), re-checks `User.role` in MongoDB, checks JTI + `User.mcpTokensInvalidBefore` revocation watermarks in Upstash Redis & MongoDB, and never exposes admin tools to customer roles.

---

## 5. Connecting Claude & ChatGPT

Configure two separate custom MCP connectors:

1. **ToyHourse Customer MCP** (Storefront Shopping Assistant):
   - Connector URL: `https://toyhourse.shop/api/mcp/customer` (or `https://www.toyhourse.shop/api/mcp/customer`)
   - Auth: `OAuth`
2. **ToyHourse Admin MCP** (Restricted Store Administrators Only):
   - Connector URL: `https://toyhourse.shop/api/mcp/admin` (or `https://www.toyhourse.shop/api/mcp/admin`)
   - Auth: `OAuth` (must sign in with an existing ToyHourse `admin` or `manager` account)

Ensure Vercel Production environment variables include:
- `NEXT_PUBLIC_SITE_URL=https://toyhourse.shop`
- `NEXTAUTH_URL=https://toyhourse.shop`
- `MCP_ISSUER_URL=https://toyhourse.shop`
- `MCP_ALLOWED_HOSTS=toyhourse.shop,www.toyhourse.shop`
- `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM` (required for customer registration & login OTP emails)
