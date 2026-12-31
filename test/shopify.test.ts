import assert from "node:assert/strict";
import { test } from "node:test";
import { order, refund, setup } from "./fakes.js";
import { calculateDays, isVoidSale } from "../src/shopify.js";

const cents = (n: number) => Math.round(n * 100) / 100;

test("refund on an old order is found, beyond 250 newer orders and 60 days", async () => {
  const { net } = setup();
  net.orders.push(order({ created_at: "2026-09-10T20:00:00Z", financial_status: "partially_refunded", refunds: [refund("2026-12-16T18:00:00Z", "21.98")] }));
  for (let i = 0; i < 600; i++) net.orders.push(order({ created_at: "2026-12-01T12:00:00Z" }));
  const day = (await calculateDays(["16-12-2026"])).get("16-12-2026")!;
  assert.equal(cents(day.refunds), cents(21.98 * 0.9));
  assert.equal(day.grossRevenueEur, 0);
});

test("every page is read, for sales and for refunds", async () => {
  const { net } = setup();
  net.pageSize = 2;
  for (let i = 0; i < 5; i++) net.orders.push(order({ created_at: "2026-12-08T12:00:00Z", financial_status: "partially_refunded", refunds: [refund("2026-12-08T15:00:00Z", "10")] }));
  const day = (await calculateDays(["08-12-2026"])).get("08-12-2026")!;
  assert.equal(cents(day.grossRevenueEur), 450);
  assert.equal(cents(day.refunds), 45);
});

test("only refunds made on the day itself count, by Amsterdam time", async () => {
  const { net } = setup();
  net.orders.push(order({ created_at: "2026-11-01T12:00:00Z", financial_status: "partially_refunded", refunds: [
    refund("2026-12-08T22:59:59Z", "1"), refund("2026-12-08T23:00:00Z", "10"),
  ] }));
  const days = await calculateDays(["08-12-2026", "09-12-2026"]);
  assert.equal(cents(days.get("08-12-2026")!.refunds), 0.9);
  assert.equal(cents(days.get("09-12-2026")!.refunds), 9);
});

test("sale uses the order date's rate, refund the refund date's", async () => {
  const { net } = setup();
  net.rates = { "2026-12-01": 0.8, "2026-12-08": 0.95 };
  net.orders.push(order({ created_at: "2026-12-01T12:00:00Z", financial_status: "partially_refunded", refunds: [refund("2026-12-08T12:00:00Z", "50")] }));
  const days = await calculateDays(["01-12-2026", "08-12-2026"]);
  assert.equal(cents(days.get("01-12-2026")!.grossRevenueEur), 80);
  assert.equal(cents(days.get("08-12-2026")!.refunds), 47.5);
});

test("orders in the first and last hour of both clock-change days land on the right day", async () => {
  const { net } = setup();
  for (const at of ["2026-03-28T23:00:00Z", "2026-03-29T21:59:59Z", "2026-10-24T22:00:00Z", "2026-10-25T22:59:59Z"]) net.orders.push(order({ created_at: at }));
  for (const at of ["2026-03-28T22:59:59Z", "2026-03-29T22:00:00Z", "2026-10-24T21:59:59Z", "2026-10-25T23:00:00Z"]) net.orders.push(order({ created_at: at }));
  for (const d of ["29-03-2026", "25-10-2026"]) assert.equal((await calculateDays([d])).get(d)!.grossRevenueEur, 180, d);
});

const cancelled = { created_at: "2026-12-08T10:00:00Z", cancelled_at: "2026-12-09T10:00:00Z", financial_status: "refunded" };
const full = [refund("2026-12-09T10:00:00Z", "100.00")];

test("cancelled orders: which ones disappear", () => {
  const ship = (status: string, shipment_status: string | null = null) => ({ fulfillments: [{ status, shipment_status }] });
  assert.equal(isVoidSale(order({ ...cancelled, refunds: full })), true, "never shipped, fully refunded");
  assert.equal(isVoidSale(order({ ...cancelled, refunds: full, ...ship("cancelled") })), true, "label only, shipment cancelled");
  assert.equal(isVoidSale(order({ ...cancelled, refunds: full, ...ship("success") })), false, "shipped");
  assert.equal(isVoidSale(order({ ...cancelled, refunds: full, ...ship("cancelled", "in_transit") })), false, "was already moving");
  assert.equal(isVoidSale(order({ ...cancelled, refunds: full, name: "#BJ1268", ...ship("cancelled") })), false, "known to be delivered");
  assert.equal(isVoidSale(order({ ...cancelled, financial_status: "partially_refunded", refunds: [refund("2026-12-09T10:00:00Z", "40")] })), false, "partial refund");
  assert.equal(isVoidSale(order({ ...cancelled, financial_status: "voided" })), true, "never paid");
  assert.equal(isVoidSale(order({ ...cancelled, cancelled_at: null, refunds: full })), false, "refunded but not cancelled");
});

test("a void sale leaves neither sale nor refund; a shipped one leaves both", async () => {
  const { net } = setup();
  net.orders.push(order({ ...cancelled, refunds: full }), order({ ...cancelled, refunds: full, fulfillments: [{ status: "success" }] }));
  const days = await calculateDays(["08-12-2026", "09-12-2026"]);
  assert.equal(days.get("08-12-2026")!.grossRevenueEur, 90);
  assert.equal(days.get("09-12-2026")!.refunds, 90);
});
