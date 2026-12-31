import type { Handler, HandlerEvent } from "@netlify/functions";
import { getAdSpendByDate } from "../../src/googleads.js";
import { dateRange, dayNumber, nowInAmsterdam, toDateStr } from "../../src/dates.js";
import { shopifyUpdates, writeDays, type DayUpdate } from "../../src/sync.js";

interface SyncRequest {
  secret: string;
  startDate: string; // YYYY-MM-DD from the date picker
  endDate: string;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

export const handler: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  let body: Partial<SyncRequest>;
  try {
    body = JSON.parse(event.body ?? "{}");
  } catch {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { secret, startDate, endDate } = body;

  // Without a password anyone who finds this address could rewrite the sheet, so
  // a blank one is only accepted by the local app (`netlify dev` sets NETLIFY_DEV).
  const expected = process.env.MANUAL_SYNC_SECRET?.trim() ? process.env.MANUAL_SYNC_SECRET : "";
  if (!expected && process.env.NETLIFY_DEV !== "true") {
    console.error("[manual-sync] Refused: MANUAL_SYNC_SECRET is not set");
    return { statusCode: 503, headers: JSON_HEADERS, body: JSON.stringify({ error: "Manual sync is disabled: no password is configured." }) };
  }
  if ((secret ?? "") !== expected) {
    return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: "Unauthorized" }) };
  }

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!startDate || !endDate || !dateRe.test(startDate) || !dateRe.test(endDate)) {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Dates must be in YYYY-MM-DD format." }) };
  }
  if (startDate > endDate) {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Start date must be on or before end date." }) };
  }

  const fromIso = (iso: string) => iso.split("-").reverse().join("-");
  const today = toDateStr(nowInAmsterdam());
  const dates = dateRange(fromIso(startDate), fromIso(endDate)).filter(d => dayNumber(d) <= dayNumber(today));

  const errors: string[] = [];
  const updates = new Map<string, DayUpdate>(dates.map(dateStr => [dateStr, { dateStr }]));

  // Shopify and Google Ads are independent: one failing must not block the other.
  const [shopify, ads] = await Promise.allSettled([shopifyUpdates(dates), getAdSpendByDate(dates)]);
  if (shopify.status === "fulfilled") {
    errors.push(...shopify.value.errors);
    for (const u of shopify.value.updates) updates.set(u.dateStr, u);
  } else {
    errors.push(`Shopify: ${String(shopify.reason)}`);
  }
  if (ads.status === "fulfilled") {
    for (const dateStr of dates) {
      const adSpend = ads.value.get(dateStr);
      if (adSpend === undefined) errors.push(`${dateStr}: no Google Ads data — existing ad spend kept`);
      else updates.get(dateStr)!.adSpend = adSpend;
    }
  } else {
    errors.push(`Google Ads: ${String(ads.reason)}`);
  }

  const result = await writeDays([...updates.values()]);
  errors.push(...result.errors);
  for (const e of errors) console.error(`[manual-sync] ${e}`);

  return {
    statusCode: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ updated: new Set(result.changes.map(c => c.dateStr)).size, errors }),
  };
};
