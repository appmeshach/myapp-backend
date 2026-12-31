'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { endpoint, checkTarget, checkNamespace, checkHelperRemoval, checkImage,
  helperOutcome, helper, helperOrder, images } = require('./bindings.cjs');
const { helperPlan } = require('./helper-plan.cjs');
const { scopedPlatform } = require('./platform-adapter.cjs');

const { node, mountOptions, mountPaths, storageProbe, donorProbe, authProbe, parseNamespace } =
  require('./helper-capability.cjs');

const gateDir = '/tmp/belt-gate';
const gate = [
  'umask 077',
  '/bin/busybox mkdir ' + gateDir,
  'i=0; while [ ! -f ' + gateDir + '/release ]; do',
  '  [ "$i" -lt 30 ] || exit 71',
  '  /bin/busybox sleep 1; i=$((i+1))',
  'done',
  'set -a; . ' + gateDir + '/release; set +a',
  '/bin/busybox rm ' + gateDir + '/release',
  'exec "$@"',
].join('\n');
const releaseCode = 'umask 077; set -C; test -d /tmp/belt-gate; test ! -e /tmp/belt-gate/"$1"; '
  + '/bin/busybox cat > /tmp/belt-gate/pending; /bin/busybox mv /tmp/belt-gate/pending /tmp/belt-gate/"$1"';
const sqlShellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const releaseScript = env => Object.entries(env).map(([key, value]) => {
  assert.match(key, /^[A-Z][A-Z0-9_]+$/);
  assert.ok(typeof value === 'string' && !/[\r\n\x00]/.test(value));
  return key + '=' + sqlShellQuote(value);
}).join('\n') + '\n';

function inspectOne(text) {
  const rows = JSON.parse(text);
  assert.ok(Array.isArray(rows) && rows.length === 1, 'Expected one inspect object');
  assert.ok(rows[0] && typeof rows[0] === 'object');
  return rows[0];
}

function imageProjection(text) {
  const row = inspectOne(text);
  assert.ok(row.Config && typeof row.Config === 'object');
  return { Id: row.Id, Os: row.Os, Architecture: row.Architecture, Volumes: row.Config.Volumes };
}

function helperProjection(text) {
  const row = inspectOne(text);
  const { HostConfig: host, Config: config, State: state } = row;
  assert.ok(host && config && state);
  assert.equal(config.Healthcheck?.Test?.[0], 'NONE', 'Inherited helper health check enabled');
  return {
    id: row.Id, image: row.Image, token: config.Labels?.['org.belt.helper.token'],
    state: state.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled === true, execIds: row.ExecIDs ?? [],
    mode: host.NetworkMode, hostPorts: host.PortBindings, binds: host.Binds,
    mounts: row.Mounts, devices: host.Devices, privileged: host.Privileged,
    readOnly: host.ReadonlyRootfs, capAdd: host.CapAdd, capDrop: host.CapDrop,
    pids: host.PidsLimit, cpus: host.NanoCpus, memory: host.Memory, memorySwap: host.MemorySwap,
    securityOpt: host.SecurityOpt, tmpfs: host.Tmpfs, deviceRequests: host.DeviceRequests, volumesFrom: host.VolumesFrom,
  };
}

function checkProjection(row, receipt, target) {
  assert.equal(row.id, receipt.containerId);
  assert.equal(row.image, images[receipt.kind]);
  assert.ok(row.token === receipt.token, 'Helper ownership label mismatch');
  assert.equal(row.mode, 'container:' + target.containerId);
  assert.deepEqual(Object.keys(row.hostPorts ?? {}), []);
  assert.deepEqual(row.binds ?? [], []);
  assert.deepEqual(row.devices ?? [], []);
  assert.deepEqual(row.capAdd ?? [], []);
  assert.deepEqual(row.securityOpt, ['no-new-privileges']);
  assert.equal(row.readOnly, true);
  assert.equal(row.privileged, false);
  assert.equal(row.pids, 32);
  assert.equal(row.cpus, 500000000);
  assert.equal(row.memory, parseInt(helper[receipt.kind].memory, 10) * 1024 ** 2);
  assert.equal(row.memorySwap, row.memory);
  assert.deepEqual(row.capDrop, ['ALL']);
  assert.deepEqual(row.deviceRequests ?? [], []);
  assert.deepEqual(row.volumesFrom ?? [], []);
  const allowed = mountPaths(receipt.kind);
  assert.deepEqual(row.tmpfs, Object.fromEntries(allowed.map(path => [path, mountOptions])));
  // Docker can report HostConfig.Tmpfs separately from Mounts. The live probe
  // additionally requires the corresponding mounted filesystems.
  assert.ok((row.mounts ?? []).every(m => m.Type === 'tmpfs' && allowed.includes(m.Destination)),
    'Unexpected helper mount');
}

// The transport remains the reviewed bounded processRunner. Inject it for mocks.
async function runHelper({ kind, processes, api, target, jwtSecret, save, verifyHistory, resources,
  provisionLogin, retireLogin, startingIds, signal, sleep = delay }) {
  checkTarget(target);
  if (!provisionLogin || !retireLogin || !verifyHistory) {
    const platform = scopedPlatform({ api, target });
    provisionLogin ??= platform.provisionLogin;
    retireLogin ??= platform.retireLogin;
    verifyHistory ??= platform.verifyHistory;
  }
  assert.equal(processes.endpoint, endpoint);
  assert.ok(helperOrder.includes(kind));
  const call = async (args, input) => {
    signal.throwIfAborted();
    return (await processes.run(['--host', endpoint, ...args], {
      input, signal, milliseconds: 8000, maxBytes: 32768,
    })).toString('utf8').trim();
  };
  const ids = async () => (await call(['ps', '-aq', '--no-trunc'])).split(/\r?\n/).filter(Boolean).sort();
  const originalInventory = [...startingIds].sort();
  assert.deepEqual(await ids(), originalInventory);
  await api.ownedTarget(target, signal);
  await resources(kind);
  const imageSpec = imageProjection(await call(['image', 'inspect', images[kind]]));
  checkImage(kind, imageSpec);
  const suffix = randomBytes(12).toString('hex');
  const password = randomBytes(24).toString('hex');
  const receipt = { runId: suffix, kind, targetId: target.containerId, image: images[kind],
    name: 'belt_b1_' + suffix + '_' + kind, token: randomBytes(24).toString('hex'), lifecycle: 'creating' };
  await save({ ...receipt });
  const plan = helperPlan(kind, target, receipt.name, receipt.token, password, jwtSecret, Math.floor(Date.now()/1000));
  const args = plan.args.slice(2);
  const split = args.indexOf('--entrypoint');
  assert.ok(split > 0);
  // Drop all v1 key-only --env arguments. No usable service credentials exist
  // in the created artifact; release is via exact-ID stdin after verification.
  const create = args.slice(0, split).filter((_, i) => args[i] !== '--env' && args[i-1] !== '--env');
  const { BELT_HELPER_OWNERSHIP: ignored, ...env } = plan.env;
  const id = await call([...create, '--label', 'org.belt.helper.token=' + receipt.token,
    '--entrypoint', '/bin/sh', receipt.image, '-ec', gate, 'belt-gate',
    helper[kind].entrypoint, ...helper[kind].argv]);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.ok(!originalInventory.includes(id));
  receipt.containerId = id;
  receipt.lifecycle = 'created';
  await save({ ...receipt });
  const observe = async () => {
    const row = helperProjection(await call(['inspect', '--type', 'container', id]));
    checkProjection(row, receipt, target);
    return row;
  };
  const scopedInventory = async () => assert.deepEqual(await ids(), [...originalInventory, id].sort());
  assert.equal((await observe()).state, 'created');
  await scopedInventory();
  await call(['start', id]);
  assert.equal((await observe()).state, 'running');
  const donor = parseNamespace(await call(['exec', target.containerId, '/bin/sh', '-ec', donorProbe]));
  const probeArgs = kind === 'storage'
    ? [node, '-e', storageProbe]
    : ['/bin/sh', '-ec', authProbe, 'probe', helper[kind].entrypoint];
  const observed = parseNamespace(await call(['exec', id, ...probeArgs]));
  checkNamespace({ ...donor, mode: 'none', containerId: target.containerId, hostPorts: [], binds: [] },
    { ...observed, mode: 'container:' + target.containerId, hostPorts: [], binds: [] });
  // Exercise exactly the stdin transport using a harmless value and a filename
  // that the gate cannot treat as authorization.
  const release = (file, input) =>
    call(['exec', '-i', id, '/bin/sh', '-ec', releaseCode, 'belt-release', file], input);
  await release('transport-probe', 'belt');
  await call(['exec', id, '/bin/sh', '-ec',
    'test "$(/bin/busybox cat /tmp/belt-gate/transport-probe)" = belt; '
      + '/bin/busybox rm /tmp/belt-gate/transport-probe']);
  await api.ownedTarget(target, signal);
  await scopedInventory();
  receipt.lifecycle = 'release_pending';
  receipt.credentialsRetired = false;
  await save({ ...receipt });
  try {
    await provisionLogin(helper[kind].role, password, signal);
    await release('release', releaseScript(env));
    let row;
    const expires = performance.now() + 180000;
    do {
      signal.throwIfAborted();
      await resources(kind);
      row = await observe();
      if (row.state === 'exited') break;
      assert.equal(row.state, 'running');
      await sleep(250, undefined, { signal });
    } while (performance.now() < expires);
    const historyComplete = row.state === 'exited' && row.exitCode === 0
      ? await verifyHistory(kind, signal) : false;
    helperOutcome({ exitCode: row.exitCode, timedOut: row.state !== 'exited', historyComplete });
  } finally {
    // A provisioning or release command can commit before losing its response.
    // Reverify ownership and retire with an independent shutdown deadline.
    const retirementSignal = AbortSignal.timeout(12000);
    await api.ownedTarget(target, retirementSignal);
    await retireLogin(helper[kind].role, retirementSignal);
    receipt.credentialsRetired = true;
    await save({ ...receipt });
  }
  for (let observation = 0; observation < 3; observation++) {
    await scopedInventory();
    const now = await observe();
    await api.ownedTarget(target, signal);
    const backendCount = await api.targetQuery(target, 'SELECT count(*)::integer FROM pg_stat_activity '
      + "WHERE backend_type='client backend' AND usename='" + helper[kind].role + "'", signal);
    assert.deepEqual(now.execIds, [], 'Helper execs remain attached');
    checkHelperRemoval({ state: now.state, target, helperReceipt: receipt, observed: now,
      backendCount, localSettled: processes.settled() && processes.uncertain().length === 0 });
    if (observation < 2) await sleep(150, undefined, { signal });
  }
  receipt.lifecycle = 'removal_pending';
  await save({ ...receipt });
  await call(['rm', id]);
  assert.deepEqual(await ids(), originalInventory);
  receipt.lifecycle = 'removed';
  await save({ ...receipt });
  return { kind, containerId: id, lifecycle: 'removed' };
}
module.exports = { runHelper, parseNamespace, imageProjection, helperProjection, checkProjection };
