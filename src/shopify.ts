import { createHmac } from "crypto";
import { isoToAmsterdamDDMMYYYY, dayBoundsAmsterdam, dayNumber } from "./dates.js";
import { getUsdToEurRates } from "./currency.js";
import { fetchText, type TextResponse } from "./http.js";
import { sleep, withRetry } from "./retry.js";

const SHOPIFY_API_VERSION = "2024-10";
const SHOPIFY_TIMEOUT_MS = 20_000; // a full page of 250 orders has taken up to 9s

function shopifyBase(): string {
  const domain = process.env.SHOPIFY_STORE_DOMAIN;
  if (!domain) throw new Error("SHOPIFY_STORE_DOMAIN is not set");
  return `https://${domain}/admin/api/${SHOPIFY_API_VERSION}`;
}

function shopifyHeaders(): Record<string, string> {
  const token = process.env.SHOPIFY_ACCESS_TOKEN;
  if (!token) throw new Error("SHOPIFY_ACCESS_TOKEN is not set");
  return { "X-Shopify-Access-Token": token, "Content-Type": "application/json" };
}

// Shopify caps REST admin API calls at 2/sec per store, so every outbound call
// is serialized through this limiter regardless of caller concurrency.
let rateLimitChain: Promise<void> = Promise.resolve();
let lastShopifyCallAt = 0;
const MIN_SHOPIFY_CALL_INTERVAL_MS = 550; // ~1.8 req/s, headroom under the 2 req/s cap

function waitForShopifyRateLimitSlot(): Promise<void> {
  const slot = rateLimitChain.then(async () => {
    const wait = Math.max(0, lastShopifyCallAt + MIN_SHOPIFY_CALL_INTERVAL_MS - Date.now());
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastShopifyCallAt = Date.now();
  });
  rateLimitChain = slot;
  return slot;
}

async function shopifyFetch(url: string, attempt = 0): Promise<TextResponse> {
  const res = await withRetry(async () => {
    await waitForShopifyRateLimitSlot();
    const r = await fetchText(url, { headers: shopifyHeaders() }, SHOPIFY_TIMEOUT_MS);
    if (r.status >= 500) throw new Error(`Shopify request failed: ${r.status}`);
    return r;
  });

  if (res.status === 429 && attempt < 3) {
    await sleep(parseFloat(res.headers.get("Retry-After") ?? "1") * 1000);
    return shopifyFetch(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`Shopify request failed: ${res.status} ${res.body}`);
  return res;
}

export interface ShopifyTransaction {
  kind: string;
  status: string;
  amount: string;
}

export interface ShopifyRefund {
  id: number;
  created_at: string;
  transactions?: ShopifyTransaction[];
}

export interface ShopifyFulfillment {
  status: string;                   // "success", "cancelled", …
  shipment_status?: string | null;  // carrier status, when Shopify knows it
}

export interface ShopifyOrder {
  id: number;
  name: string;
  created_at: string;
  cancelled_at: string | null;
  financial_status: string;
  total_price: string;              // USD (store currency)
  refunds?: ShopifyRefund[];
  fulfillments?: ShopifyFulfillment[];
}

export interface DayShopifyData {
  refunds: number;          // EUR at the refund date's rate — col D
  grossRevenueEur: number;  // EUR at the order date's rate — col C
}

const ORDER_FIELDS = "id,name,created_at,cancelled_at,financial_status,total_price,refunds,fulfillments";

// Fetches every page of an order query by following Shopify's Link header.
async function fetchAllOrders(params: Record<string, string>): Promise<ShopifyOrder[]> {
  const first = new URL(`${shopifyBase()}/orders.json`);
  for (const [k, v] of Object.entries({ status: "any", limit: "250", fields: ORDER_FIELDS, ...params })) {
    first.searchParams.set(k, v);
  }
  const orders: ShopifyOrder[] = [];
  let url: string | undefined = first.toString();
  while (url) {
    const res = await shopifyFetch(url);
    orders.push(...(JSON.parse(res.body) as { orders: ShopifyOrder[] }).orders);
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
  }
  return orders;
}

// All orders that can affect the given days: those created on them, plus any
// order of any age refunded on them. A refund always bumps the order's
// updated_at, so "updated since the first day" cannot miss one. Filtering on the
// two refunded statuses keeps this to a couple of small pages instead of every
// order touched since — fast enough for a webhook, even for an old day.
async function fetchOrdersAffecting(dateStrs: string[]): Promise<ShopifyOrder[]> {
  const days = [...new Set(dateStrs)].sort((a, b) => dayNumber(a) - dayNumber(b));

  const runs: string[][] = [];
  for (const d of days) {
    const run = runs[runs.length - 1];
    if (run && dayNumber(d) === dayNumber(run[run.length - 1]) + 1) run.push(d);
    else runs.push([d]);
  }

  const updated_at_min = dayBoundsAmsterdam(days[0]).start;
  const batches = await Promise.all([
    ...runs.map(run => fetchAllOrders({
      created_at_min: dayBoundsAmsterdam(run[0]).start,
      created_at_max: dayBoundsAmsterdam(run[run.length - 1]).end,
    })),
    fetchAllOrders({ updated_at_min, financial_status: "refunded" }),
    fetchAllOrders({ updated_at_min, financial_status: "partially_refunded" }),
  ]);
  return [...new Map(batches.flat().map(o => [o.id, o])).values()];
}

// Orders whose parcel really left the warehouse although the shipment was later
// cancelled in Shopify. Shopify data cannot tell these from a label that was
// never used, so confirmed cases (checked with the supplier) are listed here.
const SHIPPED_DESPITE_CANCELLED_SHIPMENT = new Set([
  "#BJ1268", // delivered 08-09-2026 according to CJ
]);

const NOT_YET_MOVING = new Set(["label_purchased", "label_printed", "confirmed", "ready_for_pickup"]);

function hasShipped(order: ShopifyOrder): boolean {
  if (SHIPPED_DESPITE_CANCELLED_SHIPMENT.has(order.name)) return true;
  return (order.fulfillments ?? []).some(f =>
    f.shipment_status
      ? !NOT_YET_MOVING.has(f.shipment_status) || f.status === "success"
      : !["cancelled", "error", "failure"].includes(f.status));
}

function refundAmount(refund: ShopifyRefund): number {
  return (refund.transactions ?? [])
    .filter(t => t.kind === "refund" && t.status === "success")
    .reduce((sum, t) => sum + parseFloat(t.amount), 0);
}

// True when a cancelled order should leave no trace in the sheet: nothing
// shipped and all money returned (or never received). Its sale and its refund
// are both left out, so no product cost is calculated for it.
export function isVoidSale(order: ShopifyOrder): boolean {
  if (order.cancelled_at === null) return false;
  if (["voided", "pending", "authorized", "expired"].includes(order.financial_status)) return true;
  if (hasShipped(order)) return false;
  const refunded = (order.refunds ?? []).reduce((sum, r) => sum + refundAmount(r), 0);
  return refunded >= parseFloat(order.total_price) - 0.005;
}

// Sale and refund days of orders voided since the given day. Cancelling can undo
// a sale from any earlier month, so these days need recalculating even when they
// are older than the period being synced.
export async function daysOfVoidedOrders(sinceDateStr: string): Promise<string[]> {
  const orders = await fetchAllOrders({ status: "cancelled", updated_at_min: dayBoundsAmsterdam(sinceDateStr).start });
  return orders.filter(isVoidSale)
    .flatMap(o => [o.created_at, ...(o.refunds ?? []).map(r => r.created_at)])
    .map(isoToAmsterdamDDMMYYYY);
}

// USD totals for one Amsterdam day.
export function dayTotalsUsd(orders: ShopifyOrder[], dateStr: string): { gross: number; refunds: number } {
  let gross = 0;
  let refunds = 0;
  for (const order of orders) {
    if (isVoidSale(order)) continue;
    if (isoToAmsterdamDDMMYYYY(order.created_at) === dateStr) gross += parseFloat(order.total_price);
    for (const refund of order.refunds ?? []) {
      if (isoToAmsterdamDDMMYYYY(refund.created_at) === dateStr) refunds += refundAmount(refund);
    }
  }
  return { gross, refunds };
}

// EUR totals per day. Always recalculated from scratch, so repeating it is
// harmless. A day without an exchange rate is absent from the result.
export async function calculateDays(dateStrs: string[]): Promise<Map<string, DayShopifyData>> {
  const result = new Map<string, DayShopifyData>();
  if (dateStrs.length === 0) return result;
  const [orders, rates] = await Promise.all([fetchOrdersAffecting(dateStrs), getUsdToEurRates(dateStrs)]);
  for (const dateStr of dateStrs) {
    const rate = rates.get(dateStr);
    if (rate === undefined) continue;
    const usd = dayTotalsUsd(orders, dateStr);
    result.set(dateStr, { grossRevenueEur: usd.gross * rate, refunds: usd.refunds * rate });
  }
  return result;
}

// Verify Shopify webhook HMAC signature
export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  return signBody(rawBody) === signature;
}

export function signBody(rawBody: string): string {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret) throw new Error("SHOPIFY_WEBHOOK_SECRET is not set");
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
}
