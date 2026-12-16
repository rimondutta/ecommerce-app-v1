# Steadfast Courier Bulk Shipment Integration

## Environment Variables

Configure the following server-only environment variables (or configure Steadfast credentials securely under **Admin Dashboard → Courier APIs**, where keys are encrypted with AES-256-GCM at rest):

| Variable | Description | Default |
|---|---|---|
| `STEADFAST_API_KEY` | Steadfast Merchant API Key (`Api-Key` header) | — |
| `STEADFAST_SECRET_KEY` | Steadfast Merchant Secret Key (`Secret-Key` header) | — |
| `STEADFAST_API_BASE_URL` | Steadfast API v1 Base URL | `https://portal.packzy.com/api/v1` |
| `STEADFAST_WEBHOOK_BEARER_TOKEN` | Bearer token configured in Steadfast Webhook panel | — |
| `STEADFAST_WEBHOOK_SECRET` | Optional HMAC-SHA256 secret for `X-Signature` verification | — |
| `STEADFAST_TIMEOUT_MS` | Outbound HTTP request timeout in milliseconds | `15000` |

## API Endpoints

### 1. Book Orders with Steadfast (Admin / Manager Only)

- **Method & Path:** `POST /api/admin/orders/courier/steadfast`
- **Auth:** Requires active NextAuth session with `role` in `['admin', 'manager']`.
- **Rate Limit:** Applied per admin user via `@/lib/ratelimit`.
- **Request Body:**
  ```json
  {
    "orderIds": ["65f1...", "65f2..."],
    "overrides": {
      "65f1...": {
        "codAmount": 1500,
        "note": "Call before delivery"
      }
    }
  }
  ```
- **Response (`200 OK`):**
  ```json
  {
    "total": 2,
    "succeeded": 2,
    "failed": 0,
    "results": [
      {
        "orderId": "65f1...",
        "invoice": "INV-1001",
        "success": true,
        "consignmentId": "1424107",
        "trackingCode": "15BA267C",
        "trackingUrl": "https://steadfast.com.bd/tracking/15BA267C",
        "codAmount": 1500,
        "status": "in_review"
      }
    ]
  }
  ```

### 2. Steadfast Webhook Receiver

- **Method & Path:** `POST /api/webhooks/steadfast`
- **Security:**
  - Validates `Authorization: Bearer <STEADFAST_WEBHOOK_BEARER_TOKEN>` using constant-time comparison (`crypto.timingSafeEqual`).
  - Validates `X-Signature` HMAC-SHA256 hex digest when `STEADFAST_WEBHOOK_SECRET` is configured.
- **Supported Status Sync:**
  - `in_review` → `courierStatus: 'in_review'`, `fulfillmentStatus: 'processing'`
  - `pending` → `courierStatus: 'pending'`, `fulfillmentStatus: 'processing'`
  - `delivered` / `delivered_approval_pending` → `courierStatus: 'delivered'`, `fulfillmentStatus: 'delivered'`
  - `partial_delivered` / `partial_delivered_approval_pending` → `courierStatus: 'partial_delivered'`, `fulfillmentStatus: 'delivered'`
  - `cancelled` / `cancelled_approval_pending` → `courierStatus: 'cancelled'`, `fulfillmentStatus: 'cancelled'`
  - `returned` / `unknown` → `courierStatus: 'returned'`
  - `hold` → `courierStatus: 'in_transit'`, `fulfillmentStatus: 'shipped'`
- **Idempotency:** Repeated identical webhook events update `lastTrackingUpdate` without duplicating timeline entries or overwriting unrelated payment fields.
