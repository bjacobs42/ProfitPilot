/**
 * Shows what a sync would change, without writing anything.
 *
 * Usage:  npm run dry-run -- 2026-08-01 2026-12-31 [--json]
 *
 * Uses the same calculation and comparison code as the live sync, but signs in
 * to Google with read-only permissions, so it cannot modify a spreadsheet.
 */

import "dotenv/config";
import { google } from "googleapis";
import { dateRange } from "../src/dates.js";
import { getAdSpendByDate } from "../src/googleads.js";
import { findSpreadsheetId, getSheetsClient, monthTabName, setGoogleClients, spreadsheetName } from "../src/sheets.js";
import { planMonth, shopifyUpdates, type CellChange } from "../src/sync.js";

async function main() {
  const [start, end] = process.argv.slice(2).filter(a => !a.startsWith("--"));
  if (!start || !end) throw new Error("Usage: npm run dry-run -- YYYY-MM-DD YYYY-MM-DD [--json]");
  const flip = (iso: string) => iso.split("-").reverse().join("-");
  const dates = dateRange(flip(start), flip(end));

  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    },
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/drive.readonly",
    ],
  });
  setGoogleClients({ sheets: google.sheets({ version: "v4", auth }), drive: google.drive({ version: "v3", auth }) });

  const [shopify, ads] = await Promise.all([shopifyUpdates(dates), getAdSpendByDate(dates)]);
  const updates = new Map(dates.map(d => [d, { dateStr: d, adSpend: ads.get(d) }]));
  for (const u of shopify.updates) updates.set(u.dateStr, { ...updates.get(u.dateStr)!, ...u });

  const changes: CellChange[] = [];
  const errors = [...shopify.errors];
  const sheets = await getSheetsClient();
  for (const month of new Set(dates.map(d => d.slice(3)))) {
    const [mm, yyyy] = month.split("-").map(Number);
    const id = await findSpreadsheetId(spreadsheetName(yyyy));
    if (!id) { errors.push(`Spreadsheet not found: ${spreadsheetName(yyyy)}`); continue; }
    const plan = await planMonth(sheets, id, monthTabName(mm), [...updates.values()].filter(u => u.dateStr.slice(3) === month));
    changes.push(...plan.changes);
    errors.push(...plan.errors);
  }

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ changes, errors, updates: [...updates.values()] }));
    return;
  }
  for (const c of changes) console.log(`${c.dateStr}  ${c.field.padEnd(16)} ${String(c.before).padStart(9)} → ${c.after.toFixed(2).padStart(9)}`);
  for (const e of errors) console.log(`ERROR ${e}`);
  console.log(`\n${changes.length} cell(s) would change. Nothing was written.`);
}

main().catch(err => { console.error(err); process.exit(1); });
