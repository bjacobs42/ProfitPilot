import { google, sheets_v4 } from "googleapis";

// Dutch month names used as worksheet tab names
const MONTH_TABS = [
  "Jan", "Feb", "Mrt", "Apr", "Mei", "Jun",
  "Jul", "Aug", "Sep", "Okt", "Nov", "Dec",
];

// Full Dutch month names used in cell A1 and the totals row
const MONTH_NAMES_FULL = [
  "Januari", "Februari", "Maart", "April", "Mei", "Juni",
  "Juli", "Augustus", "September", "Oktober", "November", "December",
];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Column indices (1-based, matching the CSV layout)
// A=1 B=2 C=3 D=4 E=5 F=6 G=7 H=8 I=9 J=10 K=11 ...
export const COL = {
  DAY_NAME:    "A",
  DATE:        "B",
  GROSS_REV:   "C", // write: Shopify gross revenue (EUR)
  REFUNDS:     "D", // write: Shopify refunds (EUR)
  PCT_REFUND:  "E", // formula — never write
  USD_NET_REV: "F", // write: Shopify net revenue (USD)
  NET_REV:     "G", // write: Shopify net revenue (EUR)
  COG:         "H", // formula — never write
  AD_SPEND:    "I", // write: Google Ads spend (EUR)
  GUY_FEE:     "J", // manual — never write
  TRANSACTIONS:"K", // write: Shopify order count
  TEAM_COSTS:  "L", // manual — never write
  OPERATIONS:  "M", // formula/manual — never write
  GROSS_PROFIT:"N", // formula — never write
  NET_PROFIT:  "O", // formula — never write
  ROAS:        "P", // formula — never write
  PROFIT_PCT:  "Q", // formula — never write
  COG_PCT:     "R", // formula — never write
  BE_ROAS:     "S", // formula — never write
  COMMENTS:    "T", // manual — never write
} as const;

// Row 2 = day 1, row 3 = day 2, etc.
export function dayToRow(dayOfMonth: number): number {
  return dayOfMonth + 1;
}

export function monthTabName(month: number): string {
  return MONTH_TABS[month - 1];
}

export function spreadsheetName(year: number): string {
  const prefix = process.env.SPREADSHEET_NAME_PREFIX ?? "BJ Profit Sheet";
  return `${prefix} ${year}`;
}

function getAuth() {
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  const privateKey  = process.env.GOOGLE_PRIVATE_KEY;
  if (!clientEmail) throw new Error("GOOGLE_CLIENT_EMAIL is not set");
  if (!privateKey)  throw new Error("GOOGLE_PRIVATE_KEY is not set");
  return new google.auth.GoogleAuth({
    credentials: {
      client_email: clientEmail,
      // Netlify stores \n as a literal backslash-n in env vars
      private_key: privateKey.replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive"],
  });
}

export async function getSheetsClient(): Promise<sheets_v4.Sheets> {
  const auth = getAuth();
  return google.sheets({ version: "v4", auth });
}

export async function getDriveClient() {
  const auth = getAuth();
  return google.drive({ version: "v3", auth });
}

// Find a spreadsheet by name via Drive search
export async function findSpreadsheetId(name: string): Promise<string | null> {
  const drive = await getDriveClient();
  const res = await drive.files.list({
    q: `name='${name}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`,
    fields: "files(id, name)",
  });
  return res.data.files?.[0]?.id ?? null;
}

// List worksheet tabs in a spreadsheet
export async function listSheets(sheets: sheets_v4.Sheets, spreadsheetId: string) {
  const res = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties" });
  return res.data.sheets ?? [];
}

export interface DayTotals {
  refunds: number;        // EUR — col D
  usdNetRevenue: number;  // USD — col F
}

// Read the automated columns for drift detection during reconciliation.
export async function readDayValues(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  dayOfMonth: number,
): Promise<DayTotals> {
  const row = dayToRow(dayOfMonth);
  // Read D:F (Refunds, %Refund formula, USD Net Revenue)
  const range = `'${tabName}'!${COL.REFUNDS}${row}:${COL.USD_NET_REV}${row}`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const [r] = res.data.values ?? [[]];
  const num = (v: unknown) => Number(v) || 0;
  // D=0  E=1 (formula, skip)  F=2
  return {
    refunds:       num(r?.[0]),
    usdNetRevenue: num(r?.[2]),
  };
}

// Write only the three automated columns — everything else the user fills in manually.
export async function writeDayTotals(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  dayOfMonth: number,
  totals: DayTotals,
  adSpend?: number,
): Promise<void> {
  const row = dayToRow(dayOfMonth);

  const data: sheets_v4.Schema$ValueRange[] = [];
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const push = (col: string, value: number) =>
    data.push({ range: `'${tabName}'!${col}${row}`, values: [[value]] });

  push(COL.REFUNDS,     r2(totals.refunds));
  push(COL.USD_NET_REV, r2(totals.usdNetRevenue));

  if (adSpend !== undefined) {
    push(COL.AD_SPEND, r2(adSpend));
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: "RAW", data },
  });
}

// Write only the Ad Spend column (I) for one day — does not touch any Shopify columns.
export async function writeAdSpend(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  dayOfMonth: number,
  adSpend: number,
): Promise<void> {
  const row = dayToRow(dayOfMonth);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "RAW",
      data: [{ range: `'${tabName}'!${COL.AD_SPEND}${row}`, values: [[r2(adSpend)]] }],
    },
  });
}

// Totals-row columns that hold a =SUM(X2:X{lastDataRow}) formula in Template.
const TOTALS_SUM_COLUMNS = ["C", "D", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O"];

// Adjust the number of data rows in a newly duplicated month tab to match
// daysInMonth. Detects current row count by scanning column B for date values,
// then deletes excess rows or inserts new ones (inheriting format from the row
// above) so the sheet has exactly the right structure before dates are written.
export async function adjustMonthRows(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  month: number,
  year: number,
): Promise<void> {
  const daysInMonth = new Date(year, month, 0).getDate();

  // Resolve the numeric sheetId for this tab
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties" });
  const sheetId = meta.data.sheets
    ?.find(s => s.properties?.title === tabName)
    ?.properties?.sheetId;
  if (sheetId == null) throw new Error(`Tab not found: ${tabName}`);

  // Detect current data row count by scanning col B from row 2 downward.
  // Track the furthest matching row instead of stopping at the first gap —
  // a stray blank row before the totals row must not be mistaken for the
  // end of the data range.
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${tabName}'!B2:B`,
  });
  const datePattern = /^\d{2}-\d{2}-\d{4}$/;
  const colB = res.data.values ?? [];
  let currentDataRows = 0;
  colB.forEach(([val], i) => {
    if (datePattern.test(val ?? "")) currentDataRows = i + 1;
  });

  const diff = daysInMonth - currentDataRows;
  if (diff === 0) return;

  const requests: sheets_v4.Schema$Request[] = [];

  if (diff < 0) {
    // Delete the excess rows that sit just before the totals row.
    // Sheet row indices are 0-based: header = 0, day 1 = 1, day N = N.
    requests.push({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: daysInMonth + 1,   // first row to remove (0-based)
          endIndex:   currentDataRows + 1, // exclusive
        },
      },
    });
  } else {
    // Insert rows just before the totals row, inheriting format from the row above.
    requests.push({
      insertDimension: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: currentDataRows + 1,
          endIndex:   currentDataRows + 1 + diff,
        },
        inheritFromBefore: true,
      },
    });
    // inheritFromBefore only copies formatting, not the per-row formulas
    // (C, E, G, H, J, K, N, O, P, Q, R, S). Copy them down from the last
    // existing data row so new rows (e.g. day 31 in a 31-day month) actually
    // compute instead of sitting blank.
    requests.push({
      copyPaste: {
        source: {
          sheetId,
          startRowIndex: currentDataRows,
          endRowIndex:   currentDataRows + 1,
          startColumnIndex: 0,
          endColumnIndex: 20, // A:T
        },
        destination: {
          sheetId,
          startRowIndex: currentDataRows + 1,
          endRowIndex:   currentDataRows + 1 + diff,
          startColumnIndex: 0,
          endColumnIndex: 20,
        },
        pasteType: "PASTE_FORMULA",
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  // Inserting/deleting rows shifts the totals row itself down/up correctly,
  // but does not extend or shrink its =SUM(X2:X31) ranges — those stay
  // pinned to Template's original day count. Rewrite them to match the
  // actual month length so totals don't silently exclude/include rows.
  const lastDataRow = daysInMonth + 1;
  const totalsRow = daysInMonth + 2;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: TOTALS_SUM_COLUMNS.map(col => ({
        range: `'${tabName}'!${col}${totalsRow}`,
        values: [[`=SUM(${col}2:${col}${lastDataRow})`]],
      })),
    },
  });
}

// Create a new month tab by duplicating the Template, then immediately fix its
// row count and populate day names and dates. Returns false if Template is missing.
export async function createMonthTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  year: number,
  month: number,
  allSheets: sheets_v4.Schema$Sheet[],
): Promise<boolean> {
  const template = allSheets.find(s => s.properties?.title === "Template");
  if (!template?.properties?.sheetId) {
    console.error("[month-create] Template tab not found");
    return false;
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        duplicateSheet: {
          sourceSheetId: template.properties.sheetId,
          insertSheetIndex: allSheets.length,
          newSheetName: tabName,
        },
      }],
    },
  });

  await adjustMonthRows(sheets, spreadsheetId, tabName, month, year);
  await populateMonthDates(sheets, spreadsheetId, tabName, year, month);

  console.log(`[month-create] Created and populated tab: ${tabName}`);
  return true;
}

// Write day names (col A), dates (col B), the month title (A1), and the
// totals-row label after adjustMonthRows has set the correct row count.
export async function populateMonthDates(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  year: number,
  month: number,
): Promise<void> {
  const daysInMonth = new Date(year, month, 0).getDate();
  const monthName = MONTH_NAMES_FULL[month - 1];

  const dayNameValues: string[][] = [];
  const dateValues: string[][] = [];

  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month - 1, day);
    dayNameValues.push([WEEKDAYS[date.getDay()]]);
    const dd = String(day).padStart(2, "0");
    const mm = String(month).padStart(2, "0");
    dateValues.push([`${dd}-${mm}-${year}`]);
  }

  const lastDataRow = daysInMonth + 1; // 1-based sheet row of the last day
  const totalsRow   = daysInMonth + 2;

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      // USER_ENTERED (not RAW) so Sheets parses the DD-MM-YYYY strings into real
      // Date-typed cells matching Template — RAW stores them as literal text,
      // which Sheets then flags as forced-text (leading apostrophe) since they
      // look like dates.
      valueInputOption: "USER_ENTERED",
      data: [
        { range: `'${tabName}'!A1`,                    values: [[monthName]] },
        { range: `'${tabName}'!A2:A${lastDataRow}`,    values: dayNameValues },
        { range: `'${tabName}'!B2:B${lastDataRow}`,    values: dateValues },
        { range: `'${tabName}'!B${totalsRow}`,         values: [[monthName]] },
      ],
    },
  });
}
