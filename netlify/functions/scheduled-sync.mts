import type { Config } from "@netlify/functions";
import { calculateDayTotals } from "../../src/shopify.js";
import { nowInAmsterdam } from "../../src/dates.js";
import {
  getSheetsClient,
  findSpreadsheetId,
  listSheets,
  writeDayTotals,
  readDayValues,
  spreadsheetName,
  monthTabName,
  createMonthTab,
  getDriveClient,
} from "../../src/sheets.js";
import type { sheets_v4 } from "googleapis";

export const config: Config = {
  schedule: "0 4 * * *", // 06:00 Amsterdam (04:00 UTC summer / 05:00 UTC winter)
};

async function reconcileMonth(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string,
  year: number,
  month: number,
  upToDay: number,
): Promise<void> {
  console.log(`[reconcile] ${tabName} days 1–${upToDay}`);
  const results = await Promise.allSettled(
    Array.from({ length: upToDay }, (_, i) => i + 1).map(async (day) => {
      const dd = String(day).padStart(2, "0");
      const mm = String(month).padStart(2, "0");
      const dateStr = `${dd}-${mm}-${year}`;

      const [current, fresh] = await Promise.all([
        readDayValues(sheets, spreadsheetId, tabName, day),
        calculateDayTotals(dateStr),
      ]);

      const changed =
        Math.abs(current.grossRevenue - fresh.grossRevenue) > 0.01 ||
        Math.abs(current.refunds      - fresh.refunds)      > 0.01 ||
        Math.abs(current.transactions - fresh.transactions) > 0.5;

      if (changed) {
        console.log(`[reconcile] ${dateStr} drift detected — updating`);
        await writeDayTotals(sheets, spreadsheetId, tabName, day, fresh);
      }
    })
  );

  for (const r of results) {
    if (r.status === "rejected") console.error("[reconcile] day error:", r.reason);
  }
}

async function createYearSpreadsheet(year: number): Promise<string> {
  const drive = await getDriveClient();
  const name = spreadsheetName(year);
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

  const prevId = await findSpreadsheetId(spreadsheetName(year - 1));

  let newId: string;
  if (prevId) {
    const res = await drive.files.copy({
      fileId: prevId,
      requestBody: { name, ...(folderId ? { parents: [folderId] } : {}) },
    });
    newId = res.data.id!;
    console.log(`[year-create] Copied ${year - 1} → ${name} (${newId})`);
  } else {
    const sheets = await getSheetsClient();
    const res = await sheets.spreadsheets.create({
      requestBody: {
        properties: { title: name },
        sheets: [{ properties: { title: "Template", hidden: true } }],
      },
    });
    newId = res.data.spreadsheetId!;
    if (folderId) {
      await drive.files.update({
        fileId: newId,
        addParents: folderId,
        removeParents: "root",
        fields: "id, parents",
      });
    }
    console.log(`[year-create] Created blank spreadsheet: ${name} (${newId})`);
  }

  return newId;
}

export default async function handler(): Promise<void> {
  const { year, month, day } = nowInAmsterdam();
  console.log(`[scheduled-sync] Starting — ${String(day).padStart(2,"0")}-${String(month).padStart(2,"0")}-${year}`);

  if (month === 1 && day === 1) {
    const existing = await findSpreadsheetId(spreadsheetName(year));
    if (!existing) await createYearSpreadsheet(year);
  }

  const spreadsheetId = await findSpreadsheetId(spreadsheetName(year));
  if (!spreadsheetId) {
    console.error(`[scheduled-sync] Spreadsheet not found for ${year}`);
    return;
  }

  const sheets = await getSheetsClient();
  let allSheets = await listSheets(sheets, spreadsheetId);

  const currentTab = monthTabName(month);
  if (!allSheets.some(s => s.properties?.title === currentTab)) {
    await createMonthTab(sheets, spreadsheetId, currentTab, year, month, allSheets);
    allSheets = await listSheets(sheets, spreadsheetId);
  }

  const reconcileUpTo = day - 1;
  if (reconcileUpTo >= 1) {
    await reconcileMonth(sheets, spreadsheetId, currentTab, year, month, reconcileUpTo);
  }

  // Reconcile previous month in full
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear  = month === 1 ? year - 1 : year;
  const prevTab   = monthTabName(prevMonth);

  let prevSpreadsheetId = spreadsheetId;
  if (prevYear !== year) {
    prevSpreadsheetId = (await findSpreadsheetId(spreadsheetName(prevYear))) ?? spreadsheetId;
  }

  const prevAllSheets = await listSheets(sheets, prevSpreadsheetId);
  if (prevAllSheets.some(s => s.properties?.title === prevTab)) {
    const daysInPrevMonth = new Date(prevYear, prevMonth, 0).getDate();
    await reconcileMonth(sheets, prevSpreadsheetId, prevTab, prevYear, prevMonth, daysInPrevMonth);
  } else {
    console.log(`[scheduled-sync] Previous month tab ${prevTab} not found — skipping`);
  }

  console.log("[scheduled-sync] Done");
}
