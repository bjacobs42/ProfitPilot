import type { sheets_v4 } from "googleapis";
import { addDays, dateRange, dayNumber, nowInAmsterdam, parseDateStr, toDateStr } from "./dates.js";
import { getAdSpendByDate } from "./googleads.js";
import { calculateDays, daysOfVoidedOrders } from "./shopify.js";
import {
  COL, createMonthTab, dayToRow, findSpreadsheetId, getSheetsClient, listSheets, monthTabName, spreadsheetName,
} from "./sheets.js";
import { ensureYearSpreadsheet } from "./year.js";

export const ADS_LOOKBACK_DAYS = 14;

// New values for one day. Fields left undefined are not touched.
export interface DayUpdate {
  dateStr: string;
  grossRevenueEur?: number;
  refunds?: number;
  adSpend?: number;
}

export interface CellChange {
  dateStr: string;
  field: "grossRevenueEur" | "refunds" | "adSpend";
  cell: string;
  before: number | null;
  after: number;
}

export interface SyncResult { changes: CellChange[]; errors: string[] }

// Column → position within the B:H block read from the sheet.
const FIELDS = [
  { field: "grossRevenueEur", col: COL.GROSS_REV, index: 1 },
  { field: "refunds",         col: COL.REFUNDS,   index: 2 },
  { field: "adSpend",         col: COL.AD_SPEND,  index: 6 },
] as const;

const SHEETS_EPOCH = dayNumber("30-12-1899");

function rowIsForDate(cell: unknown, dateStr: string): boolean {
  return typeof cell === "number"
    ? cell === dayNumber(dateStr) - SHEETS_EPOCH
    : cell === dateStr;
}

// Compares new values with a month tab. Only differing cells are returned, and
// only for rows whose own date (col B) is the right day of the right year.
export async function planMonth(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  updates: DayUpdate[],
): Promise<SyncResult> {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${tabName}'!B2:H32`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = res.data.values ?? [];
  const result: SyncResult = { changes: [], errors: [] };

  for (const update of updates) {
    const row = dayToRow(parseDateStr(update.dateStr).day);
    const values = rows[row - 2] ?? [];
    if (!rowIsForDate(values[0], update.dateStr)) {
      result.errors.push(`${update.dateStr}: row ${row} of tab ${tabName} holds a different date — not written`);
      continue;
    }
    for (const { field, col, index } of FIELDS) {
      const value = update[field];
      if (value === undefined) continue;
      const after = Math.round(value * 100) / 100;
      const raw = values[index];
      const before = typeof raw === "number" ? raw : null;
      if (before === null || Math.abs(before - after) > 0.005) {
        result.changes.push({ dateStr: update.dateStr, field, cell: `${col}${row}`, before, after });
      }
    }
  }
  return result;
}

// Writes each day to the spreadsheet of that day's own year. A problem with one
// month is reported without stopping the others.
export async function writeDays(updates: DayUpdate[]): Promise<SyncResult> {
  const result: SyncResult = { changes: [], errors: [] };
  const months = new Map<string, DayUpdate[]>();
  for (const u of updates) {
    const key = u.dateStr.slice(3);
    months.set(key, [...(months.get(key) ?? []), u]);
  }

  const sheets = await getSheetsClient();
  for (const [key, monthUpdates] of months) {
    try {
      const { year, month } = parseDateStr(monthUpdates[0].dateStr);
      const spreadsheetId = await findSpreadsheetId(spreadsheetName(year));
      if (!spreadsheetId) throw new Error(`Spreadsheet not found: ${spreadsheetName(year)}`);

      const tabName = monthTabName(month);
      const allSheets = await listSheets(sheets, spreadsheetId);
      if (!allSheets.some(s => s.properties?.title === tabName)) {
        const created = await createMonthTab(sheets, spreadsheetId, tabName, year, month, allSheets);
        if (!created) throw new Error(`Could not create tab ${tabName} in ${spreadsheetName(year)}`);
      }

      const plan = await planMonth(sheets, spreadsheetId, tabName, monthUpdates);
      result.errors.push(...plan.errors);
      if (plan.changes.length === 0) continue;
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: "RAW",
          data: plan.changes.map(c => ({ range: `'${tabName}'!${c.cell}`, values: [[c.after]] })),
        },
      });
      result.changes.push(...plan.changes);
    } catch (err) {
      result.errors.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

// Fresh Shopify totals for the given days; a day without a rate becomes an error.
export async function shopifyUpdates(dateStrs: string[]): Promise<{ updates: DayUpdate[]; errors: string[] }> {
  const totals = await calculateDays(dateStrs);
  return {
    updates: dateStrs.flatMap(dateStr => {
      const t = totals.get(dateStr);
      return t ? [{ dateStr, ...t }] : [];
    }),
    errors: dateStrs.filter(d => !totals.has(d)).map(d => `${d}: no exchange rate available — not written`),
  };
}

export async function syncShopifyDays(dateStrs: string[]): Promise<SyncResult> {
  const { updates, errors } = await shopifyUpdates([...new Set(dateStrs)]);
  const written = await writeDays(updates);
  return { changes: written.changes, errors: [...errors, ...written.errors] };
}

function report(tag: string, result: SyncResult): void {
  for (const c of result.changes) console.log(`[${tag}] ${c.dateStr} ${c.field}: ${c.before} → ${c.after}`);
  for (const e of result.errors) console.error(`[${tag}] ERROR ${e}`);
  if (result.errors.length) throw new Error(`[${tag}] finished with ${result.errors.length} error(s), see log`);
}

// Nightly: all of last month plus this month up to yesterday. On 1–31 January
// "last month" is December, which goes to the previous year's spreadsheet.
// Older days are included when an order from then was cancelled in this period,
// so a lost Shopify event cannot leave its sale behind.
export async function runNightlySync(now: Date = new Date()): Promise<void> {
  const today = nowInAmsterdam(now);
  const errors: string[] = [];

  // Next year's file is made during December, so orders placed just after
  // midnight on 1 January already have somewhere to go.
  const years = today.month === 12 ? [today.year, today.year + 1] : [today.year];
  for (const year of years) {
    try {
      await ensureYearSpreadsheet(year);
    } catch (err) {
      errors.push(`Spreadsheet for ${year}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const prev = today.month === 1
    ? { year: today.year - 1, month: 12, day: 1 }
    : { year: today.year, month: today.month - 1, day: 1 };
  const start = toDateStr(prev);
  const yesterday = addDays(toDateStr(today), -1);
  const voided = (await daysOfVoidedOrders(start)).filter(d => dayNumber(d) <= dayNumber(yesterday));
  const result = await syncShopifyDays([...dateRange(start, yesterday), ...voided]);
  report("nightly", { changes: result.changes, errors: [...errors, ...result.errors] });
}

// Twice a day: morning run ends at yesterday, afternoon run at today.
export async function runAdsSync(now: Date = new Date()): Promise<void> {
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Amsterdam", hour: "2-digit", hourCycle: "h23",
  }).format(now));
  const today = toDateStr(nowInAmsterdam(now));
  const last = hour < 12 ? addDays(today, -1) : today;
  const spend = await getAdSpendByDate(dateRange(addDays(last, 1 - ADS_LOOKBACK_DAYS), last));
  report("ads-sync", await writeDays([...spend].map(([dateStr, adSpend]) => ({ dateStr, adSpend }))));
}

