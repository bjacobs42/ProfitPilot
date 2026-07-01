/**
 * Smoke-tests the Google Ads connection.
 *
 * Usage:
 *   npx tsx scripts/test-ads.ts [DD-MM-YYYY]
 *
 * If no date is given, defaults to yesterday.
 */

import "dotenv/config";
import { getAdSpendForDate } from "../src/googleads.js";
import { isoToAmsterdamDDMMYYYY } from "../src/dates.js";

async function main() {
  const dateStr = process.argv[2]
    ?? isoToAmsterdamDDMMYYYY(new Date(Date.now() - 86_400_000).toISOString());

  console.log(`\nFetching ad spend for ${dateStr}…\n`);

  const spend = await getAdSpendForDate(dateStr);
  console.log(`✓  Ad spend: ${spend.toFixed(2)}\n`);
}

main().catch(err => { console.error(err); process.exit(1); });
