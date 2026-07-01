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

// 23:00 UTC = 01:00 Amsterdam (summer/CEST) / 00:00 Amsterdam (winter/CET)
export const config: Config = {
  schedule: "0 23 * * *",
};

export default async function handler(): Promise<void> {
  // Yesterday in Amsterdam local time
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dateStr = isoToAmsterdamDDMMYYYY(yesterday.toISOString());
  const { year, month, day } = isoToYMD(yesterday.toISOString());

  console.log(`[ads-sync] Syncing ad spend for ${dateStr}`);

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
    const adSpend = await getAdSpendForDate(dateStr);
    console.log(`[ads-sync] ${dateStr} spend: ${adSpend}`);
    await writeAdSpend(sheets, spreadsheetId, tabName, day, adSpend);
    console.log(`[ads-sync] Done`);
  } catch (err) {
    console.error(`[ads-sync] Failed:`, err);
  }
}
