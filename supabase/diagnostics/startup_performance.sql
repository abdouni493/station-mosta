-- DIAGNOSTIC ONLY. Authorized operator: Supabase Dashboard > SQL Editor.
-- Run each SELECT separately, once services are healthy. No business rows,
-- function execution, EXPLAIN ANALYZE, extension installation, or data changes.
-- Stop if these catalog queries time out; do not repeatedly retry an outage.

-- 1. Exact overloads, return types, invoker/definer, volatility, ACL and config.
-- Empty result means absent in this database/schema, not merely “No migrations”.
SELECT p.oid::regprocedure AS signature, pg_get_function_result(p.oid) AS result,
       p.prosecdef AS security_definer, p.provolatile, p.proconfig, p.proacl,
       pg_get_userbyid(p.proowner) AS owner,
       pg_get_functiondef(p.oid) AS definition
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname IN
 ('get_my_role','app_bootstrap_phase1','app_bootstrap_phase2','app_tables_fingerprint');

-- 2. Catalog estimates, not COUNT(*) scans. Include all public tables since
-- startup plus enriched polling spans most of this schema. Estimates may be stale.
SELECT c.relname, c.reltuples::bigint AS estimated_rows,
       pg_table_size(c.oid) AS table_bytes, pg_indexes_size(c.oid) AS index_bytes,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
       s.n_live_tup, s.n_dead_tup, s.last_analyze, s.last_autoanalyze
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
ORDER BY table_bytes DESC;

-- 3. Index definitions and validity. Zero scans alone does not justify removal.
SELECT t.relname AS table_name, i.relname AS index_name,
       x.indisvalid, x.indisready, pg_get_indexdef(i.oid) AS definition
FROM pg_index x JOIN pg_class t ON t.oid=x.indrelid
JOIN pg_class i ON i.oid=x.indexrelid
JOIN pg_namespace n ON n.oid=t.relnamespace
WHERE n.nspname='public' ORDER BY t.relname,i.relname;
SELECT schemaname, tablename, policyname, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname='public' ORDER BY tablename,policyname;

-- 4. Restart time, database statistics and blocked sessions (no query text).
SELECT now() AS observed_at, pg_postmaster_start_time() AS server_started;
SELECT datname, numbackends, xact_commit, xact_rollback, deadlocks,
       temp_files, temp_bytes, stats_reset
FROM pg_stat_database WHERE datname=current_database();
SELECT pid, usename, application_name, state, wait_event_type, wait_event,
       now()-query_start AS query_age, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid();

-- 5. Readable settings; pg_settings may hide some entries without privileges.
SELECT name, setting, unit, source FROM pg_settings
WHERE name IN ('statement_timeout','lock_timeout','idle_in_transaction_session_timeout',
 'max_connections','shared_buffers','work_mem','effective_cache_size',
 'shared_preload_libraries','pg_stat_statements.track','track_io_timing');
SELECT COALESCE(r.rolname,'ALL') AS role_name, COALESCE(d.datname,'ALL') AS database_name,
       s.setconfig
FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid=s.setrole
LEFT JOIN pg_database d ON d.oid=s.setdatabase
WHERE s.setdatabase=0 OR d.datname=current_database();

-- 6. Discover extension namespace/version BEFORE using query statistics.
SELECT e.extversion, n.nspname AS extension_schema
FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
WHERE e.extname='pg_stat_statements';
-- If absent, stop: do not enable/reset the extension during the incident.
-- If present and authorized, replace EXTENSION_SCHEMA below with its quoted
-- namespace, verify columns for that installed version, then run separately.
-- Query text is deliberately omitted; queryid can be correlated privately by
-- the operator. Statistics are cumulative since reset, not the incident alone.
-- SELECT queryid, calls, total_exec_time, mean_exec_time, max_exec_time, rows,
--        shared_blks_read, shared_blks_hit, temp_blks_written
-- FROM EXTENSION_SCHEMA.pg_stat_statements
-- WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
-- ORDER BY total_exec_time DESC LIMIT 30;
-- Repeat ordered by max_exec_time; capture timestamp and stats reset interval.
