import type { Handler, HandlerEvent } from "@netlify/functions";
import { verifyWebhookSignature, calculateDayTotals } from "../../src/shopify.js";
import { isoToAmsterdamDDMMYYYY, isoToYMD } from "../../src/dates.js";
import {
  getSheetsClient,
  findSpreadsheetId,
  listSheets,
  writeDayTotals,
  createMonthTab,
  spreadsheetName,
  monthTabName,
} from "../../src/sheets.js";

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

  // Determine the affected date
  let isoDate: string;
  if (topic === "refunds/create") {
    isoDate = String(payload.created_at ?? payload.processed_at ?? new Date().toISOString());
  } else {
    isoDate = String(payload.created_at ?? new Date().toISOString());
  }

  const dateStr = isoToAmsterdamDDMMYYYY(isoDate);
  const { year, month, day } = isoToYMD(isoDate);

  console.log(`[webhook] ${topic} → recalculating ${dateStr}`);

  // Kick off the Shopify fetch immediately — it has no dependency on the
  // Sheets lookup below, so let them run concurrently instead of serially.
  // Attach a no-op handler so an early return below (before we await it)
  // can't turn a rejection into an unhandled rejection; the real error still
  // surfaces at `await totalsPromise`.
  const totalsPromise = calculateDayTotals(dateStr);
  totalsPromise.catch(() => {});

  // Find the spreadsheet for this year
  const sheetName = spreadsheetName(year);
  const spreadsheetId = await findSpreadsheetId(sheetName);
  if (!spreadsheetId) {
    console.error(`Spreadsheet not found: ${sheetName}`);
    return;
  }

  const sheets = await getSheetsClient();
  let allSheets = await listSheets(sheets, spreadsheetId);
  const tabName = monthTabName(month);
  if (!allSheets.some(s => s.properties?.title === tabName)) {
    const created = await createMonthTab(sheets, spreadsheetId, tabName, year, month, allSheets);
    if (!created) return;
    allSheets = await listSheets(sheets, spreadsheetId);
  }

  const totals = await totalsPromise;
  console.log(`[webhook] ${dateStr} totals:`, totals);

  await writeDayTotals(sheets, spreadsheetId, tabName, day, totals);
  console.log(`[webhook] Updated row for ${dateStr}`);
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

  // Respond to Shopify immediately; process async
  // Netlify background functions would be ideal here, but we process inline
  // within the 10s window. Recalculation is a single Shopify API call + one
  // batchUpdate, so this fits comfortably.
  const payload = JSON.parse(rawBody) as Record<string, unknown>;

  try {
    await processEvent(topic, payload);
    return { statusCode: 200, body: "OK" };
  } catch (err) {
    console.error(`[webhook] Failed processing ${topic}:`, err);
    // Return 200 to prevent Shopify from retrying unrecoverable errors.
    // Legitimate transient failures will be caught by daily reconciliation.
    return { statusCode: 200, body: "Logged" };
  }
};
