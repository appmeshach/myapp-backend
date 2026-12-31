'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { checkTarget, review } = require('./bindings.cjs');

const sourceRoot = path.join(review, 'inspection');
const inventoryHash = '96e4bab19cc2dafdfeec77bd0db7d66e9bea7eb1a79f42bec6353645ae4644b8';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function platformPlan({ includeSql = false } = {}) {
  const inspection = fs.readFileSync(path.join(__dirname, 'prior-runtime', 'BELT-CONDITIONAL-SCHEMA-20261209-072741.txt'));
  assert.equal(hash(inspection), 'c13356853053e5ecffad14fd538d991655978e01bfeba20a72887d9ad1fe52ea',
    'Conditional schema absence evidence changed');
  const bytes = fs.readFileSync(path.join(sourceRoot, 'file-inventory.jsonl'));
  assert.equal(hash(bytes), inventoryHash, 'Stopped-image inventory hash mismatch');
  const entries = bytes.toString('utf8').trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  const wrapper = entries.find(row => row.image === '/docker-entrypoint-initdb.d/migrate.sh');
  assert.ok(wrapper);
  assert.equal(hash(fs.readFileSync(path.join(sourceRoot, 'files', wrapper.stored))), wrapper.sha256);
  const sqlEntries = entries.filter(row => row.image.endsWith('.sql')
    && (row.image.startsWith('/docker-entrypoint-initdb.d/init-scripts/')
      || row.image.startsWith('/docker-entrypoint-initdb.d/migrations/')));
  sqlEntries.sort((a, b) => {
    const phase = row => row.image.includes('/init-scripts/') ? 0 : 1;
    return phase(a) - phase(b) || a.image.localeCompare(b.image, 'en');
  });
  assert.equal(sqlEntries.filter(row => row.image.startsWith('/docker-entrypoint-initdb.d/init-scripts/')).length, 5);
  assert.equal(sqlEntries.filter(row => row.image.startsWith('/docker-entrypoint-initdb.d/migrations/')).length, 54);
  assert.equal(sqlEntries.length, 59);
  return sqlEntries.map(row => {
    assert.equal(row.comparison, 'byte-identical', 'Pinned platform SQL differs from extracted image');
    const sql = fs.readFileSync(path.join(sourceRoot, 'files', row.stored));
    assert.equal(hash(sql), row.sha256);
    const initialization = row.image.includes('/init-scripts/');
    return { role: initialization ? 'postgres' : 'supabase_admin',
      database: 'postgres', executor: '/docker-entrypoint-initdb.d/migrate.sh',
      imagePath: row.image, sha256: row.sha256,
      ...(includeSql ? { sql: sql.toString('utf8') } : {}) };
  });
}
function classifyOfficialInitializer({ migrateExecutable, useDbmate, observedTools }) {
  assert.equal(typeof migrateExecutable, 'boolean', 'migrate.sh mode must be observed');
  assert.equal(typeof useDbmate, 'boolean', 'USE_DBMATE must be explicitly observed');
  assert.equal(Object.hasOwn(observedTools, 'dbmate'), true,
    'Credential-free image admission must report dbmate availability');
  assert.equal(observedTools.psql, true, 'Official migrate.sh requires the pinned psql client');
  assert.equal(observedTools.migrateSha256, 'eb6a57848a73dfbc3b8e40edbadcc7a933f1099ac62cef8c138a18115655b745',
    'Official migrate.sh differs from the reviewed source pin');
  assert.match(observedTools.execPath, /^[A-Za-z0-9_/:.-]+$/, 'Unreviewable official initializer PATH');
  if (useDbmate) {
    assert.equal(observedTools.dbmate, true, 'USE_DBMATE requires the official dbmate executable');
    return 'dbmate';
  }
  return 'psql-files';
}
function physicalReceipt(receipt) {
  const { systemIdentifier, databaseOid, databaseName, owner, ...physical } = receipt;
  return physical;
}
// Bind Path B identity without Path A archive/restore fields. An optional
// caller-supplied inspector lets persistent storage retain its real mount contract.
function ownedPathBApi(api, verifyOwnedContainer, inspectOwnedTarget) {
  async function physical(receipt, signal) {
    checkTarget(receipt);
    const container = physicalReceipt(receipt);
    const shape = inspectOwnedTarget
      ? await inspectOwnedTarget(container, signal)
      : await api.inspect(receipt.containerId, signal, container);
    verifyOwnedContainer(container, shape);
    assert.equal(shape.running, true);
    return shape;
  }

  async function json(receipt, sql, signal) {
    const stdout = await api.psql(receipt.containerId, receipt.databaseName,
      'supabase_admin', 'belt-path-b-control', sql, signal);
    assert.ok(Buffer.isBuffer(stdout), 'Permanent psql transport must return a Buffer');
    return JSON.parse(stdout.toString('utf8').trim());
  }

  async function ownedTarget(receipt, signal) {
    const shape = await physical(receipt, signal);
    const identity = await json(receipt, "SELECT json_build_object("
      + "'systemIdentifier',(SELECT system_identifier::text FROM pg_catalog.pg_control_system()),"
      + "'databaseName',d.datname,'databaseOid',d.oid::bigint,'owner',pg_catalog.pg_get_userbyid(d.datdba))"
      + " FROM pg_catalog.pg_database d WHERE d.datname=pg_catalog.current_database()", signal);
    verifyOwnedContainer(receipt, { ...shape, ...identity });
    return { ...shape, ...identity, name: identity.databaseName, oid: identity.databaseOid };
  }

  return {
    ...api,
    ownedTarget,
    async targetQuery(receipt, sql, signal) {
      await ownedTarget(receipt, signal);
      return json(receipt, sql, signal);
    },
    async targetMutation(receipt, sql, signal, role = 'supabase_admin') {
      await ownedTarget(receipt, signal);
      const stdout = await api.psql(receipt.containerId, receipt.databaseName,
        role, 'belt-path-b-mutation', sql, signal);
      assert.ok(Buffer.isBuffer(stdout), 'Permanent psql mutation transport must return a Buffer');
      return stdout;
    },
  };
}

async function inspectOfficialInitializer({ api, receipt, verifyOwnedContainer, signal }) {
  const imageScript = '/docker-entrypoint-initdb.d/migrate.sh';
  const script = "test -f " + imageScript + " || exit 70; "
    + "if test -x " + imageScript + "; then executable=true; else executable=false; fi; "
    + "env1=$(tr '\\000' '\\n' < /proc/1/environ) || exit 71; "
    + "image_path=$(printf '%s\\n' \"$env1\" | sed -n 's/^PATH=//p') || exit 72; "
    + "[ -n \"$image_path\" ] || image_path=$PATH; "
    + "case \"$image_path\" in *[!A-Za-z0-9_/:.-]*) exit 72;; esac; PATH=$image_path; export PATH; "
    + "if command -v psql >/dev/null 2>&1; then psql=true; else psql=false; fi; "
    + "if command -v dbmate >/dev/null 2>&1; then dbmate=true; else dbmate=false; fi; "
    + "if use_dbmate_line=$(printf '%s\\n' \"$env1\" | grep '^USE_DBMATE='); then grep_status=0; else grep_status=$?; fi; "
    + "case \"$grep_status\" in 0) case \"$use_dbmate_line\" in USE_DBMATE=) use_dbmate=false;; USE_DBMATE=*) use_dbmate=true;; *) exit 73;; esac;; 1) use_dbmate=false;; *) exit 74;; esac; "
    + "migrate_record=$(sha256sum " + imageScript + ") || exit 75; "
    + "migrate_hash=${migrate_record%% *}; case \"$migrate_hash\" in *[!a-f0-9]*|'') exit 76;; esac; "
    + "[ \"${#migrate_hash}\" -eq 64 ] || exit 77; "
    + "case \"$migrate_record\" in \"$migrate_hash  " + imageScript + "\") ;; *) exit 78;; esac; "
    + "printf '%s\\n' \"$executable $use_dbmate $dbmate $psql $migrate_hash $image_path\"";
  const { containerId } = receipt;
  const physical = physicalReceipt(receipt);
  const shape = await api.inspect(containerId, signal, physical);
  verifyOwnedContainer(physical, shape);
  assert.equal(shape.running, true);
  const output = (await api.exec(containerId, ['/bin/sh', '-ec', script], signal)).toString('utf8').trim();
  const match = /^(true|false) (true|false) (true|false) (true|false) ([a-f0-9]{64}) ([A-Za-z0-9_/:.-]+)$/.exec(output);
  assert.ok(match, 'Malformed official initializer admission result');
  return { branch: classifyOfficialInitializer({ migrateExecutable: match[1] === 'true',
    useDbmate: match[2] === 'true', observedTools: { dbmate: match[3] === 'true',
      psql: match[4] === 'true', migrateSha256: match[5], execPath: match[6] } }),
    migrateExecutable: match[1] === 'true', execPath: match[6] };
}

async function initializePlatform({ api, receipt, verifyOwnedContainer, save, signal }) {
  checkTarget(receipt);
  const plan = platformPlan();
  assert.equal(plan.length, 59);
  const initializer = await inspectOfficialInitializer({ api, receipt, verifyOwnedContainer, signal });
  const { containerId } = receipt;
  const { systemIdentifier, databaseOid, databaseName, owner } = receipt;
  const physical = physicalReceipt(receipt);
  let current = { ...receipt };
  let actualDatabaseName = 'postgres';
  let actualOwner = 'supabase_admin';
  async function attest() {
    signal.throwIfAborted();
    const shape = await api.inspect(containerId, signal, physical);
    verifyOwnedContainer(physical, shape);
    assert.equal(shape.running, true);
    const output = await api.psql(containerId, actualDatabaseName,
      'supabase_admin', 'belt-platform-bootstrap', "SELECT json_build_array(current_database(),"
      + "(SELECT system_identifier::text FROM pg_catalog.pg_control_system()),"
      + "(SELECT oid::bigint FROM pg_catalog.pg_database WHERE datname=current_database()),"
      + "(SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname=current_database()))", signal);
    assert.ok(Buffer.isBuffer(output));
    assert.deepEqual(JSON.parse(output.toString('utf8').trim()),
      [actualDatabaseName, systemIdentifier, databaseOid, actualOwner]);
  }
  await attest();
  const pending = { ...receipt, bootstrapPending: 'official-migrate.sh',
    officialExecutor: '/docker-entrypoint-initdb.d/migrate.sh', officialBranch: initializer.branch,
    platformSqlCount: 59 };
  await save(pending);
  const environment = [
    'POSTGRES_DB=postgres', 'POSTGRES_HOST=127.0.0.1', 'POSTGRES_PORT=5432', 'POSTGRES_PASSWORD=',
    'PATH=' + initializer.execPath,
    ...(initializer.branch === 'dbmate' ? ['USE_DBMATE=1'] : []),
  ];
  const invoke = initializer.migrateExecutable
    ? ['/docker-entrypoint-initdb.d/migrate.sh']
    : ['/bin/sh', '/docker-entrypoint-initdb.d/migrate.sh'];
  await api.exec(containerId, ['/usr/bin/env', ...environment, ...invoke], signal,
    { milliseconds: 120000, maxBytes: 262144 });
  actualOwner = owner ?? 'postgres';
  await attest();
  const settled = { ...pending, bootstrapLastSettled: 'official-migrate.sh' };
  delete settled.bootstrapPending;
  await save(settled);
  const { ownedPathBApi } = module.exports;
  const owned = ownedPathBApi(api, verifyOwnedContainer);
  const maintenance = () => api.exec(containerId, [
    '/nix/var/nix/profiles/default/bin/psql', '-XqAtw', '--set=ON_ERROR_STOP=1',
    '--host=/belt-owned/socket', '--dbname=template1', '--username=supabase_admin',
  ], signal, { input: 'ALTER DATABASE postgres RENAME TO ' + receipt.containerName + ';\n', milliseconds: 15000 });
  current = { ...settled, bootstrapPending: 'maintenance-rename' };
  await save(current);
  await attest();
  await maintenance();
  current = { ...current, databaseName: receipt.containerName, owner: owner ?? 'postgres', bootstrapLastSettled: 'maintenance-rename' };
  actualDatabaseName = current.databaseName;
  delete current.bootstrapPending;
  await owned.ownedTarget(current, signal);
  await save(current);

  current = await removeBroadMembership({ api, receipt: current, verifyOwnedContainer, save, signal });

  current = { ...current, bootstrapPending: 'final-loopback-hba' };
  await save(current);
  const { hba } = require('./helper-plan.cjs');
  await owned.ownedTarget(current, signal);
  await api.exec(containerId, ['/bin/sh', '-ec', 'umask 077; cat > /belt-owned/data/pg_hba.conf.belt; mv '
    + '/belt-owned/data/pg_hba.conf.belt /belt-owned/data/pg_hba.conf'], signal,
  { input: hba(current.databaseName), milliseconds: 8000 });
  assert.equal(await owned.targetQuery(current, 'SELECT to_json(pg_reload_conf())', signal), true);
  const rules = await owned.targetQuery(current, "SELECT json_agg(json_build_array(type,database,user_name,address,netmask,auth_method,error) ORDER BY rule_number) FROM pg_catalog.pg_hba_file_rules", signal);
  assert.deepEqual(rules, [
    ['local', ['all'], ['all'], null, null, 'trust', null],
    ['host', [current.databaseName], ['supabase_storage_admin', 'supabase_auth_admin'], '127.0.0.1', '255.255.255.255', 'scram-sha-256', null],
    ['host', ['all'], ['all'], '0.0.0.0', '0.0.0.0', 'reject', null],
    ['host', ['all'], ['all'], '::', '::', 'reject', null],
  ]);
  delete current.bootstrapPending;
  current.bootstrapLastSettled = 'final-loopback-hba';
  current.bootstrapComplete = true;
  await save(current);
  return current;
}

async function removeBroadMembership({ api, receipt, verifyOwnedContainer, save, signal }) {
  const owned = ownedPathBApi(api, verifyOwnedContainer);
  const pending = { ...receipt, bootstrapPending: 'remove-broad-supautils-membership' };
  await save(pending);
  const output = await owned.targetMutation(pending, 'REVOKE supabase_privileged_role FROM postgres', signal);
  assert.equal(output.toString('utf8').trim(), '', 'Unexpected output from bounded REVOKE');
  const absent = await owned.targetQuery(pending,
    "SELECT to_json(NOT r.rolsuper AND NOT pg_has_role(r.oid,'supabase_privileged_role','MEMBER')) "
      + "FROM pg_roles r WHERE r.rolname='postgres'", signal);
  assert.equal(absent, true, 'Broad Supautils membership remains effective');
  const settled = { ...pending, bootstrapLastSettled: 'remove-broad-supautils-membership' };
  delete settled.bootstrapPending;
  await save(settled);
  return settled;
}

module.exports = { platformPlan, classifyOfficialInitializer, inspectOfficialInitializer, ownedPathBApi,
  initializePlatform, physicalReceipt, removeBroadMembership };
