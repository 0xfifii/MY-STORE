import "server-only";
import ExcelJS from "exceljs";
import type { ReportData } from "./engine";
import type { TxnRow } from "../inventory";
import { formatDateTime, formatMoney, formatQty, formatUnitCost, plainQty, reasonLabel } from "../format";
import { renderPdf, tableBlock } from "./pdf";
import { reportBrand } from "./logo";

/**
 * Stock In report and Stock Out report. Each is only about its own direction: one sheet of every entry, then
 * totals by category, by worker (stock out) and the five items moved most by quantity. No opening/closing
 * balances and nothing from the other direction: that is what the Full report is for.
 */
const ORANGE = "#C65A29";
type Cell = Record<string, unknown> | string;

export type InOut = {
  dir: "in" | "out";
  word: string;            // "Stock out" / "Stock in"
  entries: TxnRow[];       // the sheet, oldest first
  live: TxnRow[];          // entries not reversed (totals count these)
  total: number;
  items: number;
  byCategory: { category: string; items: number; entries: number; value: number }[];
  byWorker: { name: string; takes: number; items: number; value: number }[];
  byCompany: { company: string; entries: number; value: number }[];
  top: { name: string; sku: string; unit: string; qty: number; value: number; entries: number }[];
};

export function isInOut(r: ReportData) {
  return r.params.kind === "stock_in" || r.params.kind === "stock_out";
}

export function inOutData(r: ReportData): InOut {
  const dir = r.params.kind === "stock_in" ? "in" : "out";
  const entries = dir === "in" ? r.stockIn : r.stockOut;
  const live = entries.filter((t) => !t.reversed_by_txn_no);
  const group = <K extends string>(key: (t: TxnRow) => K) => {
    const mp = new Map<K, TxnRow[]>();
    for (const t of live) mp.set(key(t), [...(mp.get(key(t)) ?? []), t]);
    return mp;
  };
  const value = (ts: TxnRow[]) => ts.reduce((a, t) => a + Number(t.total_value), 0);
  const byCategory = [...group((t) => t.category_name ?? "Uncategorised")]
    .map(([category, ts]) => ({ category, items: new Set(ts.map((t) => t.item_id)).size, entries: ts.length, value: value(ts) }))
    .sort((a, b) => b.value - a.value);
  const byWorker = dir === "out"
    ? [...group((t) => t.worker_name ?? "Not recorded")]
        .map(([name, ts]) => ({ name, takes: ts.length, items: new Set(ts.map((t) => t.item_id)).size, value: value(ts) }))
        .sort((a, b) => b.value - a.value)
    : [];
  const byCompany = [...group((t) => t.company ?? "Whole store")]
    .map(([company, ts]) => ({ company, entries: ts.length, value: value(ts) }))
    .sort((a, b) => b.value - a.value);
  const top = [...group((t) => t.item_id)]
    .map(([, ts]) => ({ name: ts[0].item_name, sku: ts[0].item_sku, unit: ts[0].unit_symbol, qty: ts.reduce((a, t) => a + Number(t.quantity), 0), value: value(ts), entries: ts.length }))
    .sort((a, b) => b.qty - a.qty || b.value - a.value)
    .slice(0, 5);
  return {
    dir, word: dir === "in" ? "Stock in" : "Stock out", entries, live, total: value(live),
    items: new Set(live.map((t) => t.item_id)).size, byCategory, byWorker, byCompany, top,
  };
}

const who = (t: TxnRow, dir: "in" | "out") =>
  dir === "in"
    ? [t.is_opening ? "Opening stock" : t.supplier_label].filter(Boolean).join(", ")
    : [reasonLabel(t.reason), t.worker_name ? `by ${t.worker_name}` : null, t.recipient ? `to ${t.recipient}` : null].filter(Boolean).join(", ");

// ------------------------------------------------------------------------------------------------ PDF
export async function inOutToPdf(r: ReportData): Promise<Buffer> {
  const d = inOutData(r);
  const sym = r.settings.currency_symbol;
  const tz = r.settings.timezone;
  const m = (v: string | number) => formatMoney(v, sym);
  const h = (t: string, align: "left" | "right" = "left"): Cell => ({ text: t, style: "th", alignment: align });
  const right = (t: string, extra: Record<string, unknown> = {}): Cell => ({ text: t, alignment: "right", ...extra });
  const none = (cols: number, msg: string): Cell[] => [{ text: msg, colSpan: cols, italics: true, color: "#777" }, ...Array(cols - 1).fill("")];
  const content: unknown[] = [];

  content.push({
    columns: [
      [...reportBrand(r.settings.store_name, 170), { text: r.title, style: "title" }],
      { width: "auto", fontSize: 9, stack: [
        { text: `Period: ${r.periodLabel}`, alignment: "right", bold: true },
        ...(r.scopeLabel ? [{ text: r.scopeLabel, alignment: "right" }] : []),
        { text: `Generated: ${formatDateTime(r.generatedAt, tz)}`, alignment: "right", color: "#555" },
        { text: `Currency: ${r.settings.currency_code} (${sym})`, alignment: "right", color: "#555" },
      ] },
    ],
  });
  content.push({ canvas: [{ type: "line", x1: 0, y1: 6, x2: 770, y2: 6, lineWidth: 2, lineColor: ORANGE }], margin: [0, 0, 0, 12] });

  const card = (label: string, value: string, strong = false) => ({
    stack: [
      { text: label.toUpperCase(), fontSize: 7, color: strong ? "#FBE3D3" : "#666", bold: true },
      { text: value, fontSize: 13, bold: true, color: strong ? "#FFFFFF" : ORANGE, margin: [0, 3, 0, 0] },
    ],
    fillColor: strong ? ORANGE : "#F6F3F0", margin: [8, 7, 8, 7],
  });
  const cards = [
    card(`Cost of ${d.word.toLowerCase()}`, m(d.total), true),
    card("Entries", String(d.live.length)),
    card(`Items ${d.dir === "in" ? "stocked in" : "stocked out"}`, String(d.items)),
    ...d.byCompany.filter((c) => c.company !== "Whole store" || d.byCompany.length > 1).slice(0, 3).map((c) => card(c.company, m(c.value))),
  ];
  content.push({ table: { widths: cards.map(() => "*"), body: [cards] }, layout: { hLineWidth: () => 0, vLineWidth: () => 3, vLineColor: () => "#FFFFFF" } });

  // The sheet: every entry
  content.push({ text: `${d.word} sheet`, style: "h2" });
  const sheet: Cell[][] = [[h("S/N"), h("Txn"), h("Date & time"), h("Item"), h("Quantity", "right"), h("Cost / unit", "right"),
    h(`Cost of ${d.word.toLowerCase()}`, "right"), h("Company"), h(d.dir === "in" ? "Supplier" : "Reason / taken by"), h("Reference / notes")]];
  d.entries.forEach((t, i) => {
    const rev = !!t.reversed_by_txn_no;
    const style = rev ? { decoration: "lineThrough", color: "#999" } : {};
    sheet.push([String(i + 1), { text: t.txn_no, ...style }, formatDateTime(t.occurred_at, tz), { text: `${t.item_name} (${t.item_sku})`, bold: true, ...style },
      right(`${formatQty(t.entered_quantity)} ${t.entered_unit_symbol}`, style), right(formatUnitCost(t.entered_unit_cost, sym), style), right(m(t.total_value), style),
      t.company ?? "", who(t, d.dir), [rev ? `Reversed by ${t.reversed_by_txn_no}` : null, t.reference, t.notes].filter(Boolean).join(", ")]);
  });
  if (!d.entries.length) sheet.push(none(10, `No ${d.word.toLowerCase()} in this period.`));
  sheet.push([{ text: "Total", bold: true, colSpan: 6, alignment: "right" }, "", "", "", "", "", right(m(d.total), { bold: true }), "", "", ""]);
  content.push(tableBlock(sheet, [20, 62, 72, "*", 58, 62, 70, 60, 104, 86]));
  if (d.entries.some((t) => t.reversed_by_txn_no)) content.push({ text: "Crossed-out lines were reversed and are not in the totals.", fontSize: 7, color: "#777", margin: [0, 3, 0, 0] });

  // By category
  if (d.byCategory.length) {
    content.push({ text: `${d.word} by category`, style: "h2" });
    const b: Cell[][] = [[h("Category"), h("Items", "right"), h("Entries", "right"), h(`Cost of ${d.word.toLowerCase()}`, "right")]];
    for (const c of d.byCategory) b.push([c.category, right(String(c.items)), right(String(c.entries)), right(m(c.value), { bold: true })]);
    b.push([{ text: "Total", bold: true }, right(String(d.items), { bold: true }), right(String(d.live.length), { bold: true }), right(m(d.total), { bold: true })]);
    content.push(tableBlock(b, ["*", 70, 70, 110]));
  }

  // By worker (stock out)
  if (d.byWorker.length) {
    content.push({ text: "Stock taken by worker", style: "h2" });
    const b: Cell[][] = [[h("S/N"), h("Worker"), h("Times taken", "right"), h("Different items", "right"), h("Value taken", "right")]];
    d.byWorker.forEach((w, i) => b.push([String(i + 1), w.name, right(String(w.takes)), right(String(w.items)), right(m(w.value))]));
    content.push(tableBlock(b, [24, "*", 80, 90, 110]));
  }

  // Top five by quantity
  content.push({ text: `Top 5 most ${d.dir === "in" ? "stocked in" : "stocked out"} (by quantity)`, style: "h2" });
  const tb: Cell[][] = [[h("#"), h("Item"), h("Quantity", "right"), h("Entries", "right"), h("Value", "right")]];
  d.top.forEach((x, i) => tb.push([String(i + 1), { text: `${x.name} (${x.sku})`, bold: i === 0 }, right(`${formatQty(String(x.qty))} ${x.unit}`, { bold: i === 0 }), right(String(x.entries)), right(m(x.value))]));
  if (!d.top.length) tb.push(none(5, "Nothing in this period."));
  content.push(tableBlock(tb, [16, "*", 90, 60, 100]));

  return renderPdf({
    pageSize: "A4", pageOrientation: "landscape", pageMargins: [36, 36, 36, 40],
    info: { title: `${r.settings.store_name}: ${r.title}, ${r.periodLabel}`, author: r.settings.store_name },
    defaultStyle: { fontSize: 8, color: "#2B2B2B" },
    styles: {
      title: { fontSize: 12, bold: true, margin: [0, 2, 0, 0] },
      h2: { fontSize: 11, bold: true, color: ORANGE, margin: [0, 16, 0, 6] },
      th: { bold: true, color: "#FFFFFF", fillColor: ORANGE, fontSize: 8 },
    },
    content,
    footer: (page: number, pages: number) => ({
      columns: [{ text: `${r.settings.store_name} · ${r.title} · ${r.periodLabel}`, color: "#777" }, { text: `Page ${page} of ${pages}`, alignment: "right", color: "#777" }],
      margin: [36, 12, 36, 0], fontSize: 7,
    }),
  });
}

// ------------------------------------------------------------------------------------------------ Excel
export async function inOutToXlsx(r: ReportData): Promise<Buffer> {
  const d = inOutData(r);
  const tz = r.settings.timezone;
  const money = `"${r.settings.currency_symbol}"#,##0.00`;
  const wb = new ExcelJS.Workbook();
  wb.creator = r.settings.store_name;
  const head = (ws: ExcelJS.Worksheet, cols: string[]) => {
    const row = ws.addRow(cols);
    row.font = { bold: true, color: { argb: "FFFFFFFF" } };
    row.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC65A29" } }; });
  };
  const title = (ws: ExcelJS.Worksheet, t: string) => {
    ws.addRow([`${r.settings.store_name}: ${r.title}`]).font = { bold: true, size: 14, color: { argb: "FFC65A29" } };
    ws.addRow([r.periodLabel, r.scopeLabel ?? ""]);
    ws.addRow([t]).font = { bold: true };
  };

  const ws = wb.addWorksheet(`${d.word} sheet`, { views: [{ state: "frozen", ySplit: 5 }] });
  ws.columns = [{ width: 6 }, { width: 12 }, { width: 18 }, { width: 30 }, { width: 12 }, { width: 10 }, { width: 14 }, { width: 16 }, { width: 14 }, { width: 28 }, { width: 24 }];
  title(ws, `${d.word} sheet`);
  ws.addRow([]);
  head(ws, ["S/N", "Txn", "Date & time", "Item", "Quantity", "Unit", "Cost / unit", `Cost of ${d.word.toLowerCase()}`, "Company", d.dir === "in" ? "Supplier" : "Reason / taken by", "Reference / notes"]);
  d.entries.forEach((t, i) => {
    const row = ws.addRow([i + 1, t.txn_no, formatDateTime(t.occurred_at, tz), `${t.item_name} (${t.item_sku})`, Number(t.entered_quantity), t.entered_unit_symbol,
      Number(t.entered_unit_cost), Number(t.total_value), t.company ?? "", who(t, d.dir),
      [t.reversed_by_txn_no ? `Reversed by ${t.reversed_by_txn_no}` : null, t.reference, t.notes].filter(Boolean).join(", ")]);
    row.getCell(7).numFmt = money; row.getCell(8).numFmt = money;
    if (t.reversed_by_txn_no) row.font = { strike: true, color: { argb: "FF999999" } };
  });
  const tot = ws.addRow(["", "", "", "Total", "", "", "", d.total]);
  tot.font = { bold: true }; tot.getCell(8).numFmt = money;

  const sc = wb.addWorksheet("By category");
  sc.columns = [{ width: 28 }, { width: 10 }, { width: 10 }, { width: 18 }];
  title(sc, `${d.word} by category`);
  head(sc, ["Category", "Items", "Entries", `Cost of ${d.word.toLowerCase()}`]);
  for (const c of d.byCategory) sc.addRow([c.category, c.items, c.entries, c.value]).getCell(4).numFmt = money;

  if (d.byWorker.length) {
    const sw = wb.addWorksheet("By worker");
    sw.columns = [{ width: 24 }, { width: 12 }, { width: 14 }, { width: 16 }];
    title(sw, "Stock taken by worker");
    head(sw, ["Worker", "Times taken", "Different items", "Value taken"]);
    for (const w of d.byWorker) sw.addRow([w.name, w.takes, w.items, w.value]).getCell(4).numFmt = money;
  }

  const st = wb.addWorksheet("Top 5");
  st.columns = [{ width: 6 }, { width: 32 }, { width: 12 }, { width: 8 }, { width: 10 }, { width: 16 }];
  title(st, `Top 5 most ${d.dir === "in" ? "stocked in" : "stocked out"} (by quantity)`);
  head(st, ["#", "Item", "Quantity", "Unit", "Entries", "Value"]);
  d.top.forEach((x, i) => { st.addRow([i + 1, `${x.name} (${x.sku})`, x.qty, x.unit, x.entries, x.value]).getCell(6).numFmt = money; });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------------------------------------ CSV
export function inOutToCsv(r: ReportData): Buffer {
  const d = inOutData(r);
  const tz = r.settings.timezone;
  const money = (v: number | string) => Number(v).toFixed(2);
  const cell = (v: unknown) => { const t = v === null || v === undefined ? "" : String(v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const L: unknown[][] = [
    [`${r.settings.store_name}: ${r.title}`], ["Period", r.periodLabel], ...(r.scopeLabel ? [["Filter", r.scopeLabel]] : []), [],
    [`Cost of ${d.word.toLowerCase()}`, money(d.total)], ["Entries", d.live.length], [`Items ${d.dir === "in" ? "stocked in" : "stocked out"}`, d.items], [],
    [`${d.word.toUpperCase()} SHEET`],
    ["S/N", "Txn", "Date & time", "Item name", "Item code", "Quantity", "Unit", "Cost per unit", `Cost of ${d.word.toLowerCase()}`, "Company", d.dir === "in" ? "Supplier" : "Reason / taken by", "Reference / notes"],
    ...d.entries.map((t, i) => [i + 1, t.txn_no, formatDateTime(t.occurred_at, tz), t.item_name, t.item_sku, plainQty(t.entered_quantity), t.entered_unit_symbol,
      Number(t.entered_unit_cost).toFixed(2), money(t.total_value), t.company ?? "", who(t, d.dir),
      [t.reversed_by_txn_no ? `Reversed by ${t.reversed_by_txn_no}` : null, t.reference, t.notes].filter(Boolean).join(", ")]),
    ["", "", "", "Total", "", "", "", "", money(d.total)],
    [],
    [`${d.word.toUpperCase()} BY CATEGORY`], ["Category", "Items", "Entries", `Cost of ${d.word.toLowerCase()}`],
    ...d.byCategory.map((c) => [c.category, c.items, c.entries, money(c.value)]),
  ];
  if (d.byWorker.length) L.push([], ["STOCK TAKEN BY WORKER"], ["Worker", "Times taken", "Different items", "Value taken"], ...d.byWorker.map((w) => [w.name, w.takes, w.items, money(w.value)]));
  L.push([], [`TOP 5 MOST ${d.dir === "in" ? "STOCKED IN" : "STOCKED OUT"} (BY QUANTITY)`], ["#", "Item", "Quantity", "Unit", "Entries", "Value"],
    ...d.top.map((x, i) => [i + 1, `${x.name} (${x.sku})`, plainQty(String(x.qty)), x.unit, x.entries, money(x.value)]));
  return Buffer.from("\uFEFF" + L.map((l) => l.map(cell).join(",")).join("\r\n"), "utf8");
}
