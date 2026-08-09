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
  sheets.ts         — Google Sheets + Drive client (read, write, tab management)
  shopify.ts        — Shopify REST API client + HMAC verification
  googleads.ts      — Google Ads REST API client (OAuth2, GAQL query)

netlify/functions/
  shopify-webhook.mts   — POST /api/shopify-webhook  (real-time Shopify events)
  scheduled-sync-background.mts — Daily 04:00 UTC (06:00 AMS) Shopify reconciliation
  ads-sync.mts          — Twice-daily Google Ads spend sync, 02:00 & 14:00 UTC (~03:00 & ~15:00 AMS)
  manual-sync.mts       — POST /api/manual-sync  (date-range backfill API)

public/
  index.html        — Manual sync UI (served at /)

scripts/
  test-connection.ts    — npm run test:connection  (Sheets auth + read/write smoke test)
  send-test-webhook.ts  — npm run test:webhook [topic]  (sends signed fake webhook)
  test-ads.ts           — npm run test:ads [DD-MM-YYYY]  (Google Ads API smoke test)
```

---

## Sheet column map

Row layout (CSV reference: `BJ _ Profit Sheet 2026 - Juni.csv`):

| Col | Field | Written by |
|-----|-------|------------|
| A | Day name (Monday…) | `populateMonthDates` on tab creation |
| B | Date (DD-MM-YYYY) | `populateMonthDates` on tab creation |
| C | Gross Revenue | Shopify sync (EUR, converted from native USD via live FX rate) |
| D | Refunds | Shopify sync (EUR, converted from native USD via live FX rate) |
| E | % Refund | formula |
| F | Net Revenue | formula (user-managed: Gross − Refund, i.e. `C - D`) |
| G | Cost of Goods | formula |
| H | Ad Spend | Google Ads sync |
| I | Guy Fee | **manual** |
| J | Transactions | **manual** |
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
- `dayBoundsAmsterdam(dateStr)` → `{start, end}` ISO strings with correct DST offset — used for Shopify API filters

### `src/sheets.ts`
- `readDayValues(sheets, id, tab, day)` → `{grossRevenueEur, refunds}` via `UNFORMATTED_VALUE`
- `writeDayTotals(sheets, id, tab, day, totals, adSpend?)` → writes C, D, optionally H
- `writeAdSpend(sheets, id, tab, day, adSpend)` → writes only column H
- `adjustMonthRows(sheets, id, tab, month, year)` → adds/removes rows to match month length; detects current row count by scanning col B for `DD-MM-YYYY` pattern
- `createMonthTab(sheets, id, tab, year, month, allSheets)` → duplicates Template, adjusts rows, populates dates
- `populateMonthDates(sheets, id, tab, year, month)` → writes A1, A2:A{N}, B2:B{N}, B{totalsRow}
- `findSpreadsheetId(name)` → Drive search by exact name
- Auth: `GOOGLE_CLIENT_EMAIL` + `GOOGLE_PRIVATE_KEY` (service account, `\n` escaped in env)

### `src/shopify.ts`
- `calculateDayTotals(dateStr)` → `{refunds, grossRevenueEur}` — fetches orders + refunds in parallel, both in native USD, then converts to EUR via `getUsdToEurRate()` (`src/currency.ts`) before returning — Shopify's store currency is USD, but Ad Spend (Google Ads) is EUR, so everything is normalized to EUR to keep ROAS/profit formulas consistent. Net Revenue (col F) is a user-managed sheet formula (Gross − Refund), not written by this code.
- `verifyWebhookSignature(rawBody, sig)` → HMAC-SHA256 with `SHOPIFY_WEBHOOK_SECRET`
- `shopifyGet` has retry logic: backs off using `Retry-After` header on 429, up to 3 attempts
- API version: `2024-10`

### `src/currency.ts`
- `getUsdToEurRate()` → live daily USD→EUR rate from the free, keyless Frankfurter API (`api.frankfurter.dev`, ECB-backed), cached per UTC calendar day at module scope — intentionally not a hardcoded rate (a stale hardcoded `EUR_USD_RATE` previously caused a real revenue-inflation bug)

### `src/googleads.ts`
- `getAdSpendForDate(dateStr)` → EUR spend as a number
- Auth: OAuth2 via `google.auth.OAuth2` from `googleapis` package (no extra dependency)
- Uses Google Ads REST API v17, GAQL query on `campaign` resource
- Returns `sum(costMicros) / 1_000_000`

---

## Scheduled functions

| Function | Cron | UTC | Amsterdam |
|----------|------|-----|-----------|
| `scheduled-sync-background.mts` | `0 4 * * *` | 04:00 | 05:00 (winter) / 06:00 (summer) |
| `ads-sync.mts` | `0 2,14 * * *` | 02:00, 14:00 | 03:00 & 15:00 (winter) / 04:00 & 16:00 (summer) |

`ads-sync.mts` runs twice: the 02:00 UTC firing is an "end of day" reconcile for **yesterday**
(Amsterdam), giving Google Ads a few extra hours past midnight to finalize its reporting data;
the 14:00 UTC firing is an intraday update for **today** (Amsterdam). Both invocations share one
handler, which picks the target date by checking whether the Amsterdam local hour at invocation
time is before or after noon — see `isMorningRunAmsterdam()` in `ads-sync.mts`.

`scheduled-sync-background.mts` is a Netlify **background function** (`-background` suffix) —
it gets up to 15 minutes of execution instead of the 26s synchronous cap. This is required
because Shopify calls are rate-limited to ~1.8 req/s (see `src/shopify.ts`), and a full
previous-month reconcile can be 60+ calls, which would otherwise exceed the synchronous timeout.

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
| `MANUAL_SYNC_SECRET` | manual-sync.mts | Empty string is valid (matches empty env var) |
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
- **Rate limits** — Shopify allows ~2 req/s per store. Every `shopifyGet` call is serialized through a module-level rate limiter in `src/shopify.ts` (~1.8 req/s, small headroom under the cap), so callers don't need to manage concurrency themselves — this is what protects `scheduled-sync-background.mts`'s `Promise.allSettled` per-month reconcile (up to 31 days × 2 calls concurrently) from 429s. A large reconcile can therefore take 30s+ wall clock, which is why that function is a Netlify **background function** rather than synchronous (see "Scheduled functions" above). Manual sync still processes days sequentially for simplicity, but no longer relies on that alone for rate-limit safety.
- **`writeDayTotals` vs `writeAdSpend`** — keep these separate so Shopify and Ads syncs never overwrite each other's columns.
- **Number format** — read with `UNFORMATTED_VALUE` (returns raw numbers, not `"€ 0,00"`). Write JavaScript numbers with `valueInputOption: "RAW"` — the sheet's locale formatting applies automatically.
- **Template tab** — month tabs are created by duplicating a hidden `"Template"` sheet. `adjustMonthRows` then deletes/inserts rows to match the month's actual day count, using the previous row as a formatting template.
