/**
 * SQL condition (alias t = stock_transactions) for Opening stock recorded on the business's opening stock day
 * (1 Jan 2027), or entered through Input on any day. Reports put it in the opening balance, not in Stock In. Opening stock entered when creating an
 * item on any other day still counts as stock in that day, as before.
 */
export const OPENING_DAY_STOCK = `(t.txn_type = 'stock_in' AND t.is_opening AND (coalesce(t.source, '') = 'input'
  OR (t.occurred_at AT TIME ZONE (SELECT timezone FROM settings LIMIT 1))::date
      IS NOT DISTINCT FROM (SELECT opening_stock_date FROM settings LIMIT 1)))`;
