/**
 * Smoke-tests the Google Sheets connection against a real spreadsheet.
 *
 * Usage:
 *   cp .env.example .env          # fill in real values
 *   npx tsx scripts/test-connection.ts
 *
 * What it does:
 *   1. Finds the spreadsheet by name
 *   2. Lists the tabs
 *   3. Reads today's row
 *   4. Writes a test value, reads it back, then restores the original
 */

import "dotenv/config";
import { getSheetsClient, findSpreadsheetId, listSheets, readDayValues, writeDayTotals, spreadsheetName, monthTabName } from "../src/sheets.js";
import { nowInAmsterdam } from "../src/dates.js";

async function main() {
  const { year, month, day } = nowInAmsterdam();
  const name = spreadsheetName(year);
  const tab  = monthTabName(month);

  console.log(`\nLooking for: "${name}" → tab "${tab}" → day ${day}\n`);

  // 1. Find spreadsheet
  const spreadsheetId = await findSpreadsheetId(name);
  if (!spreadsheetId) {
    console.error(`❌  Spreadsheet not found: ${name}`);
    console.error(`   Make sure it's shared with your service account and the name matches SPREADSHEET_NAME_PREFIX.`);
    process.exit(1);
  }
  console.log(`✓  Found spreadsheet: ${spreadsheetId}`);

  // 2. List tabs
  const sheets = await getSheetsClient();
  const allSheets = await listSheets(sheets, spreadsheetId);
  const tabNames = allSheets.map(s => s.properties?.title).filter(Boolean);
  console.log(`✓  Tabs: ${tabNames.join(", ")}`);

  if (!tabNames.includes(tab)) {
    console.error(`❌  Tab "${tab}" not found. Existing tabs: ${tabNames.join(", ")}`);
    process.exit(1);
  }

  // 3. Read today's current values
  const original = await readDayValues(sheets, spreadsheetId, tab, day);
  console.log(`✓  Current values for day ${day}:`, original);

  // 4. Write canary values, read them back, then restore
  const canary = {
    grossRevenue:  9999.00,
    refunds:       11.11,
    usdNetRevenue: 10888.91,
    netRevenue:    9987.89,
    transactions:  99,
  };

  await writeDayTotals(sheets, spreadsheetId, tab, day, canary);
  const readBack = await readDayValues(sheets, spreadsheetId, tab, day);
  console.log(`✓  Wrote canary, read back:`, readBack);

  type Field = keyof typeof canary;
  const fields: Field[] = ["grossRevenue", "refunds", "usdNetRevenue", "netRevenue", "transactions"];
  const mismatches = fields.filter(f => Math.abs(readBack[f] - canary[f]) > 0.01);

  if (mismatches.length > 0) {
    for (const f of mismatches) {
      console.error(`❌  ${f}: wrote ${canary[f]}, read back ${readBack[f]}`);
    }
  }

  // Always restore even if checks failed
  await writeDayTotals(sheets, spreadsheetId, tab, day, original);
  console.log(`✓  Restored original values`);

  const ok = mismatches.length === 0;
  console.log(ok ? `\n✅  All checks passed\n` : `\n❌  ${mismatches.length} field(s) mismatched — see above\n`);
  process.exit(ok ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
