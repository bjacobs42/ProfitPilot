import type { Config } from "@netlify/functions";
import { runAdsSync } from "../../src/sync.js";

// Each run re-fetches the last 14 days, so a missed or late-corrected day heals itself.
//   02:00 UTC = 03:00 Amsterdam (winter) / 04:00 (summer) — up to and including yesterday
//   14:00 UTC = 15:00 Amsterdam (winter) / 16:00 (summer) — up to and including today
export const config: Config = {
  schedule: "0 2,14 * * *",
};

export default async function handler(): Promise<void> {
  await runAdsSync();
}
