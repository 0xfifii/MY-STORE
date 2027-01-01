import "server-only";
import ExcelJS from "exceljs";
import { formatDate, formatDateTime, formatMoney, formatQty, plainQty } from "../format";
import type { StoreSettings } from "../settings";
import { expiryLabel, expiryReport, type ExpiryRow } from "../expiry";
import { renderPdf, tableBlock } from "./pdf";
import { reportBrand } from "./logo";

const ORANGE = "#C65A29";

/** Which batches to show: expired, expiring within N days, or everything still on hand. */
export type ExpiryScope = "expired" | "7" | "30" | "90" | "all";
export type ExpiryReport = {
  scope: ExpiryScope; scopeLabel: string; storeName: string; generatedAt: string; rows: ExpiryRow[];
  totals: { batches: number; expired: number; expired_value: number; soon: number; soon_value: number; value: number };
};

export function scopeFrom(v: string | null): ExpiryScope {
  return v === "expired" || v === "7" || v === "30" || v === "90" ? v : "all";
}
const LABEL: Record<ExpiryScope, string> = {
  expired: "Expired stock", "7": "Expiring within 7 days", "30": "Expiring within 30 days", "90": "Expiring within 90 days", all: "All stock with an expiry date",
};

export async function buildExpiryReport(scope: ExpiryScope, s: StoreSettings, q?: string | null): Promise<ExpiryReport> {
  const within = scope === "expired" ? -1 : scope === "all" ? null : Number(scope);
  const rows = await expiryReport({ timeZone: s.timezone, within, q });
  const sum = (f: (r: ExpiryRow) => boolean) => rows.filter(f).reduce((t, r) => t + Number(r.value), 0);
  return {
    scope, scopeLabel: LABEL[scope], storeName: s.store_name, generatedAt: new Date().toISOString(), rows,
    totals: {
      batches: rows.length,
      expired: rows.filter((r) => r.days_left < 0).length, expired_value: sum((r) => r.days_left < 0),
      soon: rows.filter((r) => r.days_left >= 0 && r.days_left <= 30).length, soon_value: sum((r) => r.days_left >= 0 && r.days_left <= 30),
      value: sum(() => true),
    },
  };
}

export const expiryFileName = (r: ExpiryReport, ext: string) => `palm-store-expiry-${r.scope}-${r.generatedAt.slice(0, 10)}.${ext}`;

export async function expiryReportPdf(r: ExpiryReport, s: StoreSettings): Promise<Buffer> {
  const sym = s.currency_symbol;
  const m = (v: number | string) => formatMoney(v, sym);
  const th = (t: string, alignment = "left") => ({ text: t, style: "th", alignment });
  const content: unknown[] = [];
  content.push({
    columns: [
      [...reportBrand(r.storeName, 150), { text: "Expiry report", style: "title" }, { text: r.scopeLabel, fontSize: 8, color: "#666", margin: [0, 2, 0, 0] }],
      { width: "auto", fontSize: 8, stack: [
        { text: `As at ${formatDate(r.generatedAt.slice(0, 10))}`, alignment: "right", bold: true, fontSize: 10 },
        { text: `Generated ${formatDateTime(r.generatedAt, s.timezone)}`, alignment: "right", color: "#666" },
        { text: `${s.currency_code} (${sym}) · value at average cost`, alignment: "right", color: "#666" },
      ] },
    ],
  });
  content.push({ canvas: [{ type: "line", x1: 0, y1: 6, x2: 523, y2: 6, lineWidth: 2.5, lineColor: ORANGE }], margin: [0, 0, 0, 12] });
  const card = (label: string, value: string, dark = false) => ({
    stack: [
      { text: label.toUpperCase(), fontSize: 6.5, bold: true, color: dark ? "#FBE3D3" : "#666" },
      { text: value, fontSize: 12, bold: true, color: dark ? "#FFFFFF" : ORANGE, margin: [0, 3, 0, 0] },
    ],
    fillColor: dark ? ORANGE : "#F6F3F0", margin: [8, 7, 8, 7],
  });
  const cards = [
    card("Expired", `${r.totals.expired} · ${m(r.totals.expired_value)}`, true),
    card("Within 30 days", `${r.totals.soon} · ${m(r.totals.soon_value)}`),
    card("Dates listed", String(r.totals.batches)),
    card("Value listed", m(r.totals.value)),
  ];
  content.push({ table: { widths: cards.map(() => "*"), body: [cards] }, layout: { hLineWidth: () => 0, vLineWidth: () => 3, vLineColor: () => "#FFFFFF" } });
  if (!r.rows.length) {
    content.push({ text: "Nothing to show: no stock with an expiry date in this view.", margin: [0, 18, 0, 0], color: "#666" });
  } else {
    content.push({ text: "Stock by expiry date", style: "h2" });
    const body: unknown[][] = [[th("S/N"), th("Item"), th("Expiry date"), th("Status"), th("Qty left", "right"), th("Received", "right"), th("Value", "right")]];
    r.rows.forEach((x, i) => body.push([
      String(i + 1),
      { stack: [{ text: x.item_name, bold: true }, { text: [x.sku, x.category].filter(Boolean).join(" · "), fontSize: 6.5, color: "#888" }] },
      formatDate(x.expiry_date),
      { text: expiryLabel(x.days_left), bold: x.days_left <= 30, color: x.days_left < 0 ? "#B3261E" : x.days_left <= 30 ? ORANGE : "#2B2B2B" },
      { text: `${formatQty(x.quantity)} ${x.unit}`, alignment: "right" },
      { text: `${formatQty(x.received)} ${x.unit}`, alignment: "right", color: "#666" },
      { text: m(x.value), alignment: "right" },
    ]));
    content.push(tableBlock(body as never, [20, "*", 62, 80, 58, 58, 64]));
  }
  return renderPdf({
    pageSize: "A4", pageMargins: [36, 36, 36, 40],
    info: { title: `${r.storeName}: Expiry report`, author: r.storeName },
    defaultStyle: { fontSize: 8, color: "#2B2B2B" },
    styles: {
      title: { fontSize: 13, bold: true, margin: [0, 2, 0, 0] },
      h2: { fontSize: 11, bold: true, color: ORANGE, margin: [0, 16, 0, 6] },
      th: { bold: true, color: "#FFFFFF", fillColor: ORANGE, fontSize: 7.5 },
    },
    content,
    footer: (page: number, pages: number) => ({
      columns: [{ text: `${r.storeName} · Expiry report · ${r.scopeLabel}`, color: "#777" }, { text: `Page ${page} of ${pages}`, alignment: "right", color: "#777" }],
      margin: [36, 12, 36, 0], fontSize: 7,
    }),
  });
}

export async function expiryReportXlsx(r: ExpiryReport, s: StoreSettings): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = r.storeName;
  const money = `"${s.currency_symbol}"#,##0.00`;
  const ws = wb.addWorksheet("Expiry", { views: [{ state: "frozen", ySplit: 5 }] });
  ws.columns = [{ width: 32 }, { width: 14 }, { width: 18 }, { width: 14 }, { width: 20 }, { width: 12 }, { width: 12 }, { width: 8 }, { width: 16 }];
  ws.addRow([`${r.storeName}: Expiry report`]).font = { bold: true, size: 15, color: { argb: "FFC65A29" } };
  ws.addRow([r.scopeLabel, `As at ${formatDate(r.generatedAt.slice(0, 10))}`]);
  ws.addRow(["Expired", r.totals.expired, r.totals.expired_value]).getCell(3).numFmt = money;
  ws.addRow([]);
  const h = ws.addRow(["Item", "Code", "Category", "Expiry date", "Status", "Qty left", "Received", "Unit", "Value"]);
  h.font = { bold: true, color: { argb: "FFFFFFFF" } };
  h.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC65A29" } }; });
  for (const x of r.rows) {
    const row = ws.addRow([x.item_name, x.sku, x.category ?? "", new Date(`${x.expiry_date}T00:00:00Z`), expiryLabel(x.days_left),
      Number(x.quantity), Number(x.received), x.unit, Number(x.value)]);
    row.getCell(4).numFmt = "dd mmm yyyy"; row.getCell(9).numFmt = money;
    if (x.days_left < 0) row.getCell(5).font = { bold: true, color: { argb: "FFB3261E" } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function expiryReportCsv(r: ExpiryReport): Buffer {
  const cell = (v: unknown) => { const t = v === null || v === undefined ? "" : String(v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const lines: unknown[][] = [
    [`${r.storeName}: Expiry report`], [r.scopeLabel], [],
    ["Item", "Code", "Category", "Expiry date", "Status", "Qty left", "Received", "Unit", "Value"],
    ...r.rows.map((x) => [x.item_name, x.sku, x.category ?? "", x.expiry_date, expiryLabel(x.days_left), plainQty(x.quantity), plainQty(x.received), x.unit, Number(x.value).toFixed(2)]),
  ];
  return Buffer.from("\uFEFF" + lines.map((l) => l.map(cell).join(",")).join("\r\n"), "utf8");
}
