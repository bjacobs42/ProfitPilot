import { createHmac } from "crypto";
import { isoToAmsterdamDDMMYYYY, isoToYMD, dayBoundsAmsterdam } from "./dates.js";
import { getUsdToEurRate } from "./currency.js";

export { isoToAmsterdamDDMMYYYY as isoDateToDDMMYYYY, isoToYMD as isoDateToYMD };

const SHOPIFY_API_VERSION = "2024-10";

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

async function shopifyGet(path: string, params: Record<string, string> = {}, attempt = 0): Promise<unknown> {
  const url = new URL(`${shopifyBase()}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: shopifyHeaders() });

  if (res.status === 429 && attempt < 3) {
    const retryAfter = parseInt(res.headers.get("Retry-After") ?? "1", 10);
    await new Promise(r => setTimeout(r, retryAfter * 1000));
    return shopifyGet(path, params, attempt + 1);
  }

  if (!res.ok) throw new Error(`Shopify ${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

export interface ShopifyOrder {
  id: number;
  created_at: string;
  cancelled_at: string | null;
  financial_status: string;
  currency: string;
  total_price: string;            // order currency
  total_price_usd?: string;       // USD equivalent (from presentment)
  subtotal_price: string;
  total_discounts: string;
  total_refunds?: string;         // not in order object; computed from refunds
  transactions?: ShopifyTransaction[];
}

export interface ShopifyTransaction {
  kind: string;
  status: string;
  amount: string;
  currency: string;
}

export interface ShopifyRefund {
  id: number;
  order_id: number;
  created_at: string;
  transactions: ShopifyTransaction[];
}

export interface DayShopifyData {
  refunds: number;          // EUR — converted from native USD via live daily FX rate — written to col D
  grossRevenueEur: number;  // EUR gross order revenue — converted from native USD via live daily FX rate — written to col C. Net Revenue (col F) is a user-managed formula (Gross − Refund), not written here.
}


// Fetch all orders for a given Amsterdam-local date ("DD-MM-YYYY")
async function fetchOrdersForDate(dateStr: string): Promise<ShopifyOrder[]> {
  const { start, end } = dayBoundsAmsterdam(dateStr);
  const orders: ShopifyOrder[] = [];
  let pageInfo: string | null = null;

  do {
    const params: Record<string, string> = {
      status: "any",
      created_at_min: start,
      created_at_max: end,
      limit: "250",
      fields: "id,created_at,cancelled_at,financial_status,currency,total_price,subtotal_price,total_discounts",
    };
    if (pageInfo) {
      params.page_info = pageInfo;
      delete params.created_at_min;
      delete params.created_at_max;
    }
    const data = await shopifyGet("/orders.json", params) as { orders: ShopifyOrder[] };
    orders.push(...data.orders);
    pageInfo = null; // Shopify cursor pagination would come from Link header; simplified here
  } while (pageInfo);

  return orders;
}

// Fetch refunds created on a given Amsterdam-local date
async function fetchRefundsForDate(dateStr: string): Promise<ShopifyRefund[]> {
  const [dd, mm, yyyy] = dateStr.split("-");
  // Use plain UTC dates to avoid parsing the offset-bearing string from dayBoundsAmsterdam.
  // The refund filter uses isoToAmsterdamDDMMYYYY, so timezone accuracy is preserved there.
  const dayEnd = new Date(`${yyyy}-${mm}-${dd}T23:59:59Z`);
  const windowEnd   = dayEnd.toISOString();
  const windowStart = new Date(dayEnd.getTime() - 60 * 24 * 60 * 60 * 1000).toISOString();

  const data = await shopifyGet("/orders.json", {
    status: "any",
    created_at_min: windowStart,
    created_at_max: windowEnd,
    limit: "250",
    fields: "id,refunds",
  }) as { orders: Array<{ id: number; refunds: ShopifyRefund[] }> };

  const refunds: ShopifyRefund[] = [];
  for (const order of data.orders) {
    for (const refund of order.refunds ?? []) {
      // Only include refunds created on our target date
      const refundDate = isoToAmsterdamDDMMYYYY(refund.created_at);
      if (refundDate === dateStr) refunds.push(refund);
    }
  }
  return refunds;
}

export async function calculateDayTotals(dateStr: string): Promise<DayShopifyData> {
  const [orders, refunds] = await Promise.all([
    fetchOrdersForDate(dateStr),
    fetchRefundsForDate(dateStr),
  ]);

  // Store currency is USD — total_price is native USD, converted to EUR below.
  const grossRevenue = orders
    .filter(o => o.cancelled_at === null)
    .reduce((sum, o) => sum + parseFloat(o.total_price), 0);

  const refundTotal = refunds.reduce((sum, r) => {
    return sum + (r.transactions ?? [])
      .filter(t => t.kind === "refund" && t.status === "success")
      .reduce((s, t) => s + parseFloat(t.amount), 0);
  }, 0);

  // Ad Spend (col H) is always EUR (Google Ads account currency), so convert
  // Shopify's native USD to EUR here to keep ROAS/profit formulas consistent.
  const rate = await getUsdToEurRate();

  return {
    refunds:         refundTotal * rate,
    grossRevenueEur: grossRevenue * rate,
  };
}

// Verify Shopify webhook HMAC signature
export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret) throw new Error("SHOPIFY_WEBHOOK_SECRET is not set");
  const computed = createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  return computed === signature;
}
