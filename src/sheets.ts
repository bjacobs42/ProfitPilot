import { google, sheets_v4 } from "googleapis";
import { withTimeout } from "./http.js";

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
// A=1 B=2 C=3 D=4 E=5 F=6 G=7 H=8 I=9 J=10 K=11 L=12 M=13 N=14 O=15 P=16 Q=17 R=18 S=19
export const COL = {
  DAY_NAME:    "A",
  DATE:        "B",
  GROSS_REV:   "C", // write: Shopify gross revenue (EUR, converted from native USD)
  REFUNDS:     "D", // write: Shopify refunds (EUR, converted from native USD)
  PCT_REFUND:  "E", // formula — never write
  NET_REV:     "F", // formula (user-managed: Gross − Refund) — never write
  COG:         "G", // formula — never write
  AD_SPEND:    "H", // write: Google Ads spend (EUR)
  GUY_FEE:     "I", // manual — never write
  TRANSACTIONS:"J", // formula (fee % of gross) — never write
  TEAM_COSTS:  "K", // manual — never write
  OPERATIONS:  "L", // formula/manual — never write
  GROSS_PROFIT:"M", // formula — never write
  NET_PROFIT:  "N", // formula — never write
  ROAS:        "O", // formula — never write
  PROFIT_PCT:  "P", // formula — never write
  COG_PCT:     "Q", // formula — never write
  BE_ROAS:     "R", // formula — never write
  COMMENTS:    "S", // manual — never write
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

const GOOGLE_TIMEOUT_MS = 20_000;

// Every Sheets and Drive call goes through this method, sign-in included. The
// library's own timeout option does not cover a connection that never answers.
class TimedGoogleAuth extends google.auth.GoogleAuth {
  override async request(...args: Parameters<InstanceType<typeof google.auth.GoogleAuth>["request"]>) {
    return withTimeout(super.request(...args), GOOGLE_TIMEOUT_MS, "Google");
  }
}

function buildAuth() {
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  const privateKey  = process.env.GOOGLE_PRIVATE_KEY;
  if (!clientEmail) throw new Error("GOOGLE_CLIENT_EMAIL is not set");
  if (!privateKey)  throw new Error("GOOGLE_PRIVATE_KEY is not set");
  return new TimedGoogleAuth({
    credentials: {
      client_email: clientEmail,
      // Netlify stores \n as a literal backslash-n in env vars
      private_key: privateKey.replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive"],
  });
}

// Cached across calls (and across warm invocations of the same function
// container) so a single invocation doesn't authenticate with Google twice
// (once for Sheets, once for Drive) — GoogleAuth/JWT clients handle their
// own token refresh internally, so reuse is safe.
let cachedAuth: ReturnType<typeof buildAuth> | undefined;
function getAuth() {
  if (!cachedAuth) cachedAuth = buildAuth();
  return cachedAuth;
}

let cachedSheets: sheets_v4.Sheets | undefined;
export async function getSheetsClient(): Promise<sheets_v4.Sheets> {
  if (!cachedSheets) cachedSheets = google.sheets({ version: "v4", auth: getAuth() });
  return cachedSheets;
}

let cachedDrive: ReturnType<typeof google.drive> | undefined;
export async function getDriveClient() {
  if (!cachedDrive) cachedDrive = google.drive({ version: "v3", auth: getAuth() });
  return cachedDrive;
}

// Lets tests and the read-only dry run supply their own clients.
export function setGoogleClients(clients: { sheets: sheets_v4.Sheets; drive: ReturnType<typeof google.drive> }) {
  cachedSheets = clients.sheets;
  cachedDrive = clients.drive;
}

// Find a spreadsheet by name via Drive search
export async function findSpreadsheetId(name: string): Promise<string | null> {
  const drive = await getDriveClient();
  const res = await drive.files.list({
    q: `name='${name}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`,
    fields: "files(id, name)",
  });
  const files = res.data.files ?? [];
  if (files.length > 1) throw new Error(`${files.length} spreadsheets are named "${name}" — rename or remove the extra ones`);
  return files[0]?.id ?? null;
}

// List worksheet tabs in a spreadsheet
export async function listSheets(sheets: sheets_v4.Sheets, spreadsheetId: string) {
  const res = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties" });
  return res.data.sheets ?? [];
}

export interface DayTotals {
  refunds: number;          // EUR — col D
  grossRevenueEur: number;  // EUR — col C
}

// Read the automated columns for drift detection during reconciliation.
export async function readDayValues(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  dayOfMonth: number,
): Promise<DayTotals> {
  const row = dayToRow(dayOfMonth);
  // Read C:D (Gross Revenue, Refunds)
  const range = `'${tabName}'!${COL.GROSS_REV}${row}:${COL.REFUNDS}${row}`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const [r] = res.data.values ?? [[]];
  const num = (v: unknown) => Number(v) || 0;
  // C=0  D=1
  return {
    grossRevenueEur: num(r?.[0]),
    refunds:         num(r?.[1]),
  };
}

// Write only the automated columns — everything else the user fills in manually or via formula.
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

  push(COL.GROSS_REV, r2(totals.grossRevenueEur));
  push(COL.REFUNDS,   r2(totals.refunds));

  if (adSpend !== undefined) {
    push(COL.AD_SPEND, r2(adSpend));
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: "RAW", data },
  });
}

// Totals-row columns that hold a =SUM(X2:X{lastDataRow}) formula in Template.
const TOTALS_SUM_COLUMNS = ["C", "D", "F", "G", "H", "I", "J", "K", "L", "M", "N"];

// Template marks its totals row with this text in column B; populateMonthDates
// replaces it with the month name.
const TOTALS_LABEL = "[month]";
const DATE_PATTERN = /^\d{2}-\d{2}-\d{4}$/;

// Number of day rows in a freshly duplicated tab: the rows between the header
// and the "[month]" totals row, all of which must hold a date. Throws when the
// layout is anything else, so a tab is never adjusted on a guess.
async function countTemplateDayRows(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
): Promise<number> {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${tabName}'!B2:B`,
  });
  const colB = (res.data.values ?? []).map(([val]) => String(val ?? ""));
  const totalsIndex = colB.indexOf(TOTALS_LABEL);
  if (totalsIndex < 0) throw new Error(`${tabName}: no "${TOTALS_LABEL}" totals row in column B`);
  if (colB.indexOf(TOTALS_LABEL, totalsIndex + 1) >= 0) throw new Error(`${tabName}: more than one "${TOTALS_LABEL}" row in column B`);
  const notDate = colB.slice(0, totalsIndex).findIndex(val => !DATE_PATTERN.test(val));
  if (notDate >= 0) throw new Error(`${tabName}: row ${notDate + 2} above the totals row holds no date`);
  return totalsIndex;
}

// Adjust the number of day rows in a newly duplicated month tab to match
// daysInMonth: deletes excess rows or inserts new ones just above the totals
// row (inheriting format from the row above), then checks the result before
// pointing the totals at the new range.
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

  const currentDataRows = await countTemplateDayRows(sheets, spreadsheetId, tabName);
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
    // (E, G, I, J, M, N, O, P, Q, R). Copy them down from the last
    // existing data row so new rows (e.g. day 31 in a 31-day month) actually
    // compute instead of sitting blank.
    requests.push({
      copyPaste: {
        source: {
          sheetId,
          startRowIndex: currentDataRows,
          endRowIndex:   currentDataRows + 1,
          startColumnIndex: 0,
          endColumnIndex: 19, // A:S
        },
        destination: {
          sheetId,
          startRowIndex: currentDataRows + 1,
          endRowIndex:   currentDataRows + 1 + diff,
          startColumnIndex: 0,
          endColumnIndex: 19, // A:S
        },
        pasteType: "PASTE_FORMULA",
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  // The totals row must now sit right below the last day. If it does not (for
  // example the insert was applied twice, as happened to Jan 2027), stop
  // before the totals are rewritten onto the wrong row.
  const lastDataRow = daysInMonth + 1;
  const totalsRow = daysInMonth + 2;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `'${tabName}'!B${totalsRow}` });
  const label = String(res.data.values?.[0]?.[0] ?? "");
  if (label !== TOTALS_LABEL) {
    throw new Error(`${tabName}: after adjusting rows the totals row is not at row ${totalsRow} (found "${label}")`);
  }

  // Inserting/deleting rows shifts the totals row itself down/up correctly,
  // but does not extend or shrink its =SUM(X2:X31) ranges — those stay
  // pinned to Template's original day count. Rewrite them to match the
  // actual month length so totals don't silently exclude/include rows.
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

  // A half-built tab is removed again, so the next run starts from Template
  // instead of skipping a tab that already exists.
  try {
    await adjustMonthRows(sheets, spreadsheetId, tabName, month, year);
    await populateMonthDates(sheets, spreadsheetId, tabName, year, month);
  } catch (err) {
    const created = (await listSheets(sheets, spreadsheetId)).find(s => s.properties?.title === tabName);
    if (created?.properties?.sheetId != null) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ deleteSheet: { sheetId: created.properties.sheetId } }] },
      }).catch(() => {});
    }
    throw new Error(`Creating tab ${tabName} failed, tab removed: ${err instanceof Error ? err.message : String(err)}`);
  }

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
