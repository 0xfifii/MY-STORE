"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import clsx from "clsx";
import { Download, FileText, Save, Sheet, FileSpreadsheet } from "@/components/hand-icons";
import { Button, Select } from "./ui/primitives";
import { useToast } from "./ui/toast";
import { useApp } from "./app-context";
import { api } from "@/lib/client";
import { STOCK_OUT_REASONS } from "@/lib/format";

/** Reports start on 1 Jan 2026 (kept in step with the server). */
const REPORTS_START = "2026-01-01";

const PRESETS = [
  { v: "today", l: "Today" },
  { v: "yesterday", l: "Yesterday" },
  { v: "day", l: "Pick a day" },
  { v: "week", l: "Weekly" },
  { v: "month", l: "Monthly" },
  { v: "custom", l: "Date range" },
];
const KINDS = [
  { v: "full", l: "Full report (all items)" },
  { v: "movement", l: "Items that moved (in & out)" },
  { v: "stock_in", l: "Stock in only" },
  { v: "stock_out", l: "Stock out only" },
  { v: "balance", l: "Inventory balance" },
];

export function ReportControls({
  categories, items, resolved,
}: {
  categories: { id: number; name: string }[];
  items: { id: string; name: string; sku: string }[];
  resolved: { from: string; to: string; kind: string; item: string | null; category: string | null; company?: string | null; reason?: string | null };
}) {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const app = useApp();
  const preset = sp.get("preset") ?? (sp.get("from") ? "custom" : "today");
  const [saving, setSaving] = useState(false);

  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) { if (v) next.set(k, v); else next.delete(k); }
    router.replace(`${pathname}?${next}`, { scroll: false });
  };

  const choosePreset = (v: string) => {
    if (v === "custom") update({ preset: null, from: resolved.from, to: resolved.to, month: null });
    else if (v === "day") update({ preset: "day", from: resolved.to, to: resolved.to, month: null, week: null });
    else if (v === "month") update({ preset: "month", month: resolved.from.slice(0, 7), from: null, to: null, week: null });
    else if (v === "week") update({ preset: "week", week: resolved.from, from: null, to: null, month: null });
    else update({ preset: v, from: null, to: null, month: null });
  };

  const outOnly = resolved.kind === "stock_out";
  const inOnly = resolved.kind === "stock_in";
  const periodType = preset === "week" ? "week" : preset === "month" ? "month" : null;
  const exportQuery = new URLSearchParams({
    from: resolved.from, to: resolved.to, kind: resolved.kind,
    ...(periodType ? { period_type: periodType } : {}),
    ...(resolved.item ? { item: resolved.item } : {}), ...(resolved.category ? { category: resolved.category } : {}),
    ...((outOnly || inOnly) && resolved.company ? { company: resolved.company } : {}),
    ...(resolved.kind === "stock_out" && resolved.reason ? { reason: resolved.reason } : {}),
  });
  const companies = app.companies ?? [];
  const today = new Date().toLocaleDateString("en-CA", { timeZone: app.timezone });

  const save = async () => {
    setSaving(true);
    try {
      await api("/api/reports/generate", {
        method: "POST",
        json: { from: resolved.from, to: resolved.to, kind: resolved.kind, item: resolved.item, category: resolved.category, period_type: periodType,
          company: outOnly || inOnly ? resolved.company ?? null : null, reason: outOnly ? resolved.reason ?? null : null, formats: ["pdf", "xlsx", "csv"] },
      });
      toast.success("Report saved", "PDF, Excel and CSV copies are in Report History.");
      router.refresh();
    } catch (e) {
      toast.error("Couldn't generate the report", (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="glass rounded-[var(--radius-card)] p-4 sm:p-5">
      <p className="mb-3 text-sm font-semibold">Any period, any report</p>
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Period">
        {PRESETS.map((p) => (
          <button key={p.v} role="tab" aria-selected={preset === p.v} onClick={() => choosePreset(p.v)}
            className={clsx("h-9 rounded-full px-4 text-sm font-semibold", preset === p.v ? "bg-burgundy text-white" : "bg-canvas text-ink ring-1 ring-line hover:bg-rose")}>
            {p.l}
          </button>
        ))}
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {preset === "week" && (
          <label className="text-sm">
            <span className="mb-1 block font-medium">Week containing</span>
            <input type="date" min={REPORTS_START} max={today} value={sp.get("week") ?? resolved.from} onChange={(e) => update({ week: e.target.value })}
              className="h-11 w-full rounded-xl border border-burgundy/15 bg-paper px-3" />
            <span className="mt-1 block text-xs text-muted">Monday to Sunday</span>
          </label>
        )}
        {preset === "month" && (
          <label className="text-sm">
            <span className="mb-1 block font-medium">Month</span>
            <input type="month" min={REPORTS_START.slice(0, 7)} max={today.slice(0, 7)} value={sp.get("month") ?? resolved.from.slice(0, 7)} onChange={(e) => update({ month: e.target.value })}
              className="h-11 w-full rounded-xl border border-burgundy/15 bg-paper px-3" />
          </label>
        )}
        {preset === "day" && (
          <label className="text-sm">
            <span className="mb-1 block font-medium">Day</span>
            <input type="date" min={REPORTS_START} max={today} value={sp.get("from") ?? resolved.from} onChange={(e) => e.target.value && update({ from: e.target.value, to: e.target.value })}
              aria-label="Day" className="h-11 w-full rounded-xl border border-burgundy/15 bg-paper px-3" />
          </label>
        )}
        {preset === "custom" && (
          <>
            <label className="text-sm">
              <span className="mb-1 block font-medium">From</span>
              <input type="date" min={REPORTS_START} max={today} value={sp.get("from") ?? resolved.from} onChange={(e) => update({ from: e.target.value })} className="h-11 w-full rounded-xl border border-burgundy/15 bg-paper px-3" />
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-medium">To</span>
              <input type="date" min={REPORTS_START} max={today} value={sp.get("to") ?? resolved.to} onChange={(e) => update({ to: e.target.value })} className="h-11 w-full rounded-xl border border-burgundy/15 bg-paper px-3" />
            </label>
          </>
        )}
        <label className="text-sm">
          <span className="mb-1 block font-medium">Report</span>
          <Select value={resolved.kind} onChange={(e) => update({ kind: e.target.value })}>
            {KINDS.map((k) => <option key={k.v} value={k.v}>{k.l}</option>)}
          </Select>
        </label>
        {(outOnly || inOnly) && companies.length > 0 && (
          <label className="text-sm">
            <span className="mb-1 block font-medium">Company</span>
            <Select value={resolved.company ?? ""} onChange={(e) => update({ company: e.target.value || null })} data-testid="report-company">
              <option value="">All companies</option>
              {companies.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
          </label>
        )}
        {outOnly && (
          <label className="text-sm">
            <span className="mb-1 block font-medium">Reason</span>
            <Select value={resolved.reason ?? ""} onChange={(e) => update({ reason: e.target.value || null })} data-testid="report-reason">
              <option value="">All reasons</option>
              {STOCK_OUT_REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </Select>
          </label>
        )}
        <label className="text-sm">
          <span className="mb-1 block font-medium">Category</span>
          <Select value={resolved.category ?? ""} onChange={(e) => update({ category: e.target.value || null, item: null })}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block font-medium">Item</span>
          <Select value={resolved.item ?? ""} onChange={(e) => update({ item: e.target.value || null, category: null })}>
            <option value="">All items</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.sku})</option>)}
          </Select>
        </label>
      </div>

      <div className="mt-5 flex flex-col gap-2 border-t border-white/80 pt-4 sm:flex-row sm:flex-wrap sm:items-center">
        <span className="flex items-center gap-1.5 text-sm font-medium text-muted"><Download className="size-4" /> Download</span>
        <a href={`/api/reports/export?${exportQuery}&format=pdf`} className="inline-flex h-10 items-center justify-center gap-2 rounded-2xl bg-burgundy px-4 text-sm font-semibold text-white hover:bg-burgundy-hover">
          <FileText className="size-4" /> PDF
        </a>
        <a href={`/api/reports/export?${exportQuery}&format=xlsx`} className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-white/80 px-5 text-sm font-semibold shadow-sm ring-1 ring-white hover:bg-paper">
          <FileSpreadsheet className="size-4" /> Excel (.xlsx)
        </a>
        <a href={`/api/reports/export?${exportQuery}&format=csv`} className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-white/80 px-5 text-sm font-semibold shadow-sm ring-1 ring-white hover:bg-paper">
          <Sheet className="size-4" /> CSV
        </a>
        {app.can("report.generate") && (
          <Button variant="ghost" onClick={save} loading={saving} className="sm:ml-auto">
            <Save className="size-4" /> Save to Report History
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * One-tap daily downloads: stock out and stock in for Palmspring, Palm Bite or both, and the full store report.
 */
export function DailyReports() {
  const app = useApp();
  const companies = app.companies ?? [];
  const today = new Date().toLocaleDateString("en-CA", { timeZone: app.timezone });
  const [day, setDay] = useState(today);
  const yesterday = (() => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
  const href = (kind: string, company: string | null, format: string) =>
    `/api/reports/export?${new URLSearchParams({ from: day, to: day, kind, format, ...(company ? { company } : {}) })}`;
  const choices: (string | null)[] = companies.length ? [...companies, null] : [null];
  const label = (c: string | null) => (c ? c : companies.length ? "Both" : "All");
  const Row = ({ title, kind, testid }: { title: string; kind: string; testid: string }) => (
    <div className="rounded-2xl bg-paper p-3 ring-1 ring-line" data-testid={testid}>
      <p className="mb-2 font-display text-base font-bold">{title}</p>
      <div className="grid gap-2 sm:grid-cols-3">
        {choices.map((c) => (
          <div key={c ?? "all"} className="flex items-center justify-between gap-2 rounded-xl bg-canvas px-3 py-2">
            <span className="text-sm font-semibold">{label(c)}</span>
            <span className="flex gap-1.5">
              <a href={href(kind, c, "pdf")} className="inline-flex h-8 items-center gap-1 rounded-full bg-burgundy px-3 text-xs font-semibold text-white hover:bg-burgundy-hover" data-testid={`${testid}-${(c ?? "all").toLowerCase().replace(/\s+/g, "-")}-pdf`}>
                <FileText className="size-3.5" /> PDF
              </a>
              <a href={href(kind, c, "xlsx")} className="inline-flex h-8 items-center gap-1 rounded-full bg-white px-3 text-xs font-semibold ring-1 ring-line hover:text-burgundy">
                <FileSpreadsheet className="size-3.5" /> Excel
              </a>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="glass mb-4 space-y-3 rounded-[var(--radius-card)] p-4 sm:p-5" data-testid="daily-reports">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="font-display text-lg font-bold">Daily reports</p>
          <p className="text-sm text-muted">Pick the day, then tap the report you want to download.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {([["Today", today], ["Yesterday", yesterday]] as const).map(([l, d]) => (
            <button key={l} type="button" onClick={() => setDay(d)} aria-pressed={day === d}
              className={clsx("h-9 rounded-full px-3.5 text-sm font-semibold", day === d ? "bg-burgundy text-white" : "bg-paper text-ink ring-1 ring-line hover:text-burgundy")}>
              {l}
            </button>
          ))}
          <input type="date" aria-label="Report day" min={REPORTS_START} max={today} value={day}
            onChange={(e) => e.target.value && setDay(e.target.value)} className="h-9 rounded-full border border-burgundy/15 bg-paper px-3 text-sm" data-testid="daily-day" />
        </div>
      </div>
      <Row title="Daily stock out" kind="stock_out" testid="daily-out" />
      <Row title="Daily stock in" kind="stock_in" testid="daily-in" />
      <div className="rounded-2xl bg-paper p-3 ring-1 ring-line" data-testid="daily-full">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="font-display text-base font-bold">Full report</p>
            <p className="text-xs text-muted">Every item in the store: opening, stock in, stock out and closing{companies.length ? ", with the company on each movement" : ""}.</p>
          </div>
          <span className="flex gap-1.5">
            <a href={href("full", null, "pdf")} className="inline-flex h-9 items-center gap-1 rounded-full bg-burgundy px-4 text-sm font-semibold text-white hover:bg-burgundy-hover" data-testid="daily-full-pdf">
              <FileText className="size-4" /> PDF
            </a>
            <a href={href("full", null, "xlsx")} className="inline-flex h-9 items-center gap-1 rounded-full bg-white px-4 text-sm font-semibold ring-1 ring-line hover:text-burgundy">
              <FileSpreadsheet className="size-4" /> Excel
            </a>
          </span>
        </div>
      </div>
    </div>
  );
}
