-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  app_bootstrap_slice(text[])  —  the fix for the startup timeout          ║
-- ║                                                                          ║
-- ║  MEASURED PROBLEM (2026-12-02, project boevubahaxsoqbvazgtt)             ║
-- ║    app_bootstrap_phase2()  =  5 646 kB of JSON in ONE statement,         ║
-- ║                               7.06 s measured, on nano compute           ║
-- ║                               (shared_buffers 224 MB, work_mem 2.1 MB).  ║
-- ║    The `authenticated` role has  statement_timeout = 8s.                 ║
-- ║    => 0.94 s of headroom. Any concurrent login, write, checkpoint or     ║
-- ║       cold cache pushes it past 8 s and Postgres cancels it:             ║
-- ║       57014 "canceling statement due to statement timeout"               ║
-- ║       (52 such cancellations in the supplied log for a 33-minute        ║
-- ║        window, alongside 57P01/57P03 restarts).                          ║
-- ║    The client then trips its shared read circuit after two failures and  ║
-- ║    reports "Backend cooling down; retry in 30 seconds" — for phase 1,    ║
-- ║    which was never the slow query. Login dies on a background read.      ║
-- ║                                                                          ║
-- ║  THE FIX                                                                 ║
-- ║    Return only the REQUESTED tables, so the client can ask for the same  ║
-- ║    33 tables in several small statements instead of one huge one. Each   ║
-- ║    slice finishes far inside 8 s, so no single statement can reach the   ║
-- ║    timeout, and one slow table degrades one slice instead of the app.    ║
-- ║                                                                          ║
-- ║  IDENTICAL DATA — this is the important part                              ║
-- ║    Every table keeps EXACTLY the shaping phase 2 used: the same          ║
-- ║    ORDER BY on treasury/tpe, the same LIMITs on alerts/purchases/        ║
-- ║    invoices/receipts, raw snake_case rows elsewhere. The union of all    ║
-- ║    slices is byte-for-byte what app_bootstrap_phase2() returned, so no   ║
-- ║    balance, total or client-side calculation changes.                    ║
-- ║                                                                          ║
-- ║  SAFETY                                                                  ║
-- ║    • SECURITY INVOKER: RLS applies exactly as for a direct read. No row  ║
-- ║      is exposed that a plain REST read could not already return.         ║
-- ║    • STABLE, read-only: no INSERT/UPDATE/DELETE/DDL.                     ║
-- ║    • Fixed allowlist: a name that is not a known startup table is        ║
-- ║      IGNORED, never interpolated — no injection surface, and no way to   ║
-- ║      aim it at an unrelated or huge table.                               ║
-- ║    • Additive: app_bootstrap_phase1/2 are left in place, so a browser    ║
-- ║      still running an older cached bundle keeps working unchanged.       ║
-- ║                                                                          ║
-- ║  Idempotent: CREATE OR REPLACE. Re-runnable any time.                    ║
-- ╚══════════════════════════════════════════════════════════════════════════╝

CREATE OR REPLACE FUNCTION public.app_bootstrap_slice(tbls text[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  -- Tables returned as raw rows, exactly as phase 2 did (no order, no cap).
  plain CONSTANT text[] := ARRAY[
    'brigades','brigade_pompiste_assignments','bank_accounts','pompiste_decalage_history',
    'brigade_accounting','brigade_accounting_justifications','fuel_sales','shop_sales',
    'delivery_notes','expenses','inventories','daily_reports','worker_acomptes','worker_absences',
    'worker_payment_records','delivery_note_payments','delivery_note_photos','delivery_note_items',
    'purchase_items','purchase_payments','shop_sale_items','supplier_appointments',
    'supplier_debt_payments','client_appointments','client_transactions','fuel_invoice_bls',
    'fuel_receipt_invoices'
  ];
  result jsonb := '{}'::jsonb;
  t text;
  j jsonb;
BEGIN
  FOREACH t IN ARRAY coalesce(tbls, '{}'::text[]) LOOP
    IF t = ANY (plain) THEN
      -- %I on a value already matched against the allowlist above.
      EXECUTE format('SELECT coalesce(jsonb_agg(x), ''[]''::jsonb) FROM %I x', t) INTO j;

    -- ── the four tables phase 2 capped, same ORDER BY and same LIMIT ──────
    ELSIF t = 'brigade_decalage_alerts' THEN
      SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO j
        FROM (SELECT * FROM brigade_decalage_alerts ORDER BY created_at DESC LIMIT 200) x;
    ELSIF t = 'purchases' THEN
      SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO j
        FROM (SELECT * FROM purchases ORDER BY created_at DESC LIMIT 500) x;
    ELSIF t = 'fuel_invoices' THEN
      SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO j
        FROM (SELECT * FROM fuel_invoices ORDER BY created_at DESC LIMIT 500) x;
    ELSIF t = 'fuel_receipts' THEN
      SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO j
        FROM (SELECT * FROM fuel_receipts ORDER BY created_at DESC LIMIT 500) x;

    -- ── the two ledgers phase 2 ordered newest-first ──────────────────────
    ELSIF t = 'treasury_transactions' THEN
      SELECT coalesce(jsonb_agg(x ORDER BY x.date DESC NULLS LAST), '[]'::jsonb) INTO j
        FROM treasury_transactions x;
    ELSIF t = 'tpe_transactions' THEN
      SELECT coalesce(jsonb_agg(x ORDER BY x.date DESC NULLS LAST), '[]'::jsonb) INTO j
        FROM tpe_transactions x;

    ELSE
      CONTINUE;  -- unknown name: ignored on purpose
    END IF;

    result := result || jsonb_build_object(t, j);
  END LOOP;
  RETURN result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.app_bootstrap_slice(text[]) TO anon, authenticated, service_role;

-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  Remove the fingerprint function                                         ║
-- ║                                                                          ║
-- ║  app_tables_fingerprint() serialized EVERY row of EVERY requested table  ║
-- ║  to text, sorted the row text, string-aggregated it and hashed it — per  ║
-- ║  table, every poll. The small response hid a full-table sort+hash on an  ║
-- ║  instance with 2.1 MB work_mem. No client calls it any more (the polling ║
-- ║  path was rewritten), but while it exists any stale browser tab can      ║
-- ║  still ask for it and put the database back on the floor. Dropping it is ║
-- ║  the point: a stale tab now gets PGRST202, which the client already      ║
-- ║  treats as "RPC missing" and handles by its normal full refetch.         ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
DROP FUNCTION IF EXISTS public.app_tables_fingerprint(text[]);

-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  Index the sort that was spilling to disk                                ║
-- ║                                                                          ║
-- ║  tpe_transactions is read newest-first but had no index on `date`        ║
-- ║  (only bank_account_id, accounting_id, pkey), so the ORDER BY sorted     ║
-- ║  1 081 wide rows with 2.1 MB work_mem — a disk sort on every startup.    ║
-- ║  treasury_transactions already had idx_treasury_date; this is its twin.  ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
CREATE INDEX IF NOT EXISTS idx_tpe_date ON public.tpe_transactions (date DESC);

-- Let PostgREST see the new function immediately.
NOTIFY pgrst, 'reload schema';
