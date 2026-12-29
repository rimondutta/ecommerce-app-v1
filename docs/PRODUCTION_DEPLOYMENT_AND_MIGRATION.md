# ToyHourse Security Remediation, Database Migration & Vercel Deployment Guide

## 1. Environment Variables

Ensure the following variables are configured cleanly in `.env.local` (dev) and Vercel Project Settings (production):

| Variable | Requirement | Purpose |
|---|---|---|
| `AI_SETTINGS_ENCRYPTION_KEY` | **Required in production** (64-hex or >=32 chars) | Dedicated AES-256-GCM key for AI & Courier API credentials (no hardcoded fallback) |
| `NEXTAUTH_SECRET` | **Required** (>=32 chars) | NextAuth sessions, password reset tokens, and HKDF subkeys (`mobile-auth`, `mcp-oauth`) |
| `NEXT_PUBLIC_SITE_URL` / `NEXTAUTH_URL` | **Required** (`https://toyhourse.shop`) | Canonical links, admin invite setup URLs, OAuth metadata, CORS |
| `MOBILE_ALLOWED_ORIGINS` | Recommended (`https://toyhourse.shop,https://www.toyhourse.shop`) | Strict CORS allowlist in production |
| `MCP_JWT_SECRET` | Optional (32+ chars) | Dedicated MCP Bearer JWT signing key (else isolated HKDF key from `NEXTAUTH_SECRET`) |

---

## 2. Database Migration & Index Reconciliation Procedure

Run the idempotent migration script against MongoDB Atlas **before deploying** or immediately during a maintenance window. Never run unverified scripts against production without a dry-run first:

1. **Dry-run inspection** (read-only):
   ```bash
   node scripts/migrate-security-fields.mjs --dry-run
   ```
   Reports count of orders missing `shortId` and any legacy plaintext API/courier secrets.

2. **Apply migration cleanly**:
   ```bash
   node scripts/migrate-security-fields.mjs
   ```
   - Creates unique sparse index on `orders.shortId`.
   - Backfills random 8-char uppercase `shortId` on any order missing one (retrying on collision).
   - Encrypts any unencrypted secrets in `aisettings` and `settings.couriers` using `AI_SETTINGS_ENCRYPTION_KEY`.

3. **Rollback / Safety Notes**:
   - All schema additions (`shortId`, `resetTokenNonceHash`, `resetTokenExpiresAt`, `inviteTokenHash`, `inviteTokenExpiresAt`) are additive; old orders and user records remain intact and readable.
   - Redundant single-field `index: true` attributes removed from `AiOrderSession`, `AuditLog`, `Notification`, and `VariationValue` do not automatically drop existing production indexes on startup; run `db.<collection>.dropIndex(...)` manually only after confirming zero direct index-hint dependencies.

---

## 3. Production / Vercel Deployment Sequence

1. Verify `AI_SETTINGS_ENCRYPTION_KEY`, `NEXT_PUBLIC_SITE_URL=https://toyhourse.shop`, `MOBILE_ALLOWED_ORIGINS`, `UPSTASH_REDIS_*`, and `MONGODB_URI` in Vercel Environment Variables.
2. Run `node scripts/migrate-security-fields.mjs --dry-run` then `node scripts/migrate-security-fields.mjs`.
3. Run verification checks (`npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build`).
4. Deploy to Vercel (automatic Git deploy or `vercel --prod`).
5. **Post-Deployment Smoke Tests**:
   - `curl -i https://toyhourse.shop/api/admin/blogs` -> expects `401 Unauthorized`.
   - `curl -i -H "Origin: https://evil.example" https://toyhourse.shop/api/store/orders` -> no `Access-Control-Allow-Origin` header.
   - `curl -i https://toyhourse.shop/js/fb-pixel.js` -> `200 OK`, check response headers for tightened `Content-Security-Policy`.
   - Test `/track-order` with an invoice number + valid phone number.
   - Test password reset OTP flow end-to-end and verify reset token cannot be replayed.
