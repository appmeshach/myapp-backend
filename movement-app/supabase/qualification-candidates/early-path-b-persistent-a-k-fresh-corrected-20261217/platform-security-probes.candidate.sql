\set ON_ERROR_STOP on
-- Review input only. A future guarded caller independently attests the owned receipt
-- and binds belt_database and belt_system on the private socket as postgres.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
SET LOCAL idle_in_transaction_session_timeout = '15s';

SELECT current_database() = :'belt_database'
  AND current_database() ~ '^belt_b1_[a-f0-9]{24}$'
  AND current_user = 'postgres' AND session_user = 'postgres'
  AND inet_client_addr() IS NULL AND inet_server_addr() IS NULL
  AND current_setting('transaction_read_only') = 'off'
  AND :'belt_system' ~ '^[0-9]{19}$' AND :'belt_system' <> '7695241266606641196'
  AND CASE WHEN has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE')
    THEN (SELECT system_identifier::text FROM pg_control_system()) = :'belt_system'
    ELSE false END AS belt_owned
\gset
\if :belt_owned
DO $checks$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND NOT rolsuper AND rolbypassrls)
     OR pg_has_role('supabase_admin', 'SET')
     OR pg_has_role('supabase_auth_admin', 'MEMBER')
     OR pg_has_role('supabase_storage_admin', 'MEMBER')
     OR EXISTS (SELECT FROM pg_roles r WHERE r.rolname = 'supabase_privileged_role'
                AND pg_has_role(r.oid, 'MEMBER'))
  THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_ROLE_BOUNDARY'; END IF;

  IF current_setting('session_preload_libraries') <> 'supautils'
     OR current_setting('supautils.privileged_extensions_superuser', true) IS DISTINCT FROM 'supabase_admin'
     OR current_setting('supautils.policy_grants', true)::jsonb IS DISTINCT FROM
        '{"postgres":["storage.buckets","storage.objects"]}'::jsonb
  THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_SUPAUTILS_PROFILE'; END IF;

  IF NOT EXISTS (SELECT FROM pg_extension e JOIN pg_namespace n ON e.extnamespace=n.oid
                 WHERE e.extname='pgcrypto' AND n.nspname='extensions')
     OR NOT has_function_privilege('extensions.gen_random_bytes(integer)', 'EXECUTE')
     OR NOT has_schema_privilege('auth', 'USAGE')
     OR NOT has_function_privilege('auth.uid()', 'EXECUTE')
     OR NOT has_table_privilege('auth.users', 'REFERENCES')
     OR NOT has_table_privilege('auth.users', 'TRIGGER')
     OR NOT has_table_privilege('auth.users', 'INSERT')
     OR NOT has_schema_privilege('storage', 'USAGE')
     OR NOT has_table_privilege('storage.buckets', 'INSERT')
     OR NOT has_table_privilege('storage.buckets', 'UPDATE')
     OR NOT has_table_privilege('storage.buckets', 'SELECT')
  THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_PLATFORM_PRIVILEGE'; END IF;

  IF (SELECT count(*) FROM pg_class c
       WHERE c.oid IN ('storage.buckets'::regclass,'storage.objects'::regclass)
         AND c.relowner='supabase_storage_admin'::regrole AND c.relrowsecurity) <> 2
     OR (SELECT relowner FROM pg_class WHERE oid='auth.users'::regclass)
          <> 'supabase_auth_admin'::regrole
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='auth.users'::regclass
                    AND attname='email_confirmed_at' AND NOT attisdropped)
  THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_SERVICE_CATALOG'; END IF;

  IF EXISTS (
    SELECT FROM pg_roles r
    WHERE r.rolname IN ('anon','authenticated','service_role')
      AND (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls <> (r.rolname='service_role'))
  ) OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')) <> 3
  THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_APPLICATION_ROLE_BOUNDARY'; END IF;

  BEGIN
    EXECUTE 'CREATE POLICY belt_probe_denied ON auth.users AS RESTRICTIVE FOR ALL TO anon USING (false)';
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_UNSCOPED_POLICY_ALLOWED';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    EXECUTE 'ALTER TABLE storage.objects OWNER TO postgres';
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='BELT_OWNER_CHANGE_ALLOWED';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$checks$;
CREATE POLICY belt_probe_buckets ON storage.buckets AS RESTRICTIVE FOR ALL TO anon USING (false);
CREATE POLICY belt_probe_objects ON storage.objects AS RESTRICTIVE FOR ALL TO anon USING (false);
ROLLBACK;
SELECT to_json(NOT EXISTS (SELECT FROM pg_policy WHERE polname IN ('belt_probe_buckets','belt_probe_objects','belt_probe_denied'))) AS probes_absent;
\else
ROLLBACK;
\echo HOLD_WRONG_TARGET
\endif