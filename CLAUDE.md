# ProfitPilot V2 — CLAUDE.md

## What this project does

Event-driven automation that keeps a Google Sheets profit tracker up to date.
- Shopify webhooks → near real-time updates to Refunds and USD Net Revenue
- Google Ads scheduled sync → daily Ad Spend update
- Daily reconciliation → catches any missed webhooks
- Manual sync UI → backfill any date range on demand

---

## Project layout

```
src/
  dates.ts          — Amsterdam timezone helpers (all date logic lives here)
  currency.ts       — USD→EUR rate per day (Frankfurter/ECB)
  sync.ts           — compares fresh totals with the sheet and writes only differences; nightly + ads runs
  year.ts           — creates next year's spreadsheet (Template tab only)
  retry.ts          — retry helper
  http.ts           — time limits for outside requests
  events.ts         — which days a Shopify event affects; hand-over to the background function
  sheets.ts         — Google Sheets + Drive client (read, write, tab management)
  shopify.ts        — Shopify REST API client + HMAC verification
  googleads.ts      — Google Ads REST API client (OAuth2, GAQL query)

netlify/functions/
  shopify-webhook.mts   — POST /api/shopify-webhook  (checks signature, hands over, answers at once)
  shopify-event-background.mts — recalculates the affected days (signed requests from shopify-webhook only)
  scheduled-sync-background.mts — Daily 04:00 UTC (06:00 AMS) Shopify reconciliation
  ads-sync.mts          — Twice-daily Google Ads spend sync, 02:00 & 14:00 UTC (~03:00 & ~15:00 AMS)
  manual-sync.mts       — POST /api/manual-sync  (date-range backfill API)

public/
  index.html        — Manual sync UI (served at /)

scripts/
  test-connection.ts    — npm run test:connection  (Sheets auth + read/write smoke test)
  send-test-webhook.ts  — npm run test:webhook [topic]  (sends signed fake webhook)
  dry-run.ts            — npm run dry-run -- YYYY-MM-DD YYYY-MM-DD  (shows changes, read-only Google sign-in)
  test-ads.ts           — npm run test:ads [DD-MM-YYYY]  (Google Ads API smoke test)
```

---

## Sheet column map

Row layout (CSV reference: `BJ _ Profit Sheet 2026 - Juni.csv`):

| Col | Field | Written by |
|-----|-------|------------|
| A | Day name (Monday…) | `populateMonthDates` on tab creation |
| B | Date (DD-MM-YYYY) | `populateMonthDates` on tab creation |
| C | Gross Revenue | Shopify sync (EUR, converted from native USD at that day's rate) |
| D | Refunds | Shopify sync (EUR, converted from native USD at that day's rate) |
| E | % Refund | formula |
| F | Net Revenue | formula (user-managed: Gross − Refund, i.e. `C - D`) |
| G | Cost of Goods | formula |
| H | Ad Spend | Google Ads sync |
| I | Guy Fee | **manual** |
| J | Transactions | formula (fee % of gross) |
| K | Team Costs | **manual** |
| L | Operations | formula/manual |
| M | Gross Profit | formula |
| N | Net Profit | formula |
| O | ROAS | formula |
| P | Profit % | formula |
| Q | COG % | formula |
| R | B.E ROAS | formula |
| S | Comments | **manual** |

Row index: `dayOfMonth + 1` (header = row 1, day 1 = row 2).
Totals row: `daysInMonth + 2`.
Tab names: `Jan Feb Mrt Apr Mei Jun Jul Aug Sep Okt Nov Dec`.
Spreadsheet name: `"${SPREADSHEET_NAME_PREFIX} ${year}"` (env default: `"BJ Profit Sheet"`).

---

## Key functions

### `src/dates.ts`
- `nowInAmsterdam()` → `{year, month, day}` for today
- `isoToAmsterdamDDMMYYYY(iso)` → `"DD-MM-YYYY"`
- `isoToYMD(iso)` → `{year, month, day}`
- `dayBoundsAmsterdam(dateStr)` → `{start, end}` ISO strings, each with its own offset (they differ on the two clock-change days)

### `src/sheets.ts`
- `readDayValues` / `writeDayTotals` → single-day read/write, only used by `test-connection.ts`; syncs go through `writeDays` in `src/sync.ts`
- `adjustMonthRows(sheets, id, tab, month, year)` → adds/removes rows to match month length; finds the day rows by the `[month]` label Template has in col B of its totals row, and checks the totals row landed at `daysInMonth + 2` before rewriting its sums (throws otherwise). `createMonthTab` deletes a tab it could not finish, so the next run starts over from Template
- `createMonthTab(sheets, id, tab, year, month, allSheets)` → duplicates Template, adjusts rows, populates dates
- `populateMonthDates(sheets, id, tab, year, month)` → writes A1, A2:A{N}, B2:B{N}, B{totalsRow}
- `findSpreadsheetId(name)` → Drive search by exact name
- Auth: `GOOGLE_CLIENT_EMAIL` + `GOOGLE_PRIVATE_KEY` (service account, `\n` escaped in env)

### `src/shopify.ts`
- `calculateDays(dateStrs)` → EUR gross and refunds per day. Sales are found by `created_at`, refunds by `updated_at` (status refunded / partially_refunded) and then by refund date; all pages are read. A day without an exchange rate is absent from the result.
- `isVoidSale(order)` → cancelled, nothing shipped, fully refunded (or never paid): sale **and** refund are left out. If anything shipped or the refund was partial, both stay in. `SHIPPED_DESPITE_CANCELLED_SHIPMENT` lists orders that did leave the warehouse although Shopify shows the shipment as cancelled.
- `verifyWebhookSignature(rawBody, sig)` → HMAC-SHA256 with `SHOPIFY_WEBHOOK_SECRET`
- `shopifyFetch` retries network errors and 5xx, and backs off using `Retry-After` on 429
- API version: `2024-10`

### `src/currency.ts`
- `getUsdToEurRates(dateStrs)` → each day's own USD→EUR rate from the free, keyless Frankfurter API (ECB-backed); weekends/holidays use the last published rate. No rate → the day is absent and must not be written. Never fall back to today's rate.

### `src/googleads.ts`
- `getAdSpendByDate(dateStrs)` → EUR spend per day. No row from Google is retried, then left out with a warning — it is never treated as 0.
- Auth: the same Google service account as the sheet

---

## Scheduled functions

| Function | Cron | UTC | Amsterdam |
|----------|------|-----|-----------|
| `scheduled-sync-background.mts` | `0 4 * * *` | 04:00 | 05:00 (winter) / 06:00 (summer) |
| `ads-sync.mts` | `0 2,14 * * *` | 02:00, 14:00 | 03:00 & 15:00 (winter) / 04:00 & 16:00 (summer) |

`ads-sync.mts` re-fetches the last 14 days on each run: the 02:00 UTC run up to yesterday
(Amsterdam), the 14:00 UTC run up to today.

The nightly run rewrites last month and this month up to yesterday, each day in the
spreadsheet of its own year. It also recalculates the sale and refund days of orders cancelled
in that period, however old, so a lost webhook cannot leave a voided sale behind. In December it also creates next year's file if missing.

`scheduled-sync-background.mts` is a Netlify **background function** (`-background` suffix) —
it gets up to 15 minutes of execution instead of the synchronous cap.

---

## Environment variables

| Variable | Used in | Notes |
|----------|---------|-------|
| `GOOGLE_CLIENT_EMAIL` | sheets.ts | Service account email |
| `GOOGLE_PRIVATE_KEY` | sheets.ts | Full RSA key; Netlify stores `\n` literally, code replaces them |
| `GOOGLE_DRIVE_FOLDER_ID` | scheduled-sync-background.mts | New year spreadsheets created here |
| `SPREADSHEET_NAME_PREFIX` | sheets.ts | Default: `"BJ Profit Sheet"` |
| `SHOPIFY_STORE_DOMAIN` | shopify.ts | e.g. `store.myshopify.com` |
| `SHOPIFY_ACCESS_TOKEN` | shopify.ts | `shpat_...` |
| `SHOPIFY_WEBHOOK_SECRET` | shopify.ts | Same secret for all webhook topics |
| `MANUAL_SYNC_SECRET` | manual-sync.mts | Required online — manual sync refuses to run when blank; may be blank under `netlify dev` |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | googleads.ts | From Ads Manager → Tools → API Centre |
| `GOOGLE_ADS_CUSTOMER_ID` | googleads.ts | 10-digit sub-account ID, hyphens stripped internally |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | googleads.ts | Required — MCC manager account ID |

---

## Shopify webhooks to register

Endpoint: `https://your-site.netlify.app/api/shopify-webhook`

Topics: `orders/create`, `orders/updated`, `orders/cancelled`, `refunds/create`,
`shopify_payments/dispute/create`, `shopify_payments/dispute/update`

---

## Running locally

```bash
npm run dev              # netlify dev — functions on :8888, UI at /
npm test                 # Automated tests (no network)
npm run dry-run -- 2026-12-01 2026-12-31  # What a sync would change, writes nothing
npm run test:connection  # Sheets auth smoke test (writes canary, restores)
npm run test:webhook     # Send signed fake webhook (server must be running)
npm run test:ads         # Google Ads API smoke test [DD-MM-YYYY optional]
npx tsc --noEmit         # Type check
```

Trigger scheduled functions manually while `netlify dev` is running:
```bash
curl -X POST http://localhost:8888/.netlify/functions/scheduled-sync-background
curl -X POST http://localhost:8888/.netlify/functions/ads-sync
```

---

## Design decisions worth knowing

- **Only C, D, H are ever written automatically** — all other columns are manual or formula-driven. Net Revenue (F) is a user-managed formula (Gross − Refund), not written by the sync. Never add writes to other columns without explicit instruction.
- **Recalculation strategy** — never increment; always fetch the full day from Shopify and overwrite.
- **Rate limits** — Shopify allows ~2 req/s per store; every call goes through the module-level limiter in `src/shopify.ts`.
- **Webhooks** — Shopify only waits 5 seconds, so `shopify-webhook` passes the affected dates (never order data) to `shopify-event-background`. If that hand-over fails it returns 500 and Shopify resends. Later failures are retried by the background job itself, then by Netlify, then by the nightly run. Whole days are recalculated, so duplicates are harmless.
- **Time limits** — every outside request has one: use `fetchText` / `withTimeout` from `src/http.ts`. Sheets and Drive calls get theirs in `TimedGoogleAuth`; the Google library's own `timeout` option does not stop a connection that never answers.
- **Row check** — a row is only written if its date in column B is the expected day and year.
- **Number format** — read with `UNFORMATTED_VALUE` (returns raw numbers, not `"€ 0,00"`). Write JavaScript numbers with `valueInputOption: "RAW"` — the sheet's locale formatting applies automatically.
- **Template tab** — month tabs are created by duplicating a hidden `"Template"` sheet. `adjustMonthRows` then deletes/inserts rows to match the month's actual day count, using the previous row as a formatting template.
