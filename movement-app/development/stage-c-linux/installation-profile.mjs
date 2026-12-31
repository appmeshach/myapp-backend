import fs from 'node:fs';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
const installationSql=fs.readFileSync(new URL('../../supabase/release-candidates/pricing-policy-v04/stage-c-post-b2-install-continuation/stage-c-install.sql',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const names=['get_belt_b2_invitation_scope_for_server','read_belt_b2_quote_for_server'];
const expectedBodies=names.map(name=>{
 const start=installationSql.indexOf('CREATE FUNCTION public.'+name+'(');assert.ok(start>=0);
 const open=installationSql.indexOf('AS $$',start)+5,close=installationSql.indexOf('$$;',open);assert.ok(close>open);
 return createHash('md5').update(installationSql.slice(open,close)).digest('hex');
});
export const profileSql=`SELECT json_build_object(
 'readOnly',current_setting('transaction_read_only')='on',
 'postgresNonSuper',EXISTS(SELECT FROM pg_roles WHERE rolname='postgres' AND rolcanlogin AND NOT rolsuper),
 'groupValid',EXISTS(SELECT FROM pg_roles WHERE rolname='belt_b2_producer' AND NOT(rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)),
 'producerPresent',EXISTS(SELECT FROM pg_roles WHERE rolname='belt_b2_fixture_test'),
 'membershipCount',(SELECT count(*) FROM pg_auth_members WHERE roleid='belt_b2_producer'::regrole),
 'scopePresent',to_regprocedure('public.get_belt_b2_invitation_scope_for_server(uuid,uuid,uuid)') IS NOT NULL,
 'readbackPresent',to_regprocedure('public.read_belt_b2_quote_for_server(uuid,uuid,uuid)') IS NOT NULL,
 'stageCValid',(SELECT count(*)=2 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
   AND p.proname IN ('${names.join("','")}') AND pg_get_userbyid(p.proowner)='postgres' AND p.prosecdef
   AND p.proconfig=ARRAY['search_path=""'] AND md5(p.prosrc)=CASE p.proname WHEN '${names[0]}' THEN '${expectedBodies[0]}' ELSE '${expectedBodies[1]}' END
   AND has_function_privilege('belt_b2_producer',p.oid,'EXECUTE') AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
   AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE') AND NOT has_function_privilege('service_role',p.oid,'EXECUTE')),
 'b2Functions',(SELECT md5(coalesce(string_agg(n.nspname||'.'||p.proname||'|'||p.oid::text||'|'||pg_get_functiondef(p.oid)||'|'||pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''),E'\\n' ORDER BY n.nspname,p.proname,p.oid),''))
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('private','public')
   AND (p.proname LIKE '%belt_b2%' OR p.proname IN ('record_pricing_quote_for_server','assert_pricing_quote_context')) AND p.proname NOT IN ('${names.join("','")}')),
 'b2Tables',(SELECT md5(coalesce(string_agg(c.relname||'|'||pg_get_userbyid(c.relowner)||'|'||c.relrowsecurity::text||'|'||coalesce(c.relacl::text,''),E'\\n' ORDER BY c.relname),''))
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='private' AND (c.relname LIKE 'belt_b2_%' OR c.relname IN ('pricing_quotes','financial_proposals'))),
 'approvals',(SELECT count(*) FROM private.belt_b2_classifier_approvals),
 'syntheticDatasets',(SELECT count(*) FROM private.transport_geography_datasets WHERE transport_geography_version='belt-b2-isolated-corridor-v1'),
 'quotes',(SELECT count(*) FROM private.pricing_quotes),'proposals',(SELECT count(*) FROM private.financial_proposals))`;
export function assertInstallationProfile(actual,before,{producer=false,installed=false}={}){
 assert.deepEqual(actual,{...before,producerPresent:producer,membershipCount:producer?1:0,
  scopePresent:installed,readbackPresent:installed,stageCValid:installed});
}
