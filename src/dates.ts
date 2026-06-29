// All date handling goes through Amsterdam (Europe/Amsterdam) local time.

export function nowInAmsterdam(): { year: number; month: number; day: number } {
  return isoToYMD(new Date().toISOString());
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

export function isoToYMD(iso: string): { year: number; month: number; day: number } {
  const [dd, mm, yyyy] = isoToAmsterdamDDMMYYYY(iso).split("-").map(Number);
  return { year: yyyy, month: mm, day: dd };
}

// Amsterdam-aware day boundary strings for Shopify API filters (ISO 8601 with offset)
export function dayBoundsAmsterdam(dateStr: string): { start: string; end: string } {
  const [dd, mm, yyyy] = dateStr.split("-");
  // Use Intl to get the actual UTC offset for this date in Amsterdam
  const probe = new Date(`${yyyy}-${mm}-${dd}T12:00:00Z`);
  const offsetMinutes = -probe.getTimezoneOffset(); // not reliable in Node; use Intl below
  // Compute offset via Intl formatter
  const utcStr = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Amsterdam",
    timeZoneName: "shortOffset",
  }).format(probe);
  const match = utcStr.match(/GMT([+-]\d+(?::\d+)?)/);
  const offset = match ? match[1].padEnd(6, ":00") : "+02:00";
  return {
    start: `${yyyy}-${mm}-${dd}T00:00:00${offset}`,
    end:   `${yyyy}-${mm}-${dd}T23:59:59${offset}`,
  };
}
