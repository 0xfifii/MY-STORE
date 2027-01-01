import Link from "next/link";
import { CheckCircle2, Download } from "@/components/hand-icons";
import { EmptyState, PageHeader } from "@/components/ui/primitives";
import { StockButtons } from "@/components/stock-dialog";
import { requirePageUser } from "@/lib/auth";
import { getSettings } from "@/lib/settings";
import { expiryLabel } from "@/lib/expiry";
import { buildExpiryReport, scopeFrom, type ExpiryScope } from "@/lib/reports/expiry";
import { formatDate, formatMoney, formatQty } from "@/lib/format";

export const metadata = { title: "Expiry" };

export default async function ExpiryPage({ searchParams }: { searchParams: Promise<{ scope?: string; q?: string }> }) {
  await requirePageUser("page.low_stock");
  const sp = await searchParams;
  const scope = scopeFrom(sp.scope ?? "all");
  const s = await getSettings();
  const r = await buildExpiryReport(scope, s, sp.q);
  const sym = s.currency_symbol;
  const qs = (extra: string) => `scope=${scope}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ""}${extra}`;
  const pill = (v: ExpiryScope, label: string) => (
    <Link href={`/expiry?scope=${v}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ""}`}
      className={`rounded-full px-3 py-1.5 text-sm font-semibold ${scope === v ? "bg-burgundy text-white" : "bg-paper text-muted ring-1 ring-line hover:text-burgundy"}`}>
      {label}
    </Link>
  );
  const dl = (f: string, label: string) => (
    <a href={`/api/expiry/report?${qs(`&format=${f}`)}`} className="inline-flex h-10 items-center gap-2 rounded-full bg-white/80 px-4 text-sm font-semibold shadow-sm ring-1 ring-white hover:bg-paper">
      <Download className="size-4" /> {label}
    </a>
  );
  return (
    <div>
      <PageHeader title="Expiry" description="Stock by expiry date: what has expired, what expires soon and how much is left of each date."
        actions={<div className="flex flex-wrap gap-2">{dl("pdf", "PDF")}{dl("xlsx", "Excel")}{dl("csv", "CSV")}</div>} />
      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <div className="rounded-3xl bg-bad-bg/60 p-4 ring-1 ring-white"><p className="text-xs font-semibold uppercase text-bad">Expired</p>
          <p className="font-display text-2xl font-bold">{r.totals.expired}</p><p className="text-sm text-muted">{formatMoney(r.totals.expired_value, sym)}</p></div>
        <div className="rounded-3xl bg-warn-bg/60 p-4 ring-1 ring-white"><p className="text-xs font-semibold uppercase text-warn">Within 30 days</p>
          <p className="font-display text-2xl font-bold">{r.totals.soon}</p><p className="text-sm text-muted">{formatMoney(r.totals.soon_value, sym)}</p></div>
        <div className="rounded-3xl bg-white/80 p-4 ring-1 ring-white"><p className="text-xs font-semibold uppercase text-muted">Dates listed</p>
          <p className="font-display text-2xl font-bold">{r.totals.batches}</p><p className="text-sm text-muted">{formatMoney(r.totals.value, sym)}</p></div>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {pill("all", "All")}{pill("expired", "Expired")}{pill("7", "7 days")}{pill("30", "30 days")}{pill("90", "90 days")}
        <form className="ml-auto" action="/expiry">
          <input type="hidden" name="scope" value={scope} />
          <input name="q" defaultValue={sp.q ?? ""} placeholder="Search item" className="h-10 rounded-full bg-paper px-4 text-sm ring-1 ring-line focus:outline-none focus:ring-burgundy" />
        </form>
      </div>
      <div className="glass overflow-hidden rounded-[var(--radius-card)]">
        {r.rows.length === 0 ? (
          <EmptyState icon={<CheckCircle2 className="size-6" />} title="Nothing here"
            body="Add an expiry date when you stock in (Stock In, Expiry dates). Items show here with the date and how many are left." />
        ) : (
          <ul className="divide-y divide-white/80" data-testid="expiry-list">
            {r.rows.map((x) => (
              <li key={x.batch_id} className={`flex flex-col gap-2 px-4 py-4 sm:flex-row sm:items-center sm:px-5 ${x.days_left < 0 ? "bg-bad-bg/40" : ""}`}>
                <div className="min-w-0 flex-1">
                  <Link href={`/items/${x.item_id}`} className="truncate font-semibold hover:text-burgundy hover:underline">{x.item_name}</Link>
                  <p className="text-xs text-muted">{x.sku}{x.category ? ` · ${x.category}` : ""}</p>
                </div>
                <div className="flex items-center justify-between gap-4 sm:justify-end">
                  <div className="text-right text-sm">
                    <p className="font-semibold">{formatDate(x.expiry_date)}</p>
                    <p className={`text-xs font-semibold ${x.days_left < 0 ? "text-bad" : x.days_left <= 30 ? "text-warn" : "text-muted"}`}>{expiryLabel(x.days_left)}</p>
                  </div>
                  <div className="w-28 text-right text-sm">
                    <p><span className="font-display text-lg font-bold">{formatQty(x.quantity)}</span> {x.unit}</p>
                    <p className="text-xs text-muted">{formatMoney(x.value, sym)}</p>
                  </div>
                  <StockButtons itemId={x.item_id} name={x.item_name} size="sm" />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
