import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes.js";
import { getUsdToEurRates } from "../src/currency.js";
import { dateRange, dayBoundsAmsterdam, isoToAmsterdamDDMMYYYY } from "../src/dates.js";
import { getAdSpendByDate } from "../src/googleads.js";

const hours = (d: string) => {
  const { start, end } = dayBoundsAmsterdam(d);
  return (Date.parse(end) + 1000 - Date.parse(start)) / 3_600_000;
};

test("clock-change days: boundaries are real midnights", () => {
  assert.deepEqual(dayBoundsAmsterdam("29-03-2026"), { start: "2026-03-29T00:00:00+01:00", end: "2026-03-29T23:59:59+02:00" });
  assert.deepEqual(dayBoundsAmsterdam("25-10-2026"), { start: "2026-10-25T00:00:00+02:00", end: "2026-10-25T23:59:59+01:00" });
  assert.equal(hours("29-03-2026"), 23);
  assert.equal(hours("25-10-2026"), 25);
  assert.equal(hours("08-12-2026"), 24);
});

test("consecutive days leave no gap or overlap all year", () => {
  for (const [i, d] of dateRange("01-01-2026", "30-12-2026").entries()) {
    const next = dateRange("01-01-2026", "31-12-2026")[i + 1];
    assert.equal(Date.parse(dayBoundsAmsterdam(d).end) + 1000, Date.parse(dayBoundsAmsterdam(next).start), d);
  }
});

test("date ranges cross clock changes and New Year without skipping a day", () => {
  assert.deepEqual(dateRange("24-10-2026", "26-10-2026"), ["24-10-2026", "25-10-2026", "26-10-2026"]);
  assert.deepEqual(dateRange("28-03-2026", "30-03-2026"), ["28-03-2026", "29-03-2026", "30-03-2026"]);
  assert.deepEqual(dateRange("31-12-2026", "01-01-2027"), ["31-12-2026", "01-01-2027"]);
  assert.equal(isoToAmsterdamDDMMYYYY("2026-12-31T23:30:00Z"), "01-01-2027");
});

test("rates: each day gets its own rate; weekends and holidays the last one before", async () => {
  const { net } = setup();
  net.defaultRate = undefined;
  Object.assign(net.rates, { "2026-12-23": 0.93, "2026-12-24": 0.94, "2026-12-28": 0.95 });
  const r = await getUsdToEurRates(dateRange("23-12-2026", "28-12-2026"));
  assert.deepEqual([...r.values()], [0.93, 0.94, 0.94, 0.94, 0.94, 0.95]);
});

test("rates: missing or stale data gives no rate at all", async () => {
  const { net } = setup();
  net.defaultRate = undefined;
  net.rates["2026-12-01"] = 0.91;
  const r = await getUsdToEurRates(["08-12-2026", "20-12-2026"]);
  assert.equal(r.get("08-12-2026"), 0.91);
  assert.equal(r.has("20-12-2026"), false);
  net.fxStatus = 503;
  assert.equal((await getUsdToEurRates(["08-12-2026"])).size, 0);
});

const row = (date: string, eur: number) => ({ segments: { date }, metrics: { costMicros: String(eur * 1e6) } });

test("ads: no rows is retried, then left out with a warning", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let calls = 0;
  const spend = await getAdSpendByDate(["02-09-2026"], async () => { calls++; return []; }, 1);
  assert.equal(calls, 3);
  assert.equal(spend.size, 0);
  assert.match(String(warn.mock.calls[0].arguments[0]), /WARNING.*02-09-2026/);
});

test("ads: rows arriving on a retry are used", async () => {
  let calls = 0;
  const spend = await getAdSpendByDate(["02-09-2026"], async () => ++calls < 2 ? [] : [row("2026-09-02", 106.46)], 1);
  assert.equal(spend.get("02-09-2026"), 106.46);
});

test("ads: a persistent error is thrown, never returned as zero", async () => {
  await assert.rejects(getAdSpendByDate(["02-09-2026"], async () => { throw new Error("403"); }, 1), /403/);
});

test("ads: a hanging connection is given up on and retried", async () => {
  let calls = 0;
  const spend = await getAdSpendByDate(["02-09-2026"], () => ++calls < 2 ? new Promise(() => {}) : Promise.resolve([row("2026-09-02", 106.46)]));
  assert.equal(spend.get("02-09-2026"), 106.46);
});
