// All date handling goes through Amsterdam (Europe/Amsterdam) local time.
// "dateStr" always means a calendar day in sheet format: "DD-MM-YYYY".

export interface YMD { year: number; month: number; day: number }

export function nowInAmsterdam(now: Date = new Date()): YMD {
  return isoToYMD(now.toISOString());
}

export function isoToAmsterdamDDMMYYYY(iso: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam",
    day: "2-digit", month: "2-digit", year: "numeric",
  }).formatToParts(d);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "00";
  return `${get("day")}-${get("month")}-${get("year")}`;
}

export function isoToYMD(iso: string): YMD {
  return parseDateStr(isoToAmsterdamDDMMYYYY(iso));
}

export function parseDateStr(dateStr: string): YMD {
  const [day, month, year] = dateStr.split("-").map(Number);
  return { year, month, day };
}

export function toDateStr({ year, month, day }: YMD): string {
  return `${String(day).padStart(2, "0")}-${String(month).padStart(2, "0")}-${year}`;
}

// "DD-MM-YYYY" → "YYYY-MM-DD" (sortable; used by the FX and Google Ads APIs)
export function toIsoDate(dateStr: string): string {
  return dateStr.split("-").reverse().join("-");
}

// Whole days since 1970-01-01. Pure calendar arithmetic, so a 23h or 25h
// clock-change day still counts as exactly one day.
export function dayNumber(dateStr: string): number {
  const { year, month, day } = parseDateStr(dateStr);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

export function addDays(dateStr: string, n: number): string {
  const iso = new Date((dayNumber(dateStr) + n) * 86_400_000).toISOString().slice(0, 10);
  return iso.split("-").reverse().join("-");
}

// Every day from start to end, both included.
export function dateRange(start: string, end: string): string[] {
  const count = dayNumber(end) - dayNumber(start) + 1;
  return Array.from({ length: Math.max(0, count) }, (_, i) => addDays(start, i));
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// UTC offset ("+01:00" / "+02:00") in force in Amsterdam at a given instant.
function amsterdamOffset(at: Date): string {
  const text = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Amsterdam",
    timeZoneName: "shortOffset",
  }).format(at);
  const match = text.match(/GMT([+-])(\d+)(?::(\d+))?/);
  if (!match) throw new Error(`Cannot determine Amsterdam UTC offset from "${text}"`);
  return `${match[1]}${match[2].padStart(2, "0")}:${(match[3] ?? "00").padStart(2, "0")}`;
}

// Amsterdam-aware day boundary strings for Shopify API filters (ISO 8601 with offset).
// The clocks change at 01:00 UTC, so on those two days midnight and 23:59:59 have
// different offsets. Each boundary is probed on its own side of the change:
// 00:00 UTC is always before it, 12:00 UTC always after it.
export function dayBoundsAmsterdam(dateStr: string): { start: string; end: string } {
  const isoDate = toIsoDate(dateStr);
  return {
    start: `${isoDate}T00:00:00${amsterdamOffset(new Date(`${isoDate}T00:00:00Z`))}`,
    end:   `${isoDate}T23:59:59${amsterdamOffset(new Date(`${isoDate}T12:00:00Z`))}`,
  };
}
