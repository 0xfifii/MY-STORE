-- Filters on store_id everywhere: the migration login may skip row-level security (Neon).
-- Fresh start for 2027 (asked for by the owner): every item's stock and value is cleared as at the end of the
-- day before the opening stock day (31 Dec 2026, 23:59:59 in the business's time zone). It is a normal,
-- reversible stock out (reason Other, note "Reset to zero"), so the history stays complete and anything already
-- recorded on or after the opening day is kept.
DO $mig$
DECLARE
  s record; i record; v_owner uuid; v_cut timestamptz; v_bal numeric; v_q numeric; v_cost numeric;
BEGIN
  FOR s IN SELECT id FROM stores LOOP
    PERFORM set_config('isura.store_id', s.id::text, true);
    SELECT ((opening_stock_date::timestamp - interval '1 second') AT TIME ZONE timezone) INTO v_cut FROM settings WHERE store_id = s.id;
    CONTINUE WHEN v_cut IS NULL OR v_cut > now();
    SELECT id INTO v_owner FROM users WHERE store_id = s.id AND role = 'owner' AND deleted_at IS NULL ORDER BY created_at LIMIT 1;
    CONTINUE WHEN v_owner IS NULL;
    FOR i IN SELECT id, name, unit_id, quantity FROM items WHERE store_id = s.id AND quantity > 0 AND archived_at IS NULL LOOP
      SELECT coalesce(sum(direction * quantity), 0) INTO v_bal FROM stock_transactions WHERE item_id = i.id AND occurred_at <= v_cut;
      v_q := least(v_bal, i.quantity);
      CONTINUE WHEN v_q <= 0;
      BEGIN
        PERFORM stock_out(i.id, v_q, i.unit_id, 'other', NULL, 'RESET-2027',
                          'Reset to zero before opening stock', v_owner, gen_random_uuid(), v_cut);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'reset skipped % (%): %', i.name, i.id, SQLERRM;
        CONTINUE;
      END;
      -- What is left came in on or after the opening day: value it at what that stock cost, not the old average.
      IF i.quantity - v_q > 0 THEN
        BEGIN
          SELECT round(sum(total_value) / nullif(sum(quantity), 0), 6) INTO v_cost
            FROM stock_transactions WHERE item_id = i.id AND txn_type = 'stock_in' AND occurred_at > v_cut;
          IF v_cost IS NOT NULL THEN
            PERFORM revalue_item(i.id, i.unit_id, v_cost, 'Opening stock valued at its own cost after the 2027 reset', v_owner, gen_random_uuid());
          END IF;
        EXCEPTION WHEN OTHERS THEN
          NULL;  -- already at that cost
        END;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('isura.store_id', '', true);
END $mig$;

INSERT INTO schema_migrations (name) VALUES ('026_reset_stock_to_zero.sql') ON CONFLICT DO NOTHING;
