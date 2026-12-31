import { addDays, dayNumber, toIsoDate } from "./dates.js";
import { fetchText } from "./http.js";
import { withRetry } from "./retry.js";

// The ECB publishes on working days only. The longest normal gap (Easter,
// Christmas plus a weekend) is 5 days; anything older means data is missing.
const MAX_RATE_AGE_DAYS = 7;
// Short ranges, so the API always returns every day and never a weekly sample.
const MAX_RANGE_DAYS = 90;

async function fetchRates(start: string, end: string): Promise<Record<string, number>> {
  return withRetry(async () => {
    const url = `https://api.frankfurter.dev/v1/${toIsoDate(start)}..${toIsoDate(end)}?base=USD&symbols=EUR`;
    const res = await fetchText(url, {}, 10_000);
    if (!res.ok) throw new Error(`FX rate fetch failed: ${res.status} ${res.body}`);
    const data = JSON.parse(res.body) as { rates?: Record<string, { EUR?: number }> };
    const rates: Record<string, number> = {};
    for (const [day, r] of Object.entries(data.rates ?? {})) {
      if (typeof r.EUR === "number" && r.EUR > 0) rates[day] = r.EUR;
    }
    return rates;
  });
}

// USD→EUR rate for each requested day. Weekends and holidays use the last rate
// published before them. A day without a usable rate is absent from the result:
// callers must skip it, never substitute another day's rate.
export async function getUsdToEurRates(dateStrs: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const sorted = [...new Set(dateStrs)].sort((a, b) => dayNumber(a) - dayNumber(b));

  while (sorted.length) {
    const first = sorted[0];
    const chunk = sorted.filter(d => dayNumber(d) - dayNumber(first) < MAX_RANGE_DAYS);
    sorted.splice(0, chunk.length);

    let rates: Record<string, number>;
    try {
      rates = await fetchRates(addDays(first, -MAX_RATE_AGE_DAYS), chunk[chunk.length - 1]);
    } catch (err) {
      console.error(`[fx] No exchange rates for ${first} – ${chunk[chunk.length - 1]}:`, err);
      continue;
    }
    for (const dateStr of chunk) {
      for (let age = 0; age <= MAX_RATE_AGE_DAYS; age++) {
        const rate = rates[toIsoDate(addDays(dateStr, -age))];
        if (rate !== undefined) { result.set(dateStr, rate); break; }
      }
    }
  }
  return result;
}
