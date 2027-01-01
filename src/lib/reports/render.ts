import "server-only";
import type { ReportData, ReportParams } from "./engine";
import { buildReport, reportFileName } from "./engine";
import { reportToCsv } from "./csv";
import { reportToXlsx } from "./xlsx";
import { reportToPdf } from "./pdf";
import { movementToPdf } from "./pdf-movement";
import { inOutToCsv, inOutToPdf, inOutToXlsx, isInOut } from "./inout";
import type { StoreSettings } from "../settings";

export type ReportFormat = "pdf" | "xlsx" | "csv";

export const MIME: Record<ReportFormat, string> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv; charset=utf-8",
};

export async function renderReport(data: ReportData, format: ReportFormat): Promise<Buffer> {
  // Stock In and Stock Out reports are only about their own direction.
  if (isInOut(data)) return format === "csv" ? inOutToCsv(data) : format === "xlsx" ? inOutToXlsx(data) : inOutToPdf(data);
  if (format === "csv") return reportToCsv(data);
  if (format === "xlsx") return reportToXlsx(data);
  return data.params.kind === "movement" ? movementToPdf(data) : reportToPdf(data);
}

export async function buildAndRender(params: ReportParams, format: ReportFormat, settings?: StoreSettings) {
  const data = await buildReport(params, settings);
  const content = await renderReport(data, format);
  return { data, content, fileName: reportFileName(params, format), mime: MIME[format] };
}
