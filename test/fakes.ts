// In-memory stand-ins for Google Drive/Sheets, Shopify and the FX API.
// Tests never touch the network: any unexpected request throws.
import { dayNumber } from "../src/dates.js";
import { setGoogleClients } from "../src/sheets.js";
import type { ShopifyOrder } from "../src/shopify.js";

process.env.SHOPIFY_STORE_DOMAIN = "test.invalid";
process.env.SHOPIFY_ACCESS_TOKEN = "test";
process.env.URL = "https://site.invalid";
process.env.SHOPIFY_WEBHOOK_SECRET = "test-secret";
process.env.SPREADSHEET_NAME_PREFIX = "Test Sheet";
delete process.env.GOOGLE_DRIVE_FOLDER_ID;

// Retry and rate-limit pauses are real in production; tests only need their order.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms = 0, ...args: []) => realSetTimeout(fn, ms / 100, ...args)) as typeof setTimeout;

type Cell = string | number;
interface Tab { sheetId: number; title: string; hidden?: boolean; cells: Map<string, Cell> }
interface File { id: string; name: string; trashed: boolean; tabs: Tab[] }

export const serial = (dateStr: string) => dayNumber(dateStr) - dayNumber("30-12-1899");

const colNum = (c: string) => c.charCodeAt(0) - 64;
const colName = (n: number) => String.fromCharCode(64 + n);

export class FakeGoogle {
  files: File[] = [];
  writes: string[] = [];
  copyError?: Error;
  insertTwice = false; // applies every row insert twice, as happened to Jan 2027
  private nextId = 1;

  addFile(year: number, months: Array<[string, number]>, withTemplate = true): File {
    const tabs: Tab[] = [];
    if (withTemplate) {
      const template = this.tab("Template", 6, 2026);
      template.cells.set("B32", "[month]");
      tabs.push(template);
    }
    for (const [title, month] of months) tabs.push(this.tab(title, month, year));
    const file = { id: `f${this.nextId++}`, name: `Test Sheet ${year}`, trashed: false, tabs };
    this.files.push(file);
    return file;
  }

  tab(title: string, month: number, year: number): Tab {
    const cells = new Map<string, Cell>();
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    for (let d = 1; d <= days; d++) {
      cells.set(`B${d + 1}`, serial(`${String(d).padStart(2, "0")}-${String(month).padStart(2, "0")}-${year}`));
      for (const c of ["C", "D", "H"]) cells.set(`${c}${d + 1}`, 0);
    }
    return { sheetId: 1000 + this.nextId++, title, cells };
  }

  get(year: number, tab: string, cell: string): Cell | undefined {
    const file = this.files.find(f => f.name === `Test Sheet ${year}` && !f.trashed);
    return file?.tabs.find(t => t.title === tab)?.cells.get(cell);
  }

  install() {
    const file = (id: string) => this.files.find(f => f.id === id)!;
    const parse = (range: string) => {
      const m = /^'(.+)'!([A-Z])(\d+)(?::([A-Z])(\d*))?$/.exec(range)!;
      return { title: m[1], c1: colNum(m[2]), r1: +m[3], c2: colNum(m[4] ?? m[2]), r2: m[4] ? +(m[5] || 40) : +m[3] };
    };
    const sheets = {
      spreadsheets: {
        get: async ({ spreadsheetId }: any) => ({
          data: { sheets: file(spreadsheetId).tabs.map(t => ({ properties: { sheetId: t.sheetId, title: t.title, hidden: t.hidden } })) },
        }),
        batchUpdate: async ({ spreadsheetId, requestBody }: any) => {
          const f = file(spreadsheetId);
          for (const r of requestBody.requests) {
            if (r.duplicateSheet) {
              const src = f.tabs.find(t => t.sheetId === r.duplicateSheet.sourceSheetId)!;
              f.tabs.push({ sheetId: 1000 + this.nextId++, title: r.duplicateSheet.newSheetName, cells: new Map(src.cells) });
            } else if (r.deleteSheet) {
              f.tabs = f.tabs.filter(t => t.sheetId !== r.deleteSheet.sheetId);
            } else if (r.insertDimension || r.deleteDimension) {
              const { sheetId, startIndex, endIndex } = (r.insertDimension ?? r.deleteDimension).range;
              const t = f.tabs.find(x => x.sheetId === sheetId)!;
              const shift = (r.insertDimension ? 1 : -1) * (endIndex - startIndex) * (r.insertDimension && this.insertTwice ? 2 : 1);
              const moved = new Map<string, Cell>();
              for (const [key, v] of t.cells) {
                const row = +key.slice(1);
                if (row <= startIndex) moved.set(key, v);                             // above: stays
                else if (r.insertDimension || row > endIndex) moved.set(`${key[0]}${row + shift}`, v);
              }
              t.cells = moved;
            } else if (r.updateSheetProperties) {
              f.tabs.find(t => t.sheetId === r.updateSheetProperties.properties.sheetId)!.hidden = false;
            }
          }
          return { data: {} };
        },
        values: {
          get: async ({ spreadsheetId, range, valueRenderOption }: any) => {
            const p = parse(range);
            const t = file(spreadsheetId).tabs.find(x => x.title === p.title)!;
            const values: any[][] = [];
            for (let r = p.r1; r <= p.r2; r++) {
              const row: any[] = [];
              for (let c = p.c1; c <= p.c2; c++) {
                const v = t.cells.get(`${colName(c)}${r}`);
                const isDate = c === 2 && typeof v === "number" && !valueRenderOption;
                row.push(isDate ? new Date((v + dayNumber("30-12-1899")) * 864e5).toISOString().slice(0, 10).split("-").reverse().join("-") : v ?? "");
              }
              values.push(row);
            }
            return { data: { values } };
          },
          batchUpdate: async ({ spreadsheetId, requestBody }: any) => {
            const f = file(spreadsheetId);
            for (const d of requestBody.data) {
              const p = parse(d.range);
              const t = f.tabs.find(x => x.title === p.title)!;
              d.values.forEach((row: any[], i: number) => row.forEach((v, j) => {
                const text = typeof v === "string" && /^\d{2}-\d{2}-\d{4}$/.test(v);
                t.cells.set(`${colName(p.c1 + j)}${p.r1 + i}`, text ? serial(v) : v);
              }));
              if (requestBody.valueInputOption === "RAW") this.writes.push(`${f.name} ${d.range}=${d.values[0][0]}`);
            }
            return { data: {} };
          },
        },
      },
    };
    const drive = {
      files: {
        list: async ({ q }: any) => {
          const name = /name='([^']+)'/.exec(q)![1];
          return { data: { files: this.files.filter(f => f.name === name && !f.trashed).map(f => ({ id: f.id, name: f.name })) } };
        },
        copy: async ({ fileId, requestBody }: any) => {
          if (this.copyError) throw this.copyError;
          const src = file(fileId);
          const copy = { id: `f${this.nextId++}`, name: requestBody.name, trashed: false, tabs: src.tabs.map(t => ({ ...t, cells: new Map(t.cells) })) };
          this.files.push(copy);
          return { data: { id: copy.id } };
        },
        update: async ({ fileId, requestBody }: any) => { Object.assign(file(fileId), requestBody); return { data: {} }; },
      },
    };
    setGoogleClients({ sheets: sheets as any, drive: drive as any });
  }
}

let nextOrder = 1;
export function order(o: Partial<ShopifyOrder> & { created_at: string; updated_at?: string }): ShopifyOrder & { updated_at: string } {
  const id = nextOrder++;
  const refunds = o.refunds ?? [];
  return {
    id, name: `#T${id}`, cancelled_at: null, financial_status: "paid", total_price: "100.00", fulfillments: [],
    updated_at: refunds.map(r => r.created_at).sort().pop() ?? o.created_at,
    ...o, refunds,
  };
}
export const refund = (created_at: string, amount: string) =>
  ({ id: nextOrder++, created_at, transactions: [{ kind: "refund", status: "success", amount }] });

// Behaves like Shopify: filters, newest first, 250 per page at most, Link header.
export class FakeNet {
  orders: Array<ReturnType<typeof order>> = [];
  rates: Record<string, number> = {};
  defaultRate: number | undefined = 0.9;
  shopifyStatus = 200;
  fxStatus = 200;
  pageSize = 250;
  shopifyCalls = 0;
  handoffs: Array<{ body: string; signature: string }> = [];
  handoffStatus = 202;
  hang = new Set<string>(); // hosts that accept a request but never answer

  install() {
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (this.hang.has(url.host)) {
        return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
      }
      if (url.host === "site.invalid") {
        if (url.pathname !== "/.netlify/functions/shopify-event-background") throw new Error(`Unexpected path ${url.pathname}`);
        if (this.handoffStatus === 202) this.handoffs.push({ body: init.body, signature: init.headers["x-signature"] });
        return new Response(null, { status: this.handoffStatus });
      }
      if (url.host === "test.invalid") {
        this.shopifyCalls++;
        if (this.shopifyStatus !== 200) return new Response("down", { status: this.shopifyStatus });
        const cursor = url.searchParams.get("page_info");
        const q = cursor ? new URLSearchParams(Buffer.from(cursor, "base64url").toString()) : url.searchParams;
        const at = (k: string) => q.has(k) ? Date.parse(q.get(k)!) : undefined;
        const hits = this.orders
          .filter(o => Date.parse(o.created_at) >= (at("created_at_min") ?? -Infinity))
          .filter(o => Date.parse(o.created_at) <= (at("created_at_max") ?? Infinity))
          .filter(o => Date.parse(o.updated_at) >= (at("updated_at_min") ?? -Infinity))
          .filter(o => q.get("status") !== "cancelled" || o.cancelled_at !== null)
          .filter(o => !q.has("financial_status") || q.get("financial_status") === o.financial_status)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        const from = Number(q.get("from") ?? 0);
        const size = Math.min(this.pageSize, Number(q.get("limit") ?? 50));
        const headers: Record<string, string> = {};
        if (from + size < hits.length) {
          const next = new URLSearchParams(q);
          next.set("from", String(from + size));
          headers.link = `<https://test.invalid/x?page_info=${Buffer.from(next.toString()).toString("base64url")}>; rel="next"`;
        }
        return Response.json({ orders: hits.slice(from, from + size) }, { headers });
      }
      if (url.host === "api.frankfurter.dev") {
        if (this.fxStatus !== 200) return new Response("down", { status: this.fxStatus });
        const [, start, end] = /v1\/(.+)\.\.(.+)$/.exec(url.pathname)!;
        const rates: Record<string, { EUR: number }> = {};
        for (let t = Date.parse(start); t <= Date.parse(end); t += 864e5) {
          const d = new Date(t);
          const iso = d.toISOString().slice(0, 10);
          const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6;
          const rate = this.rates[iso] ?? (weekend ? undefined : this.defaultRate);
          if (rate !== undefined) rates[iso] = { EUR: rate };
        }
        return Response.json({ rates });
      }
      throw new Error(`Unexpected network request to ${url.host}`);
    }) as typeof fetch;
  }
}

export function setup() {
  const google = new FakeGoogle();
  const net = new FakeNet();
  google.install();
  net.install();
  return { google, net };
}
