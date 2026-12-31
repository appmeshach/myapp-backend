'use strict';
const assert=require('node:assert/strict'),{setTimeout:delay}=require('node:timers/promises');
const imageId=require('./runner-profile.json').images.database.configImageId;
const work='/belt-owned',keyWork='/belt-keyexec';
const cap={memory:'1280m',cpus:'1',pids:'64'};
const mountOptions={['/belt-owned']:'rw,nosuid,nodev,noexec,size=805306368,mode=0700,uid=100,gid=101',['/belt-keyexec']:'rw,nosuid,nodev,exec,size=1048576,mode=0700,uid=100,gid=101'};
const expectedStorageIdentity=name=>'tmpfs:'+name+':'+work+':'+keyWork;
function stateSql(target, role) {
  assert.match(target.databaseName,/^belt_b1_[0-9a-f]{24}$/);
  assert.match(target.systemIdentifier,/^[0-9]{19}$/);
  assert.ok(Number.isSafeInteger(target.databaseOid) && target.databaseOid>0);
  assert.ok(['postgres','supabase_admin'].includes(role));
  const identity = role === 'supabase_admin' ?
    `rolsuper AND (SELECT system_identifier::text FROM pg_catalog.pg_control_system())='${target.systemIdentifier}'` :
    "NOT rolsuper AND current_user=pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname=current_database()))";
  return `DO $identity$ BEGIN
    IF session_user IS DISTINCT FROM '${role}' OR current_user IS DISTINCT FROM session_user
      OR current_database() IS DISTINCT FROM '${target.databaseName}'
      OR (SELECT oid::bigint FROM pg_database WHERE datname=current_database()) IS DISTINCT FROM ${target.databaseOid}::bigint
      OR inet_client_addr() IS NOT NULL OR current_setting('listen_addresses')<>''
      OR NOT EXISTS(SELECT FROM pg_roles WHERE rolname=session_user AND rolcanlogin AND ${identity})
    THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='BELT B2 connection identity mismatch'; END IF;
  END $identity$;\n`;
}

function operations({ production, target, signal, identityCheck, producer }) {
  const api = production.api;
  const active = new Map();
  const prefix = 'b2_' + production.runId + '_';
  let seq = 0;
  const newLabel = () => prefix + (++seq);
  const send = async ({sql, role, label = newLabel(), batch = false, deadline = signal}) => {
    assert.ok(['postgres','supabase_admin',producer].includes(role));
    assert.ok(label.startsWith(prefix) && /^[a-z0-9_]+$/.test(label));
    const guard = identityCheck(target,role);
    deadline.throwIfAborted();
    if (role === producer) await production.adapter.api.ownedTarget(target,deadline);
    assert.ok(!active.has(label),'Application label reuse');
    active.set(label,role);
    return api.exec(target.containerId,[
      '/usr/bin/env','PGAPPNAME='+label,'PGCONNECT_TIMEOUT=5',
      'PGOPTIONS=-c statement_timeout=15000 -c lock_timeout=10000 -c idle_in_transaction_session_timeout=18000',
      '/nix/var/nix/profiles/default/bin/psql','-XqAtw','--set=ON_ERROR_STOP=1','--set=VERBOSITY=verbose',
      '--host=/belt-owned/socket','--dbname='+target.databaseName,'--username='+role,
    ],deadline,{input:guard+sql+'\n',milliseconds:batch ? 120000 : 22000,maxBytes:32768});
  };
  const control = (sql,deadline) => send({sql,role:'supabase_admin',deadline});
  const observe = async (holder,waiter) => JSON.parse((await control(`
    SELECT jsonb_build_object('ready', EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND application_name='${holder}' AND wait_event='PgSleep'),
    'blocked',EXISTS(SELECT FROM pg_stat_activity h JOIN pg_stat_activity w
      ON h.pid=ANY(pg_blocking_pids(w.pid)) WHERE h.datname=current_database() AND w.datname=h.datname
      AND h.application_name='${holder}' AND w.application_name='${waiter}')); `)).toString('utf8'));
  async function race({holder,waiter,pause}) {
    const h = newLabel(), w = newLabel();
    const begin = 'BEGIN ISOLATION LEVEL READ COMMITTED; ';
    let failure;
    const start = fields => send(fields).catch(error => { failure ??= error; });
    async function waitFor(field) {
      const end = performance.now() + 9000;
      do {
        if (failure) throw failure;
        if ((await observe(h,w))[field]) return;
        await delay(100,undefined,{signal});
      } while (performance.now()<end);
      throw new Error('Expected PostgreSQL blocking relationship not observed');
    }
    const first = start({...holder,label:h,sql:begin+holder.sql+pause+' COMMIT;'});
    await waitFor('ready');
    const second = start({...waiter,label:w,sql:begin+waiter.sql+(waiter.rollback?' ROLLBACK;':' COMMIT;')});
    await waitFor('blocked');
    await Promise.all([first,second]);
    if (failure) throw failure;
  }
  async function settle(deadline) {
    const list = `FROM pg_stat_activity WHERE datname=current_database()
      AND backend_type='client backend' AND pid<>pg_backend_pid()`;
    // Each exact session is selected once, with PID, session login, app label,
    // database OID and backend start pinned again in the termination statement.
    const get = async () => JSON.parse((await control(`SELECT coalesce(jsonb_agg(jsonb_build_object('pid',pid,
      'start',backend_start::text,'app',application_name,'role',usename,'local',client_addr IS NULL,'oid',datid::bigint)), '[]') ${list};`,deadline)).toString());
    const clients = await get();
    for (const item of clients) {
      const {pid,start,app,role,local,oid} = item;
      assert.ok(active.has(app) && active.get(app)===role && local===true && oid===target.databaseOid);
      assert.ok(Number.isSafeInteger(pid) && pid>0);
      assert.match(start,/^[0-9 .:+-]+$/);
    }
    for (const {pid,start,app,role} of clients) {
      const result = (await control(`SELECT pg_terminate_backend(pid,1500) ${list}
        AND pid=${pid} AND backend_start='${start}'::timestamptz AND usename='${role}'
        AND application_name='${app}' AND client_addr IS NULL AND datid=${target.databaseOid};`,deadline)).toString().trim();
      assert.equal(result,'t','Exact backend termination acknowledgement unavailable');
    }
    assert.deepEqual(await get(),[]);
    assert.equal(production.processes.settled(),true);
    const row = await api.rawInspect(target.containerId,deadline);
    assert.equal(row.Id,target.containerId);
    assert.deepEqual(row.ExecIDs ?? [],[]);
  }
  return { send, race, settle };
}

function createArguments(receipt, platform) {
  assert.equal(platform.dockerEndpoint, 'unix:///var/run/docker.sock');
  assert.equal(platform.uid, 100);
  assert.equal(platform.gid, 101);
  assert.equal(platform.shell, '/bin/sh');
  assert.match(receipt.containerName, /^belt_b1_[a-f0-9]{24}$/);
  assert.match(receipt.token, /^[a-f0-9]{48}$/);
  assert.equal(receipt.imageId, imageId);
  assert.equal(receipt.storageIdentity, expectedStorageIdentity(receipt.containerName));
  // The socket and data directory live under the same private, bounded mount.
  // initdb creates a separate system identifier and role catalog.
  const bootstrap = [
    'umask 077',
    `/bin/mkdir ${work}/socket`,
    `${bin}/initdb --pgdata=${work}/data --username=supabase_admin --auth-local=trust --auth-host=reject --encoding=UTF8`,
    'test -x /usr/bin/xxd && test -x /bin/cat && test -x /usr/bin/wc && test -x /bin/chmod',
    '/usr/bin/xxd -p -l 32 -c 32 /dev/urandom > /belt-owned/vault-root.key',
    '/bin/chmod 600 /belt-owned/vault-root.key',
    'test "$(/usr/bin/wc -c < /belt-owned/vault-root.key)" -eq 65',
    'IFS= read -r key < /belt-owned/vault-root.key',
    'case "$key" in *[!0123456789abcdef]*) exit 21 ;; esac',
    'test "${#key}" -eq 64',
    'unset key',
    "printf '%s\\n' '#!/bin/sh' 'exec /bin/cat /belt-owned/vault-root.key' > /belt-keyexec/getkey.sh",
    '/bin/chmod 500 /belt-keyexec/getkey.sh',
    'test -x /belt-keyexec/getkey.sh',
    'test "$(/belt-keyexec/getkey.sh | /usr/bin/wc -c)" -eq 65',
    'echo BELT_VAULT_KEY_READY',
    'printf "%s\\n" "vault.getkey_script = \'/belt-keyexec/getkey.sh\'" >> /belt-owned/data/postgresql.conf',
    'echo BELT_BOOTSTRAP_POSTGRES_STARTING',
    `exec ${bin}/postgres -D ${work}/data -c listen_addresses= -c unix_socket_directories=${work}/socket`
      + ' -c unix_socket_permissions=0700 -c shared_preload_libraries=pg_stat_statements,supabase_vault -c max_connections=12'
      + ' -c shared_buffers=64MB -c work_mem=4MB -c temp_file_limit=64MB -c max_wal_size=128MB',
  ].join('\n');
  return [
    '--host', platform.dockerEndpoint, 'create', '--pull=never', '--name', receipt.containerName,
    '--label', `${labelKey}=${receipt.token}`, '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', cap.memory,
    '--memory-swap', cap.memory, '--cpus', cap.cpus, '--pids-limit', cap.pids,
    '--user', `${platform.uid}:${platform.gid}`,
    ...Object.entries(mountOptions).flatMap(([target, options]) => ['--tmpfs', `${target}:${options}`]),
    '--entrypoint', '/bin/sh', imageId, '-ec', bootstrap,
  ];
}


module.exports={operations,stateSql,createArguments,expectedStorageIdentity};
