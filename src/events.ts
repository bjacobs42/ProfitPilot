import { fetchText } from "./http.js";
import { isoToAmsterdamDDMMYYYY } from "./dates.js";
import { signBody } from "./shopify.js";

// Shopify allows 5 seconds for the whole request; this leaves room for startup.
const HANDOFF_TIMEOUT_MS = 3000;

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

// Starts the background job. Only the dates are passed on, never the order
// itself: that keeps customer data out and stays far below the size limit.
export async function handOff(dates: string[]): Promise<void> {
  const site = process.env.URL; // set by Netlify
  if (!site) throw new Error("URL is not set, cannot reach the background function");
  const body = JSON.stringify({ dates });
  const res = await fetchText(`${site}/.netlify/functions/shopify-event-background`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-signature": signBody(body) },
    body,
  }, HANDOFF_TIMEOUT_MS);
  if (res.status !== 202) throw new Error(`Background function did not accept the event: ${res.status}`);
}
