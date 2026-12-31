import type { Config } from "@netlify/functions";
import { runNightlySync } from "../../src/sync.js";

export const config: Config = {
  schedule: "0 4 * * *", // 04:00 UTC = 05:00 Amsterdam (winter) / 06:00 (summer)
};

export default async function handler(): Promise<void> {
  await runNightlySync();
}
