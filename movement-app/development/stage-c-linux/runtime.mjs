import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { randomBytes, createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import { runNative, assertNativeSuccess } from '../../supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/native-command.mjs';
const require = createRequire(import.meta.url);
const { constructModules, suite, fresh, release, sourceAccess } = require('./construction.cjs');
const { admission, sha } = require('./profile.cjs');
const { hasPendingQualificationOperation } = require('./pending-guard.cjs');
const {assertCleanupEvidence}=require('./private-evidence.cjs');
const token = () => randomBytes(32).toString('hex');
const lines = bytes => bytes.toString().trim().split(/\r?\n/).filter(Boolean).sort();
const idPattern = /^[a-f0-9]{64}$/;
export async function probeHostPorts(ports,signal) {
  for(const port of ports){assert.ok(Number.isSafeInteger(port)&&port>1024&&port<65536);signal.throwIfAborted();
    await new Promise((resolve,reject)=>{const server=net.createServer();const cancel=()=>{server.close();reject(new Error('port_probe_cancelled'));};
      const timeout=setTimeout(cancel,2000);signal.addEventListener('abort',cancel,{once:true});
      const done=error=>{clearTimeout(timeout);signal.removeEventListener('abort',cancel);error?reject(new Error('host_port_unavailable')):resolve();};
      server.once('error',done);server.listen({host:'127.0.0.1',port,exclusive:true},()=>server.close(done));});
  }
}
function jwt(secret, role) {
  const enc = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const value = enc({ alg: 'HS256', typ: 'JWT' }) + '.' + enc({ role, iss: 'supabase', iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+10800 });
  return value + '.' + createHmac('sha256', secret).update(value).digest('base64url');
}

// Only native process outcomes may be replaced by offline tests. The runtime,
// production helper/replay/SQL modules, dispatcher and receipt interfaces are real.
export async function createLinuxRuntime({ auth, persist, root, list, staged, wholeDeadlineAt,
  native = runNative, hostPortProbe=probeHostPorts,resources = () => ({ availableMiB: Math.floor(os.freemem()/1048576) }) }) {
  const modules = constructModules(root, list), { bindings, inputs } = modules;
  const profile = JSON.parse(modules.read('development/stage-c-linux/runner-profile.json'));
  const owned = new Map(); let network = null, target, latest, latestBinding,lifecycle, services, baselineNetworks, dockerRoot;
  let active = 0,phase='construction',failureLogCreated=false,settlementDeadlineAt=null; const uncertain = [], appRoles = new Map(), activeExecs=new Map();
  const now = () => Math.ceil(wholeDeadlineAt - performance.now());
  const budget = ms => {const remaining=settlementDeadlineAt===null?now():Math.ceil(settlementDeadlineAt-performance.now());assert.ok(remaining>0,settlementDeadlineAt===null?'whole_run_deadline':'settlement_deadline');return Math.min(ms,remaining);};
  const statePath = binding => path.join(auth.evidenceRoot, 'receipts', auth.suffix, binding.filename);
  async function saveTarget(next) {
    const binding = await persist({ stage: 'linux-target', status: 'CHECKPOINT', target: next });
    assert.equal(binding.confirmed, true);
    const bytes = fs.readFileSync(statePath(binding)); assert.equal(sha(bytes), binding.sha256);
    const saved = JSON.parse(bytes); assert.deepEqual(saved.target, JSON.parse(JSON.stringify(next)));
    latestBinding=binding;latest = saved.target; target = latest; return latest;
  }
  function resourceCheck(phase) {
    assert.ok(dockerRoot, 'docker_filesystem_not_bound');
    const disk = fs.statfsSync(dockerRoot);
    const measured = { ...resources(), freeDockerMiB: Math.floor(disk.bavail * disk.bsize / 1048576) };
    admission(measured, phase); return measured;
  }
  function scope(args) {
    assert.deepEqual(args.slice(0, 2), ['--host', profile.tools.docker.endpoint]);
    const op = args[2], rest = args.slice(3);
    if(settlementDeadlineAt!==null)assert.ok(!['create','start','stop','rm'].includes(op)&&!(['volume','network'].includes(op)&&['create','rm'].includes(rest[0])),'settlement_lifecycle_forbidden');
    if (['ps', 'inspect', 'info', 'version'].includes(op)) return;
    if (op === 'image') { assert.equal(rest[0], 'inspect'); return; }
    if (op === 'exec') { assert.ok(owned.has(rest.find(x => idPattern.test(x))), 'unowned_exec'); return; }
    if (['start', 'stop', 'rm', 'wait'].includes(op)) { assert.ok(owned.has(rest.at(-1)), 'unowned_mutation'); return; }
    if (op === 'create') {
      const name = rest[rest.indexOf('--name') + 1];
      const helper = Object.values(latest?.helperReceipts ?? {}).find(row => row.name === name && row.targetId === target?.containerId);
      assert.ok(name === target?.containerName || name === target?.containerName + '_volume_init'
        || name.startsWith('belt_stage_c_' + auth.suffix + '_') || helper, 'unbound_create_name');
      assert.ok(Object.values(profile.images).some(image => rest.includes(image.configImageId)), 'unbound_create_image');
      return;
    }
    if (op === 'volume') {
      assert.ok(['ls', 'inspect', 'create', 'rm'].includes(rest[0]));
      if (rest[0] === 'create') assert.equal(rest[rest.indexOf('--name')+1], target.volumeName);
      if (rest[0] === 'rm') assert.equal(rest.at(-1), target.volumeName);
      return;
    }
    if (op === 'network') {
      assert.ok(['ls', 'inspect', 'create', 'rm'].includes(rest[0]));
      if (rest[0] === 'create') assert.equal(rest.at(-1), 'belt_stage_c_' + auth.suffix);
      if (rest[0] === 'rm') assert.equal(rest.at(-1), network);
      return;
    }
    throw new Error('native_scope_rejected');
  }
  async function run(args, options = {}) {
    scope(args); const milliseconds = budget(options.milliseconds ?? 8000);
    active++;
    let observed;
    try {
      const result = await native(auth.tools.docker.path, args, { input: options.input ?? '', signal: options.signal,
        timeoutMs: milliseconds, maxBytes: options.maxBytes ?? 65536,
        env: { PATH: '/usr/bin:/bin', HOME: auth.evidenceRoot, DOCKER_CONFIG: path.join(auth.evidenceRoot, 'docker-config') } });
      observed=result;const out = assertNativeSuccess(result, 'linux_native');
      if (args[2] === 'create') {
        const id = out.toString().trim(); assert.match(id, idPattern);
        const name = args[args.indexOf('--name')+1];
        const image = Object.values(profile.images).find(row => args.includes(row.configImageId)).configImageId;
        assert.ok(!owned.has(id)); owned.set(id, { name, image,
          volumeAttached:args.some(value=>value.includes('source='+target.volumeName+',')||value.includes('src='+target.volumeName+',')) });
      }
      if (args[2] === 'rm') owned.delete(args.at(-1));
      return out;
    } catch (error) {
      const diagnostic={phase,operation:args[2],category:'native_process',nativeExitCode:Number.isInteger(observed?.exitCode)?observed.exitCode:null,
        elapsedMs:Number.isFinite(observed?.elapsedMs)?observed.elapsedMs:null,
        sqlState:/\bERROR:\s+([0-9A-Z]{5}):/.exec(observed?.stderr?.toString()??'')?.[1]??null,
        cancellation:error.code==='ETIMEDOUT'?'deadline':error.code==='ABORT_ERR'?'cancellation':'none'};
      const log=path.join(auth.evidenceRoot,'native-diagnostics.jsonl');
      const fd=fs.openSync(log,failureLogCreated?'a':'wx',0o600);try{fs.writeSync(fd,JSON.stringify(diagnostic)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}failureLogCreated=true;
      if (error.settled === false) uncertain.push({ operation: args[2], pid: error.pid ?? null });
      // No stderr, SQL, environment, credential or response body is surfaced.
      throw Object.assign(new Error('linux_native_failure'), { exitCode: error.exitCode ?? null,
        elapsedMs: error.elapsedMs, code: error.code, requiresRecovery: uncertain.length > 0 });
    } finally { active--; }
  }
  const capture = async (args, signal, options = {}) => (await run(['--host', profile.tools.docker.endpoint, ...args], { ...options, signal })).toString();
  const rawInspect = async (id, signal) => {
    assert.match(id, idPattern);
    const ids = lines(await capture(['ps', '-aq', '--no-trunc'], signal));
    if (!ids.includes(id)) return null;
    const rows = JSON.parse(await capture(['inspect', '--type', 'container', id], signal));
    assert.equal(rows.length, 1); assert.equal(rows[0].Id, id); return rows[0];
  };
  async function inspect(id, signal, receipt) {
    assert.ok(owned.has(id), 'container_not_owned');
    const row = await rawInspect(id, signal); assert.ok(row);
    assert.equal(row.Name, '/' + owned.get(id).name); assert.equal(row.Image, owned.get(id).image);
    if (id === target?.containerId) {
      assert.equal(row.HostConfig.NetworkMode, 'none'); assert.deepEqual(row.HostConfig.PortBindings ?? {}, {});
      assert.equal(row.HostConfig.ReadonlyRootfs, true); assert.equal(row.HostConfig.Privileged, false);
      assert.equal(row.Config.User, '100:101'); assert.deepEqual(row.HostConfig.CapDrop, ['ALL']);
      assert.deepEqual(row.HostConfig.CapAdd ?? [], []);
      assert.equal(row.HostConfig.Memory, 1280 * 1048576); assert.equal(row.HostConfig.MemorySwap, row.HostConfig.Memory);
      assert.equal(row.HostConfig.PidsLimit, 64); assert.equal(row.HostConfig.NanoCpus, 1000000000);
      assert.equal(row.Config.Labels['org.belt.b1.token'], target.token);
      assert.equal(row.Mounts.length, 1); assert.equal(row.Mounts[0].Type, 'volume');
      assert.equal(row.Mounts[0].Name, target.volumeName); assert.equal(row.Mounts[0].Destination, '/belt-owned');
      assert.equal(row.Mounts[0].RW, true);
      assert.ok(row.HostConfig.SecurityOpt.includes('no-new-privileges'));
      const consumers=lines(await capture(['ps','-aq','--no-trunc','--filter','volume='+target.volumeName],signal));
      assert.deepEqual(consumers,[...owned.keys()].filter(key=>owned.get(key).volumeAttached).sort());
      for(const execId of row.ExecIDs??[]) {
        const detail=JSON.parse(await capture(['inspect','--type','exec',execId],signal));assert.equal(detail.length,1);
        const x=detail[0];assert.equal(x.ID,execId);assert.equal(x.ContainerID,id);
        const config=x.ProcessConfig;assert.ok([...activeExecs.values()].some(item=>item.id===id&&config.entrypoint===item.args[0]
          &&JSON.stringify(config.arguments)===JSON.stringify(item.args.slice(1))),'unexpected_target_exec');
      }
    }
    const shape = { containerId: row.Id, containerName: row.Name.slice(1), imageId: row.Image, running: row.State.Running,
      status: row.State.Status, token: target?.token, storageIdentity: target?.storageIdentity,
      networkMode: row.HostConfig.NetworkMode, mountOptions: {}, sharedMounts: [], publishedPorts: [], readOnlyRoot: row.HostConfig.ReadonlyRootfs,
      privileged: row.HostConfig.Privileged, execIds: row.ExecIDs ?? [] };
    return shape;
  }
  const verifyShape = (receipt, shape) => {
    for (const key of ['containerId', 'containerName', 'imageId', 'token', 'storageIdentity']) assert.equal(shape[key], receipt[key]);
    if (Object.hasOwn(shape, 'systemIdentifier')) for (const key of ['systemIdentifier','databaseOid','databaseName','owner'])
      if (receipt[key] !== undefined) assert.equal(shape[key], receipt[key]);
  };
  async function exec(id, args, signal, options = {}) {
    assert.ok(owned.has(id));
    const app = args.find(x => x.startsWith('PGAPPNAME='))?.slice(10);
    const role = args.find(x => x.startsWith('--username='))?.slice(11);
    if (app && role) appRoles.set(app, role);
    const key=Symbol();activeExecs.set(key,{id,args});
    try{return await run(['--host', profile.tools.docker.endpoint, 'exec', ...(options.input !== undefined ? ['-i'] : []), id, ...args], { ...options, signal });}
    finally{if(!uncertain.length)activeExecs.delete(key);}
  }
  const psql = (id, database, role, app, sql, signal) => {
    assert.match(database, /^(?:postgres|template1|belt_b1_[a-f0-9]{24})$/);
    assert.match(app, /^[a-zA-Z0-9_-]{1,63}$/); assert.match(role, /^[a-z_]{1,50}$/);
    return exec(id, ['/usr/bin/env', 'PGAPPNAME=' + app, 'PGCONNECT_TIMEOUT=5',
      'PGOPTIONS=-c statement_timeout=15000 -c lock_timeout=10000 -c idle_in_transaction_session_timeout=18000',
      '/nix/var/nix/profiles/default/bin/psql', '-XqAtw', '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=verbose',
      '--host=/belt-owned/socket', '--dbname=' + database, '--username=' + role], signal, { input: sql + '\n', milliseconds: 120000, maxBytes: 1048576 });
  };
  const api = { capture, rawInspect, inspect, exec, psql };
  const processes = { endpoint: profile.tools.docker.endpoint, run, settled: () => active === 0, uncertain: () => structuredClone(uncertain) };
  let scoped;
  const production = { runId: auth.suffix, api, processes, adapter: { api }, readReceipt: async () => {
    assert.ok(latestBinding);const bytes=fs.readFileSync(statePath(latestBinding));assert.equal(sha(bytes),latestBinding.sha256);return JSON.parse(bytes).target;
  },assertAuthenticatedHost:signal=>authenticatedHost(signal) };
  function makeScoped() { scoped = modules.initializer.ownedPathBApi(api, verifyShape); production.adapter.api = scoped; }
  async function inventory(bound = target, serviceOwned = services?.owned, signal) {
    assert.deepEqual(lines(await capture(['ps', '-aq', '--no-trunc'], signal)), [...owned.keys()].sort());
    assert.deepEqual(lines(await capture(['volume', 'ls', '--format', '{{.Name}}'], signal)), bound?.volumeName ? [bound.volumeName] : []);
    if (bound?.volumeName) {
      const rows = JSON.parse(await capture(['volume', 'inspect', bound.volumeName], signal)); assert.equal(rows.length, 1);
      assert.equal(rows[0].Name, bound.volumeName); assert.equal(rows[0].Driver, 'local');
      assert.equal(rows[0].Labels['org.belt.b1.volume-token'], bound.volumeToken);
      assert.equal(rows[0].Labels['org.belt.b1.run'], auth.suffix);
      assert.deepEqual(rows[0].Options ?? {}, {});
      assert.deepEqual(lines(await capture(['ps', '-aq', '--no-trunc', '--filter', 'volume=' + bound.volumeName], signal)),
        [...owned.keys()].filter(id => owned.get(id).volumeAttached).sort());
    }
    assert.deepEqual(lines(await capture(['network', 'ls', '-q', '--no-trunc'], signal)), [...baselineNetworks, ...(network ? [network] : [])].sort());
    if (bound?.containerId && owned.has(bound.containerId)) await inspect(bound.containerId, signal, bound);
  }
  async function baseline(signal) {
    phase='baseline';
    const info = JSON.parse(await capture(['info', '--format', '{{json .}}'], signal));
    assert.equal(info.OSType, 'linux'); assert.equal(info.ServerVersion, auth.tools.docker.serverVersion);
    dockerRoot = info.DockerRootDir; assert.ok(path.posix.isAbsolute(dockerRoot)); resourceCheck('staging');
    assert.deepEqual(lines(await capture(['ps', '-aq', '--no-trunc'], signal)), [], 'fresh_daemon_required');
    assert.deepEqual(lines(await capture(['volume', 'ls', '--format', '{{.Name}}'], signal)), [], 'fresh_volumes_required');
    baselineNetworks = lines(await capture(['network', 'ls', '-q', '--no-trunc'], signal));
    await hostPortProbe(Object.values(profile.serviceGraph.loopbackPorts),signal);
    for (const image of Object.values(profile.images)) {
      const rows = JSON.parse(await capture(['image', 'inspect', image.registryManifest], signal)); assert.equal(rows.length, 1);
      assert.equal(rows[0].Id, image.configImageId); assert.equal(rows[0].Os, 'linux'); assert.equal(rows[0].Architecture, 'amd64');
      assert.ok(rows[0].RepoDigests.includes(image.registryManifest)); assert.deepEqual(rows[0].Config.Volumes ?? {}, {});
    }
  }
  async function waitReady(signal, database = 'postgres') {
    const end = performance.now() + 35000;
    do {
      signal.throwIfAborted(); const row = await rawInspect(target.containerId, signal); assert.equal(row?.State.Running, true);
      try { await exec(target.containerId, ['/nix/var/nix/profiles/default/bin/pg_isready', '--host=/belt-owned/socket', '--dbname=' + database,
        '--username=supabase_admin', '--timeout=1'], signal, { milliseconds: 2000 }); return; }
      catch { signal.throwIfAborted(); assert.ok(performance.now() < end, 'socket_readiness_deadline'); await delay(200, undefined, { signal }); }
    } while (true);
  }
  async function mutate(args, signal, expected) {
    assert.equal(active, 0); assert.deepEqual(uncertain, []); await inventory(target, services?.owned, signal);
    await persist({ stage: 'linux-mutation', status: 'mutation_pending', operation: args[0] });
    const value = (await capture(args, signal, { milliseconds: 15000 })).trim();
    if (expected) assert.equal(value, expected, 'mutation_ack_uncertain'); else assert.match(value, idPattern);
    return value;
  }
  async function bootstrap(signal) {
    phase='bootstrap';
    resourceCheck('provision');
    const volumeToken = randomBytes(24).toString('hex'), name = 'belt_b1_' + auth.suffix;
    await saveTarget({ runId: auth.suffix, containerName: name, databaseName: name, owner: 'postgres',
      token: randomBytes(24).toString('hex'), volumeName: 'belt_b1_data_' + auth.suffix, volumeToken,
      volumeIdentity: `local:belt_b1_data_${auth.suffix}:org.belt.b1.volume-token=${volumeToken}`,
      imageId: profile.images.database.configImageId, storageIdentity: 'local-volume:' + auth.suffix,
      manifestHash: 'f26fc747f3df5d0a21c568a51467a3f9080bb0f96c7100ff09250023359767d8',
      approvedScope: 'synthetic Path B only', originalContainerIds: [], originalVolumeNames: [], helpersRemoved: [], helperCredentialsRetired: false });
    const volume = (await run(modules.bootstrap.volumeCreateArguments(target), { signal })).toString().trim(); assert.equal(volume, target.volumeName);
    const initId = (await run(modules.bootstrap.volumeInitializerArguments(target, name + '_volume_init', randomBytes(24).toString('hex')), { signal })).toString().trim();
    await mutate(['start', initId], signal, initId);
    const exit = (await capture(['wait', initId], signal, { milliseconds: 35000 })).trim(); assert.equal(exit, '0');
    const initRow = await rawInspect(initId, signal); assert.equal(initRow.State.Running, false); assert.equal(initRow.State.ExitCode, 0);
    await persist({ stage: 'initializer', status: 'removal_pending', id: initId });
    await mutate(['rm', initId], signal, initId);
    const containerId = (await run(modules.bootstrap.databaseArguments(modules.provision, target), { signal })).toString().trim();
    await saveTarget({ ...target, containerId, activeOperation: 'start' });
    await mutate(['start', containerId], signal, containerId); await waitReady(signal);
    const initial = JSON.parse((await psql(containerId, 'postgres', 'supabase_admin', 'belt_linux_identity',
      "SELECT json_build_object('systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),'databaseOid',oid::bigint) FROM pg_database WHERE datname=current_database();", signal)).toString());
    assert.match(initial.systemIdentifier, /^[0-9]{19}$/); assert.ok(Number.isSafeInteger(initial.databaseOid) && initial.databaseOid > 0);
    const next = { ...target, ...initial, databaseIdentityVerified: true }; delete next.activeOperation; await saveTarget(next);
    // Verify every immutable image SQL file and the official executor before invocation.
    const plan = JSON.parse(modules.read('development/stage-c-linux/platform-plan.json'));
    const checks = [...plan.files.map(row => row.sha256 + '  ' + row.imagePath), plan.pinnedSource.sha256 + '  ' + plan.pinnedSource.migrationScript].join('\n') + '\n';
    await exec(containerId, ['/usr/bin/sha256sum', '-c', '-'], signal, { input: checks, maxBytes: 32768 });
    await exec(containerId, ['/bin/sh', '-ec', 'test ! -e /etc/postgresql.schema.sql && test ! -L /etc/postgresql.schema.sql'], signal);
    await modules.initializer.initializePlatform({ api, receipt: target, verifyOwnedContainer: verifyShape, save: saveTarget, signal });
    const keyDigest=(await exec(containerId,['/usr/bin/sha256sum','/belt-owned/vault-root.key'],signal)).toString().trim();
    assert.match(keyDigest,/^[a-f0-9]{64}  \/belt-owned\/vault-root.key$/);await saveTarget({...target,vaultKeySha256:keyDigest.slice(0,64)});
    makeScoped(); return target;
  }
  async function helper(kind, signal) {
    phase=kind+'_helper';
    resourceCheck(kind);
    const platform = modules.platform.scopedPlatform({ api: scoped, target });
    await modules.helper.runHelper({ kind, processes, api: scoped, target, signal, jwtSecret: token(),
      startingIds: [...owned.keys()], resources: () => resourceCheck(kind),
      provisionLogin: platform.provisionLogin, retireLogin: platform.retireLogin, verifyHistory: platform.verifyHistory,
      save: async receipt => {
        const helperReceipts = { ...target.helperReceipts, [kind]: receipt };
        await saveTarget({ ...target, helperReceipts,
          helpersRemoved: bindings.helperOrder.filter(k => helperReceipts[k]?.lifecycle === 'removed'),
          helperCredentialsRetired: bindings.helperOrder.every(k => helperReceipts[k]?.credentialsRetired === true) });
      } });
    assert.equal(target.helperReceipts[kind].lifecycle, 'removed'); await inventory(target, null, signal); return target;
  }
  async function socketOnly(signal) {
    phase='socket_only';
    await modules.socket.toSocketOnly({ api: scoped, receipt: target, save: saveTarget, signal });
    makeScoped(); return target;
  }
  const query = async (sql, signal, role = 'supabase_admin', batch = false) => {
    await scoped.ownedTarget(target, signal);
    const ops = modules.provision.operations({ production, target, signal, identityCheck: modules.provision.stateSql, producer: 'belt_b2_fixture_test' });
    return (await ops.send({ sql, role, batch, deadline: signal })).toString();
  };
  async function replay(signal) {
    phase='replay';
    resourceCheck('database');
    const platform = modules.platform.scopedPlatform({ api: scoped, target });
    await platform.qualifySecurity(signal); modules.catalog.platformGate(await platform.observePlatform(signal));
    await saveTarget({ ...target, platformAdmitted: true });
    await bindings.replay({ authorize: bindings.authorization, api: scoped, receipt: target, input: inputs.migrations,
      save: saveTarget, readReceipt: production.readReceipt, signal });
    modules.catalog.postGate(await platform.observeReplay(signal), inputs.migrations); await inventory(target, null, signal); return target;
  }
  let fixture, members, serviceKey, anonKey, environmentFiles;
  async function install(signal) {
    phase='producer_group';
    await saveTarget({...target,activeOperation:'stage_c_install'});
    await query(modules.seeds.precreateGroup, signal);
    phase='b2_installation';
    await query(modules.read(release + 'stage-b2_trusted_quote_publication.sql').toString(), signal, 'postgres', true);
    const {profileSql,assertInstallationProfile}=await import('./installation-profile.mjs');
    const profile=async()=>JSON.parse(await query('BEGIN READ ONLY;'+profileSql+';ROLLBACK;',signal,'supabase_admin',true));
    const before=await profile();assert.equal(before.readOnly,true);assert.equal(before.postgresNonSuper,true);assert.equal(before.groupValid,true);
    assert.equal(before.producerPresent,false);assert.equal(before.quotes,0);assert.equal(before.proposals,0);assert.equal(before.approvals,0);
    phase='producer_role_setup';await query(modules.read('development/stage-c-linux/role-setup.sql').toString(), signal, 'supabase_admin', true);
    assertInstallationProfile(await profile(),before,{producer:true});
    phase='stage_c_functions';await query(modules.read(release + 'stage-c-post-b2-install-continuation/stage-c-install.sql').toString(), signal, 'postgres', true);
    assertInstallationProfile(await profile(),before,{producer:true,installed:true});
    phase='synthetic_fixtures';fixture = JSON.parse((await query(modules.seeds.seedSql(target, true), signal, 'supabase_admin', true)).trim());
    const { validateFixture } = await import(pathToFileURL(path.join(staged.suiteDirectory, 'lifecycle-sql.mjs'))); validateFixture(fixture);
    assert.equal(fixture.build, 'e19b6173e6931252f5db16c117d5188ee72eeacf6039a3cdbe7072c5d0097dc4');
    assert.equal(fixture.dataset, '3f0be47afd5a359da8b317aefec48a080c59909f57d23422a11308ee7624b5b6');
    const eligibility = JSON.parse(await query(`SELECT json_build_object('eligible',EXISTS(SELECT FROM private.trusted_route_match_evidence m JOIN private.offering_route_evidence r ON r.id=m.route_evidence_id WHERE m.id='${fixture.match}' AND m.version=${fixture.matchVersion} AND r.id='${fixture.route}' AND r.version=${fixture.routeVersion} AND m.expires_at>clock_timestamp()+interval '20 minutes' AND r.expires_at>clock_timestamp()+interval '20 minutes'));`, signal));
    assert.equal(eligibility.eligible, true);
    const producerPassword = token(), authPassword = token(), restPassword = token(), memberPassword = token(), jwtSecret = token();
    anonKey = jwt(jwtSecret, 'anon'); serviceKey = jwt(jwtSecret, 'service_role');
    phase='synthetic_credentials';await query(`SET password_encryption='scram-sha-256'; ALTER ROLE belt_b2_fixture_test PASSWORD '${producerPassword}';
      ALTER ROLE supabase_auth_admin PASSWORD '${authPassword}';ALTER ROLE authenticator PASSWORD '${restPassword}';
      UPDATE auth.users SET encrypted_password=extensions.crypt('${memberPassword}',extensions.gen_salt('bf')),
      instance_id='00000000-0000-0000-0000-000000000000',is_sso_user=false,
      confirmation_token=coalesce(confirmation_token,''),recovery_token=coalesce(recovery_token,''),
      email_change_token_new=coalesce(email_change_token_new,''),email_change=coalesce(email_change,''),
      email_change_token_current=coalesce(email_change_token_current,''),reauthentication_token=coalesce(reauthentication_token,''),
      phone_change_token=coalesce(phone_change_token,''),phone_change=coalesce(phone_change,''),
      email_confirmed_at=coalesce(email_confirmed_at,clock_timestamp()) WHERE id IN ('${fixture.offerer}','${fixture.requester}');`, signal);
    members = JSON.parse(await query(`SELECT json_agg(json_build_object('id',id,'email',email)) FROM auth.users WHERE id IN ('${fixture.offerer}','${fixture.requester}');`, signal)).map(m => ({ ...m, password: memberPassword }));
    assert.equal(members.length, 2);
    const osUser = (await exec(target.containerId, ['/usr/bin/id', '-un'], signal)).toString().trim(); assert.match(osUser, /^[a-z_][a-z0-9_-]*$/);
    const ident = ['postgres','supabase_admin'].map(r => 'stage_c_operator ' + osUser + ' ' + r).join('\n') + '\n';
    const hba = `local ${target.databaseName} belt_b2_fixture_test,supabase_auth_admin,authenticator scram-sha-256\nlocal all postgres,supabase_admin peer map=stage_c_operator\nlocal all all reject\nhost all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n`;
    for (const [name, input] of [['pg_ident.conf', ident], ['pg_hba.conf', hba]]) {
      await exec(target.containerId, ['/bin/sh','-ec', 'umask 077; set -C; test ! -e /belt-owned/data/"$1".stage-c; test ! -L /belt-owned/data/"$1".stage-c; cat > /belt-owned/data/"$1".stage-c; mv /belt-owned/data/"$1".stage-c /belt-owned/data/"$1"', 'belt-config', name], signal, { input });
    }
    assert.equal((await query('SELECT pg_reload_conf();', signal)).trim(), 't');
    assert.equal((await query('SELECT session_user;', signal, 'postgres')).trim(), 'postgres');
    const rules = JSON.parse(await query("SELECT json_agg(json_build_object('method',auth_method,'error',error) ORDER BY rule_number) FROM pg_hba_file_rules;", signal));
    assert.deepEqual(rules.map(row => row.method), ['scram-sha-256','peer','reject','reject','reject']); assert.ok(rules.every(row => row.error === null));
    await exec(target.containerId, ['/bin/sh','-ec', 'test -S /belt-owned/socket/.s.PGSQL.5432; /bin/chmod 0711 /belt-owned/socket; /bin/chmod 0777 /belt-owned/socket/.s.PGSQL.5432'], signal);
    const uri = (r,p,a) => `postgresql://${r}:${p}@/${target.databaseName}?host=/belt-stage-c-socket&application_name=${a}`;
    const environments = {
      auth: { GOTRUE_DB_DRIVER:'postgres',DATABASE_URL:uri('supabase_auth_admin',authPassword,'belt_stage_c_auth'),GOTRUE_DB_DATABASE_URL:uri('supabase_auth_admin',authPassword,'belt_stage_c_auth'),GOTRUE_API_HOST:'0.0.0.0',PORT:'9999',API_EXTERNAL_URL:'http://127.0.0.1:55431',GOTRUE_SITE_URL:'http://127.0.0.1:55433',GOTRUE_DISABLE_SIGNUP:'true',GOTRUE_EXTERNAL_EMAIL_ENABLED:'true',GOTRUE_JWT_SECRET:jwtSecret,GOTRUE_JWT_EXP:'3600',GOTRUE_DB_MAX_POOL_SIZE:'2' },
      postgrest: { PGRST_DB_URI:uri('authenticator',restPassword,'belt_stage_c_postgrest'),PGRST_DB_SCHEMAS:'public',PGRST_DB_ANON_ROLE:'anon',PGRST_JWT_SECRET:jwtSecret,PGRST_DB_POOL:'2',PGRST_DB_CHANNEL_ENABLED:'false',PGRST_SERVER_PORT:'3000' },
      edge: { SUPABASE_URL:'https://nofgpgexfqpcgauwnszc.supabase.co',SUPABASE_ANON_KEY:anonKey,SUPABASE_SERVICE_ROLE_KEY:serviceKey,DENO_DEPLOYMENT_ID:'nofgpgexfqpcgauwnszc_'+fixture.offer+'_1',BELT_DEVELOPMENT_FINANCIAL:'belt-v04-producer-v1',BELT_B2_APPROVAL_ID:fixture.approval,BELT_B2_DATABASE_NAME:target.databaseName,BELT_B2_DATABASE_OID:String(target.databaseOid),BELT_B2_PRODUCER_LOGIN:'belt_b2_fixture_test',BELT_B2_PRODUCER_PASSWORD:producerPassword,BELT_B2_DATABASE_TRANSPORT:'unix:/belt-stage-c-socket',DENO_DIR:'/tmp/deno' },
    };
    environmentFiles = {};
    for (const [kind, values] of Object.entries(environments)) {
      environmentFiles[kind] = path.join(auth.evidenceRoot, kind + '.env');
      fs.writeFileSync(environmentFiles[kind], Object.entries(values).map(([k,v]) => k+'='+v).join('\n')+'\n', { flag:'wx',mode:0o600 });
    }
    const settled={...target,fixture,hbaSha256:sha(Buffer.from(hba)),identSha256:sha(Buffer.from(ident))};delete settled.activeOperation;await saveTarget(settled);
    await persist({ stage:'linux-installation',status:'PASS',fixture,hbaSha256:target.hbaSha256 }); return fixture;
  }
  async function stageServices(signal) {
    phase='confined_services';
    resourceCheck('services');
    const graph = await import(pathToFileURL(path.join(staged.suiteDirectory, 'service-graph.mjs')));
    const { createServiceExecutor } = await import(pathToFileURL(path.join(staged.suiteDirectory, 'service-executor.mjs')));
    const plan = graph.servicePlan({ suffix:auth.suffix,target,sourceDirectory:staged.directory,environmentFiles });
    for (const item of plan.services) if (item.kind === 'edge') {
      const at = item.args.indexOf('--import-map'); assert.ok(at > 0); item.args.splice(at, 2);
    }
    services = createServiceExecutor({ production,target,plan,suffix:auth.suffix,inventory,persist,admission:()=>resourceCheck('services'),serviceKey });
    const originalCapture = api.capture;
    api.capture = async (args, ...rest) => { if(['create','start','stop','rm'].includes(args[0])||args[0]==='network'&&['create','rm'].includes(args[1]))resourceCheck('services');const out = await originalCapture(args, ...rest);
      if (args[0] === 'network' && args[1] === 'create') network = out.trim();
      if (args[0] === 'network' && args[1] === 'rm') network = null;
      return out; };
    await services.start(signal); return services.owned;
  }
  async function authenticatedHost(signal) {
    const end=performance.now()+60000;
    while(true){signal.throwIfAborted();try{const health=await fetch('http://127.0.0.1:55431/health',{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])});const ready=health.status===200;await health.body?.cancel();if(ready)break;}catch{signal.throwIfAborted();}
      assert.ok(performance.now()<end,'auth_host_health_deadline');await delay(200,undefined,{signal});}
    // Real password authentication through the same actual host endpoint as the suite.
    const member = members[0];
    const response = await fetch('http://127.0.0.1:55431/token?grant_type=password', { method:'POST',redirect:'error',
      headers:{apikey:anonKey,'Content-Type':'application/json'},body:JSON.stringify({email:member.email,password:member.password}),
      signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]) });
    assert.equal(response.status,200); const result = await response.json(); assert.equal(result.user.id,member.id);
    const user = await fetch('http://127.0.0.1:55431/user',{redirect:'error',headers:{apikey:anonKey,Authorization:'Bearer '+result.access_token},signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
    assert.equal(user.status,200);assert.equal((await user.json()).id,member.id);
    await persist({stage:'linux-authenticated-host',status:'PASS',memberId:member.id});
  }
  async function beginSuite(signal) {
    const { createLifecycleRuntime } = await import(pathToFileURL(path.join(staged.suiteDirectory,'lifecycle-runtime.mjs')));
    lifecycle = createLifecycleRuntime({ production,target,signal,members,anonKey }); return lifecycle;
  }
  // The existing driver expects synchronous construction once imports are ready.
  const lifecycleModule = await import(pathToFileURL(path.join(staged.suiteDirectory,'lifecycle-runtime.mjs')));
  const {createObservationQueue}=await import(pathToFileURL(path.join(staged.suiteDirectory,'supervision.mjs')));const exclusive=createObservationQueue();
  async function observeSettled(signal) {
    if (lifecycle) await lifecycle.observeSettled(signal);
    await inventory(target,services?.owned,signal); await scoped.ownedTarget(target,signal);
    assert.equal((await query("SELECT current_setting('listen_addresses');",signal)).trim(),'');
    const listeners=(await exec(target.containerId,['/bin/sh','-ec',"for f in /proc/net/tcp /proc/net/tcp6; do awk 'NR>1 && $4==\"0A\" {print $2}' \"$f\"; done"],signal)).toString().trim();assert.equal(listeners,'');
    assert.equal(active,0);assert.deepEqual(uncertain,[]);
    assert.equal((await exec(target.containerId,['/usr/bin/sha256sum','/belt-owned/vault-root.key'],signal)).toString().trim(),target.vaultKeySha256+'  /belt-owned/vault-root.key');
    for(const [name,digest]of [['pg_hba.conf',target.hbaSha256],['pg_ident.conf',target.identSha256]])if(digest)
      assert.equal((await exec(target.containerId,['/usr/bin/sha256sum','/belt-owned/data/'+name],signal)).toString().trim(),digest+'  /belt-owned/data/'+name);
  }
  async function settle(signal) {
    assert.equal(settlementDeadlineAt,null,'settlement_already_attempted');settlementDeadlineAt=performance.now()+18000;phase='bounded_settlement';
    if (lifecycle) await lifecycle.settle(signal);
    else if(scoped){
      const rows=await scoped.targetQuery(target,"SELECT coalesce(json_agg(json_build_object('pid',pid,'start',backend_start::text,'role',usename,'app',application_name,'oid',datid::bigint,'local',client_addr IS NULL)),'[]') FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid();",signal);
      for(const row of rows.filter(row=>appRoles.has(row.app))){assert.equal(row.role,appRoles.get(row.app));assert.equal(row.oid,target.databaseOid);assert.equal(row.local,true);assert.ok(Number.isSafeInteger(row.pid)&&row.pid>0);assert.match(row.start,/^[0-9 .:+-]+$/);assert.match(row.app,/^[a-zA-Z0-9_-]+$/);assert.match(row.role,/^[a-z_]+$/);
        const ack=await scoped.targetQuery(target,`SELECT to_json(pg_terminate_backend(pid,1500)) FROM pg_stat_activity WHERE pid=${row.pid} AND backend_start='${row.start}'::timestamptz AND datid=${row.oid} AND application_name='${row.app}' AND usename='${row.role}' AND client_addr IS NULL;`,signal);assert.equal(ack,true);}
    }
    assert.equal(active,0);assert.deepEqual(uncertain,[]);
  }
  async function usage(signal) {
    resourceCheck('database');
    const size = Number((await query('SELECT pg_database_size(current_database());',signal)).trim()); assert.ok(Number.isSafeInteger(size)&&size<=512*1048576);
    const du=(await exec(target.containerId,['/usr/bin/du','-sb','/belt-owned'],signal)).toString(); const volumeBytes=Number(du.split(/\s/)[0]);assert.ok(Number.isSafeInteger(volumeBytes)&&volumeBytes<=704*1048576);
    await inventory(target,services?.owned,signal);
  }
  async function cleanup(signal,deadlineAt) {
    const {requiredCases}=await import(pathToFileURL(path.join(staged.suiteDirectory,'entry.mjs')));
    assertCleanupEvidence(auth.evidenceRoot,auth.suffix,target,requiredCases);
    assert.ok(!hasPendingQualificationOperation(await production.readReceipt()));await observeSettled(signal);
    await services.remove(signal,deadlineAt);
    const clients=JSON.parse(await query("SELECT coalesce(json_agg(pid),'[]') FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid();",signal));assert.deepEqual(clients,[]);
    assert.ok(performance.now()<deadlineAt);await mutate(['stop','--time','5',target.containerId],signal,target.containerId);
    await mutate(['rm',target.containerId],signal,target.containerId);
    await persist({stage:'linux-volume',status:'removal_pending',name:target.volumeName});
    assert.deepEqual(lines(await capture(['ps','-aq','--filter','volume='+target.volumeName],signal)),[]);
    assert.equal((await capture(['volume','rm',target.volumeName],signal)).trim(),target.volumeName);
    await inventory({},null,signal);assert.ok(performance.now()<deadlineAt);
  }
  return { baseline,bootstrap,storage:s=>helper('storage',s),auth:s=>helper('auth',s),socketOnly,replay,install,stageServices,
    beginSuite(signal){lifecycle=lifecycleModule.createLifecycleRuntime({production,target,signal,members,anonKey});const observe=lifecycle.observeSettled;lifecycle.observeSettled=deadline=>exclusive(()=>observe(deadline),deadline);return lifecycle;},
    usage:signal=>exclusive(()=>usage(signal),signal),observeSettled,settle,cleanup,inventory,query,production,
    verifyInheritedSettlement:async()=>{const durable=await production.readReceipt();assert.ok(!hasPendingQualificationOperation(durable));assert.equal(durable.socketOnlyVerified,true);return durable;},
    attestation:async signal=>{const response=await fetch('http://127.0.0.1:55433/__stage_c_attestation',{redirect:'error',headers:{Authorization:'Bearer '+serviceKey},signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});assert.equal(response.status,200);return response.json();},
    get target(){return target;},get fixture(){return fixture;},get ownedServices(){return services?.owned;} };
}
