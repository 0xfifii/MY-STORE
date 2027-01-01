-- Stock in also says which company it is for (Palmspring or Palm Bite), so both can be tracked in one account.
CREATE OR REPLACE FUNCTION attach_company() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v text := nullif(current_setting('palm.company', true), '');
BEGIN
  IF NEW.company IS NULL AND NEW.txn_type IN ('stock_in','stock_out') AND v IS NOT NULL THEN NEW.company := v; END IF;
  IF NEW.company IS NULL AND NEW.reverses_id IS NOT NULL THEN
    SELECT company INTO NEW.company FROM stock_transactions WHERE id = NEW.reverses_id;
  END IF;
  RETURN NEW;
END $$;
CREATE INDEX IF NOT EXISTS stock_txn_company_idx ON stock_transactions (company, occurred_at) WHERE company IS NOT NULL;

INSERT INTO schema_migrations (name) VALUES ('027_company_on_stock_in.sql') ON CONFLICT DO NOTHING;
