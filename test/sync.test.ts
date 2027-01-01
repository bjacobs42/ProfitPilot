import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, test } from "node:test";
import { order, refund, setup, type FakeGoogle, type FakeNet } from "./fakes.js";
import { handler as manualSync } from "../netlify/functions/manual-sync.mjs";
import { handler as background } from "../netlify/functions/shopify-event-background.mjs";
import { handler as webhook } from "../netlify/functions/shopify-webhook.mjs";
import { runNightlySync, writeDays } from "../src/sync.js";
import { ensureYearSpreadsheet } from "../src/year.js";

let google: FakeGoogle, net: FakeNet;
beforeEach(t => {
  ({ google, net } = setup());
  for (const m of ["log", "error", "warn"] as const) (t as any).mock?.method(console, m, () => {});
});

// Delivers an event the way Shopify does; the background job stays queued.
const deliver = (topic: string, payload: object, secret = "test-secret") => {
  const body = JSON.stringify(payload);
  return (webhook as any)({
    httpMethod: "POST", body,
    headers: { "x-shopify-topic": topic, "x-shopify-hmac-sha256": createHmac("sha256", secret).update(body).digest("base64") },
  });
};

const runJobs = async () => {
  for (const { body, signature } of net.handoffs.splice(0)) {
    await (background as any)({ httpMethod: "POST", body, headers: { "x-signature": signature } });
  }
};

const send = async (topic: string, payload: object) => {
  const res = await deliver(topic, payload);
  await runJobs();
  return res;
};

test("no exchange rate: nothing is written and the job fails", async () => {
  google.addFile(2026, [["Dec", 12]]);
  net.orders.push(order({ created_at: "2026-12-08T10:00:00Z" }));
  net.fxStatus = 503;
  await assert.rejects(send("orders/create", { created_at: "2026-12-08T10:00:00Z" }), /no exchange rate/);
  assert.deepEqual(google.writes, []);
});

test("webhook: a failed hand-over returns an error, the resend succeeds, a duplicate changes nothing", async () => {
  google.addFile(2026, [["Dec", 12]]);
  net.orders.push(order({ created_at: "2026-12-08T10:00:00Z" }));
  net.handoffStatus = 500;
  assert.equal((await send("orders/create", { created_at: "2026-12-08T10:00:00Z" })).statusCode, 500);
  net.handoffStatus = 202;
  assert.equal((await send("orders/create", { created_at: "2026-12-08T10:00:00Z" })).statusCode, 200);
  assert.equal(google.get(2026, "Dec", "C9"), 90);
  const writes = google.writes.length;
  assert.equal((await send("orders/create", { created_at: "2026-12-08T10:00:00Z" })).statusCode, 200);
  assert.equal(google.get(2026, "Dec", "C9"), 90);
  assert.equal(google.writes.length, writes);
});

test("webhook: a bad signature is refused", async () => {
  assert.equal((await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" }, "wrong")).statusCode, 401);
});

test("cancelling an order clears its sale day and its refund day", async () => {
  google.addFile(2026, [["Dec", 12]]);
  const o = order({ created_at: "2026-12-08T10:00:00Z", financial_status: "refunded", refunds: [refund("2026-12-18T10:00:00Z", "100.00")] });
  net.orders.push(o);
  await send("refunds/create", o.refunds![0]);
  assert.equal(google.get(2026, "Dec", "D19"), 90);
  o.cancelled_at = "2026-12-18T10:00:01Z";
  await send("orders/cancelled", o);
  assert.equal(google.get(2026, "Dec", "C9"), 0);
  assert.equal(google.get(2026, "Dec", "D19"), 0);
});

test("New Year: late December and early January go to their own year's file", async () => {
  google.addFile(2026, [["Dec", 12]]);
  google.addFile(2027, []);
  const o = order({ created_at: "2026-12-31T22:30:00Z", financial_status: "partially_refunded", refunds: [refund("2026-12-30T12:00:00Z", "10"), refund("2026-12-31T23:30:00Z", "20")] });
  net.orders.push(o, order({ created_at: "2026-12-31T23:30:00Z" }));
  assert.equal((await send("orders/updated", o)).statusCode, 200);
  assert.equal(google.get(2026, "Dec", "C32"), 90);   // 23:30 on 31 Dec
  assert.equal(google.get(2026, "Dec", "D31"), 9);    // refund on 30 Dec
  assert.equal(google.get(2027, "Jan", "C2"), 90);    // 00:30 on 1 Jan
  assert.equal(google.get(2027, "Jan", "D2"), 18);    // refund at 00:30 on 1 Jan
});

test("New Year: the nightly run on 1 January creates a clean 2027 file and still rewrites December 2026", async () => {
  google.addFile(2026, [["Nov", 11], ["Dec", 12]]);
  net.orders.push(order({ created_at: "2026-12-31T12:00:00Z" }));
  await runNightlySync(new Date("2027-01-01T04:00:00Z"));
  assert.equal(google.get(2026, "Dec", "C32"), 90);
  const created = google.files.find(f => f.name === "Test Sheet 2027")!;
  assert.deepEqual(created.tabs.map(t => t.title), ["Template"]);
  assert.ok(google.writes.every(w => w.startsWith("Test Sheet 2026 ")));
});

test("New Year: the 2 January run fills 1 January in 2027 and December in 2026", async () => {
  google.addFile(2026, [["Dec", 12]]);
  google.addFile(2027, []);
  net.orders.push(order({ created_at: "2027-01-01T12:00:00Z" }), order({ created_at: "2026-12-01T12:00:00Z" }));
  await runNightlySync(new Date("2027-01-02T04:00:00Z"));
  assert.equal(google.get(2027, "Jan", "C2"), 90);
  assert.equal(google.get(2026, "Dec", "C2"), 90);
});

test("New Year: if Google refuses the new file, December is still updated and the run fails loudly", async () => {
  google.addFile(2026, [["Dec", 12]]);
  google.copyError = new Error("storage quota exceeded");
  net.orders.push(order({ created_at: "2026-12-31T12:00:00Z" }));
  await assert.rejects(runNightlySync(new Date("2027-01-01T04:00:00Z")), /1 error/);
  assert.equal(google.get(2026, "Dec", "C32"), 90);
});

test("new year file: a copy without Template is discarded, not published", async () => {
  google.addFile(2026, [["Dec", 12]], false);
  await assert.rejects(ensureYearSpreadsheet(2027), /no Template tab/);
  assert.equal(google.files.filter(f => !f.trashed).length, 1);
});

test("new month tab: a 31-day month gets 31 dated rows and totals right below them", async () => {
  google.addFile(2027, []);
  const res = await writeDays([{ dateStr: "01-01-2027", grossRevenueEur: 5 }]);
  assert.deepEqual(res.errors, []);
  assert.equal(google.get(2027, "Jan", "A32"), "Sunday");
  assert.equal(google.get(2027, "Jan", "B33"), "Januari");
  assert.equal(google.get(2027, "Jan", "C33"), "=SUM(C2:C32)");
  assert.equal(google.get(2027, "Jan", "B34"), undefined);
});

test("new month tab: a 28-day month loses the extra rows", async () => {
  google.addFile(2027, []);
  await writeDays([{ dateStr: "01-02-2027", grossRevenueEur: 5 }]);
  assert.equal(google.get(2027, "Feb", "A29"), "Sunday");
  assert.equal(google.get(2027, "Feb", "B30"), "Februari");
  assert.equal(google.get(2027, "Feb", "N30"), "=SUM(N2:N29)");
});

test("new month tab: a misplaced totals row fails, removes the tab, and the next run builds it cleanly", async () => {
  const file = google.addFile(2027, []);
  google.insertTwice = true;
  const res = await writeDays([{ dateStr: "01-01-2027", grossRevenueEur: 5 }]);
  assert.match(res.errors[0], /totals row is not at row 33/);
  assert.deepEqual(file.tabs.map(t => t.title), ["Template"]);
  assert.deepEqual(google.writes, []);

  google.insertTwice = false;
  assert.deepEqual((await writeDays([{ dateStr: "01-01-2027", grossRevenueEur: 5 }])).errors, []);
  assert.equal(google.get(2027, "Jan", "B33"), "Januari");
  assert.equal(google.get(2027, "Jan", "C2"), 5);
});

test("new month tab: a Template without its totals label is refused", async () => {
  const file = google.addFile(2027, []);
  file.tabs[0].cells.delete("B32");
  const res = await writeDays([{ dateStr: "01-01-2027", grossRevenueEur: 5 }]);
  assert.match(res.errors[0], /no "\[month\]" totals row/);
  assert.deepEqual(file.tabs.map(t => t.title), ["Template"]);
});

test("a tab holding another year's dates is never written to", async () => {
  const file = google.addFile(2027, []);
  file.tabs.push(google.tab("Dec", 12, 2026));
  const res = await writeDays([{ dateStr: "08-12-2027", grossRevenueEur: 5 }]);
  assert.match(res.errors[0], /different date/);
  assert.deepEqual(google.writes, []);
});

test("ad spend missing from an update leaves the cell alone", async () => {
  google.addFile(2026, [["Sep", 9]]);
  await writeDays([{ dateStr: "02-09-2026", adSpend: 106.46 }]);
  await writeDays([{ dateStr: "02-09-2026", grossRevenueEur: 1, refunds: 0 }]);
  assert.equal(google.get(2026, "Sep", "H3"), 106.46);
});

test("manual sync refuses when no password is configured", async () => {
  const call = (secret?: string) => (manualSync as any)({ httpMethod: "POST", body: JSON.stringify({ secret, startDate: "2026-12-08", endDate: "2026-12-08" }) });
  for (const configured of [undefined, "", "   "]) {
    if (configured === undefined) delete process.env.MANUAL_SYNC_SECRET;
    else process.env.MANUAL_SYNC_SECRET = configured;
    for (const given of [undefined, "", "   ", "x"]) assert.equal((await call(given)).statusCode, 503);
  }
  process.env.MANUAL_SYNC_SECRET = "configured";
  assert.equal((await call("")).statusCode, 401);
  assert.equal(net.shopifyCalls, 0);
});

// Sold on 15 January, cancelled unshipped and fully refunded later on.
const soldInJanuary = (cancelledAt: string) => order({
  created_at: "2027-01-15T10:00:00Z", cancelled_at: cancelledAt, financial_status: "refunded",
  refunds: [refund(cancelledAt, "100.00")], updated_at: cancelledAt,
});

test("sold in January, cancelled in February: the event clears the January sale", async () => {
  const file = google.addFile(2027, [["Jan", 1], ["Feb", 2]]);
  file.tabs.find(t => t.title === "Jan")!.cells.set("C16", 90);
  const o = soldInJanuary("2027-02-10T10:00:00Z");
  net.orders.push(o);
  assert.equal((await send("orders/cancelled", o)).statusCode, 200);
  assert.equal(google.get(2027, "Jan", "C16"), 0);
  assert.equal(google.get(2027, "Feb", "D11"), 0);
});

test("sold in January, cancelled in February, event lost: the nightly run clears the January sale", async () => {
  const file = google.addFile(2027, [["Jan", 1], ["Feb", 2]]);
  file.tabs.find(t => t.title === "Jan")!.cells.set("C16", 90);
  net.orders.push(soldInJanuary("2027-02-10T10:00:00Z"));
  await runNightlySync(new Date("2027-02-11T04:00:00Z"));
  assert.equal(google.get(2027, "Jan", "C16"), 0);
  assert.equal(google.get(2027, "Feb", "D11"), 0);
});

test("cancelled months later, event lost: the nightly run still clears the old sale", async () => {
  const file = google.addFile(2027, [["Jan", 1], ["Apr", 4], ["Mei", 5]]);
  file.tabs.find(t => t.title === "Jan")!.cells.set("C16", 90);
  net.orders.push(soldInJanuary("2027-05-10T10:00:00Z"));
  await runNightlySync(new Date("2027-05-11T04:00:00Z"));
  assert.equal(google.get(2027, "Jan", "C16"), 0);
  assert.equal(google.get(2027, "Mei", "D11"), 0);
});

test("refunded first, cancelled months later, event lost: the nightly run clears the old refund too", async () => {
  const file = google.addFile(2027, [["Jan", 1], ["Feb", 2], ["Apr", 4], ["Mei", 5]]);
  file.tabs.find(t => t.title === "Jan")!.cells.set("C16", 90);
  file.tabs.find(t => t.title === "Feb")!.cells.set("D11", 90);
  net.orders.push({ ...soldInJanuary("2027-02-10T10:00:00Z"), cancelled_at: "2027-05-10T10:00:00Z", updated_at: "2027-05-10T10:00:00Z" });
  await runNightlySync(new Date("2027-05-11T04:00:00Z"));
  assert.equal(google.get(2027, "Jan", "C16"), 0);
  assert.equal(google.get(2027, "Feb", "D11"), 0);
});

test("webhook answers without doing the work, and passes on dates only", async () => {
  net.hang.add("test.invalid"); // Shopify's API being slow must not matter here
  const o = { ...order({ created_at: "2026-12-08T10:00:00Z", refunds: [refund("2026-12-18T10:00:00Z", "10")] }), email: "someone@example.com" };
  assert.equal((await deliver("orders/updated", o)).statusCode, 200);
  assert.equal(net.shopifyCalls, 0);
  assert.deepEqual(net.handoffs.map(h => JSON.parse(h.body)), [{ dates: ["08-12-2026", "18-12-2026"] }]);
});

test("webhook: a hanging or missing background function returns an error", async () => {
  net.hang.add("site.invalid");
  assert.equal((await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" })).statusCode, 500);
  net.hang.clear();
  net.handoffStatus = 404;
  assert.equal((await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" })).statusCode, 500);
});

test("webhook: an event without a date returns an error", async () => {
  assert.equal((await deliver("orders/create", {})).statusCode, 500);
  assert.equal(net.handoffs.length, 0);
});

test("background job: an unsigned or altered request does nothing", async () => {
  google.addFile(2026, [["Dec", 12]]);
  await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" });
  const [{ signature }] = net.handoffs;
  for (const s of ["", signature]) {
    const res = await (background as any)({ httpMethod: "POST", body: JSON.stringify({ dates: ["09-12-2026"] }), headers: { "x-signature": s } });
    assert.equal(res.statusCode, 401);
  }
  assert.equal(net.shopifyCalls, 0);
});

test("background job: a temporary failure is retried until it works", async () => {
  google.addFile(2026, [["Dec", 12]]);
  net.orders.push(order({ created_at: "2026-12-08T10:00:00Z" }));
  await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" });
  net.shopifyStatus = 403;
  const job = runJobs();
  await new Promise(r => setTimeout(r, 15_000)); // halfway the first 30s pause
  net.shopifyStatus = 200;
  await job;
  assert.equal(google.get(2026, "Dec", "C9"), 90);
});

test("a hanging Shopify or exchange rate connection ends in an error, not an endless wait", async () => {
  google.addFile(2026, [["Dec", 12]]);
  for (const host of ["test.invalid", "api.frankfurter.dev"]) {
    net.hang = new Set([host]);
    await deliver("orders/create", { created_at: "2026-12-08T10:00:00Z" });
    await assert.rejects(runJobs(), host === "test.invalid" ? /No answer from test.invalid/ : /no exchange rate/);
  }
  assert.deepEqual(google.writes, []);
});

test("manual sync: a blank password works in the local app only", async t => {
  const call = (secret?: string) => (manualSync as any)({ httpMethod: "POST", body: JSON.stringify({ secret, startDate: "invalid", endDate: "invalid" }) });
  t.after(() => { delete process.env.NETLIFY_DEV; });
  process.env.MANUAL_SYNC_SECRET = "";
  process.env.NETLIFY_DEV = "true";
  assert.equal((await call("")).statusCode, 400); // past the password, stopped by the date
  assert.equal((await call("x")).statusCode, 401);
  process.env.MANUAL_SYNC_SECRET = "configured";
  assert.equal((await call("")).statusCode, 401);
  process.env.MANUAL_SYNC_SECRET = "";
  delete process.env.NETLIFY_DEV;
  assert.equal((await call("")).statusCode, 503);
});
