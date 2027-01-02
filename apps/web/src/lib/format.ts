import { type Money } from "@makegood/core";

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  CAD: "CA$",
  AUD: "A$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

/**
 * Returns the ISO 4217 minor-unit exponent for a currency code.
 */
export function getCurrencyDecimals(currency: string): number {
  const code = currency.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return 0;
  }
  if (THREE_DECIMAL_CURRENCIES.has(code)) {
    return 3;
  }
  return 2;
}

/**
 * Formats integer minor-unit money strictly using integer arithmetic (never floating-point division).
 */
export function formatMoney(money: Money): string {
  const code = money.currency.toUpperCase();
  const decimals = getCurrencyDecimals(code);
  const sign = money.amount < 0 ? "-" : "";
  const absAmount = Math.abs(money.amount);
  const symbol = CURRENCY_SYMBOLS[code];

  if (decimals === 0) {
    const formattedInt = absAmount.toLocaleString("en-US");
    return symbol !== undefined
      ? `${sign}${symbol}${formattedInt}`
      : `${sign}${formattedInt} ${code}`;
  }

  const divisor = 10 ** decimals;
  const whole = Math.floor(absAmount / divisor);
  const fractional = String(absAmount % divisor).padStart(decimals, "0");
  const formattedWhole = whole.toLocaleString("en-US");
  const body = `${formattedWhole}.${fractional}`;
  return symbol !== undefined ? `${sign}${symbol}${body}` : `${sign}${body} ${code}`;
}

/**
 * Formats a UTC epoch timestamp cleanly in ISO-like human UTC format: "2026-12-30 14:00 UTC".
 */
export function formatUtcTimestamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Formats a UTC half-open window [startMs, endMs) concisely for list views.
 */
export function formatUtcWindow(startMs: number | null, endMs: number | null): string {
  if (startMs === null) {
    return "No window recorded";
  }
  const startIso = new Date(startMs).toISOString();
  const startDate = startIso.slice(0, 10);
  const startTime = startIso.slice(11, 16);

  if (endMs === null) {
    return `${startDate} ${startTime} UTC – Ongoing`;
  }

  const endIso = new Date(endMs).toISOString();
  const endDate = endIso.slice(0, 10);
  const endTime = endIso.slice(11, 16);

  if (startDate === endDate) {
    return `${startDate} ${startTime}–${endTime} UTC`;
  }
  return `${startDate} ${startTime} – ${endDate} ${endTime} UTC`;
}
