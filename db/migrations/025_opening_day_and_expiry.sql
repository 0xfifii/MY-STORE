-- 1. Opening stock day: every stock in dated on this day (in the business's time zone) is recorded as
--    Opening stock, not a purchase. Palm Store starts its books on 1 January 2027.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS opening_stock_date date;
ALTER TABLE settings ALTER COLUMN opening_stock_date SET DEFAULT DATE '2027-01-01';

-- 2. Expiry dates. A batch is "this many of an item expire on this date". Stock in can split a delivery
--    over several dates; stock out takes from the date picked (or the soonest first). Stock without a
--    date is simply not in a batch.
CREATE TABLE IF NOT EXISTS stock_batches (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id     integer NOT NULL DEFAULT current_store() REFERENCES stores(id),
  item_id      uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  expiry_date  date NOT NULL,
  quantity     numeric NOT NULL DEFAULT 0 CHECK (quantity >= 0),   -- base units still on hand
  received     numeric NOT NULL DEFAULT 0,                          -- base units ever received on this date
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_id, expiry_date)
);
CREATE INDEX IF NOT EXISTS stock_batches_store_idx ON stock_batches (store_id, expiry_date);

-- Which batches each ledger row added to (+) or took from (-), so reports and reversals can follow them.
CREATE TABLE IF NOT EXISTS stock_batch_moves (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id  integer NOT NULL DEFAULT current_store() REFERENCES stores(id),
  txn_id    bigint NOT NULL REFERENCES stock_transactions(id),
  batch_id  bigint NOT NULL REFERENCES stock_batches(id) ON DELETE CASCADE,
  quantity  numeric NOT NULL
);
CREATE INDEX IF NOT EXISTS stock_batch_moves_txn_idx ON stock_batch_moves (txn_id);
CREATE INDEX IF NOT EXISTS stock_batch_moves_batch_idx ON stock_batch_moves (batch_id);

DO $mig$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_batches','stock_batch_moves'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS business_only ON %I', t);
    EXECUTE format('CREATE POLICY business_only ON %I USING (store_id = current_store()) WITH CHECK (store_id = current_store())', t);
  END LOOP;
END $mig$;

/*
 * Keeps batches in step with the ledger. The app passes expiry lines for a stock in, and the picked
 * date for a stock out, in transaction-local settings:
 *   palm.expiries     JSON [{"date":"2027-03-01","quantity":"5"}]  (quantities in the entered unit)
 *   palm.expiry_date  "2027-03-01"
 */
CREATE OR REPLACE FUNCTION track_batches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_json   text := nullif(current_setting('palm.expiries', true), '');
  v_pick   date := nullif(current_setting('palm.expiry_date', true), '')::date;
  v_line   jsonb;
  v_qty    numeric;
  v_total  numeric := 0;
  v_left   numeric;
  v_take   numeric;
  v_batch  record;
  v_mv     record;
BEGIN
  IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN RETURN NEW; END IF;

  -- A reversal undoes exactly what the original row did to the batches.
  IF NEW.reverses_id IS NOT NULL THEN
    FOR v_mv IN SELECT batch_id, quantity FROM stock_batch_moves WHERE txn_id = NEW.reverses_id LOOP
      SELECT * INTO v_batch FROM stock_batches WHERE id = v_mv.batch_id FOR UPDATE;
      v_take := CASE WHEN v_mv.quantity > 0 THEN least(v_mv.quantity, v_batch.quantity) ELSE v_mv.quantity END;
      UPDATE stock_batches SET quantity = quantity - v_take,
             received = received - CASE WHEN v_mv.quantity > 0 THEN v_mv.quantity ELSE 0 END
       WHERE id = v_mv.batch_id;
      INSERT INTO stock_batch_moves (store_id, txn_id, batch_id, quantity) VALUES (NEW.store_id, NEW.id, v_mv.batch_id, -v_take);
    END LOOP;
    RETURN NEW;
  END IF;

  IF NEW.direction = 1 THEN
    IF v_json IS NULL THEN RETURN NEW; END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(v_json::jsonb) LOOP
      v_qty := round((v_line->>'quantity')::numeric * NEW.conversion_factor, 6);
      IF v_qty IS NULL OR v_qty <= 0 THEN
        RAISE EXCEPTION 'INVALID_EXPIRY: each expiry date needs a quantity greater than zero';
      END IF;
      v_total := v_total + v_qty;
      INSERT INTO stock_batches AS b (store_id, item_id, expiry_date, quantity, received)
      VALUES (NEW.store_id, NEW.item_id, (v_line->>'date')::date, v_qty, v_qty)
      ON CONFLICT (item_id, expiry_date) DO UPDATE SET quantity = b.quantity + EXCLUDED.quantity, received = b.received + EXCLUDED.received
      RETURNING id INTO v_batch;
      INSERT INTO stock_batch_moves (store_id, txn_id, batch_id, quantity) VALUES (NEW.store_id, NEW.id, v_batch.id, v_qty);
    END LOOP;
    IF v_total > NEW.quantity THEN
      RAISE EXCEPTION 'EXPIRY_TOO_MUCH: the expiry quantities add up to more than the quantity received';
    END IF;
    RETURN NEW;
  END IF;

  -- Stock leaving: the picked date first, then the soonest to expire.
  v_left := NEW.quantity;
  FOR v_batch IN
    SELECT id, quantity FROM stock_batches
     WHERE item_id = NEW.item_id AND quantity > 0
     ORDER BY (expiry_date = v_pick) DESC NULLS LAST, expiry_date
       FOR UPDATE
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := least(v_left, v_batch.quantity);
    UPDATE stock_batches SET quantity = quantity - v_take WHERE id = v_batch.id;
    INSERT INTO stock_batch_moves (store_id, txn_id, batch_id, quantity) VALUES (NEW.store_id, NEW.id, v_batch.id, -v_take);
    v_left := v_left - v_take;
  END LOOP;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS stock_transactions_track_batches ON stock_transactions;
CREATE TRIGGER stock_transactions_track_batches
  AFTER INSERT ON stock_transactions
  FOR EACH ROW EXECUTE FUNCTION track_batches();

-- 3. One account for both businesses: a stock out says which company it was for (Palmspring or Palm Bite).
ALTER TABLE settings ADD COLUMN IF NOT EXISTS companies text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE stock_transactions ADD COLUMN IF NOT EXISTS company text;
CREATE OR REPLACE FUNCTION attach_company() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v text := nullif(current_setting('palm.company', true), '');
BEGIN
  IF NEW.company IS NULL AND NEW.txn_type = 'stock_out' AND v IS NOT NULL THEN NEW.company := v; END IF;
  -- A reversal belongs to the same company as the row it undoes.
  IF NEW.company IS NULL AND NEW.reverses_id IS NOT NULL THEN
    SELECT company INTO NEW.company FROM stock_transactions WHERE id = NEW.reverses_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stock_transactions_attach_company ON stock_transactions;
CREATE TRIGGER stock_transactions_attach_company
  BEFORE INSERT ON stock_transactions
  FOR EACH ROW EXECUTE FUNCTION attach_company();

-- Stock already received on the opening day becomes Opening stock too.
ALTER TABLE stock_transactions DISABLE TRIGGER stock_transactions_immutable;
DO $mig$
DECLARE s record;
BEGIN
  FOR s IN SELECT id FROM stores LOOP
    PERFORM set_config('isura.store_id', s.id::text, true);
    UPDATE settings SET opening_stock_date = DATE '2027-01-01' WHERE store_id = s.id AND opening_stock_date IS NULL;
    -- The home business (Palmspring) records stock out for both companies from one account.
    UPDATE settings SET companies = ARRAY['Palmspring','Palm Bite']
     WHERE store_id = s.id AND cardinality(companies) = 0
       AND (s.id = 1 OR EXISTS (SELECT 1 FROM stores WHERE id = s.id AND name ILIKE '%palm%spring%'));
    UPDATE stock_transactions t SET is_opening = true
      FROM settings st
     WHERE st.store_id = s.id AND t.store_id = s.id
       AND t.txn_type = 'stock_in' AND NOT t.is_opening AND t.reverses_id IS NULL
       AND (t.occurred_at AT TIME ZONE st.timezone)::date = st.opening_stock_date;
  END LOOP;
  PERFORM set_config('isura.store_id', '', true);
END $mig$;
ALTER TABLE stock_transactions ENABLE TRIGGER stock_transactions_immutable;

INSERT INTO schema_migrations (name) VALUES ('025_opening_day_and_expiry.sql') ON CONFLICT DO NOTHING;
