'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { attachDiagnostic } = require('./diagnostics.cjs');

const anchors = {
  auth: ['20210710035447', '20210722035447', '20211202183645'],
  storage: ['storage-schema', 'add-public-to-buckets', 'add-bucket-custom-limits', 'buckets-objects-grants-postgres'],
};
function history(kind, rows, expectedVersions) {
  assert.ok(anchors[kind]);
  assert.ok(Array.isArray(expectedVersions) && expectedVersions.length >= anchors[kind].length);
  assert.equal(new Set(expectedVersions).size, expectedVersions.length);
  for (const anchor of anchors[kind]) assert.ok(expectedVersions.includes(anchor), 'Reviewed service anchor missing');
  assert.deepEqual(rows, expectedVersions, 'Official migration history differs from reviewed profile');
}

const beltRelationNames = (() => {
  const { loadInputs } = require('./bindings.cjs');
  const names = new Set(['public.members', 'public.movement_needs']);
  for (const migration of loadInputs().migrations) {
    const sql = migration.bytes.toString('utf8');
    for (const match of sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:public|private)\.[a-z_][a-z0-9_]*)/gi))
      names.add(match[1].toLowerCase());
  }
  return [...names].sort();
})();
const beltRelationsAbsent = beltRelationNames.map(name => {
  assert.match(name, /^(?:public|private)\.[a-z_][a-z0-9_]*$/);
  return "to_regclass('" + name + "') IS NOT NULL";
}).join(' OR ') || 'false';

const platformFields = [
  ['authOwner', "(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='auth.users'::regclass)"],
  ['storageOwners', "(SELECT json_agg(pg_get_userbyid(relowner) ORDER BY relname) FROM pg_class WHERE oid IN ('storage.buckets'::regclass,'storage.objects'::regclass))"],
  ['storageRls', "(SELECT count(*) FROM pg_class WHERE relrowsecurity AND oid IN ('storage.buckets'::regclass,'storage.objects'::regclass))"],
  ['authUid', "to_regprocedure('auth.uid()') IS NOT NULL"],
  ['emailConfirmed', "(SELECT count(*) FROM pg_attribute WHERE attrelid='auth.users'::regclass AND attname='email_confirmed_at' AND NOT attisdropped)"],
  ['authGrants', "has_table_privilege('postgres','auth.users','REFERENCES') AND has_table_privilege('postgres','auth.users','TRIGGER') AND has_table_privilege('postgres','auth.users','INSERT')"],
  ['storageGrants', "has_table_privilege('postgres','storage.buckets','SELECT') AND has_table_privilege('postgres','storage.buckets','INSERT') AND has_table_privilege('postgres','storage.buckets','UPDATE')"],
  ['extension', "EXISTS(SELECT FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pgcrypto' AND n.nspname='extensions') AND has_function_privilege('postgres','extensions.gen_random_bytes(integer)','EXECUTE')"],
  ['roles', "(SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') AND NOT rolcanlogin AND NOT rolsuper AND rolbypassrls=(rolname='service_role'))"],
  ['ledgerPresence', "json_build_object('schemaExists',to_regnamespace('supabase_migrations') IS NOT NULL,'tableExists',to_regclass('supabase_migrations.schema_migrations') IS NOT NULL)"],
  ['retiredServicePasswords', "(SELECT count(*) FROM pg_authid WHERE rolname IN ('supabase_auth_admin','supabase_storage_admin') AND rolpassword IS NULL)"],
  ['beltRelations', beltRelationsAbsent],
  ['beltTriggers', "EXISTS(SELECT FROM pg_trigger WHERE tgrelid='auth.users'::regclass AND tgname='on_auth_user_created')"],
  ['beltPolicies', "EXISTS(SELECT FROM pg_policy WHERE polname LIKE 'verified_profile_photos_no_direct_client_%' OR polname LIKE 'profile_photo_submissions_no_direct_client_%')"],
  ['records', 'EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM storage.buckets) OR EXISTS(SELECT FROM storage.objects)'],
];
const platformObservationSql = Object.fromEntries(platformFields.map(([field, expression]) =>
  [field, "SELECT json_build_object('" + field + "'," + expression + ')']));
const platformSql = 'SELECT json_build_object(' + platformFields.map(([field, expression]) =>
  "'" + field + "'," + expression).join(',') + ')';
function platformGate(value) {
  const expected = {
    authOwner: 'supabase_auth_admin', storageOwners: ['supabase_storage_admin','supabase_storage_admin'],
    storageRls: 2, authUid: true, emailConfirmed: 1, authGrants: true, storageGrants: true, extension: true,
    roles: 3, ledgerPresence: { schemaExists: false, tableExists: false }, retiredServicePasswords: 2, beltRelations: false, beltTriggers: false, beltPolicies: false, records: false,
  };
  try { assert.deepEqual(value, expected); }
  catch (error) {
    attachDiagnostic(error, { operation: 'platform_gate', category: 'assertion' });
    throw error;
  }
}

const helpers = [
  ['0109', 'private.calculate_belt_pricing_v04_seat_price(numeric,jsonb)'],
  ['0110', 'private.calculate_belt_pricing_v04_seat_price_for_evidence(uuid,integer)'],
];
const trusted = [
  'assert_pricing_geography_evidence', 'record_offering_route_evidence_for_server',
  'record_trusted_route_match_evidence_for_server', 'record_pricing_geography_evidence_for_server',
  'issue_development_financial_commitment_for_server',
];
const trustedProfiles = [
  ['assert_pricing_geography_evidence', 'private.assert_pricing_geography_evidence(uuid)', 'postgres', false, false],
  ['record_offering_route_evidence_for_server', 'public.record_offering_route_evidence_for_server(uuid,text,text,text,text,jsonb,bigint,bigint,timestamp with time zone,timestamp with time zone)', 'postgres', false, true],
  ['record_trusted_route_match_evidence_for_server', 'public.record_trusted_route_match_evidence_for_server(uuid,uuid,uuid,integer,bigint,bigint,bigint,bigint,bigint,numeric,numeric,numeric,numeric,timestamp with time zone,timestamp with time zone)', 'postgres', false, true],
  ['record_pricing_geography_evidence_for_server', 'public.record_pricing_geography_evidence_for_server(uuid,integer,uuid,integer,bigint,jsonb,text,text,text)', 'postgres', false, true],
  ['issue_development_financial_commitment_for_server', 'public.issue_development_financial_commitment_for_server(uuid,uuid,uuid,uuid,uuid,uuid,uuid,integer,text,numeric)', 'postgres', true, true],
];
function sourceProfile(migrations, signature) {
  const open = signature.indexOf('(');
  const qualifiedName = signature.slice(0, open);
  const expectedArgs = signature.slice(open + 1, -1).split(',').map(value => value.trim().toLowerCase());
  let profile;
  for (const migration of migrations) {
    const sql = migration.bytes.toString('utf8');
    const escaped = qualifiedName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&');
    const match = new RegExp('CREATE(?: OR REPLACE)? FUNCTION\\s+' + escaped
      + '\\s*\\(([^)]*)\\)([\\s\\S]*?)\\bAS\\s+(\\$[a-zA-Z0-9_]*\\$)', 'i').exec(sql);
    if (!match) continue;
    const found = match[1].split(',').map(value => value.trim()
      .replace(/\s+DEFAULT\s+[\s\S]*$/i, '').replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s+/, '')
      .trim().replace(/\s+/g, ' ').toLowerCase());
    if (found.length !== expectedArgs.length || found.some((value, index) => value !== expectedArgs[index])) continue;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = sql.indexOf(match[3], bodyStart);
    if (bodyEnd < 0) continue;
    const configuration = parseDeclaredConfiguration(match[2]);
    profile = { body: createHash('sha256').update(sql.slice(bodyStart, bodyEnd).replace(/\r\n/g, '\n')).digest('hex'),
      invoker: !/SECURITY\s+DEFINER/i.test(match[2]), searchPath: configuration.length ? configuration : null };
  }
  if (profile) return profile;
  throw new Error('Pinned trusted function definition missing: ' + signature);
}

// Reuse the independently verified V14 I/J/K source profiler. Parse every
// source-declared SET GUC, not just search_path, and fail closed on syntax the
// qualification contract cannot compare exactly.
function parseDeclaredConfiguration(header) {
  assert.equal(typeof header, 'string');
  assert.doesNotMatch(header, /\bRESET\b|\bFROM\s+CURRENT\b/i,
    'Unsupported function configuration syntax; fail closed');
  const config = [];
  const expression = /\bSET\s+([a-z_][a-z0-9_.]*)\s*(?:=|\bTO\b)\s*('(?:''|[^'])*'|"(?:""|[^"])*"|[^\s,;]+)/gi;
  for (const match of header.matchAll(expression)) {
    const name = match[1].toLowerCase();
    let value = match[2];
    if (value.startsWith("'")) value = value.slice(1, -1).replaceAll("''", "'");
    else if (value.startsWith('"')) value = value.slice(1, -1).replaceAll('""', '"');
    const encoded = value === '' ? '""' : /^[A-Za-z0-9_.:+/-]+$/.test(value)
      ? value : '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
    config.push(name + '=' + encoded);
  }
  const declaredSetCount = [...header.matchAll(/\bSET\b/gi)].length;
  assert.equal(config.length, declaredSetCount, 'Unparsed function configuration directive');
  assert.equal(new Set(config.map(item => item.slice(0, item.indexOf('=')))).size, config.length,
    'Duplicate function configuration setting');
  return config.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

function expectedBodies(migrations) {
  return helpers.map(([version, signature]) => {
    const sql = migrations.find(file => file.version === version).bytes.toString('utf8');
    const body = /\bAS \$pricing\$([\s\S]*?)\$pricing\$/i.exec(sql)?.[1];
    assert.ok(body, 'Pinned pricing function body missing');
    return [signature, createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex')];
  });
}

const financialRelations = [
  'private.financial_agreements', 'private.financial_components', 'private.financial_proposals',
  'private.financial_proposal_travellers', 'private.pricing_quotes', 'private.pricing_geography_evidence',
];
const tablePrivilegeNames = ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
const tablePrivilegeValues = '(VALUES ' + tablePrivilegeNames
  .map((name, index) => "('" + name + "'," + (index + 1) + ')').join(',') + ')';
function observedRolePrivileges(role) {
  return 'ARRAY(SELECT v.privilege FROM ' + tablePrivilegeValues + ' v(privilege,ordinal) '
    + "WHERE has_table_privilege('" + role + "',c.oid,v.privilege) ORDER BY v.ordinal)";
}
function observedPublicPrivileges() {
  return 'ARRAY(SELECT v.privilege FROM ' + tablePrivilegeValues + ' v(privilege,ordinal) '
    + "WHERE EXISTS(SELECT FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a "
    + 'WHERE a.grantee=0 AND a.privilege_type=v.privilege) ORDER BY v.ordinal)';
}
const executeProjection = ", 'publicExecute',EXISTS(SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a "
  + "WHERE a.grantee=0 AND a.privilege_type='EXECUTE'),"
  + "'anonExecute',has_function_privilege('anon',p.oid,'EXECUTE'),"
  + "'authenticatedExecute',has_function_privilege('authenticated',p.oid,'EXECUTE'),"
  + "'serviceRoleExecute',has_function_privilege('service_role',p.oid,'EXECUTE')";
const observedFinancialTables = "'financialTables',(SELECT coalesce(json_agg(json_build_object("
  + "'relation',r.relation,'rls',c.relrowsecurity,'forced',c.relforcerowsecurity,"
  + "'public'," + observedPublicPrivileges() + ",'anon'," + observedRolePrivileges('anon')
  + ",'authenticated'," + observedRolePrivileges('authenticated') + ",'service_role',"
  + observedRolePrivileges('service_role') + ",'policies',(SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid)"
  + ") ORDER BY r.relation),'[]'::json) FROM (VALUES "
  + financialRelations.map(relation => "('" + relation + "')").join(',')
  + ") AS r(relation) LEFT JOIN pg_class c ON c.oid=to_regclass(r.relation))";
const postSql = "SELECT json_build_object("
  + "'helpers',(SELECT json_object_agg(signature,json_build_object('body',"
  + "encode(sha256(convert_to(replace(p.prosrc,E'\\r\\n',E'\\n'),'UTF8')),'hex'),"
  + "'owner',pg_get_userbyid(p.proowner),'invoker',NOT p.prosecdef,'searchPath',p.proconfig"
  + executeProjection + ")) FROM (VALUES "
  + helpers.map(([,signature]) => "('" + signature + "')").join(',') + ') AS h(signature)'
  + " JOIN pg_proc p ON p.oid=to_regprocedure(h.signature)),"
  + "'trusted',(SELECT coalesce(json_agg(json_build_object('signature',h.signature,'body',"
  + "encode(sha256(convert_to(replace(p.prosrc,E'\\r\\n',E'\\n'),'UTF8')),'hex'),"
  + "'owner',pg_get_userbyid(p.proowner),'invoker',NOT p.prosecdef,'searchPath',p.proconfig"
  + executeProjection + ") ORDER BY h.signature),'[]'::json) FROM (VALUES "
  + trustedProfiles.map(([,signature]) => "('" + signature + "')").join(',')
  + ") AS h(signature) JOIN pg_proc p ON p.oid=to_regprocedure(h.signature)),"
  + observedFinancialTables + ','
  + "'unsupportedLayout',EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid"
  + " LEFT JOIN pg_inherits i ON i.inhrelid=c.oid OR i.inhparent=c.oid"
  + " WHERE n.nspname IN ('public','private','auth','storage','supabase_migrations')"
  + " AND c.relkind IN ('r','p','f') AND (c.relkind<>'r' OR i.inhrelid IS NOT NULL)))";

function financialProfiles(migrations) {
  const allRoles = ['PUBLIC','anon','authenticated','service_role'];
  const profiles = new Map(financialRelations.map(relation => [relation, {
    relation, rls: false, forced: false, policies: 0,
    privileges: Object.fromEntries(allRoles.map(role => [role, new Set()])),
  }]));
  const isRelation = (text, relation) => text.toLowerCase().split(',').map(value => value.trim().replaceAll('"',''))
    .includes(relation.toLowerCase());
  for (const migration of migrations) {
    const sql = migration.bytes.toString('utf8');
    for (const match of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?([^;]+?)\s+(ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\s*;/gi)) {
      for (const relation of financialRelations) if (isRelation(match[1], relation)) {
        const profile = profiles.get(relation);
        profile.rls = /^ENABLE$/i.test(match[2]) ? true : /^DISABLE$/i.test(match[2]) ? false : profile.rls;
        profile.forced = /^FORCE$/i.test(match[2]) ? true : /^NO\\s+FORCE$/i.test(match[2]) ? false : profile.forced;
      }
    }
    for (const match of sql.matchAll(/CREATE\s+POLICY\s+[a-z_][a-z0-9_]*\s+ON\s+([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)/gi)) {
      const profile = profiles.get(match[1].toLowerCase());
      if (profile) profile.policies++;
    }
    for (const match of sql.matchAll(/\b(GRANT|REVOKE)\s+([^;]+?)\s+ON\s+(?:TABLE\s+)?([^;]+?)\s+(TO|FROM)\s+([^;]+);/gi)) {
      const action = match[1].toUpperCase();
      const privilegeTokens = match[2].trim().toUpperCase().split(/\s*,\s*/);
      const relations = match[3].split(',').map(value => value.trim().replaceAll('"','').toLowerCase());
      const roles = match[5].split(',').map(value => value.trim().toLowerCase() === 'public' ? 'PUBLIC' : value.trim().toLowerCase());
      const privileges = privilegeTokens.includes('ALL') ? tablePrivilegeNames : privilegeTokens;
      for (const relation of financialRelations) {
        if (!relations.includes(relation.toLowerCase())) continue;
        for (const role of roles) {
          const set = profiles.get(relation).privileges[role];
          if (!set) continue;
          if (action === 'REVOKE' && privilegeTokens.includes('ALL')) set.clear();
          else for (const privilege of privileges) {
            if (action === 'GRANT') set.add(privilege);
            else set.delete(privilege);
          }
        }
      }
    }
  }
  return [...profiles.values()].map(profile => {
    assert.equal(profile.rls, true, 'Approved composition must enable RLS on ' + profile.relation);
    const result = { relation: profile.relation, rls: profile.rls, forced: profile.forced,
      public: [...profile.privileges.PUBLIC].sort(), anon: [...profile.privileges.anon].sort(),
      authenticated: [...profile.privileges.authenticated].sort(),
      service_role: [...profile.privileges.service_role].sort(), policies: profile.policies };
    assert.deepEqual(result.public, []);
    assert.deepEqual(result.anon, []);
    assert.deepEqual(result.authenticated, []);
    assert.deepEqual(result.service_role, ['SELECT']);
    assert.equal(result.policies, 0);
    return result;
  });
}

function postGate(value, migrations) {
  function assertCatalog(actual, expected, operator = 'deepStrictEqual', message) {
    try { assert[operator](actual, expected, message); }
    catch (error) {
      attachDiagnostic(error, { operation: 'post_replay_gate', category: 'assertion' });
      throw error;
    }
  }
  assertCatalog(value.unsupportedLayout, false, 'equal', 'Protected-state layout outside matrix scope');
  const ordinal = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const orderBy = (rows, key) => [...rows].sort((left, right) => ordinal(left[key], right[key]));
  const normalizeConfiguration = row => ({ ...row,
    searchPath: Array.isArray(row.searchPath) ? [...row.searchPath].sort(ordinal) : row.searchPath });
  const expectedTrusted = trustedProfiles.map(([, signature, owner, invoker, serviceRoleExecute]) => {
    const source = sourceProfile(migrations, signature);
    return { signature, body: source.body, owner, invoker, searchPath: source.searchPath,
      publicExecute: false, anonExecute: false, authenticatedExecute: false, serviceRoleExecute };
  });
  assertCatalog(orderBy(value.trusted.map(normalizeConfiguration), 'signature'),
    orderBy(expectedTrusted.map(normalizeConfiguration), 'signature'), 'deepStrictEqual',
    'Trusted function source, owner, modes, path or execute privileges differ');
  const expected = Object.fromEntries(expectedBodies(migrations).map(([signature, body]) => {
    const source = sourceProfile(migrations, signature);
    return [signature, { body, owner: 'postgres', invoker: true, searchPath: source.searchPath,
      publicExecute: false, anonExecute: false, authenticatedExecute: false, serviceRoleExecute: false }];
  }));
  assertCatalog(value.helpers, expected, 'deepStrictEqual', 'Pricing helper catalog boundary differs');
  assertCatalog(orderBy(value.financialTables, 'relation'), orderBy(financialProfiles(migrations), 'relation'),
    'deepStrictEqual', 'Financial RLS, policies or role privileges differ from the approved migration sources');
}
module.exports = { anchors, history, platformSql, platformObservationSql, platformGate, postSql, postGate, expectedBodies, parseDeclaredConfiguration,
  sourceProfile, trustedProfiles, financialProfiles, financialRelations, beltRelationNames };
