import { google } from "googleapis";
import { dayNumber, toIsoDate } from "./dates.js";
import { fetchText, withTimeout } from "./http.js";
import { sleep } from "./retry.js";

const ADS_API_VERSION = "v24";
// Three attempts have to fit in the 30 seconds of a scheduled function.
const ADS_ATTEMPT_TIMEOUT_MS = 6000;

async function getAccessToken(): Promise<string> {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/adwords"],
  });
  const token = await auth.getAccessToken();
  if (!token) throw new Error("Failed to obtain Google Ads access token");
  return token;
}

interface AdRow { segments?: { date?: string }; metrics?: { costMicros?: string } }

// One row per day. Queries the account total rather than a campaign list, so
// spend of a campaign that was removed later still counts.
async function fetchAdRows(start: string, end: string): Promise<AdRow[]> {
  const customerId  = (process.env.GOOGLE_ADS_CUSTOMER_ID ?? "").replace(/-/g, "");
  const developerToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  const loginCustomerId = (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? "").replace(/-/g, "");

  if (!customerId)      throw new Error("GOOGLE_ADS_CUSTOMER_ID is not set");
  if (!developerToken)  throw new Error("GOOGLE_ADS_DEVELOPER_TOKEN is not set");
  if (!loginCustomerId) throw new Error("GOOGLE_ADS_LOGIN_CUSTOMER_ID is not set");

  const res = await fetchText(
    `https://googleads.googleapis.com/${ADS_API_VERSION}/customers/${customerId}/googleAds:search`,
    {
      method: "POST",
      headers: {
        "Authorization":     `Bearer ${await getAccessToken()}`,
        "developer-token":   developerToken,
        "Content-Type":      "application/json",
        "login-customer-id": loginCustomerId,
      },
      body: JSON.stringify({
        query: `
          SELECT segments.date, metrics.cost_micros
          FROM customer
          WHERE segments.date BETWEEN '${toIsoDate(start)}' AND '${toIsoDate(end)}'
        `,
      }),
    },
    ADS_ATTEMPT_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`Google Ads API failed: ${res.status} ${res.body}`);
  return (JSON.parse(res.body) as { results?: AdRow[] }).results ?? [];
}

// EUR spend per day. Google returning no row for a day is not the same as
// spending nothing: it is retried, and a day that stays missing is left out of
// the result (with a warning) so the value already in the sheet is kept.
export async function getAdSpendByDate(
  dateStrs: string[],
  fetchRows: typeof fetchAdRows = fetchAdRows,
  retryDelayMs = 1000,
): Promise<Map<string, number>> {
  const sorted = [...dateStrs].sort((a, b) => dayNumber(a) - dayNumber(b));
  const spend = new Map<string, number>();
  if (sorted.length === 0) return spend;

  const ATTEMPTS = 3;
  let answered = false;
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const rows = await withTimeout(fetchRows(sorted[0], sorted[sorted.length - 1]), ADS_ATTEMPT_TIMEOUT_MS, "Google Ads");
      answered = true;
      for (const dateStr of sorted) {
        const row = rows.find(r => r.segments?.date === toIsoDate(dateStr));
        if (row) spend.set(dateStr, Number(row.metrics?.costMicros ?? 0) / 1_000_000);
      }
      if (spend.size === sorted.length) return spend;
    } catch (err) {
      lastError = err;
    }
    if (attempt < ATTEMPTS) await sleep(retryDelayMs * attempt);
  }

  if (!answered) throw lastError;
  const missing = sorted.filter(d => !spend.has(d));
  console.warn(`[ads] WARNING: Google Ads returned no data for ${missing.join(", ")} after ${ATTEMPTS} attempts — existing sheet values kept`);
  return spend;
}
