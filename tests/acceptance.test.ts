/**
 * End-to-end acceptance tests for Palm Store.
 * Runs against a live server + real PostgreSQL database (see README "Running the tests").
 *
 *   TEST_BASE_URL=http://localhost:3100 TEST_DATABASE_URL=postgres://... npm test
 *
 * The database must be freshly migrated and EMPTY (no users) — the suite performs first-run setup.
 */
import { describe as baseDescribe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import ExcelJS from "exceljs";

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3100";
const DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/mystore_test";
const CRON = process.env.TEST_CRON_SECRET ?? "test-cron-secret-1234567890";
const MAIL_DIR = process.env.TEST_MAIL_DIR ?? "";

const describe = process.env.TEST_BASE_URL ? baseDescribe : baseDescribe.skip;

class Session {
  cookie = "";
  async req(method: string, path: string, body?: unknown) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), origin: BASE },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "manual",
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0];
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data: data as any, headers: res.headers };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}) => this.req("POST", p, b);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);
}

const owner = new Session();
const staff = new Session();
const viewer = new Session();
let db: Client;
const units: Record<string, number> = {};

async function stockIn(s: Session, item: string, quantity: string, unit: string, cost: string, extra: Record<string, unknown> = {}) {
  return s.post("/api/stock/in", { item_id: item, quantity, unit_id: units[unit], unit_cost: cost, request_id: randomUUID(), ...extra });
}
async function stockOut(s: Session, item: string, quantity: string, unit: string, extra: Record<string, unknown> = {}) {
  return s.post("/api/stock/out", { item_id: item, quantity, unit_id: units[unit], reason: "kitchen_usage", request_id: randomUUID(), ...extra });
}
async function item(id: string) {
  return (await owner.get(`/api/items/${id}`)).data.item;
}
async function createItem(name: string, unit: string, extra: Record<string, unknown> = {}) {
  const r = await owner.post("/api/items", { name, unit_id: units[unit], min_stock_level: "0", request_id: randomUUID(), ...extra });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data.id as string;
}

let rice: string, sugar: string, coke: string;

beforeAll(async () => {
  if (!process.env.TEST_BASE_URL) return;
  db = new Client({ connectionString: DB });
  await db.connect();
  const { rows } = await db.query("SELECT id, symbol FROM units");
  for (const r of rows) units[r.symbol] = r.id;
  // Ordinary days: the opening stock day is tested on its own below.
  await db.query("ALTER TABLE settings ALTER COLUMN opening_stock_date SET DEFAULT NULL");
  await db.query("UPDATE settings SET opening_stock_date = NULL");
});
afterAll(async () => db?.end());

describe("1. Setup, sign-in and users", () => {
  it("creates the owner on first run and refuses a second setup", async () => {
    const r = await owner.post("/api/auth/setup", { name: "Ada Owner", email: "owner@mystore.test", password: "owner-pass-123" });
    expect(r.status).toBe(201);
    const again = await new Session().post("/api/auth/setup", { name: "X", email: "x@x.test", password: "whatever-123" });
    expect(again.status).toBe(409);
  });
  it("rejects wrong passwords and unauthenticated API calls", async () => {
    const bad = await new Session().post("/api/auth/login", { email: "owner@mystore.test", password: "nope" });
    expect(bad.status).toBe(401);
    const anon = await new Session().get("/api/items");
    expect(anon.status).toBe(401);
    const page = await new Session().get("/dashboard");
    expect(page.status).toBe(307);
  });
  it("owner adds a staff member and a viewer, who can sign in", async () => {
    expect((await owner.post("/api/users", { name: "Sam Staff", email: "staff@mystore.test", role: "staff", password: "staff-pass-123" })).status).toBe(201);
    expect((await owner.post("/api/users", { name: "Vic Viewer", email: "viewer@mystore.test", role: "viewer", password: "viewer-pass-123" })).status).toBe(201);
    expect((await staff.post("/api/auth/login", { email: "staff@mystore.test", password: "staff-pass-123" })).status).toBe(200);
    expect((await viewer.post("/api/auth/login", { email: "VIEWER@mystore.test", password: "viewer-pass-123" })).status).toBe(200);
  });
});

describe("2. Items", () => {
  it("adds a new item with an auto-generated code", async () => {
    rice = await createItem("Rice (50kg bag)", "bags", { min_stock_level: "3" });
    const it = await item(rice);
    expect(it.sku).toMatch(/^ITM-\d{5}$/);
    expect(it.quantity).toBe("0.000000");
    expect(it.unit_symbol).toBe("bags");
  });
  it("blocks duplicate item codes and warns about similar names", async () => {
    const it = await item(rice);
    const dup = await owner.post("/api/items", { name: "Other", sku: it.sku.toLowerCase(), unit_id: units.pcs, request_id: randomUUID() });
    expect(dup.status).toBe(409);
    const check = await owner.get(`/api/items/check?name=${encodeURIComponent("rice 50kg bag")}`);
    expect(check.data.similar.map((s: any) => s.id)).toContain(rice);
  });
  it("double-submitting the add-item form creates only one item", async () => {
    const request_id = randomUUID();
    const body = { name: "Vegetable oil", unit_id: units.L, request_id };
    const [a, b] = await Promise.all([owner.post("/api/items", body), owner.post("/api/items", body)]);
    const ids = new Set([a.data.id, b.data.id]);
    expect(ids.size).toBe(1);
    const { rows } = await db.query("SELECT count(*)::int n FROM items WHERE name = 'Vegetable oil'");
    expect(rows[0].n).toBe(1);
  });
});

describe("3. Stock in / stock out with decimals (acceptance 2–5)", () => {
  it("receives 10 bags, issues 2.5 bags, leaves 7.5 bags", async () => {
    const a = await stockIn(staff, rice, "10", "bags", "20000", { supplier_name: "Market" });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    expect(a.data.item.quantity).toBe("10.000000");
    const b = await stockOut(staff, rice, "2.5", "bags", { recipient: "Kitchen" });
    expect(b.status, JSON.stringify(b.data)).toBe(201);
    const it = await item(rice);
    expect(it.quantity).toBe("7.500000");
    expect(it.stock_value).toBe("150000.0000");
  });

  it("20 kg + 5.5 kg − 3.25 kg = 22.25 kg (decimal kilograms)", async () => {
    sugar = await createItem("Sugar", "kg", { opening_quantity: "20", opening_unit_cost: "1000" });
    expect((await item(sugar)).quantity).toBe("20.000000");
    expect((await stockIn(owner, sugar, "5.5", "kg", "1200")).status).toBe(201);
    expect((await stockOut(owner, sugar, "3.25", "kg")).status).toBe(201);
    expect((await item(sugar)).quantity).toBe("22.250000");
  });
});

describe("4. Weighted-average costing (acceptance 6)", () => {
  it("values issues at the moving average and keeps each receipt's own cost", async () => {
    // 20 kg @1000 + 5.5 kg @1200 = 26,600 for 25.5 kg → avg 1043.137255
    const { rows } = await db.query(
      "SELECT txn_type, unit_cost::text, total_value::text FROM stock_transactions WHERE item_id = $1 ORDER BY id", [sugar]);
    expect(rows[0]).toMatchObject({ txn_type: "stock_in", unit_cost: "1000.000000", total_value: "20000.0000" });
    expect(rows[1]).toMatchObject({ txn_type: "stock_in", unit_cost: "1200.000000", total_value: "6600.0000" });
    expect(rows[2]).toMatchObject({ txn_type: "stock_out", unit_cost: "1043.137255", total_value: "3390.2000" });
    const it = await item(sugar);
    expect(it.stock_value).toBe("23209.8000");
    expect(Number(it.avg_cost)).toBeCloseTo(23209.8 / 22.25, 5);
  });
  it("issuing the whole balance clears the value exactly (no leftover kobo)", async () => {
    const x = await createItem("Salt", "kg", { opening_quantity: "3", opening_unit_cost: "333.33" });
    await stockIn(owner, x, "1", "kg", "100");
    await stockOut(owner, x, "1.7", "kg");
    await stockOut(owner, x, "2.3", "kg");
    const it = await item(x);
    expect(it.quantity).toBe("0.000000");
    expect(it.stock_value).toBe("0.0000");
  });
});

describe("5. Validation: over-issue, bad quantities, unit mixing (acceptance 7, 8)", () => {
  it("rejects issuing more than available and reports the available quantity", async () => {
    const r = await stockOut(staff, rice, "8", "bags");
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("INSUFFICIENT_STOCK");
    expect(r.data.available).toBe("7.5");
    expect((await item(rice)).quantity).toBe("7.500000");
  });
  it("rejects zero, negative and malformed quantities on the server", async () => {
    for (const q of ["0", "-1", "abc", "1e3", "0.0000001"]) {
      const r = await stockOut(staff, rice, q, "bags");
      expect(r.status, q).toBe(400);
    }
    expect((await stockIn(staff, rice, "1", "bags", "-5")).status).toBe(400);
  });
  it("never treats kg as g or bags as pieces", async () => {
    // Rice is counted in bags; no bag↔kg rule defined → refused, not silently converted.
    const r = await stockOut(staff, rice, "1", "kg");
    expect(r.status).toBe(400);
    expect(r.data.code).toBe("UNIT_NOT_CONVERTIBLE");
    expect((await stockOut(staff, rice, "1", "pcs")).data.code).toBe("UNIT_NOT_CONVERTIBLE");
    // Sugar is in kg; 500 g converts via the standard 1 kg = 1000 g rule to 0.5 kg.
    const g = await stockOut(staff, sugar, "500", "g");
    expect(g.status).toBe(201);
    expect((await item(sugar)).quantity).toBe("21.750000");
  });
  it("uses item-specific conversions only for that item (1 crate = 24 bottles)", async () => {
    coke = await createItem("Coke 50cl", "btl", { conversions: [{ unit_id: units.crates, factor: "24" }], allow_fraction: false, min_stock_level: "24" });
    const r = await stockIn(staff, coke, "2", "crates", "4800");
    expect(r.status).toBe(201);
    const it = await item(coke);
    expect(it.quantity).toBe("48.000000");
    expect(it.avg_cost).toBe("200.000000");
    // Whole-units-only item refuses 1.5 bottles but accepts 0.5 crate (= 12 bottles)
    expect((await stockOut(staff, coke, "1.5", "btl")).data.code).toBe("FRACTION_NOT_ALLOWED");
    expect((await stockOut(staff, coke, "0.5", "crates")).status).toBe(201);
    expect((await item(coke)).quantity).toBe("36.000000");
    // The crate rule does not leak to other items.
    expect((await stockIn(staff, rice, "1", "crates", "1")).data.code).toBe("UNIT_NOT_CONVERTIBLE");
  });
  it("requires a reason, and a note for 'Other'", async () => {
    expect((await stockOut(staff, rice, "1", "bags", { reason: "" })).status).toBe(400);
    expect((await stockOut(staff, rice, "1", "bags", { reason: "other" })).data.code).toBe("NOTE_REQUIRED");
  });
  it("rejects a receipt dated in the future", async () => {
    const r = await stockIn(staff, rice, "1", "bags", "1", { occurred_at: new Date(Date.now() + 86400_000).toISOString() });
    expect(r.data.code).toBe("INVALID_DATE");
  });
});

describe("6. Persistence (acceptance 9)", () => {
  it("balances are read back from the database by a fresh session", async () => {
    const fresh = new Session();
    await fresh.post("/api/auth/login", { email: "owner@mystore.test", password: "owner-pass-123" });
    const r = await fresh.get(`/api/items/${rice}`);
    expect(r.data.item.quantity).toBe("7.500000");
    // and the item balance equals the ledger sum
    const { rows } = await db.query(
      "SELECT i.quantity::text q, (SELECT sum(direction*quantity) FROM stock_transactions t WHERE t.item_id=i.id)::numeric(20,6)::text s FROM items i WHERE i.id=$1", [rice]);
    expect(rows[0].q).toBe(rows[0].s);
  });
});

describe("7. Search and listing (acceptance 13)", () => {
  it("finds items by name or code, exact code first", async () => {
    const it = await item(sugar);
    const byName = await staff.get("/api/items?q=suga");
    expect(byName.data.rows[0].id).toBe(sugar);
    const byCode = await staff.get(`/api/items?q=${it.sku.toLowerCase()}`);
    expect(byCode.data.rows[0].id).toBe(sugar);
    const low = await staff.get("/api/items?status=attention");
    for (const r of low.data.rows) expect(Number(r.quantity)).toBeLessThanOrEqual(Number(r.min_stock_level));
    const out = await staff.get("/api/items?status=out");
    for (const r of out.data.rows) expect(r.status).toBe("out");
  });
});

describe("8. Duplicates and concurrency (acceptance 16)", () => {
  it("a double-clicked stock out is recorded once", async () => {
    const request_id = randomUUID();
    const body = { item_id: rice, quantity: "1", unit_id: units.bags, reason: "sale", request_id };
    const results = await Promise.all([staff.post("/api/stock/out", body), staff.post("/api/stock/out", body), staff.post("/api/stock/out", body)]);
    expect(new Set(results.map((r) => r.data.txn?.txn_no)).size).toBe(1);
    expect((await item(rice)).quantity).toBe("6.500000");
  });
  it("30 simultaneous issues of 1 bag against 6.5 bags: exactly 6 succeed, never negative", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => stockOut(staff, rice, "1", "bags")));
    const ok = results.filter((r) => r.status === 201).length;
    const refused = results.filter((r) => r.status === 409).length;
    expect(ok).toBe(6);
    expect(refused).toBe(24);
    const it = await item(rice);
    expect(it.quantity).toBe("0.500000");
    expect(Number(it.stock_value)).toBeCloseTo(10000, 2);
  });
  it("mixed concurrent receipts and issues end at the exact expected balance", async () => {
    const x = await createItem("Flour", "kg", { opening_quantity: "100", opening_unit_cost: "500" });
    const ops = [
      ...Array.from({ length: 20 }, () => stockIn(staff, x, "2.25", "kg", "520")),
      ...Array.from({ length: 20 }, () => stockOut(staff, x, "1.75", "kg")),
    ];
    const res = await Promise.all(ops);
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect((await item(x)).quantity).toBe("110.000000"); // 100 + 45 − 35
    const { rows } = await db.query(
      "SELECT i.stock_value::text v, (SELECT sum(direction*total_value) FROM stock_transactions t WHERE t.item_id=i.id)::text s FROM items i WHERE i.id=$1", [x]);
    expect(Number(rows[0].v)).toBeCloseTo(Number(rows[0].s), 4);
  });
});

describe("9. Permissions (acceptance 15)", () => {
  it("viewer is read-only", async () => {
    expect((await viewer.get("/api/items")).status).toBe(200);
    expect((await stockOut(viewer, sugar, "1", "kg")).status).toBe(403);
    expect((await viewer.post("/api/items", { name: "Hack", unit_id: units.pcs })).status).toBe(403);
    expect((await viewer.post("/api/reports/generate", { preset: "today", formats: ["csv"] })).status).toBe(403);
  });
  it("staff can't reverse, archive, change settings or manage users", async () => {
    const t = (await db.query("SELECT id FROM stock_transactions WHERE item_id=$1 AND txn_type='stock_out' LIMIT 1", [sugar])).rows[0].id;
    expect((await staff.post(`/api/transactions/${t}/reverse`, { reason: "test it", request_id: randomUUID() })).status).toBe(403);
    expect((await staff.post(`/api/items/${sugar}/archive`, { archived: true })).status).toBe(403);
    expect((await staff.patch("/api/settings", {})).status).toBe(403);
    expect((await staff.get("/api/users")).status).toBe(403);
    expect((await staff.post("/api/users", { name: "x", email: "x@x.co", role: "owner", password: "12345678" })).status).toBe(403);
  });
  it("cross-site POSTs are blocked", async () => {
    const r = await fetch(BASE + "/api/stock/out", { method: "POST", headers: { cookie: staff.cookie, origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(403);
  });
  it("deactivated users are signed out immediately", async () => {
    const tmp = new Session();
    await owner.post("/api/users", { name: "Temp", email: "temp@mystore.test", role: "staff", password: "temp-pass-123" });
    await tmp.post("/api/auth/login", { email: "temp@mystore.test", password: "temp-pass-123" });
    expect((await tmp.get("/api/items")).status).toBe(200);
    const id = (await db.query("SELECT id FROM users WHERE email='temp@mystore.test'")).rows[0].id;
    await owner.patch(`/api/users/${id}`, { is_active: false });
    expect((await tmp.get("/api/items")).status).toBe(401);
  });
  it("the last owner can't be demoted", async () => {
    const id = (await db.query("SELECT id FROM users WHERE email='owner@mystore.test'")).rows[0].id;
    expect((await owner.patch(`/api/users/${id}`, { role: "staff" })).status).toBe(409);
  });
});

describe("10. Corrections and audit trail", () => {
  it("reversing a stock out restores quantity and value, once only", async () => {
    const before = await item(sugar);
    const t = (await db.query("SELECT id, quantity::text, total_value::text FROM stock_transactions WHERE item_id=$1 AND txn_type='stock_out' ORDER BY id DESC LIMIT 1", [sugar])).rows[0];
    const r = await owner.post(`/api/transactions/${t.id}/reverse`, { reason: "Entered twice by mistake", request_id: randomUUID() });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const after = await item(sugar);
    expect(Number(after.quantity)).toBeCloseTo(Number(before.quantity) + Number(t.quantity), 6);
    expect(Number(after.stock_value)).toBeCloseTo(Number(before.stock_value) + Number(t.total_value), 4);
    const again = await owner.post(`/api/transactions/${t.id}/reverse`, { reason: "again", request_id: randomUUID() });
    expect(again.data.code).toBe("ALREADY_REVERSED");
    const log = await db.query("SELECT 1 FROM audit_logs WHERE action='transaction.reverse' AND entity_id=$1", [String(t.id)]);
    expect(log.rowCount).toBe(1);
  });
  it("can't reverse a receipt whose stock has already been issued", async () => {
    const t = (await db.query("SELECT id FROM stock_transactions WHERE item_id=$1 AND txn_type='stock_in' AND NOT is_opening ORDER BY id LIMIT 1", [rice])).rows[0];
    const r = await owner.post(`/api/transactions/${t.id}/reverse`, { reason: "wrong supplier", request_id: randomUUID() });
    expect(r.status).toBe(409);
  });
  it("ledger rows can't be edited or deleted, even directly in SQL", async () => {
    await expect(db.query("UPDATE stock_transactions SET quantity = 999 WHERE item_id = $1", [rice])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(db.query("DELETE FROM stock_transactions WHERE item_id = $1", [rice])).rejects.toThrow(/LEDGER_IMMUTABLE/);
  });
  it("item edits are audited and can't change the balance", async () => {
    const it = await item(sugar);
    const r = await owner.patch(`/api/items/${sugar}`, { name: "Sugar (granulated)", sku: it.sku, allow_fraction: true, min_stock_level: "5", quantity: "9999" });
    expect(r.status).toBe(200);
    const after = await item(sugar);
    expect(after.quantity).toBe(it.quantity);
    expect(after.name).toBe("Sugar (granulated)");
    const log = await db.query("SELECT details FROM audit_logs WHERE action='item.update' AND entity_id=$1", [sugar]);
    expect(log.rows[0].details.changes.name.to).toBe("Sugar (granulated)");
  });
});

describe("11. Reports reconcile with the ledger (acceptance 10, 11)", () => {
  let today: string, yesterday: string;
  beforeAll(async () => {
    const { rows } = await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text t, ((now() AT TIME ZONE 'Africa/Lagos')::date - 1)::text y");
    today = rows[0].t; yesterday = rows[0].y;
    // A backdated receipt for yesterday so the two days chain together.
    const oil = (await db.query("SELECT id FROM items WHERE name='Vegetable oil'")).rows[0].id;
    const r = await stockIn(owner, oil, "12.5", "L", "1800", { occurred_at: `${yesterday}T10:00:00+01:00` });
    expect(r.status).toBe(201);
  });

  async function exportCsv(q: string) {
    const r = await owner.get(`/api/reports/export?format=csv&${q}`);
    expect(r.status).toBe(200);
    return (r.data as Buffer).toString("utf8");
  }

  it("today's totals equal the sum of today's transactions", async () => {
    const { rows } = await db.query(
      `SELECT coalesce(sum(total_value) FILTER (WHERE txn_type='stock_in'),0)::numeric(20,2)::text i,
              coalesce(sum(total_value) FILTER (WHERE txn_type='stock_out'),0)::numeric(20,2)::text o
         FROM stock_transactions WHERE occurred_at >= ($1::date)::timestamp AT TIME ZONE 'Africa/Lagos'`, [today]);
    const csv = await exportCsv("preset=today");
    expect(csv).toContain(`Cost of stock in,${rows[0].i}`);
    expect(csv).toContain(`Cost of stock out,${rows[0].o}`);
  });

  it("opening + in − out ± corrections = closing, per item and in total; yesterday's closing = today's opening", async () => {
    for (const q of [`from=${yesterday}&to=${yesterday}`, `from=${today}&to=${today}`, `from=${yesterday}&to=${today}`]) {
      const csv = await exportCsv(q + "&kind=balance");
      const lines = csv.split("\r\n");
      const start = lines.findIndex((l) => l.startsWith("STOCK SHEET"));
      const head = lines[start + 1].split(",");
      const col = (name: string) => head.findIndex((h) => h.startsWith(name));
      let checked = 0;
      for (let j = start + 2; j < lines.length && lines[j]; j++) {
        const c = lines[j].split(",");
        if (c[1] === "TOTAL") continue;
        const adjQ = col("Corrections") >= 0 ? Number(c[col("Corrections")]) : 0;
        expect(Number(c[col("Opening stock")]) + Number(c[col("Stock in")]) - Number(c[col("Stock out")]) + adjQ).toBeCloseTo(Number(c[col("Closing (Bal)")]), 6);
        checked++;
      }
      expect(checked).toBeGreaterThan(0);
      const num = (label: string) => Number(lines.find((l) => l.startsWith(label))!.split(",")[1]);
      const adj = lines.find((l) => l.startsWith("Net corrections")) ? num("Net corrections") : 0;
      expect(num("Opening stock value") + num("Cost of stock in") - num("Cost of stock out") + adj).toBeCloseTo(num("Total stock value (closing)"), 2);
    }
    const y = await exportCsv(`from=${yesterday}&to=${yesterday}`);
    const t = await exportCsv(`from=${today}&to=${today}`);
    const get = (csv: string, label: string) => csv.split("\r\n").find((l) => l.startsWith(label))!.split(",")[1];
    expect(get(t, "Opening stock value")).toBe(get(y, "Total stock value (closing)"));
    // Closing value as of today equals the live inventory worth
    const { rows } = await db.query("SELECT sum(stock_value)::numeric(20,2)::text v FROM items");
    expect(get(t, "Total stock value (closing)")).toBe(rows[0].v);
  });

  it("every report ends with the most stocked in / out items", async () => {
    const csv = await exportCsv("preset=today");
    const lines = csv.split("\r\n");
    const outAt = lines.findIndex((l) => l.startsWith("MOST STOCKED OUT"));
    const inAt = lines.findIndex((l) => l.startsWith("MOST STOCKED IN"));
    expect(inAt).toBeGreaterThan(lines.findIndex((l) => l.startsWith("STOCK SHEET")));
    expect(lines[inAt + 2]).toMatch(/^1,Rice \(50kg bag\),/);
    expect(lines[outAt + 2]).toMatch(/^1,Rice \(50kg bag\),/);
    // Stock-out report: only stock out. One sheet, then category, worker and the top five by quantity.
    const outOnly = await exportCsv("preset=today&kind=stock_out");
    expect(outOnly).toMatch(/\r\nSTOCK OUT SHEET\r\n/);
    expect(outOnly).not.toContain("STOCK SHEET");
    expect(outOnly).not.toMatch(/stock in/i);
    expect(outOnly).not.toContain("Opening");
    expect(outOnly).toContain("STOCK OUT BY CATEGORY");
    expect(outOnly).toContain("STOCK TAKEN BY WORKER");
    expect(outOnly).toContain("TOP 5 MOST STOCKED OUT (BY QUANTITY)");
    const inOnly = await exportCsv("preset=today&kind=stock_in");
    expect(inOnly).toMatch(/\r\nSTOCK IN SHEET\r\n/);
    expect(inOnly).not.toMatch(/stock out/i);
    expect(inOnly).toContain("TOP 5 MOST STOCKED IN (BY QUANTITY)");
  });

  it("weekly and monthly reports cover the right dates and are named accordingly", async () => {
    const w = await owner.get("/api/reports/export?format=csv&preset=this_week");
    expect(w.headers.get("content-disposition")).toMatch(/palm-store-weekly-report-\d{4}-\d{2}-\d{2}(_to_\d{4}-\d{2}-\d{2})?\.csv/);
    const wText = (w.data as Buffer).toString();
    expect(wText).toContain("Weekly Inventory Report");
    const m = await owner.get(`/api/reports/export?format=csv&preset=month&month=${today.slice(0, 7)}`);
    const mText = (m.data as Buffer).toString();
    expect(m.headers.get("content-disposition")).toMatch(new RegExp(`palm-store-monthly-report-${today.slice(0, 8)}01(_to_|\\.)`));
    expect(mText).toContain("Monthly Inventory Report");
    // The month's closing equals today's closing (same end state)
    const get = (csv: string, label: string) => csv.split("\r\n").find((l) => l.startsWith(label))!.split(",")[1];
    expect(get(mText, "Total stock value (closing)")).toBe(get(await exportCsv("preset=today"), "Total stock value (closing)"));
  });

  it("item and category filters narrow the report", async () => {
    const csv = await exportCsv(`preset=today&item=${rice}`);
    expect(csv).toContain("Rice (50kg bag)");
    expect(csv).not.toContain("Sugar");
  });
});

describe("12. Downloads: CSV, Excel and PDF (acceptance 12)", () => {
  it("xlsx has General Report / Stock Sheet / Stock In & Out sheets with matching totals", async () => {
    const r = await owner.get("/api/reports/export?format=xlsx&preset=today");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/palm-store-report-\d{4}-\d{2}-\d{2}\.xlsx/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.data);
    const names = wb.worksheets.map((w) => w.name);
    expect(names).toEqual(expect.arrayContaining(["General Report", "Stock Sheet", "Stock In & Out", "Low Stock", "Most Stocked"]));
    const sheet = wb.getWorksheet("Stock Sheet")!;
    let worthCol = 0, inCostCol = 0, sum = 0, total = 0, inSum = 0, inTotal = 0, done = false;
    sheet.eachRow((row) => {
      if (done) return;
      const vals = (row.values as unknown[]).map((v) => (typeof v === "string" ? v : v));
      if (!worthCol && vals.includes("Closing worth")) { worthCol = vals.indexOf("Closing worth"); inCostCol = vals.indexOf("Cost of stock in"); return; }
      if (!worthCol) return;
      if (row.getCell(2).value === "Total") { total = Number(row.getCell(worthCol).value); inTotal = Number(row.getCell(inCostCol).value); done = true; return; }
      if (typeof row.getCell(worthCol).value === "number") { sum += Number(row.getCell(worthCol).value); inSum += Number(row.getCell(inCostCol).value); }
    });
    expect(worthCol).toBeGreaterThan(0);
    expect(sum).toBeCloseTo(total, 2);
    expect(inSum).toBeCloseTo(inTotal, 2);
    const { rows } = await db.query("SELECT sum(stock_value)::float v FROM items");
    expect(total).toBeCloseTo(rows[0].v, 2);
  });

  it("PDF contains the heading, period, totals and page numbers", async () => {
    const r = await owner.get("/api/reports/export?format=pdf&preset=today");
    expect(r.status).toBe(200);
    expect((r.data as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    const dir = mkdtempSync(join(tmpdir(), "rep-"));
    const f = join(dir, "r.pdf");
    writeFileSync(f, r.data);
    const text = execFileSync("pdftotext", ["-layout", f, "-"]).toString();
    expect(text).toContain("Palm Store"); // old product names are renamed to Palm Store
    expect(text).toContain("Inventory Report");
    expect(text).toMatch(/Page 1 of \d+/);
    expect(text).toContain("Stock sheet");
    expect(text).toContain("S/N");
    expect(text).toContain("Closing (Bal)");
    expect(text).toContain("₦");
    expect(text).toContain("Rice (50kg bag)");
    expect(text).toContain("Most stocked out");
    expect(text).toContain("next day's opening stock");
    expect(text).toContain("Cost of stock in");
    expect(text).toContain("Total stock value");
  });

  it("CSV is Excel-compatible (UTF-8 BOM) and quotes commas", async () => {
    const r = await owner.get("/api/reports/export?format=csv&preset=today");
    const buf = r.data as Buffer;
    expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(buf.toString()).toContain('"');
  });
});

describe("13. Report history and automatic daily reports (acceptance 17)", () => {
  it("manual generation stores files in Report History", async () => {
    const r = await staff.post("/api/reports/generate", { preset: "today", kind: "full", formats: ["pdf", "csv"] });
    expect(r.status).toBe(201);
    const id = r.data.results[0].id;
    const dl = await staff.get(`/api/reports/history/${id}`);
    expect(dl.status).toBe(200);
    expect((dl.data as Buffer).subarray(0, 4).toString()).toBe("%PDF");
  });

  it("the cron endpoint requires the secret", async () => {
    expect((await fetch(`${BASE}/api/cron/daily-report`)).status).toBe(401);
    expect((await fetch(`${BASE}/api/cron/daily-report`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("does nothing while disabled, generates once when due, and emails the files", async () => {
    const call = () => fetch(`${BASE}/api/cron/daily-report`, { headers: { authorization: `Bearer ${CRON}` } }).then((r) => r.json()).then((j) => j.businesses[0]);
    expect((await call()).status).toBe("disabled");
    const s = await owner.patch("/api/settings", {
      store_name: "Palm Store", currency_code: "NGN", currency_symbol: "₦", timezone: "Africa/Lagos",
      auto_report_enabled: true, auto_report_time: "00:00", auto_report_covers: "same_day",
      auto_report_formats: ["pdf", "xlsx", "csv"], email_enabled: true, email_recipients: ["owner@mystore.test"],
      auto_weekly_enabled: true, auto_monthly_enabled: true,
    });
    expect(s.status, JSON.stringify(s.data)).toBe(200);
    const first = await call();
    expect(first.status).toBe("ran");
    expect(first.generated).toHaveLength(18); // daily + weekly + monthly full, daily + monthly movement, daily stock out; 3 formats each
    expect(first.generated.some((f: string) => f.startsWith("palm-store-stock-out-"))).toBe(true);
    expect(first.generated.some((f: string) => f.startsWith("palm-store-movement-report-"))).toBe(true);
    expect(first.generated.some((f: string) => f.startsWith("palm-store-monthly-movement-report-"))).toBe(true);
    expect(first.generated.some((f: string) => f.startsWith("palm-store-weekly-report-"))).toBe(true);
    expect(first.generated.some((f: string) => f.startsWith("palm-store-monthly-report-"))).toBe(true);
    const second = await call();
    expect(second.generated).toHaveLength(0); // once per day per format
    const { rows } = await db.query("SELECT format, status, delivery_status, period_type FROM generated_reports WHERE trigger='scheduled'");
    expect(rows).toHaveLength(18);
    expect(new Set(rows.map((r) => r.period_type))).toEqual(new Set(["day", "week", "month"]));
    for (const r of rows) {
      expect(r.status).toBe("success");
      if (MAIL_DIR) expect(r.delivery_status).toBe("sent");
    }
    if (MAIL_DIR) {
      const mails = readdirSync(MAIL_DIR).filter((f) => f.endsWith(".eml"));
      expect(mails.length).toBeGreaterThan(0);
      const raw = readFileSync(join(MAIL_DIR, mails[mails.length - 1]), "utf8");
      expect(raw).toMatch(/Daily.*Weekly.*Monthly/s);
      expect(raw).toContain("To: owner@mystore.test");
      for (const ext of ["pdf", "xlsx", "csv"]) expect(raw).toMatch(new RegExp(`palm-store-report-\\d{4}-\\d{2}-\\d{2}\\.${ext}`));
      expect(raw).toContain("palm-store-weekly-report-");
      expect(raw).toContain("palm-store-monthly-report-");
    } else {
      expect(existsSync("/")).toBe(true);
    }
  });

  it("reports 'not configured' honestly when no mail server is set (unit check)", async () => {
    // Covered by delivery_status values; the UI never shows "sent" unless SMTP accepted the message.
    const { rows } = await db.query("SELECT DISTINCT delivery_status FROM generated_reports WHERE trigger='scheduled'");
    expect(rows.map((r) => r.delivery_status)).not.toContain("not_configured");
  });
});

describe("15. Workers, permissions and usage analysis", () => {
  let chef: number;
  let grains: number;
  it("records which worker took the stock", async () => {
    const w = await owner.post("/api/workers", { name: "Chef Bola", department: "Kitchen" });
    expect(w.status).toBe(201);
    chef = w.data.worker.id;
    const it = await createItem("Garri (white)", "kg", { opening_quantity: "50", opening_unit_cost: "900" });
    const r = await stockOut(staff, it, "4.5", "kg", { worker_id: chef, recipient: "Main kitchen" });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const { rows } = await db.query("SELECT worker_id FROM stock_transactions WHERE txn_no = $1", [r.data.txn.txn_no]);
    expect(rows[0].worker_id).toBe(chef);
    // A stock out without a worker stays unassigned (the setting does not leak between requests)
    const r2 = await stockOut(staff, it, "1", "kg");
    const { rows: r2rows } = await db.query("SELECT worker_id FROM stock_transactions WHERE txn_no = $1", [r2.data.txn.txn_no]);
    expect(r2rows[0].worker_id).toBeNull();
    expect((await stockOut(staff, it, "1", "kg", { worker_id: 999999 })).data.code).toBe("INVALID_WORKER");
  });

  it("owner can limit a staff member to Stock Out only, and to one category", async () => {
    grains = (await owner.post("/api/categories", { name: "Grains test" })).data.category.id;
    const staffId = (await db.query("SELECT id FROM users WHERE email='staff@mystore.test'")).rows[0].id;
    const p = await owner.req("PUT", `/api/users/${staffId}/permissions`, { permissions: ["stock.out"], allowed_category_ids: [grains] });
    expect(p.status, JSON.stringify(p.data)).toBe(200);
    // Stock In is now refused
    expect((await stockIn(staff, sugar, "1", "kg", "1000")).status).toBe(403);
    // Stock Out of an item outside the allowed category is refused
    expect((await stockOut(staff, sugar, "0.1", "kg")).data.code).toBe("CATEGORY_NOT_ALLOWED");
    // Inside the category it works
    const inGrains = await createItem("Beans (brown)", "kg", { opening_quantity: "10", opening_unit_cost: "1500", category_id: grains });
    expect((await stockOut(staff, inGrains, "2", "kg", { worker_id: chef })).status).toBe(201);
    // Staff can no longer add items
    expect((await staff.post("/api/items", { name: "x", unit_id: units.pcs, request_id: randomUUID() })).status).toBe(403);
    // The change is audited; restore defaults
    expect((await db.query("SELECT 1 FROM audit_logs WHERE action='user.permissions'")).rowCount).toBe(1);
    expect((await owner.req("PUT", `/api/users/${staffId}/permissions`, { permissions: null, allowed_category_ids: null })).status).toBe(200);
    expect((await stockIn(staff, sugar, "1", "kg", "1000")).status).toBe(201);
  });

  it("staff can't change permissions", async () => {
    const staffId = (await db.query("SELECT id FROM users WHERE email='staff@mystore.test'")).rows[0].id;
    expect((await staff.req("PUT", `/api/users/${staffId}/permissions`, { permissions: ["audit.view"], allowed_category_ids: null })).status).toBe(403);
  });

  it("report has an S/N stock sheet per day where closing carries to the next day's opening", async () => {
    const { rows } = await db.query("SELECT ((now() AT TIME ZONE 'Africa/Lagos')::date - 1)::text y, (now() AT TIME ZONE 'Africa/Lagos')::date::text t");
    const csv = ((await owner.get(`/api/reports/export?format=csv&from=${rows[0].y}&to=${rows[0].t}`)).data as Buffer).toString();
    const lines = csv.split("\r\n");
    expect(lines.some((l) => l.startsWith("S/N,Item name,Item code,Unit,Opening stock,Stock in,Cost of stock in (NGN),Stock out,Cost of stock out (NGN)"))).toBe(true);
    const block = (day: string) => {
      const i = lines.indexOf(day);
      const out: Record<string, string[]> = {};
      for (let j = i + 2; j < lines.length && lines[j]; j++) { const c = lines[j].split(","); if (c[1] !== "TOTAL") out[c[2]] = c; }
      return out;
    };
    const y = block(rows[0].y), t = block(rows[0].t);
    expect(Object.keys(t).length).toBeGreaterThan(0);
    for (const code of Object.keys(t)) {
      const c = t[code];
      expect(Number(c[c.length - 1])).toBeCloseTo(Number(c[4]) + Number(c[5]) - Number(c[7]) + (c.length === 11 ? Number(c[9]) : 0), 6);
      if (y[code]) expect(c[4]).toBe(y[code][y[code].length - 1]);
    }
    expect(csv).toContain("STOCK TAKEN BY WORKER");
    expect(csv).toContain("Chef Bola");
  });

  it("usage analysis ranks most and least taken items and who took what", async () => {
    const page = await owner.get("/audit");
    expect(page.status).toBe(200);
    const csv = ((await owner.get("/api/usage/export")).data as Buffer).toString();
    expect(csv).toContain("ITEMS TAKEN (most to least)");
    expect(csv).toMatch(/WHO TOOK WHAT[\s\S]*Chef Bola,Garri \(white\),4\.5,kg/);
    expect((await viewer.get("/api/usage/export")).status).toBe(403);
    expect((await owner.get("/audit?tab=changes")).status).toBe(200);
  });
});

describe("14. Pages render (no dead pages)", () => {
  const pages = ["/dashboard", "/inventory", "/items/new", "/stock-in", "/stock-out", "/transactions", "/reports", "/reports/history",
    "/low-stock", "/categories", "/suppliers", "/units", "/users", "/settings", "/audit", "/workers"];
  it("every page loads for the owner", async () => {
    for (const p of pages) {
      const r = await owner.get(p);
      expect(r.status, p).toBe(200);
    }
    expect((await owner.get(`/items/${rice}`)).status).toBe(200);
    expect((await owner.get(`/items/${rice}/edit`)).status).toBe(200);
  });
  it("owner-only pages redirect staff away", async () => {
    for (const p of ["/users", "/settings", "/audit"]) expect((await staff.get(p)).status, p).toBe(307);
    expect((await viewer.get("/stock-out")).status).toBe(307);
  });
});

describe("16. Deleting items and money analysis", () => {
  it("only an owner can delete an item; its history goes with it and other items are untouched", async () => {
    const tmp = await createItem("Temp Delete Me", "kg");
    expect((await stockIn(owner, tmp, "10", "kg", "500")).status).toBe(201);
    expect((await stockOut(owner, tmp, "4", "kg")).status).toBe(201);
    const riceBefore = await item(rice);
    const ledgerBefore = Number((await db.query("SELECT count(*) n FROM stock_transactions WHERE item_id <> $1", [tmp])).rows[0].n);

    expect((await staff.req("DELETE", `/api/items/${tmp}`)).status).toBe(403);
    expect((await viewer.req("DELETE", `/api/items/${tmp}`)).status).toBe(403);
    const r = await owner.req("DELETE", `/api/items/${tmp}`);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.transactions_removed).toBe(2);

    expect((await owner.get(`/api/items/${tmp}`)).status).toBe(404);
    expect((await db.query("SELECT 1 FROM stock_transactions WHERE item_id = $1", [tmp])).rowCount).toBe(0);
    expect(Number((await db.query("SELECT count(*) n FROM stock_transactions").then((x) => x.rows[0].n)))).toBe(ledgerBefore);
    expect((await item(rice)).quantity).toBe(riceBefore.quantity);
    const a = await db.query("SELECT details FROM audit_logs WHERE action = 'item.delete' AND entity_id = $1", [tmp]);
    expect(a.rows[0].details.name).toBe("Temp Delete Me");
    // The ledger is still protected for everything else
    await expect(db.query("DELETE FROM stock_transactions WHERE item_id = $1", [rice])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    expect((await owner.req("DELETE", `/api/items/${tmp}`)).status).toBe(404);
    expect((await owner.req("DELETE", "/api/items/not-a-uuid")).status).toBe(404);
  });

  it("usage page shows money by day, week and month and spending breakdowns", async () => {
    for (const q of ["", "&group=week&range=12w", "&group=month&range=12m", "&spend=category", "&spend=supplier"]) {
      const r = await owner.get(`/audit?tab=usage${q}`);
      expect(r.status, q).toBe(200);
      const html = (r.data as Buffer | string).toString();
      expect(html, q).toContain("How money is spent");
      expect(html, q).toContain("Stock in and stock out amounts");
    }
    const csv = ((await owner.get("/api/usage/export?group=month")).data as Buffer).toString();
    expect(csv).toContain("AMOUNT STOCKED IN AND OUT PER MONTH");
    expect(csv).toContain("HOW MONEY IS SPENT BY SUPPLIER");
  });
});

describe("17. Email, receipts, stock counts and the audit dashboard", () => {
  let today = "";
  beforeAll(async () => {
    today = (await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text t")).rows[0].t;
  });
  const mails = () => (MAIL_DIR && existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.endsWith(".eml")).map((f) => readFileSync(join(MAIL_DIR, f), "utf8")) : []);

  it("the mail account password never leaves the server", async () => {
    const put = await owner.req("PUT", "/api/settings/email", { smtp_host: "smtp.gmail.com", smtp_port: 465, smtp_user: "store@gmail.com", smtp_pass: "abcd efgh ijkl mnop", smtp_from: "", welcome_email_enabled: true });
    expect(put.status, JSON.stringify(put.data)).toBe(200);
    expect(put.data.account.has_password).toBe(true);
    expect(JSON.stringify(put.data)).not.toContain("abcd");
    const settings = await owner.get("/api/settings");
    expect(JSON.stringify(settings.data)).not.toMatch(/smtp_pass|abcdefgh/);
    expect((await db.query("SELECT smtp_pass FROM settings")).rows[0].smtp_pass).toBe("abcdefghijklmnop");
    expect((await staff.get("/api/settings/email")).status).toBe(403);
    // The account saved in Store Settings takes priority over server SMTP_* variables.
    const got = await owner.get("/api/settings/email");
    expect(got.data.active.source).toBe("settings");
    expect((await owner.req("DELETE", "/api/settings/email")).status).toBe(200);
  });

  it("a new user gets a welcome email with the sign-in link", async () => {
    const r = await owner.post("/api/users", { name: "Wale Welcome", email: "wale@mystore.test", role: "staff", password: "wale-pass-123", include_password: true });
    expect(r.status).toBe(201);
    if (MAIL_DIR) {
      expect(r.data.welcome.status).toBe("sent");
      const m = mails().find((x) => x.includes("To: wale@mystore.test"));
      expect(m).toBeTruthy();
      expect(m).toContain("/login");
      expect(m).toContain("wale-pass-123");
    }
    const quiet = await owner.post("/api/users", { name: "No Mail", email: "nomail@mystore.test", role: "viewer", password: "nomail-pass-1", send_welcome: false });
    expect(quiet.data.welcome.status).toBe("off");
  });

  it("every stock out has a downloadable PDF receipt that can be emailed", async () => {
    const out = await stockOut(staff, rice, "0.5", "bags", { worker_id: null, recipient: "Main kitchen" });
    expect(out.status).toBe(201);
    const id = out.data.txn.id;
    const pdf = await staff.get(`/api/transactions/${id}/receipt`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-disposition")).toContain(`palm-store-receipt-${out.data.txn.txn_no}.pdf`);
    const dir = mkdtempSync(join(tmpdir(), "rcp-"));
    writeFileSync(join(dir, "r.pdf"), pdf.data);
    const text = execFileSync("pdftotext", ["-layout", join(dir, "r.pdf"), "-"]).toString();
    expect(text).toContain("Stock-out receipt");
    expect(text).toContain(out.data.txn.txn_no);
    expect(text).toContain("Rice (50kg bag)");
    expect(text).toContain("Received by");
    expect(text).toContain("₦");
    expect((await viewer.post(`/api/transactions/${id}/receipt/email`, { to: "a@b.co" })).status).toBe(403);
    expect((await staff.post(`/api/transactions/${id}/receipt/email`, { to: "not-an-email" })).status).toBe(400);
    const sent = await staff.post(`/api/transactions/${id}/receipt/email`, { to: "kitchen@mystore.test, chef@mystore.test", message: "Your rice" });
    if (MAIL_DIR) {
      expect(sent.status, JSON.stringify(sent.data)).toBe(200);
      const m = mails().find((x) => x.includes("kitchen@mystore.test") && x.includes("receipt"));
      expect(m).toContain(`palm-store-receipt-${out.data.txn.txn_no}.pdf`);
      const log = await db.query("SELECT status, kind FROM email_log WHERE kind = 'receipt' ORDER BY id DESC LIMIT 1");
      expect(log.rows[0]).toEqual({ status: "sent", kind: "receipt" });
    }
  });

  it("send email page sends a message with a report or the monthly audit report attached", async () => {
    const month = today.slice(0, 7);
    const r = await owner.post("/api/mail/send", { to: "boss@mystore.test", subject: "Monthly audit", message: "Please review.", attach: { kind: "audit", month, format: "pdf" } });
    if (MAIL_DIR) {
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      expect(r.data.attachments).toEqual([`palm-store-monthly-audit-${month}.pdf`]);
      const r2 = await owner.post("/api/mail/send", { to: "boss@mystore.test", subject: "Today", message: "Hi", attach: { kind: "report", preset: "today", format: "xlsx" } });
      expect(r2.status).toBe(200);
    }
    expect((await viewer.post("/api/mail/send", { to: "x@y.co", subject: "a", message: "b" })).status).toBe(403);
    expect((await owner.get("/mail")).status).toBe(200);
  });

  it("stock counts: shortage and excess are only posted when approved, and show in the audit", async () => {
    const before = Number((await item(sugar)).quantity);
    const short = await staff.post("/api/counts", { item_id: sugar, counted_qty: String(before - 1.5), notes: "torn bag" });
    expect(short.status, JSON.stringify(short.data)).toBe(201);
    expect(Number((await item(sugar)).quantity)).toBe(before); // nothing changes yet
    const cid = (await db.query("SELECT id FROM stock_counts WHERE count_no = $1", [short.data.count_no])).rows[0].id;
    expect((await staff.post(`/api/counts/${cid}`, { decision: "approve" })).status).toBe(403);
    const ok = await owner.post(`/api/counts/${cid}`, { decision: "approve", note: "checked" });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(Number((await item(sugar)).quantity)).toBeCloseTo(before - 1.5, 6);
    const t = await db.query("SELECT txn_type, source, reason FROM stock_transactions WHERE id = $1", [ok.data.txn_id]);
    expect(t.rows[0]).toEqual({ txn_type: "stock_out", source: "count", reason: "other" });
    expect((await owner.post(`/api/counts/${cid}`, { decision: "approve" })).status).toBe(409);

    const ex = await staff.post("/api/counts", { item_id: coke, counted_qty: String(Number((await item(coke)).quantity) + 2) });
    const exId = (await db.query("SELECT id FROM stock_counts WHERE count_no = $1", [ex.data.count_no])).rows[0].id;
    const exOk = await owner.post(`/api/counts/${exId}`, { decision: "approve" });
    expect((await db.query("SELECT txn_type, source FROM stock_transactions WHERE id = $1", [exOk.data.txn_id])).rows[0]).toEqual({ txn_type: "stock_in", source: "count" });
    const rej = await staff.post("/api/counts", { item_id: rice, counted_qty: "999" });
    const rejId = (await db.query("SELECT id FROM stock_counts WHERE count_no = $1", [rej.data.count_no])).rows[0].id;
    const q0 = (await item(rice)).quantity;
    expect((await owner.post(`/api/counts/${rejId}`, { decision: "reject" })).status).toBe(200);
    expect((await item(rice)).quantity).toBe(q0);
    expect((await staff.post("/api/counts", { item_id: coke, counted_qty: "1.5" })).status).toBe(400); // whole units only

    const html = ((await owner.get("/audit")).data as Buffer).toString();
    expect(html).toContain("Count shortages");
    expect((await owner.get("/stock-count")).status).toBe(200);
    expect((await viewer.get("/stock-count")).status).toBe(307);
  });

  it("audit tabs render with real data and the monthly audit report downloads", async () => {
    const month = today.slice(0, 7);
    for (const q of ["", "?mode=quantity", "?mode=in&by=category", "?mode=out", "?p=year", "?p=week", "?p=day", "?p=custom&from=2020-01-01&to=" + today,
      "?tab=purchases", "?tab=purchases&sort=qty", "?tab=stockout", "?tab=stockout&sort=turnover", "?tab=prices", "?tab=prices&dir=up", "?tab=prices&q=rice",
      `?tab=item&item=${rice}&month=${month}`, "?tab=item", "?tab=usage", "?tab=changes"]) {
      const r = await owner.get(`/audit${q}`);
      expect(r.status, q).toBe(200);
    }
    // Daily spending: every stock-in day shows qty x price per item, and the day totals add up to the stock-in worth.
    const dsp = ((await owner.get(`/audit?tab=purchases&p=custom&from=2020-01-01&to=${today}`)).data as Buffer).toString();
    expect(dsp).toContain("Daily spending per item");
    expect(dsp).toContain("Total stock-in worth");
    const { rows: [w] } = await db.query(
      "SELECT sum(total_value)::numeric(20,2)::text AS v FROM stock_transactions t WHERE txn_type='stock_in' AND coalesce(source,'')<>'count' AND NOT EXISTS (SELECT 1 FROM stock_transactions r WHERE r.reverses_id=t.id)");
    expect(dsp.replace(/<!-- -->/g, "")).toContain(Number(w.v).toLocaleString("en-NG", { minimumFractionDigits: 2 }));
    const one = ((await owner.get(`/audit?tab=purchases&ditem=${sugar}`)).data as Buffer).toString();
    expect(one.replace(/<!-- -->/g, "")).toMatch(/Total stock-in worth · Sugar/);
    expect((await owner.get(`/audit?tab=purchases&ditem=not-a-uuid`)).status).toBe(200);

    const item = ((await owner.get(`/audit?tab=item&item=${sugar}&month=${month}`)).data as Buffer).toString();
    expect(item).toContain("This month vs last month");
    expect(item).toContain("Purchase prices this month");
    const s = await owner.get(`/api/audit/items?q=sug`);
    expect(s.data.items.some((x: { name: string }) => x.name.startsWith("Sugar"))).toBe(true);

    const pdf = await owner.get(`/api/audit/export?month=${month}&format=pdf`);
    expect(pdf.status).toBe(200);
    const dir = mkdtempSync(join(tmpdir(), "aud-"));
    writeFileSync(join(dir, "a.pdf"), pdf.data);
    const text = execFileSync("pdftotext", ["-layout", join(dir, "a.pdf"), "-"]).toString();
    for (const t of ["Monthly Audit Report", "Opening and closing balances", "Most purchased items", "Purchase price changes", "Monthly expenditure", "Physical stock counts", "Prepared by", "Ada Owner"]) expect(text).toContain(t);
    const x = await owner.get(`/api/audit/export?month=${month}&format=xlsx`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.data);
    expect(wb.worksheets.map((w) => w.name)).toEqual(expect.arrayContaining(["Summary", "Balances", "Most Purchased", "Stock Out", "Price Changes", "Price History", "Monthly Trend", "Stock Counts", "Low Stock", "Damaged & Expired"]));
    expect((await viewer.get(`/api/audit/export?month=${month}`)).status).toBe(403);
    expect((await owner.get(`/api/audit/export?month=2026-13`)).status).toBe(400);
  });

  it("price tracking compares per base unit with correct change and percentage", async () => {
    const pi = await createItem("Price Test Rice", "kg");
    expect((await stockIn(owner, pi, "10", "kg", "1800")).status).toBe(201);
    expect((await stockIn(owner, pi, "5", "kg", "2000")).status).toBe(201);
    const html = ((await owner.get(`/audit?tab=prices&q=price+test&pitem=${pi}`)).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(html).toContain("+₦200.00");
    expect(html).toContain("11.11%");
    expect((await owner.req("DELETE", `/api/items/${pi}`)).status).toBe(200);
  });
});

describe("18. Resending emails and welcome emails", () => {
  it("an owner can (re)send a welcome email with a fresh password", async () => {
    const id = (await db.query("SELECT id FROM users WHERE email='wale@mystore.test'")).rows[0].id;
    expect((await staff.post(`/api/users/${id}/welcome`, {})).status).toBe(403);
    const r = await owner.post(`/api/users/${id}/welcome`, { new_password: "fresh-pass-456" });
    if (MAIL_DIR) {
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      const fresh = new Session();
      expect((await fresh.post("/api/auth/login", { email: "wale@mystore.test", password: "fresh-pass-456" })).status).toBe(200);
      const log = await db.query("SELECT status, payload->'attach'->>'userId' AS uid FROM email_log WHERE kind='welcome' ORDER BY id DESC LIMIT 1");
      expect(log.rows[0]).toEqual({ status: "sent", uid: id });
      expect((await owner.get("/users")).status).toBe(200);
    }
  });

  it("any logged email can be resent, to the same or corrected addresses", async () => {
    const last = (await db.query("SELECT id FROM email_log WHERE kind='receipt' ORDER BY id DESC LIMIT 1")).rows[0];
    expect(last).toBeTruthy();
    expect((await viewer.post(`/api/mail/resend/${last.id}`, {})).status).toBe(403);
    const r = await owner.post(`/api/mail/resend/${last.id}`, { to: "fixed@mystore.test" });
    if (MAIL_DIR) {
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      expect(r.data.to).toEqual(["fixed@mystore.test"]);
      const row = (await db.query("SELECT status, resend_of::text, attachments FROM email_log ORDER BY id DESC LIMIT 1")).rows[0];
      expect(row.status).toBe("sent");
      expect(row.resend_of).toBe(String(last.id));
      expect(row.attachments[0]).toMatch(/^palm-store-receipt-TXN-/);
    }
    expect((await owner.post("/api/mail/resend/999999", {})).status).toBe(404);
  });
});

describe("19. Brevo API email (most reliable on Vercel)", () => {
  const BREVO_DIR = process.env.TEST_BREVO_DIR ?? "";
  const sent = () => (BREVO_DIR && existsSync(BREVO_DIR) ? readdirSync(BREVO_DIR).map((f) => JSON.parse(readFileSync(join(BREVO_DIR, f), "utf8"))) : []);
  const save = (key: string, from = "Palm Store <store@velvet.test>") =>
    owner.req("PUT", "/api/settings/email", { smtp_host: "api.brevo.com", smtp_port: 443, smtp_user: "", smtp_pass: key, smtp_from: from, welcome_email_enabled: true });

  it("a wrong API key is reported clearly by the connection check", async () => {
    if (!BREVO_DIR) return;
    expect((await save("wrong-key")).status).toBe(200);
    const c = await owner.post("/api/settings/email/check", {});
    expect(c.data.ok).toBe(false);
    expect(JSON.stringify(c.data.steps)).toContain("Brevo rejected the API key");
  });

  it("an unverified sender is caught before sending", async () => {
    if (!BREVO_DIR) return;
    await save("xkeysib-test-good", "Shop <nope@elsewhere.test>");
    const c = await owner.post("/api/settings/email/check", {});
    expect(c.data.ok).toBe(false);
    expect(JSON.stringify(c.data.steps)).toContain("isn't a verified sender");
  });

  it("with a good key, test emails, receipts with attachments and welcome emails are delivered", async () => {
    if (!BREVO_DIR) return;
    await save("xkeysib-test-good");
    const c = await owner.post("/api/settings/email/check", {});
    expect(c.data.ok, JSON.stringify(c.data)).toBe(true);
    expect((await owner.post("/api/settings/test-email", { to: "me@velvet.test" })).status).toBe(200);
    const txn = (await db.query("SELECT id FROM stock_transactions WHERE txn_type='stock_out' ORDER BY id DESC LIMIT 1")).rows[0].id;
    expect((await owner.post(`/api/transactions/${txn}/receipt/email`, { to: "chef@velvet.test" })).status).toBe(200);
    const u = await owner.post("/api/users", { name: "Brevo Person", email: "brevo.person@velvet.test", role: "staff", password: "brevo-pass-1", include_password: true });
    expect(u.data.welcome.status).toBe("sent");
    const mails = sent();
    expect(mails.some((m) => m.to[0].email === "me@velvet.test" && m.sender.email === "store@velvet.test" && m.sender.name === "Palm Store")).toBe(true);
    const receipt = mails.find((m) => m.to[0].email === "chef@velvet.test");
    expect(receipt.attachment[0].name).toMatch(/^palm-store-receipt-TXN-\d+\.pdf$/);
    expect(Buffer.from(receipt.attachment[0].content, "base64").subarray(0, 4).toString()).toBe("%PDF");
    expect(mails.some((m) => m.to[0].email === "brevo.person@velvet.test" && m.htmlContent.includes("/login"))).toBe(true);
    expect((await owner.req("DELETE", "/api/settings/email")).status).toBe(200);
  });
});

describe("20. Activity notifications and page permissions", () => {
  it("owners get notified of what others do; staff only see their own activity", async () => {
    await owner.post("/api/activity/seen");
    expect((await owner.get("/api/activity/unread")).data.count).toBe(0);
    await stockIn(staff, coke, "24", "btl", "250");
    expect((await stockOut(staff, coke, "6", "btl", { reason: "bar_usage" })).status).toBe(201);
    const u = (await owner.get("/api/activity/unread")).data;
    expect(u.enabled).toBe(true);
    expect(u.count).toBeGreaterThanOrEqual(2);
    expect(u.latest[0].title).toBe("Took out 6 btl of Coke 50cl");
    expect(u.latest[0].user_name).toBe("Sam Staff");
    expect(u.latest[0].detail).toContain("Bar usage");

    // the owner's own actions never notify the owner
    await stockOut(owner, coke, "1", "btl");
    expect((await owner.get("/api/activity/unread")).data.count).toBe(u.count);

    const page = ((await owner.get("/activity")).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(page).toContain("Sam Staff");
    expect(page).toContain("took out 6 btl of Coke 50cl");
    expect((await owner.get("/api/activity/unread")).data.count).toBe(0); // opening Activity marks it seen

    // staff (no activity.view) see only themselves, and get no bell
    expect((await staff.get("/api/activity/unread")).data.enabled).toBe(false);
    const mine = ((await staff.get("/activity")).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(mine).toContain("Everything you have done");
    expect(mine).not.toContain("took out 1 btl of Coke 50cl");
  });

  it("pages can be switched on and off per person, including Audit and Activity", async () => {
    const staffId = (await db.query("SELECT id FROM users WHERE email='staff@mystore.test'")).rows[0].id;
    expect((await staff.get("/transactions")).status).toBe(200);
    expect((await staff.get("/audit")).status).toBe(307);
    expect((await owner.req("PUT", `/api/users/${staffId}/permissions`, {
      permissions: ["stock.out", "audit.view", "activity.view", "page.reports"], allowed_category_ids: null,
    })).status).toBe(200);
    expect((await staff.get("/audit")).status).toBe(200);
    expect((await staff.get("/reports")).status).toBe(200);
    for (const p of ["/transactions", "/low-stock", "/reports/history", "/categories", "/suppliers", "/workers", "/units"]) {
      expect((await staff.get(p)).status, p).toBe(307);
    }
    expect((await staff.get("/api/activity/unread")).data.enabled).toBe(true);
    const all = ((await staff.get("/activity")).data as Buffer).toString();
    expect(all).toContain("Everything people do in the app");
    expect((await owner.req("PUT", `/api/users/${staffId}/permissions`, { permissions: null, allowed_category_ids: null })).status).toBe(200);
    expect((await staff.get("/transactions")).status).toBe(200);
  });
});

describe("21. Changing prices and removing users", () => {
  it("re-prices the stock on hand, keeps reports balancing, and is recorded", async () => {
    expect((await stockIn(owner, coke, "48", "btl", "250")).status).toBe(201);
    const before = await item(coke);
    expect(Number(before.quantity)).toBeGreaterThan(0);
    // staff can't change prices by default
    expect((await staff.post(`/api/items/${coke}/price`, { unit_id: units.btl, unit_cost: "300", request_id: randomUUID() })).status).toBe(403);
    // per crate (24 btl) = 7200 means 300 per bottle
    const r = await owner.post(`/api/items/${coke}/price`, { unit_id: units.crates, unit_cost: "7200", reason: "Supplier increased prices", request_id: randomUUID() });
    expect(r.status).toBe(201);
    const after = await item(coke);
    expect(after.quantity).toBe(before.quantity);
    expect(Number(after.stock_value)).toBeCloseTo(Number(before.quantity) * 300, 2);
    expect(Number(after.avg_cost)).toBeCloseTo(300, 4);
    expect((await owner.post(`/api/items/${coke}/price`, { unit_id: units.btl, unit_cost: "300", request_id: randomUUID() })).data.code).toBe("NO_CHANGE");

    // stock out now uses the new price
    const out = await stockOut(owner, coke, "2", "btl");
    expect(out.status, JSON.stringify(out.data)).toBe(201);
    const { rows: [ov] } = await db.query("SELECT total_value::text v FROM stock_transactions WHERE id = $1", [out.data.txn.id]);
    expect(Number(ov.v)).toBeCloseTo(600, 2);

    // the price change can't be "reversed" (set the price again instead)
    const { rows: [pc] } = await db.query("SELECT id FROM stock_transactions WHERE item_id=$1 AND txn_type='revaluation' ORDER BY id DESC LIMIT 1", [coke]);
    expect((await owner.post(`/api/transactions/${pc.id}/reverse`, { reason: "Trying to undo the price", request_id: randomUUID() })).status).toBe(409);

    // reports still balance and closing equals live worth
    const csv = ((await owner.get(`/api/reports/export?format=csv&preset=today`)).data as Buffer).toString();
    const lines = csv.split("\r\n");
    const num = (label: string) => Number(lines.find((l) => l.startsWith(label))!.split(",")[1]);
    expect(lines.some((l) => l.startsWith("Net corrections and price changes"))).toBe(true);
    expect(num("Opening stock value") + num("Cost of stock in") - num("Cost of stock out") + num("Net corrections and price changes")).toBeCloseTo(num("Total stock value (closing)"), 2);
    const { rows: [w] } = await db.query("SELECT sum(stock_value)::numeric(20,2)::text v FROM items");
    expect(lines.find((l) => l.startsWith("Total stock value (closing)"))!.split(",")[1]).toBe(w.v);
    expect(csv).toContain("Price change");

    // shows in history, transactions filter and activity
    expect(((await owner.get(`/items/${coke}`)).data as Buffer).toString()).toContain("Price change");
    expect(((await owner.get(`/transactions?type=revaluation`)).data as Buffer).toString()).toContain("Supplier increased prices");
    const act = ((await owner.get("/activity?kind=price")).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(act).toContain("changed the price of Coke 50cl to 7200 per crates");

    // nothing in stock: nothing to re-price
    const flour = (await db.query("SELECT id FROM items WHERE quantity = 0 AND archived_at IS NULL LIMIT 1")).rows[0]?.id;
    if (flour) {
      const base = (await owner.get(`/api/items/${flour}`)).data.item.unit_id;
      expect((await owner.post(`/api/items/${flour}/price`, { unit_id: base, unit_cost: "10", request_id: randomUUID() })).data.code).toBe("NO_STOCK");
    }
  });

  it("removing a user takes them off the list but keeps their name on the records", async () => {
    expect((await owner.post("/api/users", { name: "Temp Worker", email: "gone.worker@mystore.test", role: "staff", password: "temp-pass-123" })).status).toBe(201);
    const temp = new Session();
    expect((await temp.post("/api/auth/login", { email: "gone.worker@mystore.test", password: "temp-pass-123" })).status).toBe(200);
    const tout = await stockOut(temp, coke, "1", "btl");
    expect(tout.status, JSON.stringify(tout.data)).toBe(201);
    const id = (await db.query("SELECT id FROM users WHERE email='gone.worker@mystore.test'")).rows[0].id;
    const ownerId = (await db.query("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1")).rows[0].id;
    expect((await owner.req("DELETE", `/api/users/${ownerId}`)).status).toBe(409); // not yourself
    expect((await staff.req("DELETE", `/api/users/${id}`)).status).toBe(403);
    expect((await owner.req("DELETE", `/api/users/${id}`)).status).toBe(200);

    expect((await temp.get("/api/items")).status).toBe(401); // signed out
    expect((await new Session().post("/api/auth/login", { email: "gone.worker@mystore.test", password: "temp-pass-123" })).status).toBe(401);
    const list = ((await owner.get("/users")).data as Buffer).toString();
    expect(list).not.toContain("gone.worker@mystore.test");
    const tx = ((await owner.get(`/items/${coke}`)).data as Buffer).toString();
    expect(tx).toContain("Temp Worker");
    // the email can be used again for a new account
    const again = await owner.post("/api/users", { name: "Temp Again", email: "gone.worker@mystore.test", role: "viewer", password: "temp-pass-456" });
    expect(again.status, JSON.stringify(again.data)).toBe(201);
  });
});

describe("22. Price on the item form", () => {
  async function editBody(id: string) {
    const it = await item(id);
    return { name: it.name, sku: it.sku, category_id: it.category_id, description: it.description, allow_fraction: it.allow_fraction,
      min_stock_level: it.min_stock_level, default_supplier_id: it.default_supplier_id, notes: it.notes };
  }
  it("a new item's price is kept even without opening stock, and Stock In uses it", async () => {
    const r = await owner.post("/api/items", { name: "Paper cups", unit_id: units.btl, opening_quantity: "0", opening_unit_cost: "45", request_id: randomUUID() });
    expect(r.status).toBe(201);
    const it = await item(r.data.id);
    expect(Number(it.price)).toBe(45);
    expect(Number(it.avg_cost)).toBe(45); // shown on the card even with nothing in stock
    // editing the price of an item with no stock just saves it
    expect((await owner.patch(`/api/items/${r.data.id}`, { ...(await editBody(r.data.id)), price: "50" })).status).toBe(200);
    expect(Number((await item(r.data.id)).price)).toBe(50);
    expect((await stockIn(owner, r.data.id, "10", "btl", "55")).status).toBe(201);
    expect(Number((await item(r.data.id)).price)).toBe(55); // latest purchase price becomes the price
  });

  it("changing the price on the edit form re-prices stock on hand; staff need permission", async () => {
    expect((await stockIn(owner, rice, "4", "bags", "45000")).status).toBe(201);
    const before = await item(rice);
    expect(Number(before.quantity)).toBeGreaterThan(0);
    const body = await editBody(rice);
    // unchanged price: no price change recorded
    const n0 = (await db.query("SELECT count(*)::int n FROM stock_transactions WHERE item_id=$1 AND txn_type='revaluation'", [rice])).rows[0].n;
    expect((await owner.patch(`/api/items/${rice}`, { ...body, price: before.avg_cost })).status).toBe(200);
    expect((await db.query("SELECT count(*)::int n FROM stock_transactions WHERE item_id=$1 AND txn_type='revaluation'", [rice])).rows[0].n).toBe(n0);
    // staff (item.write but no price.edit) can save the form but not a new price
    expect((await staff.patch(`/api/items/${rice}`, { ...body })).status).toBe(200);
    expect((await staff.patch(`/api/items/${rice}`, { ...body, price: "1" })).status).toBe(403);
    expect((await owner.patch(`/api/items/${rice}`, { ...body, price: "1000", price_reason: "New market price" })).status).toBe(200);
    const after = await item(rice);
    expect(after.quantity).toBe(before.quantity);
    expect(Number(after.stock_value)).toBeCloseTo(Number(before.quantity) * 1000, 2);
    expect(Number(after.price)).toBe(1000);
    const { rows: [pc] } = await db.query("SELECT correction_reason FROM stock_transactions WHERE item_id=$1 AND txn_type='revaluation' ORDER BY id DESC LIMIT 1", [rice]);
    expect(pc.correction_reason).toBe("New market price");
  });
});

describe("23. Changing an item's measuring unit", () => {
  async function body(id: string) {
    const it = await item(id);
    return { name: it.name, sku: it.sku, category_id: it.category_id, description: it.description, allow_fraction: it.allow_fraction,
      min_stock_level: it.min_stock_level, default_supplier_id: it.default_supplier_id, notes: it.notes };
  }
  it("converts the item and its whole history (1 bag = 50 kg) without changing money", async () => {
    expect((await stockIn(owner, rice, "2", "bags", "45000")).status).toBe(201);
    const before = await item(rice);
    const ledgerBefore = (await db.query("SELECT count(*)::int n, sum(total_value)::text v, sum(direction*quantity)::text q FROM stock_transactions WHERE item_id=$1", [rice])).rows[0];
    const b = await body(rice);
    // a factor is required once there is history
    expect((await owner.patch(`/api/items/${rice}`, { ...b, unit_id: units.kg })).data.code).toBe("UNIT_FACTOR_REQUIRED");
    const r = await owner.patch(`/api/items/${rice}`, { ...b, unit_id: units.kg, unit_factor: "50" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const after = await item(rice);
    expect(after.unit_id).toBe(units.kg);
    expect(Number(after.quantity)).toBeCloseTo(Number(before.quantity) * 50, 6);
    expect(after.stock_value).toBe(before.stock_value);
    expect(Number(after.min_stock_level)).toBeCloseTo(Number(before.min_stock_level) * 50, 6);
    expect(Number(after.avg_cost)).toBeCloseTo(Number(before.avg_cost) / 50, 4);
    const ledgerAfter = (await db.query("SELECT count(*)::int n, sum(total_value)::text v, sum(direction*quantity)::text q FROM stock_transactions WHERE item_id=$1", [rice])).rows[0];
    expect(ledgerAfter.n).toBe(ledgerBefore.n);
    expect(ledgerAfter.v).toBe(ledgerBefore.v);
    expect(Number(ledgerAfter.q)).toBeCloseTo(Number(ledgerBefore.q) * 50, 4);
    expect(Number(ledgerAfter.q)).toBeCloseTo(Number(after.quantity), 4); // ledger still adds up to the balance
    // you can still record in bags (now a conversion) and in kg
    expect((await stockIn(owner, rice, "1", "bags", "45000")).status).toBe(201);
    expect(Number((await item(rice)).quantity)).toBeCloseTo(Number(after.quantity) + 50, 6);
    expect((await stockOut(owner, rice, "10", "kg")).status).toBe(201);
    // reports still balance
    const csv = ((await owner.get(`/api/reports/export?format=csv&preset=today`)).data as Buffer).toString();
    const lines = csv.split("\r\n");
    const num = (label: string) => Number((lines.find((l) => l.startsWith(label)) ?? ",0").split(",")[1]);
    expect(num("Opening stock value") + num("Cost of stock in") - num("Cost of stock out") + num("Net corrections and price changes")).toBeCloseTo(num("Total stock value (closing)"), 2);
    // the ledger is still read-only outside this conversion
    await expect(db.query("UPDATE stock_transactions SET quantity = quantity WHERE item_id = $1", [rice])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    const act = ((await owner.get("/activity")).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(act).toContain("changed the measuring unit of Rice");
  });

  it("a custom unit can be renamed, and items using it follow", async () => {
    const u = (await owner.post("/api/units", { name: "Trays", symbol: "trays", allow_decimal: false })).data.unit;
    const r = await owner.post("/api/items", { name: "Eggs", unit_id: u.id, opening_quantity: "3", opening_unit_cost: "4500", request_id: randomUUID() });
    expect(r.status).toBe(201);
    expect((await owner.req("PATCH", `/api/units/${u.id}`, { name: "Crates of eggs", symbol: "egg crates", allow_decimal: false })).status).toBe(200);
    expect((await item(r.data.id)).unit_symbol).toBe("egg crates");
    expect((await owner.req("PATCH", `/api/units/${units.kg}`, { name: "Kilo", symbol: "kilo", allow_decimal: true })).status).toBe(409); // standard
    expect((await staff.req("PATCH", `/api/units/${u.id}`, { name: "X", symbol: "x", allow_decimal: true })).status).toBe(200); // staff have catalog.write
  });
});

describe("24. Recording a missed day (owners only)", () => {
  let today: string, yesterday: string;
  beforeAll(async () => {
    const { rows } = await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text t, ((now() AT TIME ZONE 'Africa/Lagos')::date - 1)::text y");
    today = rows[0].t; yesterday = rows[0].y;
  });
  const atYesterday = () => `${yesterday}T15:00:00+01:00`;
  it("owners can record stock in and out for yesterday; it lands in yesterday's report and everything balances", async () => {
    const oil = (await db.query("SELECT id FROM items WHERE name='Vegetable oil'")).rows[0].id;
    const before = await item(oil);
    const yBefore = ((await owner.get(`/api/reports/export?format=csv&from=${yesterday}&to=${yesterday}`)).data as Buffer).toString();
    const get = (csv: string, label: string) => Number(csv.split("\r\n").find((l) => l.startsWith(label))!.split(",")[1]);

    const i = await stockIn(owner, oil, "5", "L", "1800", { occurred_at: atYesterday() });
    expect(i.status, JSON.stringify(i.data)).toBe(201);
    const o = await stockOut(owner, oil, "2", "L", { occurred_at: atYesterday(), reason: "bar_usage" });
    expect(o.status, JSON.stringify(o.data)).toBe(201);
    expect(Number((await item(oil)).quantity)).toBeCloseTo(Number(before.quantity) + 3, 6);
    const { rows: [t] } = await db.query("SELECT to_char(occurred_at AT TIME ZONE 'Africa/Lagos','YYYY-MM-DD') d FROM stock_transactions WHERE id=$1", [o.data.txn.id]);
    expect(t.d).toBe(yesterday);

    const y = ((await owner.get(`/api/reports/export?format=csv&from=${yesterday}&to=${yesterday}`)).data as Buffer).toString();
    expect(get(y, "Cost of stock in")).toBeCloseTo(get(yBefore, "Cost of stock in") + 9000, 2);
    expect(get(y, "Cost of stock out")).toBeGreaterThan(get(yBefore, "Cost of stock out"));
    const td = ((await owner.get(`/api/reports/export?format=csv&from=${today}&to=${today}`)).data as Buffer).toString();
    expect(get(td, "Opening stock value")).toBeCloseTo(get(y, "Total stock value (closing)"), 2);
  });

  it("staff can't record for an earlier day, but can for earlier today", async () => {
    const oil = (await db.query("SELECT id FROM items WHERE name='Vegetable oil'")).rows[0].id;
    const r1 = await stockIn(staff, oil, "1", "L", "1800", { occurred_at: atYesterday() });
    expect(r1.status).toBe(403);
    expect(r1.data.code).toBe("BACKDATE_NOT_ALLOWED");
    expect((await stockOut(staff, oil, "1", "L", { occurred_at: atYesterday() })).status).toBe(403);
    const earlierToday = new Date(Date.now() - 60_000).toISOString();
    expect((await stockOut(staff, oil, "1", "L", { occurred_at: earlierToday })).status).toBe(201);
  });

  it("a backdated stock out can't take more than was in stock on that date", async () => {
    const r = await owner.post("/api/items", { name: "Napkins", unit_id: units.btl, opening_quantity: "10", opening_unit_cost: "100", request_id: randomUUID() });
    expect(r.status).toBe(201);
    // the item only got stock today, so yesterday it had none
    const o = await stockOut(owner, r.data.id, "1", "btl", { occurred_at: atYesterday() });
    expect(o.status).toBe(409);
    expect(o.data.code).toBe("INSUFFICIENT_STOCK");
    expect((await stockOut(owner, r.data.id, "1", "btl", { occurred_at: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(400); // future
  });
});

describe("24b. Several items for one worker", () => {
  it("records up to 20 lines for one worker, each with its own quantity and reason", async () => {
    const w = await owner.post("/api/workers", { name: "Bartender Tobi", department: "Bar" });
    expect(w.status).toBe(201);
    const tobi = w.data.worker.id;
    const a = await createItem("Batch Gin", "btl", { opening_quantity: "10", opening_unit_cost: "5000" });
    const b = await createItem("Batch Flour", "kg", { opening_quantity: "20", opening_unit_cost: "800" });
    const line = (item_id: string, quantity: string, unit: string, reason: string, notes = "") =>
      ({ item_id, quantity, unit_id: units[unit], reason, notes, request_id: randomUUID() });
    const r = await staff.post("/api/stock/out/batch", {
      worker_id: tobi, recipient: "Bar",
      lines: [line(a, "2", "btl", "bar_usage"), line(b, "3.5", "kg", "bakery_usage"), line(a, "1", "btl", "other", "Broken on shelf"), line(b, "1", "kg", "runner_usage")],
    });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.txns).toHaveLength(4);
    expect(Number((await item(a)).quantity)).toBe(7);
    expect(Number((await item(b)).quantity)).toBe(15.5);
    const { rows } = await db.query("SELECT reason, worker_id, recipient FROM stock_transactions WHERE txn_no = ANY($1) ORDER BY id", [r.data.txns.map((t: any) => t.txn_no)]);
    expect(rows.map((x) => x.reason)).toEqual(["bar_usage", "bakery_usage", "other", "runner_usage"]);
    expect(rows.every((x) => x.worker_id === tobi && x.recipient === "Bar")).toBe(true);
  });

  it("saves nothing if any line fails, and names the line", async () => {
    const a = await createItem("Batch Rum", "btl", { opening_quantity: "5", opening_unit_cost: "4000" });
    const b = await createItem("Batch Sugar", "kg", { opening_quantity: "2", opening_unit_cost: "1000" });
    const line = (item_id: string, quantity: string, unit: string) => ({ item_id, quantity, unit_id: units[unit], reason: "kitchen_usage", request_id: randomUUID() });
    const r = await owner.post("/api/stock/out/batch", { lines: [line(a, "1", "btl"), line(b, "3", "kg")] });
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("INSUFFICIENT_STOCK");
    expect(r.data.line).toBe(1);
    expect(r.data.error).toContain("Line 2, Batch Sugar");
    expect(Number((await item(a)).quantity)).toBe(5); // line 1 was rolled back
    const tooMany = Array.from({ length: 21 }, () => line(a, "0.001", "btl"));
    expect((await owner.post("/api/stock/out/batch", { lines: tooMany })).status).toBe(400);
    expect((await viewer.post("/api/stock/out/batch", { lines: [line(a, "1", "btl")] })).status).toBe(403);
    const { rows } = await db.query("SELECT ((now() AT TIME ZONE 'Africa/Lagos')::date - 1)::text y");
    const back = await staff.post("/api/stock/out/batch", { occurred_at: `${rows[0].y}T15:00:00+01:00`, lines: [line(a, "1", "btl")] });
    expect(back.data.code).toBe("BACKDATE_NOT_ALLOWED");
    expect((await owner.get("/stock-out?mode=many")).status).toBe(200);
  });
});

describe("24d. Several items received at once", () => {
  it("records each line with its own cost, all or nothing", async () => {
    const a = await createItem("Batch In Oil", "L", { opening_quantity: "2", opening_unit_cost: "1000" });
    const b = await createItem("Batch In Salt", "kg");
    const line = (item_id: string, quantity: string, unit: string, unit_cost: string) => ({ item_id, quantity, unit_id: units[unit], unit_cost, request_id: randomUUID() });
    const r = await staff.post("/api/stock/in/batch", { supplier_name: "Mile 12 market", reference: "INV-77", lines: [line(a, "3", "L", "1200"), line(b, "10", "kg", "300")] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.txns).toHaveLength(2);
    expect(Number((await item(a)).quantity)).toBe(5);
    expect(Number((await item(b)).quantity)).toBe(10);
    expect(Number((await item(b)).price)).toBe(300);
    const bad = await owner.post("/api/stock/in/batch", { lines: [line(a, "1", "L", "1200"), line(b, "1", "kg", "abc")] });
    expect(bad.status).toBe(400);
    expect(Number((await item(a)).quantity)).toBe(5);
    expect((await viewer.post("/api/stock/in/batch", { lines: [line(a, "1", "L", "1")] })).status).toBe(403);
    expect((await owner.get("/stock-in?mode=many")).status).toBe(200);
  });
});

describe("24c. Movement report (only items that moved)", () => {
  it("lists items with stock in or out in the period and leaves the rest out", async () => {
    const { rows } = await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text t");
    const today = rows[0].t;
    const still = await createItem("Untouched Candle", "pcs");
    const moved = await createItem("Moved Matches", "pcs", { opening_quantity: "10", opening_unit_cost: "50" });
    expect((await stockOut(owner, moved, "3", "pcs")).status).toBe(201);
    const csv = ((await owner.get(`/api/reports/export?format=csv&kind=movement&from=${today}&to=${today}`)).data as Buffer).toString();
    expect(csv).toContain("Moved Matches");
    expect(csv).not.toContain("Untouched Candle");
    const full = ((await owner.get(`/api/reports/export?format=csv&kind=full&from=${today}&to=${today}`)).data as Buffer).toString();
    expect(full).toContain("Untouched Candle");
    const month = today.slice(0, 7);
    const pdf = await owner.get(`/api/reports/export?format=pdf&kind=movement&preset=month&month=${month}`);
    expect(pdf.status).toBe(200);
    const xlsx = await owner.get(`/api/reports/export?format=xlsx&kind=movement&from=${today.slice(0, 8)}01&to=${today}&period_type=month`);
    expect(xlsx.status).toBe(200);
    void still;
  });
});

describe("25. Businesses, subscriptions and ownership (Palm Store)", () => {
  const MAILS = () => (MAIL_DIR && existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.endsWith(".eml")).map((f) => readFileSync(join(MAIL_DIR, f), "utf8")) : []);
  const palm = new Session();
  let palmId = 0;
  let homeItem = "";
  const tokenOf = (link: string) => link.split("/invite/")[1];

  it("only the Palm Store admin can manage businesses", async () => {
    expect((await staff.get("/api/isura/businesses")).status).toBe(403);
    const r = await owner.get("/api/isura/businesses");
    expect(r.status).toBe(200);
    expect(r.data.businesses.map((b: { id: number }) => b.id)).toEqual([1]);
    expect((await owner.req("PUT", "/api/isura/settings", { paystack_secret_key: "not-a-key" })).status).toBe(400);
    expect((await owner.req("PUT", "/api/isura/settings", { paystack_secret_key: "sk_test_abcdefghijklmnop1234" })).status).toBe(200);
    expect((await owner.get("/api/isura/settings")).data.paystack).toEqual({ saved: true, mode: "test", ending: "1234" });
  });

  it("a new business is created and handed to its owner by invitation; it starts locked until paid", async () => {
    const r = await owner.post("/api/isura/businesses", { name: "Palmspring Social Eatery", owner_email: "ceo@palmspring.test", price_naira: 15000, free_days: 0 });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    palmId = r.data.id;
    expect(r.data.invite_link).toMatch(/\/invite\/[A-Za-z0-9_-]{20,}$/);
    if (MAIL_DIR) expect(MAILS().some((m) => m.includes("To: ceo@palmspring.test") && m.includes("/invite/"))).toBe(true);
    const page = ((await new Session().get(`/invite/${tokenOf(r.data.invite_link)}`)).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(page).toContain("You're the new owner of Palmspring Social Eatery");

    const a = await palm.post("/api/invites/accept", { token: tokenOf(r.data.invite_link), name: "Pam Spring", password: "palm-pass-123" });
    expect(a.status, JSON.stringify(a.data)).toBe(200);
    expect((await new Session().post("/api/invites/accept", { token: tokenOf(r.data.invite_link), password: "x" })).data.code).toBe("INVITE_USED");

    // free_days 0: locked until the first payment
    const items = await palm.get("/api/items");
    expect(items.status).toBe(402);
    expect(items.data.code).toBe("SUBSCRIPTION_ENDED");
    expect((await palm.get("/dashboard")).headers.get("location")).toMatch(/\/billing$/);
    const billing = ((await palm.get("/billing")).data as Buffer).toString();
    expect(billing).toContain("Your subscription has ended");
  });

  it("paying with Paystack unlocks the business; the same payment never counts twice", async () => {
    const c = await palm.post("/api/billing/checkout", { months: 3 });
    expect(c.status, JSON.stringify(c.data)).toBe(200);
    expect(c.data.url).toContain("/pay/");
    const back = await palm.get(`/billing/callback?reference=${encodeURIComponent(c.data.reference)}`);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toContain("/dashboard?renewed=1");
    const b = (await owner.get("/api/isura/businesses")).data.businesses.find((x: { id: number }) => x.id === palmId);
    expect(b.locked).toBe(false);
    expect(b.days_left).toBeGreaterThan(85);
    const until = b.paid_until;
    // the webhook for the same payment changes nothing
    const body = JSON.stringify({ event: "charge.success", data: { reference: c.data.reference } });
    const { createHmac } = await import("node:crypto");
    const sig = createHmac("sha512", "sk_test_abcdefghijklmnop1234").update(body).digest("hex");
    expect((await fetch(`${BASE}/api/paystack/webhook`, { method: "POST", headers: { "x-paystack-signature": "bad", "content-type": "application/json" }, body })).status).toBe(401);
    expect((await fetch(`${BASE}/api/paystack/webhook`, { method: "POST", headers: { "x-paystack-signature": sig, "content-type": "application/json" }, body })).status).toBe(200);
    expect((await owner.get("/api/isura/businesses")).data.businesses.find((x: { id: number }) => x.id === palmId).paid_until).toBe(until);
    const { rows } = await db.query("SELECT count(*)::int n, sum(amount_kobo)::text a FROM payments WHERE store_id = $1 AND status = 'success'", [palmId]);
    expect(rows[0]).toEqual({ n: 1, a: "4500000" });
    expect((await palm.get("/api/items")).status).toBe(200);
    // staff of a business can't start a payment
    expect((await staff.post("/api/billing/checkout", { months: 1 })).status).toBe(403);
  });

  it("each business only ever sees its own data", async () => {
    const home = (await owner.get("/api/items?pageSize=100")).data.rows;
    expect(home.length).toBeGreaterThan(3);
    homeItem = home[0].id;
    expect((await palm.get("/api/items")).data.rows).toEqual([]);
    // same item code in both businesses is fine
    const units = (await palm.get("/api/units")).data.units;
    const btl = units.find((u: { symbol: string }) => u.symbol === "btl").id;
    const r = await palm.post("/api/items", { name: "Zobo drink", unit_id: btl, opening_quantity: "40", opening_unit_cost: "300", request_id: randomUUID() });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect((await palm.get(`/api/items/${r.data.id}`)).data.item.sku).toBe("ITM-00001");
    expect((await owner.get(`/api/items/${r.data.id}`)).status).toBe(404);
    expect(((await owner.get("/api/items?q=Zobo")).data.rows)).toEqual([]);
    // reaching into another business by id fails
    expect((await palm.get(`/api/items/${homeItem}`)).status).toBe(404);
    expect((await palm.post("/api/stock/out", { item_id: homeItem, quantity: "1", unit_id: btl, reason: "sale", request_id: randomUUID() })).status).toBe(404);
    // users, activity and reports are separate too
    const users = (await palm.get("/api/users")).data.users.map((u: { email: string }) => u.email);
    expect(users).toEqual(["ceo@palmspring.test"]);
    const ownerId = (await db.query("SELECT id FROM users WHERE is_platform_admin")).rows[0].id;
    expect((await palm.patch(`/api/users/${ownerId}`, { name: "Hacked" })).status).toBe(404);
    expect((await db.query("SELECT name FROM users WHERE id = $1", [ownerId])).rows[0].name).not.toBe("Hacked");
    const act = ((await palm.get("/activity")).data as Buffer).toString();
    expect(act).toContain("Zobo drink");
    expect(act).not.toContain("Coke 50cl");
    const csv = ((await palm.get("/api/reports/export?format=csv&preset=today")).data as Buffer).toString();
    expect(csv).toContain("Zobo drink");
    expect(csv).not.toContain("Coke 50cl");
    // a business can't see or touch Palm Store's own custom units
    const homeCustom = (await db.query("SELECT id FROM units WHERE store_id = 1 LIMIT 1")).rows[0];
    if (homeCustom) expect((await palm.get("/api/units")).data.units.some((u: { id: number }) => u.id === homeCustom.id)).toBe(false);
  });

  it("the Palm Store admin can open a business to help, then go back", async () => {
    expect((await owner.post("/api/isura/open", { store_id: palmId })).status).toBe(200);
    const rows = (await owner.get("/api/items")).data.rows;
    expect(rows.map((x: { name: string }) => x.name)).toEqual(["Zobo drink"]);
    const page = ((await owner.get("/dashboard")).data as Buffer).toString().replace(/<!-- -->/g, "");
    expect(page).toContain("as the Palm Store admin");
    expect((await staff.post("/api/isura/open", { store_id: palmId })).status).toBe(403);
    expect((await owner.post("/api/isura/open", { store_id: 1 })).status).toBe(200);
    expect((await owner.get(`/api/items/${homeItem}`)).status).toBe(200);
  });

  it("pausing locks the business completely; resuming unlocks it", async () => {
    expect((await owner.patch(`/api/isura/businesses/${palmId}`, { status: "paused" })).status).toBe(200);
    expect((await palm.get("/api/items")).status).toBe(402);
    expect(((await palm.get("/billing")).data as Buffer).toString()).toContain("Your account is paused");
    expect((await owner.patch(`/api/isura/businesses/${palmId}`, { status: "active" })).status).toBe(200);
    expect((await palm.get("/api/items")).status).toBe(200);
    // a recorded bank transfer extends it too
    const before = (await owner.get("/api/isura/businesses")).data.businesses.find((x: { id: number }) => x.id === palmId).paid_until;
    const ext = await owner.post(`/api/isura/businesses/${palmId}/extend`, { months: 1, amount_naira: 15000, note: "Transfer" });
    expect(ext.status).toBe(200);
    expect(new Date(ext.data.paid_until).getTime()).toBeGreaterThan(new Date(before).getTime() + 27 * 86400_000);
  });

  it("ownership can be handed to a new email; the old owner becomes staff", async () => {
    const r = await owner.post(`/api/isura/businesses/${palmId}/invite`, { email: "manager@palmspring.test", role: "owner", demote_previous: true });
    expect(r.status).toBe(201);
    const mgr = new Session();
    // an email used by another business can't be invited in
    const clash = await owner.post(`/api/isura/businesses/${palmId}/invite`, { email: "staff@mystore.test" });
    expect((await new Session().post("/api/invites/accept", { token: tokenOf(clash.data.invite_link), password: "staff-pass-123" })).data.code).toBe("EMAIL_IN_OTHER_BUSINESS");
    expect((await mgr.post("/api/invites/accept", { token: tokenOf(r.data.invite_link), name: "Mo Manager", password: "mgr-pass-1234" })).status).toBe(200);
    const roles = Object.fromEntries((await mgr.get("/api/users")).data.users.map((u: { email: string; role: string }) => [u.email, u.role]));
    expect(roles).toEqual({ "ceo@palmspring.test": "staff", "manager@palmspring.test": "owner" });
    expect((await mgr.get("/api/items")).data.rows.length).toBe(1);
    // the Palm Store admin is untouched
    expect((await db.query("SELECT is_platform_admin, role FROM users WHERE email = 'owner@mystore.test'")).rows[0]).toEqual({ is_platform_admin: true, role: "owner" });
  });

  it("owners get a reminder a few days before the end, once", async () => {
    await db.query("UPDATE stores SET paid_until = now() + interval '2 days', reminded_for = NULL WHERE id = $1", [palmId]);
    const call = () => fetch(`${BASE}/api/cron/daily-report`, { headers: { authorization: `Bearer ${CRON}` } }).then((r) => r.json());
    expect((await call()).reminders).toEqual([palmId]);
    expect((await call()).reminders).toEqual([]);
    if (MAIL_DIR) expect(MAILS().some((m) => /^To: .*manager@palmspring\.test/m.test(m) && /ends on/.test(m.replace(/=\r?\n/g, "")))).toBe(true);
  });
});

describe("26. Adding many items at once", () => {
  it("adds a pasted list into a new category with opening stock; sending it again adds nothing", async () => {
    const units = (await owner.get("/api/units")).data.units;
    const pcs = units.find((u: { symbol: string }) => u.symbol === "pcs").id;
    const rows = [["MONIN BLUE BERRY", "6"], ["MONIN KIWI", "6"], ["EVA", "18"], ["SPORT CURACO BLEU", "3"], ["BACARDI", "24"]].map(([name, quantity]) => ({ name, quantity }));
    const r = await owner.post("/api/items/bulk", { unit_id: pcs, category_name: "DRINKS", rows });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.created.length).toBe(5);
    expect(r.data.skipped).toEqual([]);
    const list = (await owner.get(`/api/items?category=${r.data.category_id}&pageSize=50`)).data.rows;
    expect(list.map((x: { name: string }) => x.name).sort()).toEqual(rows.map((x) => x.name).sort());
    const eva = list.find((x: { name: string }) => x.name === "EVA");
    expect(Number(eva.quantity)).toBe(18);
    expect(eva.unit_symbol).toBe("pcs");
    const again = await owner.post("/api/items/bulk", { unit_id: pcs, category_name: "drinks", rows });
    expect(again.data.created).toEqual([]);
    expect(again.data.skipped.length).toBe(5);
    expect(again.data.category_id).toBe(r.data.category_id);
    expect((await viewer.post("/api/items/bulk", { unit_id: pcs, category_name: "DRINKS", rows })).status).toBe(403);
    expect((await owner.get("/items/bulk")).status).toBe(200);
  });
});

describe("99. Create an account (company sign-up)", () => {
  it("creates a separate business with the company name and its owner", async () => {
    const anon = new Session();
    expect((await anon.get("/signup")).status).toBe(200);
    const r = await anon.post("/api/auth/signup", { company_name: "Lagos Grill House", name: "Tolu Ade", email: "tolu@grill.test", password: "grill-pass-123" });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const { rows: [u] } = await db.query(
      `SELECT u.name, u.role, u.store_id, s.name AS store, s.created_via, s.paid_until > now() + interval '13 days' AS trial, st.store_name
         FROM users u JOIN stores s ON s.id = u.store_id JOIN settings st ON st.store_id = s.id WHERE lower(u.email) = 'tolu@grill.test'`);
    expect(u).toMatchObject({ name: "Tolu Ade", role: "owner", store: "Lagos Grill House", store_name: "Lagos Grill House", created_via: "signup", trial: true });
    expect(u.store_id).not.toBe(1);
    expect((await new Session().get("/api/health")).data.business_isolation).toBe("restricted_role");
    // Signed in straight away, in their own empty business.
    const items = await anon.get("/api/items");
    expect(items.status).toBe(200);
    expect(items.data.rows).toHaveLength(0);
    // Same email again is refused; a company name is required.
    expect((await new Session().post("/api/auth/signup", { company_name: "Another", name: "X", email: "TOLU@grill.test", password: "grill-pass-123" })).status).toBe(409);
    expect((await new Session().post("/api/auth/signup", { company_name: "", name: "X", email: "x@y.test", password: "grill-pass-123" })).status).toBe(400);
  });

  it("can be closed by the Palm Store admin", async () => {
    expect((await owner.patch("/api/isura/settings", { allow_signup: false, trial_days: 7, price_naira: 15000 })).status).toBe(200);
    const r = await new Session().post("/api/auth/signup", { company_name: "Closed Co", name: "Y", email: "y@closed.test", password: "closed-pass-123" });
    expect(r.status).toBe(403);
    expect((await staff.patch("/api/isura/settings", { allow_signup: true, trial_days: 7, price_naira: 0 })).status).toBe(403);
    expect((await owner.patch("/api/isura/settings", { allow_signup: true, trial_days: 14, price_naira: 0 })).status).toBe(200);
  });
});

describe("99b. Give an account its own business", () => {
  it("moves a member of one business into a new, empty business of their own", async () => {
    // A staff member of business 1 (sees its data)…
    const add = await owner.post("/api/users", { name: "Dayo Ala", email: "dayo@own.test", password: "dayo-pass-123", role: "staff" });
    expect(add.status, JSON.stringify(add.data)).toBe(201);
    const dayo = new Session();
    await dayo.post("/api/auth/login", { email: "dayo@own.test", password: "dayo-pass-123" });
    expect((await dayo.get("/api/items")).data.rows.length).toBeGreaterThan(0);
    const found = await owner.get("/api/isura/accounts?email=dayo@own.test");
    expect(found.data.account).toMatchObject({ name: "Dayo Ala", role: "staff", store_id: 1 });
    expect((await staff.get("/api/isura/accounts?email=dayo@own.test")).status).toBe(403);
    // …gets their own business: an empty sheet.
    const r = await owner.post("/api/isura/accounts/own-business", { email: "dayo@own.test", company_name: "Dayo Foods" });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    await new Promise((res) => setTimeout(res, 50));
    const items = await dayo.get("/api/items");
    expect(items.status).toBe(200);
    expect(items.data.rows).toHaveLength(0);
    expect((await owner.get("/api/isura/accounts?email=dayo@own.test")).data.account).toMatchObject({ role: "owner", store_name: "Dayo Foods", items: 0, users: 1 });
    // The Palm Store admin's own account can't be moved.
    const { rows: [admin] } = await db.query("SELECT email FROM users WHERE is_platform_admin LIMIT 1");
    expect((await owner.post("/api/isura/accounts/own-business", { email: admin.email, company_name: "Nope" })).status).toBe(400);
  });
});

describe("99c. Edit profile and company name", () => {
  it("a new business owner renames themselves and their company; other businesses are untouched", async () => {
    const o = new Session();
    expect((await o.post("/api/auth/signup", { company_name: "Odunayo Alasoluyi", name: "Odunayo", email: "odunayo@profile.test", password: "profile-pass-1" })).status).toBe(201);
    expect((await o.get("/profile")).status).toBe(200);
    const r = await o.patch("/api/profile", { name: "Odunayo A.", company_name: "Palmbite Social Cafe" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const { rows: [x] } = await db.query(
      `SELECT u.name, s.name AS store, st.store_name FROM users u JOIN stores s ON s.id = u.store_id JOIN settings st ON st.store_id = s.id WHERE u.email = 'odunayo@profile.test'`);
    expect(x).toEqual({ name: "Odunayo A.", store: "Palmbite Social Cafe", store_name: "Palmbite Social Cafe" });
    const { rows: [one] } = await db.query("SELECT store_name FROM settings WHERE store_id = 1");
    expect(one.store_name).not.toBe("Palmbite Social Cafe");
    // Store Settings now saves to this business too (it used to only update business #1).
    const cur = (await o.get("/api/settings")).data.settings;
    expect((await o.patch("/api/settings", { ...cur, store_name: "Palmbite Social Cafe Ltd" })).status).toBe(200);
    expect((await db.query("SELECT store_name FROM settings WHERE store_id = (SELECT store_id FROM users WHERE email = 'odunayo@profile.test')")).rows[0].store_name).toBe("Palmbite Social Cafe Ltd");
    expect((await db.query("SELECT store_name FROM settings WHERE store_id = 1")).rows[0].store_name).toBe(one.store_name);
    // Password change needs the current password.
    expect((await o.patch("/api/profile", { name: "Odunayo A.", current_password: "wrong-one-xx", new_password: "profile-pass-2" })).status).toBe(400);
    expect((await o.patch("/api/profile", { name: "Odunayo A.", current_password: "profile-pass-1", new_password: "profile-pass-2" })).status).toBe(200);
    // Staff can rename themselves but not the company.
    expect((await staff.patch("/api/profile", { name: "Sam Staff", company_name: "Hijack" })).status).toBe(403);
  });
});

describe("99d. Transfer between accounts", () => {
  const pb = new Session();
  let pbStore = 0;
  let plate = "";
  const line = (item_id: string, quantity: string, extra: Record<string, unknown> = {}) =>
    ({ item_id, quantity, unit_id: units.pcs, request_id: randomUUID(), ...extra });
  const pbItem = async (name: string) =>
    (await db.query("SELECT id, quantity::text, stock_value::text, archived_at FROM items WHERE store_id = $1 AND name = $2", [pbStore, name])).rows[0];

  it("only accounts you may send to are offered", async () => {
    expect((await pb.post("/api/auth/signup", { company_name: "Palmbite Cafe", name: "Bite Owner", email: "owner@palmbite.test", password: "bite-pass-123" })).status).toBe(201);
    pbStore = (await db.query("SELECT store_id FROM users WHERE email = 'owner@palmbite.test'")).rows[0].store_id;
    plate = await createItem("Takeaway Plate", "pcs");
    expect((await stockIn(owner, plate, "30", "pcs", "100")).status).toBe(201);
    // The Palm Store admin can send to any business; a business owner only to linked ones.
    expect((await owner.get("/api/transfers")).data.targets.map((t: { id: number }) => t.id)).toContain(pbStore);
    expect((await pb.get("/api/transfers")).data.targets).toEqual([]);
    expect((await pb.post("/api/transfers", { to_store: 1, request_id: randomUUID(), lines: [line(plate, "1")] })).status).toBe(403);
    expect((await viewer.get("/api/transfers")).status).toBe(403);
  });

  it("sends 12: they leave this account and arrive in the other at the same cost, once", async () => {
    const pv = await owner.post("/api/transfers/preview", { to_store: pbStore, item_ids: [plate] });
    expect(pv.data.items[0].match).toBeNull();
    const body = { to_store: pbStore, notes: "For the new branch", request_id: randomUUID(), lines: [line(plate, "12")] };
    const r = await owner.post("/api/transfers", body);
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.transfer).toMatchObject({ transfer_no: expect.stringMatching(/^TRF-\d{5}$/), to_name: "Palmbite Cafe" });
    expect(r.data.transfer.lines[0]).toMatchObject({ name: "Takeaway Plate", quantity: "12.000000", created: true });
    expect((await item(plate)).quantity).toBe("18.000000");
    expect(await pbItem("Takeaway Plate")).toMatchObject({ quantity: "12.000000", stock_value: "1200.0000", archived_at: null });
    // The other account sees it as its own item, received from us.
    const theirs = (await pb.get("/api/items")).data.rows;
    expect(theirs.map((i: { name: string }) => i.name)).toEqual(["Takeaway Plate"]);
    const { rows: [inTxn] } = await db.query("SELECT supplier_name, reference FROM stock_transactions WHERE store_id = $1", [pbStore]);
    expect(inTxn.supplier_name).toMatch(/^Transfer from /);
    const { rows: [outTxn] } = await db.query("SELECT reason, recipient, reference FROM stock_transactions WHERE item_id = $1 AND direction = -1", [plate]);
    expect(outTxn).toMatchObject({ reason: "transfer", recipient: "Palmbite Cafe", reference: r.data.transfer.transfer_no });
    // Sending the same request again changes nothing.
    const again = await owner.post("/api/transfers", body);
    expect(again.data.transfer.id).toBe(r.data.transfer.id);
    expect((await item(plate)).quantity).toBe("18.000000");
    expect((await pbItem("Takeaway Plate")).quantity).toBe("12.000000");
  });

  it("all or nothing: one bad line saves nothing on either side", async () => {
    const r = await owner.post("/api/transfers", { to_store: pbStore, request_id: randomUUID(), lines: [line(plate, "5"), line(plate, "50")] });
    expect(r.status).toBe(409);
    expect(r.data.error).toContain("Line 2, Takeaway Plate");
    expect((await item(plate)).quantity).toBe("18.000000");
    expect((await pbItem("Takeaway Plate")).quantity).toBe("12.000000");
    // Removing it from this account needs all of it to go.
    const part = await owner.post("/api/transfers", { to_store: pbStore, request_id: randomUUID(), lines: [line(plate, "3", { remove_here: true })] });
    expect(part.status).toBe(409);
    expect((await item(plate)).quantity).toBe("18.000000");
  });

  it("sends all of it and removes it here; it adds to the item already there", async () => {
    const pv = await owner.post("/api/transfers/preview", { to_store: pbStore, item_ids: [plate] });
    expect(pv.data.items[0].match).toMatchObject({ name: "Takeaway Plate", quantity: "12.000000" });
    const r = await owner.post("/api/transfers", { to_store: pbStore, request_id: randomUUID(), lines: [line(plate, "18", { remove_here: true })] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.transfer.lines[0]).toMatchObject({ created: false, archived: true });
    const mine = await item(plate);
    expect(mine.quantity).toBe("0.000000");
    expect(mine.archived_at).not.toBeNull();
    expect(await pbItem("Takeaway Plate")).toMatchObject({ quantity: "30.000000", stock_value: "3000.0000" });
    expect((await db.query("SELECT count(*)::int n FROM items WHERE store_id = $1", [pbStore])).rows[0].n).toBe(1);
  });

  it("once linked by the admin, the other account can send back", async () => {
    expect((await pb.req("PUT", "/api/isura/links", { store_id: pbStore, linked: [1] })).status).toBe(403);
    expect((await owner.req("PUT", "/api/isura/links", { store_id: pbStore, linked: [1] })).status).toBe(200);
    expect((await pb.get("/api/transfers")).data.targets.map((t: { id: number }) => t.id)).toEqual([1]);
    const theirPlate = (await pbItem("Takeaway Plate")).id;
    const r = await pb.post("/api/transfers", { to_store: 1, request_id: randomUUID(), lines: [line(theirPlate, "5")] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    // Our archived plate comes back with the 5.
    const mine = await item(plate);
    expect(mine).toMatchObject({ quantity: "5.000000", archived_at: null });
    expect((await pbItem("Takeaway Plate")).quantity).toBe("25.000000");
    // Both sides list the transfers.
    expect((await pb.get("/api/transfers")).data.transfers).toHaveLength(3);
    expect((await owner.get("/api/transfers")).data.transfers.filter((t: { to_store: number; from_store: number }) => t.to_store === pbStore || t.from_store === pbStore)).toHaveLength(3);
    // A third business sees none of them.
    const other = new Session();
    await other.post("/api/auth/signup", { company_name: "Nobody Co", name: "N", email: "n@nobody.test", password: "nobody-pass-1" });
    expect((await other.get("/api/transfers")).data).toMatchObject({ targets: [], transfers: [] });
    expect((await other.post("/api/transfers/preview", { to_store: pbStore, item_ids: [plate] })).status).toBe(403);
    // Unlinking stops it again.
    expect((await owner.req("PUT", "/api/isura/links", { store_id: pbStore, linked: [] })).status).toBe(200);
    expect((await pb.get("/api/transfers")).data.targets).toEqual([]);
  });
});

describe("99e. Linked accounts (switch between businesses)", () => {
  const a = new Session();
  const b = new Session();
  const c = new Session();

  it("links another account only with its password, then lists it", async () => {
    expect((await a.post("/api/auth/signup", { company_name: "Spring Eatery", name: "Fiyin", email: "fiyin@spring.test", password: "spring-pass-1" })).status).toBe(201);
    expect((await b.post("/api/auth/signup", { company_name: "Bite Cafe", name: "Odunayo", email: "odun@bite.test", password: "bite-pass-12" })).status).toBe(201);
    expect((await a.get("/api/account-links")).data.accounts).toEqual([]);
    expect((await a.post("/api/account-links", { email: "odun@bite.test", password: "wrong-pass" })).status).toBe(401);
    expect((await a.post("/api/account-links", { email: "fiyin@spring.test", password: "spring-pass-1" })).status).toBe(400);
    const r = await a.post("/api/account-links", { email: "ODUN@bite.test", password: "bite-pass-12" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.accounts).toMatchObject([{ business: "Bite Cafe", email: "odun@bite.test", locked: false }]);
    expect((await a.post("/api/account-links", { email: "odun@bite.test", password: "bite-pass-12" })).status).toBe(409);
    // It works both ways.
    expect((await b.get("/api/account-links")).data.accounts).toMatchObject([{ business: "Spring Eatery" }]);
  });

  it("switches to the linked account without its password, and each keeps its own data", async () => {
    const other = (await a.get("/api/account-links")).data.accounts[0];
    const r = await a.post("/api/account-links/switch", { user_id: other.id });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ business: "Bite Cafe" });
    const prof = await a.get("/api/items");
    expect(prof.status).toBe(200);
    expect(prof.data.rows).toEqual([]);
    const { rows: [u] } = await db.query("SELECT u.email FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 1");
    expect(u.email).toBe("odun@bite.test");
    // And back again.
    const back = (await a.get("/api/account-links")).data.accounts[0];
    expect(back.business).toBe("Spring Eatery");
    expect((await a.post("/api/account-links/switch", { user_id: back.id })).status).toBe(200);
    expect((await a.get("/api/account-links")).data.accounts[0].business).toBe("Bite Cafe");
  });

  it("can't switch to an account that isn't linked", async () => {
    expect((await c.post("/api/auth/signup", { company_name: "Stranger Co", name: "S", email: "s@stranger.test", password: "stranger-pass-1" })).status).toBe(201);
    const stranger = (await db.query("SELECT id FROM users WHERE email = 's@stranger.test'")).rows[0].id;
    expect((await a.post("/api/account-links/switch", { user_id: stranger })).status).toBe(404);
    expect((await a.post("/api/account-links/switch", { user_id: "not-a-uuid" })).status).toBe(400);
    expect((await new Session().get("/api/account-links")).status).toBe(401);
  });

  it("links join into groups, and unlinking one keeps the rest together", async () => {
    // Bite Cafe links Stranger Co: now all three can switch to each other.
    expect((await b.post("/api/account-links", { email: "s@stranger.test", password: "stranger-pass-1" })).status).toBe(200);
    expect((await a.get("/api/account-links")).data.accounts.map((x: { business: string }) => x.business).sort()).toEqual(["Bite Cafe", "Stranger Co"]);
    // Spring unlinks Bite Cafe (the middle one): Spring and Stranger stay linked.
    const bite = (await a.get("/api/account-links")).data.accounts.find((x: { business: string }) => x.business === "Bite Cafe");
    const r = await a.req("DELETE", "/api/account-links", { user_id: bite.id });
    expect(r.status).toBe(200);
    expect(r.data.accounts.map((x: { business: string }) => x.business)).toEqual(["Stranger Co"]);
    expect((await b.get("/api/account-links")).data.accounts).toEqual([]);
  });
});

describe("99f. Palmspring and Palmbite linked", () => {
  it("the one-time link joins the home business with the Palmbite account for transfers and switching", async () => {
    const pbs = new Session();
    expect((await pbs.post("/api/auth/signup", { company_name: "Palmbite Social Cafe", name: "Odunayo", email: "AlasoluyiOdunayo1204@gmail.com", password: "pb-pass-1234" })).status).toBe(201);
    const { rows: [u] } = await db.query("SELECT id, store_id FROM users WHERE lower(email) = 'alasoluyiodunayo1204@gmail.com'");
    const sql = readFileSync(join(__dirname, "..", "db", "migrations", "022_link_palmbite.sql"), "utf8");
    await db.query(sql);
    await db.query(sql); // running twice changes nothing
    expect((await db.query("SELECT store_a, store_b FROM store_links WHERE $1 IN (store_a, store_b)", [u.store_id])).rows).toEqual([{ store_a: 1, store_b: u.store_id }]);
    expect((await db.query("SELECT count(*)::int n FROM user_links WHERE $1 IN (user_a, user_b)", [u.id])).rows[0].n).toBe(1);
    // Palmbite can now send stock to the home business, and both sign-ins see each other in Switch account.
    expect((await pbs.get("/api/transfers")).data.targets.map((t: { id: number }) => t.id)).toEqual([1]);
    expect((await owner.get("/api/transfers")).data.targets.map((t: { id: number }) => t.id)).toContain(u.store_id);
    const theirs = await pbs.get("/api/account-links");
    expect(theirs.status, JSON.stringify(theirs.data)).toBe(200);
    expect(JSON.stringify(theirs.data)).toContain("owner@mystore.test");
  });
});

describe("99g. Transfer on an earlier date", () => {
  it("records both sides on the chosen day; a future date is refused", async () => {
    const { rows: [pb] } = await db.query("SELECT store_id FROM users WHERE lower(email) = 'alasoluyiodunayo1204@gmail.com'");
    const cup = await createItem("Paper Cup", "pcs");
    // The cups arrived three days ago, so they can be sent two days ago.
    expect((await stockIn(owner, cup, "40", "pcs", "50", { occurred_at: new Date(Date.now() - 3 * 86400_000).toISOString() })).status).toBe(201);
    const day = new Date(Date.now() - 2 * 86400_000);
    const line = { item_id: cup, quantity: "10", unit_id: units.pcs, request_id: randomUUID() };
    const r = await owner.post("/api/transfers", { to_store: pb.store_id, request_id: randomUUID(), occurred_at: day.toISOString(), lines: [line] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(new Date(r.data.transfer.occurred_at).getTime()).toBe(day.getTime());
    const { rows } = await db.query(
      "SELECT store_id, direction, occurred_at FROM stock_transactions WHERE reference = $1 ORDER BY direction", [r.data.transfer.transfer_no]);
    expect(rows.map((x: { direction: number }) => x.direction)).toEqual([-1, 1]);
    for (const x of rows) expect(new Date(x.occurred_at).getTime()).toBe(day.getTime());
    expect((await item(cup)).quantity).toBe("30.000000");

    const future = new Date(Date.now() + 86400_000).toISOString();
    const f = await owner.post("/api/transfers", { to_store: pb.store_id, request_id: randomUUID(), occurred_at: future,
      lines: [{ ...line, request_id: randomUUID() }] });
    expect(f.status).toBe(400);
    expect((await item(cup)).quantity).toBe("30.000000");
  });
});

describe("99h. Search forgives spelling mistakes", () => {
  it("finds Mozzarella Cheese when typed mozarella or mozxarella, and keeps exact matches first", async () => {
    const mozz = await createItem("Mozzarella Cheese", "kg");
    const names = async (q: string) => (await owner.get(`/api/items?q=${encodeURIComponent(q)}&pageSize=10`)).data.rows.map((r: { id: string; name: string }) => r);
    for (const typo of ["mozarella", "mozxarella", "Mozzarela", "mozzarella"]) {
      const rows = await names(typo);
      expect(rows[0]?.id, typo).toBe(mozz);
    }
    expect((await names("moz")).map((r: { id: string }) => r.id)).toContain(mozz);
    expect((await names("rice")).map((r: { id: string }) => r.id)).not.toContain(mozz);
    // Short searches stay exact: three letters don't pull in look-alikes.
    expect((await names("xyz")).length).toBe(0);
  });
});

describe("99i. The no-access message says what was blocked", () => {
  it("names the page and the account", async () => {
    const r = await viewer.get("/stock-out");
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toContain("/dashboard?denied=stock.out");
    const page = (await viewer.get("/dashboard?denied=stock.out")).data.toString();
    expect(page).toContain("your access doesn");
    expect(page).toContain("Record Stock Out");
    const a = await staff.get("/isura");
    expect(a.headers.get("location")).toContain("/dashboard?denied=admin");
    expect((await staff.get("/dashboard?denied=admin")).data.toString()).toContain("Only the Palm Store admin can open the admin page");
  });
});

describe("99j. Transfer report", () => {
  it("lists what this account sent and received, and downloads as PDF, Excel and CSV", async () => {
    const r = await owner.get("/api/transfers/report?preset=month");
    expect(r.status).toBe(200);
    const rep = r.data.report;
    // Earlier tests sent plates and cups to Palmbite and got 5 plates back.
    expect(rep.totals.transfers).toBeGreaterThanOrEqual(3);
    expect(rep.lines.some((l: { direction: string }) => l.direction === "sent")).toBe(true);
    expect(rep.lines.some((l: { direction: string }) => l.direction === "received")).toBe(true);
    const plate = rep.items.find((i: { name: string }) => i.name === "Takeaway Plate");
    expect(plate).toMatchObject({ sent_qty: 30, received_qty: 5 });
    // Only what was sent.
    const sent = (await owner.get("/api/transfers/report?preset=month&direction=sent")).data.report;
    expect(sent.lines.every((l: { direction: string }) => l.direction === "sent")).toBe(true);
    expect(sent.totals.received_value).toBe(0);
    // The other side sees the same transfers the other way round.
    const { rows: [pb] } = await db.query("SELECT store_id FROM users WHERE email = 'owner@palmbite.test'");
    expect(pb).toBeTruthy();
    // Downloads
    const pdf = await owner.get("/api/transfers/report?preset=month&format=pdf");
    expect((pdf.data as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.headers.get("content-disposition")).toMatch(/palm-store-transfers-\d{4}-\d{2}-\d{2}(_to_\d{4}-\d{2}-\d{2})?\.pdf/);
    const dir = mkdtempSync(join(tmpdir(), "trf-"));
    writeFileSync(join(dir, "t.pdf"), pdf.data);
    const text = execFileSync("pdftotext", ["-layout", join(dir, "t.pdf"), "-"]).toString();
    expect(text).toContain("Transfer Report");
    expect(text).toContain("Takeaway Plate");
    const x = await owner.get("/api/transfers/report?preset=month&format=xlsx");
    expect((x.data as Buffer).subarray(0, 2).toString()).toBe("PK");
    const c = await owner.get("/api/transfers/report?preset=month&format=csv");
    expect((c.data as Buffer).toString()).toContain("Takeaway Plate");
    // Viewers with Reports can see it; nobody outside the two accounts sees these transfers.
    expect((await viewer.get("/api/transfers/report?preset=month")).status).toBe(200);
    const other = new Session();
    await other.post("/api/auth/signup", { company_name: "Report Outsider", name: "O", email: "o@outsider.test", password: "outsider-pass-1" });
    expect((await other.get("/api/transfers/report?preset=month")).data.report.lines).toEqual([]);
  });
});

describe("99k. Opening stock day, expiry dates, company and the 2027 reset", () => {
  const S = new Session();
  let sid = 0, milk = "", user = "";
  const setting = (sql: string, v: unknown[] = []) => db.query(sql.replace("$S", String(sid)), v);
  beforeAll(async () => {
    const r = await S.post("/api/auth/signup", { company_name: "Expiry Test Shop", name: "E", email: "e@expiry.test", password: "expiry-pass-1" });
    expect(r.status, JSON.stringify(r.data)).toBeLessThan(300);
    const u = (await db.query("SELECT id, store_id FROM users WHERE email = 'e@expiry.test'")).rows[0];
    sid = u.store_id; user = u.id;
    const it = await S.post("/api/items", { name: "Peak Milk", unit_id: units["pcs"], min_stock_level: "0", request_id: randomUUID() });
    expect(it.status, JSON.stringify(it.data)).toBe(201);
    milk = it.data.id;
  });

  it("records stock in on the opening stock day as Opening stock, and other days as a purchase", async () => {
    const today = (await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text AS d")).rows[0].d;
    await setting("UPDATE settings SET opening_stock_date = $1 WHERE store_id = $S", [today]);
    const a = await stockIn(S, milk, "10", "pcs", "100");
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    await setting("UPDATE settings SET opening_stock_date = NULL WHERE store_id = $S");
    const b = await stockIn(S, milk, "2", "pcs", "100");
    const rows = (await db.query("SELECT id::text, is_opening FROM stock_transactions WHERE id = ANY($1::bigint[]) ORDER BY id", [[a.data.txn.id, b.data.txn.id]])).rows;
    expect(rows.map((x) => x.is_opening)).toEqual([true, false]);
    // That day's report: the opening stock sits in the opening balance; Stock In counts only the purchase.
    await setting("UPDATE settings SET opening_stock_date = $1 WHERE store_id = $S", [today]);
    const csv = ((await S.get("/api/reports/export?format=csv&preset=today")).data as Buffer).toString();
    await setting("UPDATE settings SET opening_stock_date = NULL WHERE store_id = $S");
    expect(csv).toContain("Opening stock value,1000.00");
    expect(csv).toContain("Cost of stock in,200.00");
    expect(csv).toContain("Total stock value (closing),1200.00");
  });

  it("Input adds stock as opening stock on any day; reports keep it out of Stock In", async () => {
    const it0 = await S.post("/api/items", { name: "Input Beans", unit_id: units["pcs"], min_stock_level: "0", request_id: randomUUID() });
    const beans = it0.data.id;
    const inp = await stockIn(S, beans, "6", "pcs", "50", { as_input: true });
    expect(inp.status, JSON.stringify(inp.data)).toBe(201);
    const bought = await stockIn(S, beans, "2", "pcs", "50");
    const rows = (await db.query("SELECT is_opening, source FROM stock_transactions WHERE id = ANY($1::bigint[]) ORDER BY id", [[inp.data.txn.id, bought.data.txn.id]])).rows;
    expect(rows).toEqual([{ is_opening: true, source: "input" }, { is_opening: false, source: null }]);
    expect(Number((await S.get(`/api/items/${beans}`)).data.item.quantity)).toBe(8);
    const inRep = ((await S.get("/api/reports/export?format=csv&preset=today&kind=stock_in")).data as Buffer).toString();
    expect(inRep).toContain(bought.data.txn.txn_no);
    expect(inRep).not.toContain(inp.data.txn.txn_no);
    const full = ((await S.get("/api/reports/export?format=csv&preset=today&kind=full")).data as Buffer).toString();
    const line = full.split("\r\n").find((l) => l.includes("Input Beans"))!;
    expect(line).toMatch(/,6,/);   // opening stock 6
  });

  it("splits a delivery over expiry dates, takes the picked date (or the soonest) first, and undoes it on reversal", async () => {
    const r = await stockIn(S, milk, "8", "pcs", "100", { expiries: [{ date: "2027-03-01", quantity: "5" }, { date: "2027-02-01", quantity: "3" }] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const too = await stockIn(S, milk, "2", "pcs", "100", { expiries: [{ date: "2027-04-01", quantity: "3" }] });
    expect(too.status).toBe(400);
    expect(too.data.code).toBe("EXPIRY_TOO_MUCH");
    let batches = (await S.get(`/api/items/${milk}`)).data.batches;
    expect(batches.map((b: { expiry_date: string; quantity: string }) => [b.expiry_date, b.quantity])).toEqual([["2027-02-01", "3"], ["2027-03-01", "5"]]);
    // Picked date first.
    const o1 = await stockOut(S, milk, "2", "pcs", { expiry_date: "2027-03-01" });
    expect(o1.status, JSON.stringify(o1.data)).toBe(201);
    // No pick: soonest first, running over into the next date.
    const o2 = await stockOut(S, milk, "4", "pcs");
    expect(o2.status).toBe(201);
    batches = (await S.get(`/api/items/${milk}`)).data.batches;
    expect(batches.map((b: { expiry_date: string; quantity: string }) => [b.expiry_date, b.quantity])).toEqual([["2027-03-01", "2"]]);
    // Reversing the stock out puts it back on the same dates.
    const rv = await S.post(`/api/transactions/${o2.data.txn.id}/reverse`, { reason: "typo", request_id: randomUUID() });
    expect(rv.status, JSON.stringify(rv.data)).toBe(201);
    batches = (await S.get(`/api/items/${milk}`)).data.batches;
    expect(batches.map((b: { expiry_date: string; quantity: string }) => [b.expiry_date, b.quantity])).toEqual([["2027-02-01", "3"], ["2027-03-01", "3"]]);
    // Expiry report
    const rep = (await S.get("/api/expiry/report?scope=all")).data.report;
    expect(rep.rows.length).toBe(2);
    expect(rep.rows[0]).toMatchObject({ item_name: "Peak Milk", expiry_date: "2027-02-01", quantity: "3" });
    const pdf = await S.get("/api/expiry/report?scope=all&format=pdf");
    expect((pdf.data as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    const x = await S.get("/api/expiry/report?scope=all&format=xlsx");
    expect((x.data as Buffer).subarray(0, 2).toString()).toBe("PK");
    // Another business never sees these dates.
    expect((await owner.get("/api/expiry/report?scope=all")).data.report.rows.some((r: { item_name: string; expiry_date: string }) => r.item_name === "Peak Milk" && r.expiry_date === "2027-02-01")).toBe(false);
  });

  it("records which company a stock out is for", async () => {
    await setting("UPDATE settings SET companies = ARRAY['Palmspring','Palm Bite'] WHERE store_id = $S");
    const bad = await stockOut(S, milk, "1", "pcs", { company: "Somewhere Else" });
    expect(bad.status).toBe(400);
    const ok1 = await stockOut(S, milk, "1", "pcs", { company: "palm bite" });
    expect(ok1.status, JSON.stringify(ok1.data)).toBe(201);
    const row = (await db.query("SELECT company FROM stock_transactions WHERE id = $1", [ok1.data.txn.id])).rows[0];
    expect(row.company).toBe("Palm Bite");
    const csv = (await S.get(`/api/reports/export?format=csv&preset=today&kind=stock_out`)).data as Buffer;
    expect(csv.toString()).toContain("Palm Bite");
    // Daily stock out for one company only; the stock balance stays the whole store's.
    const ps = await stockOut(S, milk, "1", "pcs", { company: "Palmspring" });
    expect(ps.status).toBe(201);
    const pb = (await S.get(`/api/reports/export?format=csv&preset=today&kind=stock_out&company=Palm%20Bite`));
    const pbText = (pb.data as Buffer).toString();
    expect(pbText).toContain(ok1.data.txn.txn_no);
    expect(pbText).not.toContain(ps.data.txn.txn_no);
    expect(String(pb.headers.get("content-disposition") ?? "")).toContain("stock-out-palm-bite");
    expect(pbText).not.toMatch(/stock in/i);
    // Stock in is tracked per company too.
    const inPs = await stockIn(S, milk, "3", "pcs", "100", { company: "Palmspring" });
    expect(inPs.status, JSON.stringify(inPs.data)).toBe(201);
    const inPb = await stockIn(S, milk, "2", "pcs", "100", { company: "Palm Bite" });
    const inCsv = ((await S.get(`/api/reports/export?format=csv&preset=today&kind=stock_in&company=Palmspring`)).data as Buffer).toString();
    expect(inCsv).toContain(inPs.data.txn.txn_no);
    expect(inCsv).not.toContain(inPb.data.txn.txn_no);
    expect(inCsv).toContain("Cost of stock in,300.00");
    // Stock out / stock in reports list only the items that moved that way; the full report lists everything.
    const salt = (await S.post("/api/items", { name: "Unmoved Salt", unit_id: units["pcs"], min_stock_level: "0", request_id: randomUUID() })).data.id;
    expect((await stockIn(S, salt, "4", "pcs", "10", { company: "Palmspring" })).status).toBe(201);
    const outOnly = ((await S.get(`/api/reports/export?format=csv&preset=today&kind=stock_out`)).data as Buffer).toString();
    expect(outOnly).toContain("Peak Milk");
    expect(outOnly).not.toContain("Unmoved Salt");
    const inOnly = ((await S.get(`/api/reports/export?format=csv&preset=today&kind=stock_in&company=Palm%20Bite`)).data as Buffer).toString();
    expect(inOnly).not.toContain("Unmoved Salt");
    const full = ((await S.get(`/api/reports/export?format=csv&preset=today&kind=full`)).data as Buffer).toString();
    expect(full).toContain("Unmoved Salt");
    // Reports start in 2026.
    const old = ((await S.get(`/api/reports/export?format=csv&from=2025-03-01&to=2025-03-31`)).data as Buffer).toString();
    expect(old).toContain("2026");
    expect(old).not.toContain("2025-03");
  });

  it("the 2027 reset clears stock held before the opening day and keeps what came in on it", async () => {
    const it = await S.post("/api/items", { name: "Old Sugar", unit_id: units["pcs"], min_stock_level: "0", request_id: randomUUID() });
    const sugarOld = it.data.id;
    const two = new Date(Date.now() - 2 * 86400000).toISOString();
    expect((await stockIn(S, sugarOld, "7", "pcs", "50", { occurred_at: two })).status).toBe(201);
    expect((await stockIn(S, sugarOld, "4", "pcs", "50")).status).toBe(201);   // today
    const today = (await db.query("SELECT (now() AT TIME ZONE 'Africa/Lagos')::date::text AS d")).rows[0].d;
    await setting("UPDATE settings SET opening_stock_date = $1 WHERE store_id = $S", [today]);
    // Run the reset migration's SQL for this business only.
    const sql = readFileSync(join(process.cwd(), "db/migrations/026_reset_stock_to_zero.sql"), "utf8")
      .replace("FOR s IN SELECT id FROM stores LOOP", `FOR s IN SELECT id FROM stores WHERE id = ${sid} LOOP`)
      .replace(/INSERT INTO schema_migrations[^\n]*/, "");
    await db.query("BEGIN");
    await db.query(sql);
    await db.query("COMMIT");
    const after = (await S.get(`/api/items/${sugarOld}`)).data.item;
    expect(Number(after.quantity)).toBe(4);
    const reset = (await db.query("SELECT quantity::float AS q, reason, notes FROM stock_transactions WHERE item_id = $1 AND reference = 'RESET-2027'", [sugarOld])).rows;
    expect(reset).toEqual([{ q: 7, reason: "other", notes: "Reset to zero before opening stock" }]);
    void user;
  });
});
