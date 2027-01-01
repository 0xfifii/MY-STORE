import "server-only";
import { query } from "./db";

export type Batch = { id: string; expiry_date: string; quantity: string; received: string; days_left: number };

/** The expiry dates still holding stock for one item, soonest first. */
export async function itemBatches(itemId: string, timeZone: string) {
  return query<Batch>(
    `SELECT id::text, expiry_date::text, trim_scale(quantity)::text AS quantity, trim_scale(received)::text AS received,
            (expiry_date - (now() AT TIME ZONE $2)::date)::int AS days_left
       FROM stock_batches WHERE item_id = $1 AND quantity > 0 ORDER BY expiry_date`,
    [itemId, timeZone],
  );
}

export type ExpiryRow = {
  batch_id: string; item_id: string; item_name: string; sku: string; category: string | null; unit: string;
  expiry_date: string; days_left: number; quantity: string; received: string; value: string; item_quantity: string;
};

/**
 * Stock by expiry date: every batch still on hand (or, with all=true, fully used ones too),
 * valued at the item's average cost. `within` limits it to batches expiring in that many days (or already expired).
 */
export async function expiryReport(opts: { timeZone: string; within?: number | null; all?: boolean; q?: string | null }) {
  return query<ExpiryRow>(
    `SELECT b.id::text AS batch_id, i.id::text AS item_id, i.name AS item_name, i.sku, c.name AS category, u.symbol AS unit,
            b.expiry_date::text, (b.expiry_date - (now() AT TIME ZONE $1)::date)::int AS days_left,
            trim_scale(b.quantity)::text AS quantity, trim_scale(b.received)::text AS received,
            round(CASE WHEN i.quantity > 0 THEN i.stock_value / i.quantity * b.quantity ELSE 0 END, 2)::text AS value,
            trim_scale(i.quantity)::text AS item_quantity
       FROM stock_batches b
       JOIN items i ON i.id = b.item_id
       JOIN units u ON u.id = i.unit_id
       LEFT JOIN categories c ON c.id = i.category_id
      WHERE ($2::boolean OR b.quantity > 0)
        AND ($3::int IS NULL OR b.expiry_date <= (now() AT TIME ZONE $1)::date + $3::int)
        AND ($4::text IS NULL OR i.name ILIKE '%' || $4 || '%' OR i.sku ILIKE '%' || $4 || '%')
      ORDER BY b.expiry_date, i.name`,
    [opts.timeZone, Boolean(opts.all), opts.within ?? null, opts.q?.trim() || null],
  );
}

/** Taken out from each batch: stock outs and reversals recorded against that expiry date. */
export async function batchHistory(batchIds: string[]) {
  if (!batchIds.length) return [];
  return query<{ batch_id: string; txn_no: string; occurred_at: string; quantity: string; txn_type: string; reason: string | null; company: string | null }>(
    `SELECT m.batch_id::text, t.txn_no, t.occurred_at::text, trim_scale(m.quantity)::text AS quantity, t.txn_type, t.reason, t.company
       FROM stock_batch_moves m JOIN stock_transactions t ON t.id = m.txn_id
      WHERE m.batch_id = ANY($1::bigint[]) ORDER BY t.occurred_at`,
    [batchIds],
  );
}

export function expiryLabel(days: number) {
  if (days < 0) return `Expired ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "Expires today";
  if (days === 1) return "Expires tomorrow";
  return `${days} days left`;
}
