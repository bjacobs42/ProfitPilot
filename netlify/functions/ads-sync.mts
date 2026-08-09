import type { Config } from "@netlify/functions";
import { getAdSpendForDate } from "../../src/googleads.js";
import { isoToAmsterdamDDMMYYYY, isoToYMD } from "../../src/dates.js";
import {
  getSheetsClient,
  findSpreadsheetId,
  listSheets,
  writeAdSpend,
  spreadsheetName,
  monthTabName,
} from "../../src/sheets.js";

// Runs twice a day, 12 hours apart:
//   02:00 UTC = 03:00 Amsterdam (winter/CET) / 04:00 Amsterdam (summer/CEST) — "end of day" run for YESTERDAY,
//     with a few hours of buffer past midnight for Google Ads to finalize its reporting data
//   14:00 UTC = 15:00 Amsterdam (winter/CET) / 16:00 Amsterdam (summer/CEST) — intraday run for TODAY
export const config: Config = {
  schedule: "0 2,14 * * *",
};

// The 02:00 UTC and 14:00 UTC firings share one handler, so use the Amsterdam
// local hour at invocation time to tell which of the two runs this is —
// mornings target yesterday (end-of-day reconcile), afternoons target today.
function isMorningRunAmsterdam(): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Amsterdam",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date())
  );
  return hour < 12;
}

export default async function handler(): Promise<void> {
  const target = isMorningRunAmsterdam()
    ? new Date(Date.now() - 24 * 60 * 60 * 1000) // yesterday in Amsterdam local time
    : new Date(); // today in Amsterdam local time
  const dateStr = isoToAmsterdamDDMMYYYY(target.toISOString());
  const { year, month, day } = isoToYMD(target.toISOString());

  console.log(`[ads-sync] Syncing ad spend for ${dateStr}`);

  // Kick off the Ads fetch immediately — it has no dependency on the Sheets
  // lookup below, so let them run concurrently instead of serially.
  // Attach a no-op handler so an early return below (before we await it)
  // can't turn a rejection into an unhandled rejection; the real error still
  // surfaces at `await adSpendPromise`.
  const adSpendPromise = getAdSpendForDate(dateStr);
  adSpendPromise.catch(() => {});

  const spreadsheetId = await findSpreadsheetId(spreadsheetName(year));
  if (!spreadsheetId) {
    console.error(`[ads-sync] Spreadsheet not found for ${year}`);
    return;
  }

  const sheets = await getSheetsClient();
  const allSheets = await listSheets(sheets, spreadsheetId);
  const tabName = monthTabName(month);
  if (!allSheets.some(s => s.properties?.title === tabName)) {
    console.error(`[ads-sync] Tab not found: ${tabName}`);
    return;
  }

  try {
    const adSpend = await adSpendPromise;
    console.log(`[ads-sync] ${dateStr} spend: ${adSpend}`);
    await writeAdSpend(sheets, spreadsheetId, tabName, day, adSpend);
    console.log(`[ads-sync] Done`);
  } catch (err) {
    console.error(`[ads-sync] Failed:`, err);
  }
}
