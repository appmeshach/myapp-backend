BEGIN;

-- Administrator-only, isolated acceptance provisioning; no application writes.
DO $role_admin$
BEGIN
  IF session_user <> 'supabase_admin' OR current_user <> 'supabase_admin'
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C requires the reviewed role administrator';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer'
    AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C producer group differs';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='belt_b2_fixture_test') THEN
    CREATE ROLE belt_b2_fixture_test LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
    GRANT belt_b2_producer TO belt_b2_fixture_test WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
  END IF;
  -- Existing compatible setup is a no-op; incompatible accounts are never repaired.
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_authid WHERE rolname='belt_b2_fixture_test'
    AND rolcanlogin AND rolinherit AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    AND rolconnlimit=2 AND rolpassword IS NULL AND NOT EXISTS (SELECT FROM pg_catalog.pg_db_role_setting cfg WHERE cfg.setrole=pg_authid.oid) AND rolvaliduntil IS NULL)
    OR (SELECT count(*) FROM pg_catalog.pg_auth_members WHERE member='belt_b2_fixture_test'::regrole)<>1
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member='belt_b2_fixture_test'::regrole
      AND roleid='belt_b2_producer'::regrole AND inherit_option AND NOT set_option AND NOT admin_option)
    OR NOT pg_catalog.pg_has_role('belt_b2_fixture_test','belt_b2_producer','USAGE')
    OR pg_catalog.pg_has_role('belt_b2_fixture_test','belt_b2_producer','SET')
    OR pg_catalog.has_schema_privilege('belt_b2_fixture_test','private','USAGE')
    OR pg_catalog.has_schema_privilege('belt_b2_fixture_test','public','CREATE')
    OR pg_catalog.has_table_privilege('belt_b2_fixture_test','private.pricing_quotes','INSERT')
    OR pg_catalog.has_function_privilege('belt_b2_fixture_test','public.record_pricing_quote_for_server(uuid,integer,text,numeric)','EXECUTE')
    OR NOT pg_catalog.has_function_privilege('belt_b2_fixture_test','public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C producer role contract differs';
  END IF;
END;
$role_admin$;

COMMIT;
