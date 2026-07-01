import type { Handler, HandlerEvent } from "@netlify/functions";
import { calculateDayTotals } from "../../src/shopify.js";
import { getAdSpendForDate } from "../../src/googleads.js";
import {
  getSheetsClient,
  findSpreadsheetId,
  listSheets,
  writeDayTotals,
  createMonthTab,
  spreadsheetName,
  monthTabName,
} from "../../src/sheets.js";

interface SyncRequest {
  secret: string;
  startDate: string; // YYYY-MM-DD from the date picker
  endDate: string;
}

interface MonthGroup {
  year: number;
  month: number;
  days: number[];
}

function parseDateInput(input: string): { year: number; month: number; day: number } {
  const [yyyy, mm, dd] = input.split("-").map(Number);
  return { year: yyyy, month: mm, day: dd };
}

function groupByMonth(
  start: { year: number; month: number; day: number },
  end:   { year: number; month: number; day: number },
): MonthGroup[] {
  const groups: MonthGroup[] = [];
  let cur = { year: start.year, month: start.month };

  while (cur.year < end.year || (cur.year === end.year && cur.month <= end.month)) {
    const isFirstMonth = cur.year === start.year && cur.month === start.month;
    const isLastMonth  = cur.year === end.year   && cur.month === end.month;
    const startDay = isFirstMonth ? start.day : 1;
    const endDay   = isLastMonth  ? end.day   : new Date(cur.year, cur.month, 0).getDate();

    groups.push({
      year:  cur.year,
      month: cur.month,
      days:  Array.from({ length: endDay - startDay + 1 }, (_, i) => startDay + i),
    });

    cur.month++;
    if (cur.month > 12) { cur.month = 1; cur.year++; }
  }

  return groups;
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

  const expected = process.env.MANUAL_SYNC_SECRET;
  if (secret !== expected) {
    return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: "Unauthorized" }) };
  }

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!startDate || !endDate || !dateRe.test(startDate) || !dateRe.test(endDate)) {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Dates must be in YYYY-MM-DD format." }) };
  }
  if (startDate > endDate) {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Start date must be on or before end date." }) };
  }

  const start  = parseDateInput(startDate);
  const end    = parseDateInput(endDate);
  const groups = groupByMonth(start, end);

  const sheets = await getSheetsClient();
  let updated = 0;
  const errors: string[] = [];

  for (const group of groups) {
    const sheetName = spreadsheetName(group.year);
    const spreadsheetId = await findSpreadsheetId(sheetName);
    if (!spreadsheetId) {
      errors.push(`Spreadsheet not found: ${sheetName}`);
      continue;
    }

    let allSheets = await listSheets(sheets, spreadsheetId);
    const tabName = monthTabName(group.month);
    if (!allSheets.some(s => s.properties?.title === tabName)) {
      const created = await createMonthTab(sheets, spreadsheetId, tabName, group.year, group.month, allSheets);
      if (!created) {
        errors.push(`Could not create tab: ${tabName} in ${sheetName}`);
        continue;
      }
      allSheets = await listSheets(sheets, spreadsheetId);
    }

    for (const day of group.days) {
      try {
        const dd = String(day).padStart(2, "0");
        const mm = String(group.month).padStart(2, "0");
        const dateStr = `${dd}-${mm}-${group.year}`;
        const [totals, adSpend] = await Promise.all([
          calculateDayTotals(dateStr),
          getAdSpendForDate(dateStr),
        ]);
        await writeDayTotals(sheets, spreadsheetId, tabName, day, totals, adSpend);
        updated++;
      } catch (err) {
        errors.push(String(err));
      }
    }
  }

  return {
    statusCode: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ updated, errors }),
  };
};
