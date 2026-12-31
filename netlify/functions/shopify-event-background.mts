import type { Handler, HandlerEvent } from "@netlify/functions";
import { withRetry } from "../../src/retry.js";
import { verifyWebhookSignature } from "../../src/shopify.js";
import { syncShopifyDays } from "../../src/sync.js";

// Does the work for shopify-webhook, with up to 15 minutes instead of Shopify's
// 5 seconds. Whole days are recalculated and overwritten, so repeats are harmless.
export const handler: Handler = async (event: HandlerEvent) => {
  const body = event.body ?? "";
  if (!verifyWebhookSignature(body, event.headers["x-signature"] ?? "")) {
    console.warn("[event] Refused: invalid signature");
    return { statusCode: 401 };
  }
  const { dates } = JSON.parse(body) as { dates: string[] };

  console.log(`[event] Recalculating ${dates.join(", ")}`);
  // Throwing after the last attempt makes Netlify run the whole job again.
  await withRetry(async () => {
    const { changes, errors } = await syncShopifyDays(dates);
    for (const c of changes) console.log(`[event] ${c.dateStr} ${c.field}: ${c.before} → ${c.after}`);
    if (errors.length) {
      console.error(`[event] ERROR ${errors.join("; ")}`);
      throw new Error(errors.join("; "));
    }
  }, 3, 30_000);
  return { statusCode: 200 };
};
