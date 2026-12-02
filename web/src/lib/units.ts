// Decimal parsing and formatting in bigint, so a typed amount never passes through a float.

const DECIMAL = /^(\d+)(?:\.(\d*))?$/;
/** Commas only as thousands groups, so "1,250.5" reads as 1250.5 and "2,5" is refused (percent fields go through percentText first). */
const GROUPED = /^\d{1,3}(,\d{3})+(\.\d*)?$/;

/** Parses a typed decimal into base units. Returns an error sentence instead of throwing. */
export function parseDecimal(text: string, decimals: number): { value: bigint } | { error: string } {
  const raw = text.trim();
  if (raw.includes(",") && !GROUPED.test(raw)) return { error: "Use a dot for decimals, for example 2.5" };
  const s = raw.replace(/,/g, "");
  if (s === "") return { error: "Enter an amount" };
  const m = DECIMAL.exec(s);
  if (!m) return { error: "Use digits and one decimal point" };
  const frac = m[2] ?? "";
  if (frac.length > decimals) return { error: `At most ${decimals} decimals` };
  const value = BigInt(m[1] + frac.padEnd(decimals, "0"));
  if (value === 0n) return { error: "Must be more than zero" };
  return { value };
}

/**
 * A percent field (the trail) is under 100, so it never holds a thousands group: a single comma
 * after one or two digits is a decimal comma, and "2,5" reads as 2.5. Anything else is returned
 * as typed, so parseDecimal still refuses it. Price and amount fields do not use this, because
 * "1,250" there could mean 1250.
 */
export function percentText(text: string): string {
  const raw = text.trim();
  return /^\d{1,2},\d+$/.test(raw) ? raw.replace(",", ".") : raw;
}

/** Formats base units with `minFrac` to `maxFrac` decimals, rounded down, without locale. */
export function formatUnits(value: bigint, decimals: number, maxFrac = 4, minFrac = 0): string {
  const negative = value < 0n;
  const v = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = (v / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let frac = (v % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  if (maxFrac === 0) frac = "";
  frac = frac.padEnd(Math.min(minFrac, maxFrac), "0");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** A Chainlink-style 8 decimal price as US dollars, for example 382.51 or 383.00. */
export function formatPrice(price8: bigint): string {
  return formatUnits(price8, 8, 2, 2);
}

/** A USDG amount with cents, for example 38.30. */
export function formatUsd(value: bigint, decimals: number): string {
  return formatUnits(value, decimals, 2, 2);
}

/** Basis points as a percent string: 100 -> 1%, 25 -> 0.25%. */
export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

/** UTC time without locale, for example Tue 25 Nov 2026, 05:11 UTC. */
export function formatUtc(unixSeconds: bigint | number): string {
  const d = new Date(Number(unixSeconds) * 1000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Short relative age, for example "4 min ago" or "2 h ago". */
export function formatAge(seconds: number): string {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} days ago`;
}

/** 0x1234abcd…9f0e style shortening for hashes and addresses. */
export function shortHex(hex: string, head = 6, tail = 4): string {
  return hex.length <= head + tail + 2 ? hex : `${hex.slice(0, head + 2)}…${hex.slice(-tail)}`;
}
