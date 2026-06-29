/**
 * Sends a signed fake Shopify webhook to the local Netlify dev server.
 *
 * Usage:
 *   # Terminal 1 — start local server:
 *   npx netlify dev
 *
 *   # Terminal 2 — send a test event:
 *   npx tsx scripts/send-test-webhook.ts [topic]
 *
 * Available topics (default: orders/create):
 *   orders/create  orders/updated  orders/cancelled  refunds/create
 */

import "dotenv/config";
import { createHmac } from "crypto";

const TOPIC   = (process.argv[2] ?? "orders/create") as string;
const PORT    = process.env.PORT ?? "8888";
const URL     = `http://localhost:${PORT}/api/shopify-webhook`;
const SECRET  = process.env.SHOPIFY_WEBHOOK_SECRET ?? "";

if (!SECRET) {
  console.error("❌  SHOPIFY_WEBHOOK_SECRET is not set in .env");
  process.exit(1);
}

// Realistic fake payloads per topic
const PAYLOADS: Record<string, object> = {
  "orders/create": {
    id: 1234567890,
    created_at: new Date().toISOString(),
    cancelled_at: null,
    financial_status: "paid",
    currency: "EUR",
    total_price: "89.95",
    subtotal_price: "89.95",
    total_discounts: "0.00",
  },
  "orders/updated": {
    id: 1234567890,
    created_at: new Date().toISOString(),
    cancelled_at: null,
    financial_status: "partially_refunded",
    currency: "EUR",
    total_price: "89.95",
    subtotal_price: "89.95",
    total_discounts: "0.00",
  },
  "orders/cancelled": {
    id: 1234567890,
    created_at: new Date().toISOString(),
    cancelled_at: new Date().toISOString(),
    financial_status: "voided",
    currency: "EUR",
    total_price: "89.95",
    subtotal_price: "89.95",
    total_discounts: "0.00",
  },
  "refunds/create": {
    id: 9876543210,
    order_id: 1234567890,
    created_at: new Date().toISOString(),
    processed_at: new Date().toISOString(),
    transactions: [
      { kind: "refund", status: "success", amount: "89.95", currency: "EUR" },
    ],
  },
  "shopify_payments/dispute/create": {
    id: 111222333,
    order_id: 1234567890,
    amount: "89.95",
    currency: "EUR",
    reason: "fraudulent",
    status: "needs_response",
    created_at: new Date().toISOString(),
  },
};

const payload = PAYLOADS[TOPIC];
if (!payload) {
  console.error(`❌  Unknown topic: ${TOPIC}`);
  console.error(`   Valid: ${Object.keys(PAYLOADS).join(", ")}`);
  process.exit(1);
}

async function main() {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", SECRET).update(body, "utf8").digest("base64");

  console.log(`\nSending ${TOPIC} to ${URL}`);
  console.log(`Payload: ${body}\n`);

  const res = await fetch(URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": TOPIC,
      "x-shopify-hmac-sha256": signature,
      "x-shopify-shop-domain": process.env.SHOPIFY_STORE_DOMAIN ?? "test.myshopify.com",
    },
    body,
  });

  const text = await res.text();
  console.log(`Response: ${res.status} ${text}`);
  if (res.status === 200) {
    console.log(`\n✅  Webhook accepted — check the other terminal for processing logs\n`);
  } else {
    console.log(`\n❌  Unexpected status ${res.status}\n`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
