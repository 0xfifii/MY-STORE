import { handle, ok } from "@/lib/api";
import { requireApiUser } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { getSettings } from "@/lib/settings";
import { buildExpiryReport, expiryFileName, expiryReportCsv, expiryReportPdf, expiryReportXlsx, scopeFrom } from "@/lib/reports/expiry";

export const runtime = "nodejs";

/** Expiry report: ?scope=expired|7|30|90|all, ?q= item search, ?format=json|pdf|xlsx|csv */
export const GET = handle(async (req) => {
  await requireApiUser("view");
  const sp = req.nextUrl.searchParams;
  const s = await getSettings();
  const r = await buildExpiryReport(scopeFrom(sp.get("scope")), s, sp.get("q"));
  const format = sp.get("format") ?? "json";
  if (format === "json") return ok({ report: r });
  const out =
    format === "pdf" ? { body: await expiryReportPdf(r, s), mime: "application/pdf", ext: "pdf" }
    : format === "xlsx" ? { body: await expiryReportXlsx(r, s), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" }
    : format === "csv" ? { body: expiryReportCsv(r), mime: "text/csv; charset=utf-8", ext: "csv" }
    : null;
  if (!out) throw new AppError("BAD_FORMAT", "Unknown format.");
  return new Response(new Uint8Array(out.body), {
    headers: {
      "Content-Type": out.mime,
      "Content-Disposition": `attachment; filename="${expiryFileName(r, out.ext)}"`,
      "Content-Length": String(out.body.length),
      "Cache-Control": "no-store",
    },
  });
});
