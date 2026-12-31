import type { Handler, HandlerEvent } from "@netlify/functions";
import { verifyWebhookSignature } from "../../src/shopify.js";
import { affectedDates, handOff } from "../../src/events.js";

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
  console.log(`[webhook] ${topic} → handing over ${dates.join(", ")}`);
  await handOff(dates);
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

  // Shopify only waits 5 seconds, so the calculation runs in a background
  // function. An error here means the event was not handed over: Shopify then
  // sends it again. Later failures are retried by the background function.
  try {
    await processEvent(topic, JSON.parse(rawBody) as Record<string, unknown>);
    return { statusCode: 200, body: "OK" };
  } catch (err) {
    console.error(`[webhook] Failed processing ${topic}:`, err);
    return { statusCode: 500, body: "Processing failed" };
  }
};
