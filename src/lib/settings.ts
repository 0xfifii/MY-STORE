import "server-only";
import { cache } from "react";
import { currentStoreId, queryOne } from "./db";

export type StoreSettings = {
  store_name: string;
  currency_code: string;
  currency_symbol: string;
  timezone: string;
  costing_method: "weighted_average";
  auto_report_enabled: boolean;
  auto_report_time: string; // HH:MM:SS
  auto_report_covers: "previous_day" | "same_day";
  auto_weekly_enabled: boolean;
  auto_monthly_enabled: boolean;
  auto_report_formats: ("pdf" | "xlsx" | "csv")[];
  email_enabled: boolean;
  email_recipients: string[];
  welcome_email_enabled: boolean;
  /** Stock in on this day is Opening stock (YYYY-MM-DD). */
  opening_stock_date: string | null;
  /** Companies a stock out can be for (empty = no choice). */
  companies: string[];
  updated_at: string;
};

export const DEFAULT_SETTINGS: StoreSettings = {
  store_name: "Palm Store", currency_code: "NGN", currency_symbol: "₦", timezone: "Africa/Lagos", costing_method: "weighted_average",
  auto_report_enabled: false, auto_report_time: "07:00:00", auto_report_covers: "previous_day", auto_weekly_enabled: false,
  auto_monthly_enabled: false, auto_report_formats: ["pdf", "xlsx"], email_enabled: false, email_recipients: [],
  welcome_email_enabled: true, opening_stock_date: null, companies: [], updated_at: new Date(0).toISOString(),
};

/** The current business's settings (defaults when no business is selected, e.g. the sign-in page). */
/** This business's settings, read once per request. */
export async function getSettings(): Promise<StoreSettings> {
  const id = await currentStoreId();
  if (id === null) return { ...DEFAULT_SETTINGS };
  return { ...(await loadSettings(id)) };
}

const loadSettings = cache(async (_storeId: number): Promise<StoreSettings> => {
  const s = await queryOne<StoreSettings & Record<string, unknown>>("SELECT * FROM settings LIMIT 1");
  if (!s) throw new Error("Settings row missing for this business.");
  // The mail account (and its password) never leaves the server through general settings.
  for (const k of ["smtp_host", "smtp_port", "smtp_user", "smtp_pass", "smtp_from"]) delete s[k];
  const od = s.opening_stock_date as unknown;
  // pg turns a DATE into local midnight, so read it back with local getters.
  s.opening_stock_date = od instanceof Date
    ? `${od.getFullYear()}-${String(od.getMonth() + 1).padStart(2, "0")}-${String(od.getDate()).padStart(2, "0")}`
    : (od as string | null) ?? null;
  s.companies = (s.companies as string[] | null) ?? [];
  return s;
});

export type MailAccount = {
  smtp_host: string | null; smtp_port: number | null; smtp_user: string | null; smtp_from: string | null;
  has_password: boolean; welcome_email_enabled: boolean;
};

/** Mail account as shown in Store Settings, the password itself is never returned. */
export async function getMailAccount(): Promise<MailAccount> {
  const r = await queryOne<MailAccount>(
    `SELECT smtp_host, smtp_port, smtp_user, smtp_from, (coalesce(smtp_pass,'') <> '') AS has_password, welcome_email_enabled
       FROM settings LIMIT 1`,
  );
  return r!;
}

export function isValidTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
