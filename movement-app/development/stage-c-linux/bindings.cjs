'use strict';
// Reused B1 catalog/replay assertions; Linux construction supplies verified source bytes.
const assert=require('node:assert/strict'),{createHash}=require('node:crypto');
const profile=require('./runner-profile.json');
const endpoint='unix:///var/run/docker.sock';
const images={database:profile.images.database.configImageId,storage:profile.images.storageInitializer.configImageId,auth:profile.images.authInitializer.configImageId};
const helperOrder=['storage','auth'];
const helper={storage:{entrypoint:'/slim-runtime/bin/prepare',argv:[],memory:'384m',role:'supabase_storage_admin'},auth:{entrypoint:'/usr/local/bin/auth',argv:['migrate'],memory:'192m',role:'supabase_auth_admin'}};
const hexId=/^[a-f0-9]{64}$/,namePattern=/^belt_b1_[a-f0-9]{24}$/;
// No prior Windows resource is admitted: the Linux adapter requires an empty fresh daemon.
const digest=b=>createHash('sha256').update(b).digest('hex');
const authorization='BELT_LINUX_SYNTHETIC_SETUP';
const compositionHash='f26fc747f3df5d0a21c568a51467a3f9080bb0f96c7100ff09250023359767d8';
let inputs;
function configureInputs(value){assert.equal(inputs,undefined);assert.equal(value.migrations.length,109);inputs=value;}
function loadInputs(){assert.ok(inputs);return inputs;}
function checkImage(kind, projection) {
  assert.ok(Object.hasOwn(images, kind));
  assert.equal(projection.Id, images[kind], 'Wrong image ID');
  assert.equal(projection.Os, 'linux');
  assert.equal(projection.Architecture, 'amd64');
  assert.deepEqual(projection.Volumes ?? {}, {}, 'Image declares volumes');
}

function checkTarget(receipt) {
  assert.match(receipt.containerId, hexId);
  assert.equal(receipt.imageId, images.database);
  assert.match(receipt.containerName, namePattern);
  assert.equal(receipt.databaseName, receipt.containerName);
  assert.match(receipt.systemIdentifier, /^[0-9]{19}$/);
  assert.ok(Number.isSafeInteger(receipt.databaseOid) && receipt.databaseOid > 0);
  assert.equal(receipt.databaseIdentityVerified, true);
  assert.equal(receipt.approvedScope, 'synthetic Path B only');
}

function checkNamespace(target, helperObservation) {
  assert.equal(target.mode, 'none');
  assert.match(target.inode, /^net:\[\d+\]$/);
  assert.deepEqual(target.interfaces, ['lo']);
  assert.deepEqual(target.nonlocalRoutes, []);
  assert.deepEqual(target.hostPorts, []);
  assert.deepEqual(target.binds, []);
  assert.equal(helperObservation.mode, 'container:' + target.containerId);
  assert.equal(helperObservation.inode, target.inode);
  assert.deepEqual(helperObservation.interfaces, ['lo']);
  assert.deepEqual(helperObservation.nonlocalRoutes, []);
  assert.deepEqual(helperObservation.hostPorts, []);
  assert.deepEqual(helperObservation.binds, []);
}

function checkHelperRemoval({ state, target, helperReceipt, observed, backendCount, localSettled }) {
  checkTarget(target);
  assert.ok(helperOrder.includes(helperReceipt.kind));
  assert.equal(helperReceipt.targetId, target.containerId);
  assert.match(helperReceipt.containerId, hexId);
  assert.notEqual(helperReceipt.containerId, target.containerId);
  assert.equal(observed.id, helperReceipt.containerId);
  assert.equal(observed.image, images[helperReceipt.kind]);
  assert.match(helperReceipt.token, /^[0-9a-f]{48}$/);
  assert.ok(observed.token === helperReceipt.token, 'Ownership token differs');
  assert.equal(state, 'exited');
  assert.equal(localSettled, true);
  assert.equal(backendCount, 0);
}

function helperOutcome({ exitCode, timedOut, historyComplete }) {
  assert.equal(timedOut, false, 'Helper exceeded its deadline');
  assert.equal(exitCode, 0, 'Official helper failed');
  assert.equal(historyComplete, true, 'Unexpected service migration history');
}

function checkHistory(observed, expected) {
  assert.deepEqual(observed, expected, 'Unexpected ordered BELT history');
}

const initializeLedgerSql = [
  'BEGIN;',
  "DO $belt$ BEGIN IF to_regnamespace('supabase_migrations') IS NOT NULL"
    + " OR to_regclass('supabase_migrations.schema_migrations') IS NOT NULL"
    + " THEN RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='unexpected migration ledger presence'; END IF; END $belt$;",
  'CREATE SCHEMA IF NOT EXISTS supabase_migrations;',
  'CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text NOT NULL PRIMARY KEY);',
  'ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS statements text[];',
  'ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS name text;',
  'REVOKE ALL ON SCHEMA supabase_migrations FROM PUBLIC;',
  'REVOKE ALL ON TABLE supabase_migrations.schema_migrations FROM PUBLIC, anon, authenticated, service_role, supabase_admin;',
  'COMMIT;',
].join('\n');

const ledgerVerificationSql = `SELECT json_build_object(
  'schemaOwner',(SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='supabase_migrations'),
  'tableOwner',(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='supabase_migrations.schema_migrations'::regclass),
  'columns',(SELECT json_agg(json_build_array(attname,format_type(atttypid,atttypmod),attnotnull,atthasdef) ORDER BY attnum)
    FROM pg_attribute WHERE attrelid='supabase_migrations.schema_migrations'::regclass AND attnum>0 AND NOT attisdropped),
  'constraints',(SELECT json_agg(json_build_array(contype,pg_get_constraintdef(oid)) ORDER BY contype,conname)
    FROM pg_constraint WHERE conrelid='supabase_migrations.schema_migrations'::regclass),
  'schemaAcl',(SELECT coalesce(json_agg(json_build_array(CASE WHEN grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END,privilege_type,is_grantable)
    ORDER BY grantee,privilege_type),'[]'::json) FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
    WHERE n.nspname='supabase_migrations' AND grantee<>nspowner),
  'tableAcl',(SELECT coalesce(json_agg(json_build_array(CASE WHEN grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END,privilege_type,is_grantable)
    ORDER BY grantee,privilege_type),'[]'::json) FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
    WHERE c.oid='supabase_migrations.schema_migrations'::regclass AND grantee<>relowner),
  'roleAttributes',json_build_object(
    'writer',(SELECT json_build_array(rolname,rolcanlogin,rolsuper) FROM pg_roles WHERE rolname='postgres'),
    'platformAdmin',(SELECT json_build_array(rolname,rolcanlogin,rolsuper) FROM pg_roles WHERE rolname='supabase_admin')),
  'effectivePrivileges',json_build_object(
    'writerSchema',(has_schema_privilege('postgres','supabase_migrations','USAGE') AND has_schema_privilege('postgres','supabase_migrations','CREATE')),
    'writerTable',(SELECT json_agg(json_build_array(privilege,has_table_privilege('postgres','supabase_migrations.schema_migrations',privilege)) ORDER BY ordinal)
      FROM (VALUES ('SELECT',1),('INSERT',2),('UPDATE',3),('DELETE',4),('TRUNCATE',5),('REFERENCES',6),('TRIGGER',7)) v(privilege,ordinal)),
    'clientSchema',(SELECT json_agg(json_build_array(role_name,has_schema_privilege(role_name,'supabase_migrations','USAGE'),has_schema_privilege(role_name,'supabase_migrations','CREATE')) ORDER BY role_name)
      FROM (VALUES ('anon'),('authenticated'),('service_role')) v(role_name)),
    'clientTable',(SELECT json_agg(json_build_array(role_name,privilege,has_table_privilege(role_name,'supabase_migrations.schema_migrations',privilege)) ORDER BY role_name,ordinal)
      FROM (VALUES ('anon'),('authenticated'),('service_role')) r(role_name)
      CROSS JOIN (VALUES ('SELECT',1),('INSERT',2),('UPDATE',3),('DELETE',4),('TRUNCATE',5),('REFERENCES',6),('TRIGGER',7)) p(privilege,ordinal)),
    'platformAdminInsert',has_table_privilege('supabase_admin','supabase_migrations.schema_migrations','INSERT')),
  'rowCount',(SELECT count(*) FROM supabase_migrations.schema_migrations))`;

function verifyInitializedLedger(observed) {
  const expected = {
    schemaOwner: 'postgres', tableOwner: 'postgres',
    columns: [['version','text',true,false],['statements','text[]',false,false],['name','text',false,false]],
    constraints: [['p','PRIMARY KEY (version)']], schemaAcl: [], tableAcl: [], rowCount: 0,
    effectivePrivileges: {
      writerSchema: true,
      writerTable: ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'].map(name => [name,true]),
      clientSchema: [['anon',false,false],['authenticated',false,false],['service_role',false,false]],
      clientTable: ['anon','authenticated','service_role'].flatMap(role =>
        ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'].map(name => [role,name,false])),
    },
  };
  assert.deepEqual(observed.roleAttributes?.writer, ['postgres',true,false],
    'Migration ledger writer must be the login-capable, non-superuser postgres owner');
  const admin = observed.roleAttributes?.platformAdmin;
  assert.ok(Array.isArray(admin) && admin.length === 3 && admin[0] === 'supabase_admin'
    && typeof admin[1] === 'boolean' && typeof admin[2] === 'boolean', 'Platform administrator role attributes were not observed');
  const { roleAttributes, effectivePrivileges, ...ledger } = observed;
  const { platformAdminInsert, ...boundedPrivileges } = effectivePrivileges ?? {};
  assert.deepEqual(ledger, { schemaOwner:expected.schemaOwner,tableOwner:expected.tableOwner,columns:expected.columns,
    constraints:expected.constraints,schemaAcl:expected.schemaAcl,tableAcl:expected.tableAcl,rowCount:expected.rowCount },
  'Initialized migration ledger structure, owner, ACL, or empty history differs');
  assert.deepEqual(roleAttributes.writer, expected.effectivePrivileges
    ? ['postgres',true,false] : [], 'Unexpected ledger writer role');
  assert.deepEqual(boundedPrivileges, expected.effectivePrivileges,
    'Effective writer ownership or client privileges differ');
  assert.equal(typeof platformAdminInsert, 'boolean', 'Platform administrator effective privilege was not observed');
  assert.equal(platformAdminInsert, admin[2],
    'Platform administrator effective access differs from its superuser attribute despite the empty ledger ACL');
}

async function replay({ authorize, api, receipt, input, save, readReceipt, signal }) {
  assert.equal(authorize, authorization);
  checkTarget(receipt);
  assert.equal(receipt.manifestHash, compositionHash);
  assert.equal(receipt.platformAdmitted, true);
  assert.equal(receipt.socketOnlyVerified, true);
  assert.deepEqual(receipt.helpersRemoved, helperOrder);
  assert.ok(!receipt.replayPending, 'Pending replay requires inspected recovery');
  assert.ok(!receipt.ledgerInitializationPending && !receipt.ledgerInitialized,
    'Pending or completed ledger initialization requires inspected settlement');
  const approved = loadInputs().migrations;
  assert.equal(input.length, approved.length);
  for (let i = 0; i < input.length; i++) {
    assert.equal(input[i].version, approved[i].version);
    assert.equal(digest(input[i].bytes), approved[i].sha256);
  }

  const command = async (sql, role = 'postgres') => {
    signal.throwIfAborted();
    await api.ownedTarget(receipt, signal);
    return api.psql(receipt.containerId, receipt.databaseName, role, 'belt-path-b-replay', sql, signal);
  };
  const json = async sql => JSON.parse((await command(sql)).toString('utf8').trim());
  const versions = () => json("SELECT coalesce(json_agg(version ORDER BY version),'[]'::json)"
    + ' FROM supabase_migrations.schema_migrations');
  const role = await json("SELECT to_json(current_user='postgres' AND session_user='postgres'"
    + " AND current_database()='" + receipt.databaseName + "'"
    + " AND current_setting('listen_addresses')='' AND inet_client_addr() IS NULL"
    + ' AND EXISTS (SELECT FROM pg_roles WHERE rolname=current_user AND NOT rolsuper))');
  assert.equal(role, true);
  const beforeLedger = await json("SELECT json_build_object('schemaExists',to_regnamespace('supabase_migrations') IS NOT NULL,'tableExists',to_regclass('supabase_migrations.schema_migrations') IS NOT NULL)");
  assert.deepEqual(beforeLedger, { schemaExists: false, tableExists: false }, 'Unexpected pre-replay migration ledger state');
  let state = { ...receipt, replayComplete: [], ledgerInitializationPending: true };
  async function checkpoint(next) {
    await save(next);
    const durable = await readReceipt();
    assert.equal(durable.containerId, next.containerId, 'Receipt identity changed');
    assert.equal(durable.systemIdentifier, next.systemIdentifier, 'Receipt cluster changed');
    assert.equal(durable.databaseOid, next.databaseOid, 'Receipt database changed');
    assert.equal(durable.replayPending, next.replayPending, 'Pending receipt differs');
    assert.deepEqual(durable.replayComplete, next.replayComplete, 'Replay receipt differs');
    assert.equal(durable.ledgerInitializationPending, next.ledgerInitializationPending, 'Ledger initialization pending receipt differs');
    assert.equal(durable.ledgerInitialized, next.ledgerInitialized, 'Ledger initialization completion receipt differs');
    state = next;
  }
  await checkpoint(state);
  await command(initializeLedgerSql);
  const initializedLedger = await json(ledgerVerificationSql);
  verifyInitializedLedger(initializedLedger);
  checkHistory(await versions(), []);
  state = { ...state, ledgerInitialized: true };
  delete state.ledgerInitializationPending;
  await checkpoint(state);
  for (let i = 0; i < input.length; i++) {
    const { version, bytes } = input[i];
    assert.match(version, /^\d{4}$/);
    assert.equal(digest(bytes), approved[i].sha256);
    // Immutable string keeps the checked bytes bound across the following awaits.
    const sql = bytes.toString('utf8');
    await checkpoint({ ...state, replayPending: version });
    await command(sql);
    // Write history only after psql confirms the file's own COMMIT. Interruption
    // between these operations leaves a pending durable receipt, never a retry.
    const historyWrite = `DO $belt$
DECLARE is_superuser boolean; can_login boolean;
BEGIN
  IF current_user <> 'postgres' OR session_user <> 'postgres' THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='migration history writer identity mismatch';
  END IF;
  SELECT rolsuper,rolcanlogin INTO is_superuser,can_login FROM pg_roles WHERE rolname=current_user;
  IF NOT FOUND OR is_superuser IS DISTINCT FROM false OR can_login IS DISTINCT FROM true
    OR NOT has_table_privilege(current_user,'supabase_migrations.schema_migrations','INSERT') THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='migration history writer is not an effective non-superuser';
  END IF;
  INSERT INTO supabase_migrations.schema_migrations(version) VALUES ('${version}');
END $belt$;`;
    await command(historyWrite, 'postgres');
    const updated = [...state.replayComplete, version];
    checkHistory(await versions(), updated);
    const next = { ...state, replayComplete: updated };
    delete next.replayPending;
    await checkpoint(next);
  }
  assert.equal(state.replayComplete.length, 109);
  return state;
}


module.exports={endpoint,images,helperOrder,helper,checkTarget,checkImage,checkNamespace,checkHelperRemoval,helperOutcome,checkHistory,loadInputs,configureInputs,replay,initializeLedgerSql,ledgerVerificationSql,verifyInitializedLedger,authorization};
