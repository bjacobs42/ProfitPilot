import type { Handler, HandlerEvent } from "@netlify/functions";
import { verifyWebhookSignature } from "../../src/shopify.js";
import { isoToAmsterdamDDMMYYYY } from "../../src/dates.js";
import { syncShopifyDays } from "../../src/sync.js";

const HANDLED_TOPICS = new Set([
  "orders/create",
  "orders/updated",
  "orders/cancelled",
  "refunds/create",
  "shopify_payments/dispute/create",
  "shopify_payments/dispute/update",
]);

async function processEvent(topic: string, payload: Record<string, unknown>): Promise<void> {
  // Disputes: log only for now
  if (topic.startsWith("shopify_payments/dispute")) {
    console.log(`[dispute] ${topic}:`, JSON.stringify(payload).slice(0, 400));
    return;
  }

  const dates = affectedDates(payload);
  console.log(`[webhook] ${topic} → recalculating ${dates.join(", ")}`);
  const { changes, errors } = await syncShopifyDays(dates);
  for (const c of changes) console.log(`[webhook] ${c.dateStr} ${c.field}: ${c.before} → ${c.after}`);
  if (errors.length) throw new Error(errors.join("; "));
}

// The days an event can change. For an order that is its order date plus every
// refund date, because cancelling an order also changes how its refund counts.
// For a refund event the payload is the refund itself.
export function affectedDates(payload: Record<string, unknown>): string[] {
  const refunds = Array.isArray(payload.refunds) ? payload.refunds as Array<{ created_at?: unknown }> : [];
  const stamps = [payload.created_at, ...refunds.map(r => r.created_at)];
  const dates = stamps.filter((s): s is string => typeof s === "string").map(isoToAmsterdamDDMMYYYY);
  if (dates.length === 0) throw new Error("event has no created_at");
  return [...new Set(dates)];
}

export const handler: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  const topic = event.headers["x-shopify-topic"] ?? "";
  const signature = event.headers["x-shopify-hmac-sha256"] ?? "";
  const rawBody = event.body ?? "";

  if (!HANDLED_TOPICS.has(topic)) {
    return { statusCode: 200, body: "Ignored" };
  }

  // Verify signature
  try {
    if (!verifyWebhookSignature(rawBody, signature)) {
      console.warn(`[webhook] Invalid signature for topic ${topic}`);
      return { statusCode: 401, body: "Unauthorized" };
    }
  } catch (err) {
    console.error("[webhook] Signature check error:", err);
    return { statusCode: 500, body: "Configuration error" };
  }

  // Every event recalculates whole days from Shopify and overwrites them, so
  // receiving the same event twice gives the same result. That makes it safe to
  // answer with an error on failure: Shopify then sends the event again.
  try {
    await processEvent(topic, JSON.parse(rawBody) as Record<string, unknown>);
    return { statusCode: 200, body: "OK" };
  } catch (err) {
    console.error(`[webhook] Failed processing ${topic}:`, err);
    return { statusCode: 500, body: "Processing failed" };
  }
};
