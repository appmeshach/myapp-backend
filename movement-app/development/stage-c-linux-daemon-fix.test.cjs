'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { encryptEnvelope } = require('./stage-c-linux/private-evidence.cjs');
const { envelope } = require('./stage-c-github-evidence.cjs');
const r4 = require('./stage-c-linux-bootstrap-r4.cjs');
const r5 = require('./stage-c-linux-bootstrap-r5.cjs');

const historical = { GITHUB_RUN_ID: '53079242905', GITHUB_RUN_ATTEMPT: '1' };
const name = r4.bridgeName(historical);
const address = '02:' + name.slice(4).match(/../g).join(':');
const cidr = '192.168.251.1/24';
const loopback = { ifname: 'lo', ifindex: 1 };
const unrelated = { ifname: 'eth0', ifindex: 2 };
const expected = { name, address, ifindex: 40, cidr };
const rawMarker = 'test-only-private-sentinel';
const routes = [{ dst: 'default' }, { dst: '10.1.0.0/24', dev: 'eth0' }];
const ownedLink = {
  ifname: name, address, ifindex: 40, linkinfo: { info_kind: 'bridge' }, flags: ['BROADCAST'],
};

function bridgeFixture({ routeTables = [routes], initial = [], editCreated = value => value,
  editAddress = value => value, editLink = value => value } = {}) {
  const effects = [];
  const state = { pending: false, owned: null };
  let routeReads = 0;
  let link;
  let addressAssigned = false;
  const invoke = async (file, args, ms) => {
    assert.equal(file, '/usr/sbin/ip');
    assert.equal(ms, 3000);
    if (args.join(' ') === '-j -d link show') return JSON.stringify([loopback, unrelated, ...initial, ...(link ? [link] : [])]);
    if (args.join(' ') === '-j -4 route show table all') {
      return JSON.stringify(routeTables[Math.min(routeReads++, routeTables.length - 1)]);
    }
    if (args.join(' ') === `-j -d address show dev ${name}`) {
      const addrInfo = addressAssigned ? [
        { family: 'inet', local: '192.168.251.1', prefixlen: 24, scope: 'global' },
        { family: 'inet6', local: 'fe80::1', prefixlen: 64, scope: 'link' },
      ] : [];
      return JSON.stringify([editAddress({ ...link, addr_info: addrInfo })]);
    }
    effects.push(args);
    if (args[0] === 'link' && args[1] === 'add') {
      assert.deepEqual(args, ['link', 'add', 'name', name, 'address', address, 'type', 'bridge']);
      assert.equal(state.pending, true);
      link = editCreated(ownedLink);
    } else if (args[0] === '-4') {
      assert.deepEqual(args, ['-4', 'address', 'add', cidr, 'dev', name]);
      assert.deepEqual(state.owned, expected);
      addressAssigned = true;
      link = editLink(link);
    } else {
      assert.deepEqual(args, ['link', 'set', 'dev', name, 'up']);
      link = { ...link, flags: [...link.flags, 'UP'] };
    }
    return '';
  };
  return { state, effects, invoke };
}

function daemonFixture({ pid = 41, kill } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
    kill: kill ?? (() => assert.fail('unexpected signal')),
  });
  let time = 0;
  const now = () => time;
  const sleep = async duration => { time += duration; };
  return { child, daemon: r5.monitorDaemon(child, 0), now, sleep };
}

function cleanupFixture({ daemon, listings = [[ownedLink], [ownedLink], []], ports = [],
  deletionError = false, pending = false, implementation = r5,
  verifyIdentity = () => assert.fail('unexpected identity check'), processes = () => [], unresolved = false,
  now = () => 0, sleep = async () => assert.fail('unexpected wait') } = {}) {
  const effects = [];
  const commands = [];
  let reads = 0;
  const invoke = async (file, args, ms, independent) => {
    assert.equal(file, '/usr/sbin/ip');
    assert.equal(ms, 3000);
    assert.equal(independent, true);
    commands.push(args);
    if (args[1] === 'delete') {
      assert.deepEqual(args, ['link', 'delete', 'dev', name]);
      effects.push(args);
      if (deletionError) throw deletionError === true ? new Error(rawMarker) : deletionError;
      return '';
    }
    if (args[4] === 'master') {
      assert.deepEqual(args, ['-j', '-d', 'link', 'show', 'master', name]);
      if (ports instanceof Error) throw ports;
      return typeof ports === 'string' ? ports : JSON.stringify(ports);
    }
    assert.deepEqual(args, ['-j', '-d', 'link', 'show']);
    assert.ok(reads < listings.length);
    return JSON.stringify([loopback, unrelated, ...listings[reads++]]);
  };
  const result = implementation.settle({
    daemon, bridge: { owned: expected, pending }, invoke, verifyIdentity,
    namespaceProcesses: processes, unresolved: () => unresolved, now, sleep,
  });
  return { effects, commands, result };
}

test('pinned Moby bridge/bip rejection and reviewed configuration delta for each eligible subnet', () => {
  // Moby docker-v29.10.2 daemon_unix.go:687 rejects nonempty Iface (bridge) and IP (bip).
  const conflicts = config => Boolean(config.bridge && config.bip);
  for (const candidate of [cidr, '192.168.252.1/24', '172.30.251.1/24']) {
    const original = r4.daemonConfig(name, candidate);
    const corrected = r5.daemonConfig({ ...expected, cidr: candidate });
    assert.equal(conflicts(original), true);
    assert.equal(conflicts(corrected), false);
    assert.equal(Object.hasOwn(corrected, 'bip'), false);
    const { bip, ...settings } = original;
    assert.deepEqual(corrected, settings);
  }
});

test('the exact fresh bridge is created with an explicit MAC, addressed, brought up and read back', async () => {
  const fixture = bridgeFixture();
  assert.deepEqual(await r5.prepareBridge(fixture.invoke, historical, fixture.state), expected);
  assert.equal(fixture.state.pending, false);
  assert.equal(fixture.effects.length, 3);
  await r5.verifyBridge(fixture.invoke, fixture.state.owned);
});

test('an occupied name stops before any mutation', async () => {
  const fixture = bridgeFixture({ initial: [ownedLink] });
  await assert.rejects(r5.prepareBridge(fixture.invoke, historical, fixture.state), /bridge_absent/);
  assert.deepEqual(fixture.effects, []);
});

test('the run-bound MAC cannot collide with an unrelated device', async () => {
  const fixture = bridgeFixture({ initial: [{ ifname: 'other', ifindex: 50, address }] });
  await assert.rejects(r5.prepareBridge(fixture.invoke, historical, fixture.state), /bridge_mac_collision/);
  assert.deepEqual(fixture.effects, []);
});

test('a wrong created MAC or non-bridge device stops before address assignment', async () => {
  for (const editCreated of [
    link => ({ ...link, address: '02:af:19:ab:cd:01' }),
    link => ({ ...link, linkinfo: { info_kind: 'dummy' } }),
  ]) {
    const fixture = bridgeFixture({ editCreated });
    await assert.rejects(r5.prepareBridge(fixture.invoke, historical, fixture.state), /bridge_created_identity/);
    assert.equal(fixture.state.pending, true);
    assert.equal(fixture.state.owned, null);
    assert.equal(fixture.effects.length, 1);
  }
});

test('a link replacement after assignment stops before link-up', async () => {
  const fixture = bridgeFixture({ editLink: link => ({ ...link, ifindex: 55 }) });
  await assert.rejects(r5.prepareBridge(fixture.invoke, historical, fixture.state), /bridge_identity/);
  assert.deepEqual(fixture.state.owned, expected);
  assert.equal(fixture.effects.length, 2);
});

test('unexpected address, prefix, identity and admin state reject the final readback', async () => {
  for (const [edit, expectedError] of [
    [row => ({ ...row, ifindex: 55 }), /bridge_identity/],
    [row => ({ ...row, flags: [] }), /bridge_admin_state/],
    [row => { row.addr_info[0].local = '192.168.251.5'; return row; }, /bridge_address_readback/],
    [row => { row.addr_info[0].prefixlen = 25; return row; }, /bridge_address_readback/],
    [row => { row.addr_info.push({ ...row.addr_info[0] }); return row; }, /bridge_address_readback/],
  ]) {
    const fixture = bridgeFixture({ editAddress: row => row.addr_info.length ? edit(row) : row });
    await assert.rejects(r5.prepareBridge(fixture.invoke, historical, fixture.state), expectedError);
    assert.equal(fixture.effects.length, 3);
  }
});

test('subnet exhaustion rejects before creation and a fresh collision rejects before assignment', async () => {
  const full = bridgeFixture({ routeTables: [[...routes, { dst: '192.168.0.0/16' }, { dst: '172.30.0.0/16' }]] });
  await assert.rejects(r5.prepareBridge(full.invoke, historical, full.state), /bridge_subnet/);
  assert.deepEqual(full.effects, []);
  const changed = bridgeFixture({ routeTables: [routes, [...routes, { dst: '192.168.251.0/24' }]] });
  await assert.rejects(r5.prepareBridge(changed.invoke, historical, changed.state), /bridge_subnet_changed/);
  assert.equal(changed.effects.length, 1);
});

test('daemon early exit records the actual exit and only a fixed category', async () => {
  const fixture = daemonFixture();
  const drained = once(fixture.child.stderr, 'end');
  fixture.child.stderr.end(`failed to start daemon: mutually exclusive options ${rawMarker}`);
  await drained;
  await assert.rejects(r5.waitForDaemon(fixture.daemon, {
    ...fixture, signal: new AbortController().signal, probe: async () => {
      await fixture.sleep(250);
      fixture.child.exitCode = 1;
      return false;
    },
  }), /daemon_early_exit/);
  assert.deepEqual(r5.daemonResult(fixture.daemon), {
    failureCategory: 'configuration', nativeExit: 1, terminationSignal: null, elapsedMs: 250, readinessEstablished: false,
  });
});

test('a bounded native test child provides a real exit status and bounded stderr classification', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ['-e', 'process.stderr.write("failed to start containerd test-only-private-sentinel"); process.exitCode = 14'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const daemon = r5.monitorDaemon(child, 0);
  await once(child, 'close', { signal: t.signal });
  await assert.rejects(r5.waitForDaemon(daemon, {
    now: () => 0, signal: t.signal,
    probe: () => assert.fail('child already exited'),
  }), /daemon_early_exit/);
  const result = r5.daemonResult(daemon);
  assert.equal(result.nativeExit, 14);
  assert.equal(result.failureCategory, 'containerd');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(rawMarker));
});

test('the bounded stderr tail keeps a late failure marker and drops an older prefix', async () => {
  for (const markerAtEnd of [false, true]) {
    const fixture = daemonFixture();
    const drained = once(fixture.child.stderr, 'end');
    const noise = rawMarker.repeat(900);
    fixture.child.stderr.write(markerAtEnd ? noise : 'failed to start containerd ');
    fixture.child.stderr.end(markerAtEnd ? 'failed to start containerd ' : noise);
    fixture.child.exitCode = 1;
    await drained;
    await assert.rejects(r5.waitForDaemon(fixture.daemon, { ...fixture, signal: new AbortController().signal }), /daemon_early_exit/);
    assert.equal(r5.daemonResult(fixture.daemon).failureCategory, markerAtEnd ? 'containerd' : 'unknown');
  }
});

test('normal readiness and shutdown require identity, daemon exit, owned deletion and absence', async () => {
  const signals = [];
  const fixture = daemonFixture({ kill: signal => {
    signals.push(signal);
    fixture.child.exitCode = 0;
  } });
  const verified = [];
  const verifyIdentity = pid => { verified.push(pid); };
  await r5.waitForDaemon(fixture.daemon, {
    ...fixture, signal: new AbortController().signal, probe: async () => true, verifyIdentity,
  });
  const cleanup = cleanupFixture({ ...fixture, verifyIdentity });
  assert.deepEqual(await cleanup.result, {
    daemonExitAcknowledged: true, bridgeIdentityMatch: true, bridgePortCount: 0, bridgePreDeleteTopologyUnchanged: true, bridgeDeletionAcknowledged: true,
    bridgeAbsenceReadback: true, bridgeTopologyUnchanged: true, remainingNamespaceProcesses: 0, settlement: 'confirmed',
  });
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(verified, [41, 41]);
  assert.deepEqual(r5.daemonResult(fixture.daemon), {
    failureCategory: null, nativeExit: 0, terminationSignal: null, elapsedMs: 0, readinessEstablished: true,
  });
});

test('a previously ready daemon exit before shutdown is recorded as unexpected', async () => {
  const fixture = daemonFixture();
  await r5.waitForDaemon(fixture.daemon, {
    ...fixture, signal: new AbortController().signal, probe: async () => true, verifyIdentity: () => {},
  });
  fixture.child.exitCode = 0;
  assert.equal((await cleanupFixture(fixture).result).daemonExitAcknowledged, true);
  assert.equal(r5.daemonResult(fixture.daemon).failureCategory, 'unexpected_exit');
});

test('an independently observed signal preserves a null native exit', async () => {
  const fixture = daemonFixture();
  fixture.child.signalCode = 'SIGTERM';
  await assert.rejects(r5.waitForDaemon(fixture.daemon, { ...fixture, signal: new AbortController().signal }), /daemon_early_exit/);
  assert.deepEqual(r5.daemonResult(fixture.daemon), {
    failureCategory: 'unknown', nativeExit: null, terminationSignal: 'SIGTERM', elapsedMs: 0, readinessEstablished: false,
  });
});

test('timeout and cancellation report bounded elapsed time without inventing a child result', async () => {
  for (const cancelled of [false, true]) {
    const fixture = daemonFixture();
    const controller = new AbortController();
    if (cancelled) controller.abort();
    await assert.rejects(r5.waitForDaemon(fixture.daemon, {
      ...fixture, signal: controller.signal, probe: async bound => {
        assert.ok(bound <= 2000 && bound > 0);
        return false;
      },
    }), /daemon_readiness/);
    assert.deepEqual(r5.daemonResult(fixture.daemon), {
      failureCategory: cancelled ? 'cancelled' : 'timeout', nativeExit: null, terminationSignal: null,
      elapsedMs: cancelled ? 0 : 30000, readinessEstablished: false,
    });
  }
});

test('an emitted spawn error is sanitized and reports no exit or signal', async () => {
  const fixture = daemonFixture();
  fixture.child.pid = undefined;
  fixture.child.emit('error', new Error(rawMarker));
  await assert.rejects(r5.waitForDaemon(fixture.daemon, { ...fixture, signal: new AbortController().signal }), /daemon_spawn/);
  assert.deepEqual(r5.daemonResult(fixture.daemon), {
    failureCategory: 'spawn_failed', nativeExit: null, terminationSignal: null, elapsedMs: 0, readinessEstablished: false,
  });
  assert.equal((await cleanupFixture(fixture).result).daemonExitAcknowledged, null);
});

test('a positive endpoint response is rejected if it does not bind the exact daemon identity', async () => {
  const fixture = daemonFixture();
  await assert.rejects(r5.waitForDaemon(fixture.daemon, {
    ...fixture, signal: new AbortController().signal, probe: async () => true,
    verifyIdentity: () => { throw new Error(rawMarker); },
  }), /daemon_readiness_identity/);
  assert.equal(r5.daemonResult(fixture.daemon).failureCategory, 'identity');
  assert.equal(r5.daemonResult(fixture.daemon).readinessEstablished, false);
});

test('bridge deletion failure remains unsettled even with a subsequent absence observation', async () => {
  const fixture = cleanupFixture({ deletionError: true });
  assert.deepEqual(await fixture.result, {
    daemonExitAcknowledged: null, bridgeIdentityMatch: true, bridgePortCount: 0, bridgePreDeleteTopologyUnchanged: true, bridgeDeletionAcknowledged: null,
    bridgeAbsenceReadback: true, bridgeTopologyUnchanged: true, remainingNamespaceProcesses: 0, settlement: 'unconfirmed',
  });
  assert.equal(fixture.effects.length, 1);
});

test('a known native deletion rejection is false while an unacknowledged result remains null', async () => {
  const nativeRejection = Object.assign(Error(rawMarker), { assertion: 'native_result', nativeExit: 2 });
  const result = await cleanupFixture({ deletionError: nativeRejection }).result;
  assert.equal(result.bridgeDeletionAcknowledged, false);
  assert.equal(result.settlement, 'unconfirmed');
});

test('a successful deletion with the bridge still present fails settlement', async () => {
  const cleanup = await cleanupFixture({ listings: [[ownedLink], [ownedLink], [ownedLink]] }).result;
  assert.equal(cleanup.bridgeDeletionAcknowledged, true);
  assert.equal(cleanup.bridgeAbsenceReadback, false);
  assert.equal(cleanup.settlement, 'unconfirmed');
});

test('replacement or pending bridge creation prevents settlement and unauthorized deletion', async () => {
  const mismatch = cleanupFixture({ listings: [[{ ...ownedLink, ifindex: 99 }], []] });
  assert.equal((await mismatch.result).bridgeIdentityMatch, false);
  assert.equal((await mismatch.result).settlement, 'unconfirmed');
  assert.deepEqual(mismatch.effects, []);
  const pending = await r5.settle({
    daemon: null, bridge: { owned: null, pending: true }, invoke: () => assert.fail('no authorized bridge'),
    namespaceProcesses: () => [], unresolved: () => false,
  });
  assert.equal(pending.bridgeAbsenceReadback, null);
  assert.equal(pending.settlement, 'unconfirmed');
});

test('a renamed bridge does not count as verified absence', async () => {
  const renamed = { ...ownedLink, ifname: 'different' };
  const fixture = cleanupFixture({ listings: [[renamed], [renamed]] });
  const result = await fixture.result;
  assert.equal(result.bridgeIdentityMatch, false);
  assert.equal(result.bridgeAbsenceReadback, false);
  assert.equal(result.settlement, 'unconfirmed');
  assert.deepEqual(fixture.effects, []);
});

test('missing daemon acknowledgement prevents bridge mutation even with no observed remaining process', async () => {
  const kills = [];
  const fixture = daemonFixture({ kill: signal => { kills.push(signal); return true; } });
  const cleanup = cleanupFixture({ ...fixture, verifyIdentity: () => {} });
  const result = await cleanup.result;
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(cleanup.effects, []);
  assert.equal(result.daemonExitAcknowledged, null);
  assert.equal(result.remainingNamespaceProcesses, 0);
  assert.equal(result.settlement, 'unconfirmed');
});

test('an absent bridge can settle without a deletion call, but malformed or unavailable observations cannot', async () => {
  const absent = cleanupFixture({ listings: [[], []] });
  assert.equal((await absent.result).settlement, 'confirmed');
  assert.equal((await absent.result).bridgeDeletionAcknowledged, null);
  assert.deepEqual(absent.effects, []);
  for (const options of [
    { listings: [[], []], processes: () => { throw new Error(rawMarker); } },
    { listings: [[], []], unresolved: true },
    { listings: [[{}]] },
  ]) {
    assert.equal((await cleanupFixture(options).result).settlement, 'unconfirmed');
  }
});

test('a remaining namespace process records a count and blocks settlement', async () => {
  const fixture = daemonFixture();
  const result = await cleanupFixture({ now: fixture.now, sleep: fixture.sleep, processes: () => [88] }).result;
  assert.equal(result.remainingNamespaceProcesses, 1);
  assert.equal(result.settlement, 'unconfirmed');
});

const attached = { ifname: 'other0', ifindex: 56, master: name };

test('an unrelated port forbids deletion at initial, targeted and final inventory checks', async () => {
  for (const options of [
    { listings: [[ownedLink, attached], [ownedLink, attached]] },
    { listings: [[ownedLink], [ownedLink, attached]], ports: [attached] },
    { listings: [[ownedLink], [ownedLink, attached], [ownedLink, attached]] },
  ]) {
    const fixture = cleanupFixture(options);
    const result = await fixture.result;
    assert.deepEqual(fixture.effects, []);
    assert.equal(result.bridgePortCount, 1);
    assert.equal(result.bridgeDeletionAcknowledged, null);
    assert.equal(result.settlement, 'unconfirmed');
  }
});

test('a targeted empty port inventory must be followed by an exact fresh identity before deletion', async () => {
  const valid = cleanupFixture();
  assert.equal((await valid.result).settlement, 'confirmed');
  assert.deepEqual(valid.commands.map(args => args.join(' ')), [
    '-j -d link show', '-j -d link show master ' + name, '-j -d link show',
    'link delete dev ' + name, '-j -d link show',
  ]);
  for (const drift of [{ ...ownedLink, address: '02:00:00:00:00:ff' }, { ...ownedLink, ifindex: 99 }]) {
    const fixture = cleanupFixture({ listings: [[ownedLink], [drift], [drift]] });
    assert.equal((await fixture.result).bridgeIdentityMatch, false);
    assert.deepEqual(fixture.effects, []);
    assert.equal((await fixture.result).settlement, 'unconfirmed');
  }
});

test('missing, failed or malformed port evidence forbids deletion', async () => {
  for (const ports of ['', 'null', '[{}]', [{ ifname: 'other0', ifindex: 56 }], new Error(rawMarker)]) {
    const fixture = cleanupFixture({ listings: [[ownedLink], [ownedLink]], ports });
    const result = await fixture.result;
    assert.deepEqual(fixture.effects, []);
    assert.equal(result.bridgePortCount, null);
    assert.equal(result.settlement, 'unconfirmed');
  }
  const incomplete = cleanupFixture({ listings: [[ownedLink], [ownedLink, { ...attached, master: 'if40' }], [ownedLink]] });
  const result = await incomplete.result;
  assert.deepEqual(incomplete.effects, []);
  assert.equal(result.bridgePortCount, null);
  assert.equal(result.settlement, 'unconfirmed');
});

test('changed unrelated link topology blocks settlement even after bridge absence', async () => {
  const other = { ifname: 'other0', ifindex: 56 };
  const foreign = { ifname: 'foreign', ifindex: 65 };
  const fixture = cleanupFixture({
    listings: [[ownedLink, other, foreign], [ownedLink, other, foreign], [{ ...other, master: 'foreign' }, foreign]],
  });
  const result = await fixture.result;
  assert.equal(result.bridgeDeletionAcknowledged, true);
  assert.equal(result.bridgeAbsenceReadback, true);
  assert.equal(result.bridgeTopologyUnchanged, false);
  assert.equal(result.settlement, 'unconfirmed');
});

test('stable post-readback cannot excuse a change to unrelated membership or identity before delete', async () => {
  const other = { ifname: 'other0', ifindex: 56, address: '02:00:00:00:00:56' };
  const foreign = { ifname: 'foreign', ifindex: 65 };
  for (const changed of [
    { ...other, master: 'foreign' },
    { ...other, ifindex: 57 },
    { ...other, address: '02:00:00:00:00:57' },
    { ...other, linkinfo: { info_kind: 'dummy' } },
  ]) {
    const fixture = cleanupFixture({ listings: [[ownedLink, other, foreign],
      [ownedLink, changed, foreign], [ownedLink, changed, foreign]] });
    const result = await fixture.result;
    assert.deepEqual(fixture.effects, []);
    assert.equal(result.bridgeIdentityMatch, true);
    assert.equal(result.bridgePortCount, 0);
    assert.equal(result.bridgePreDeleteTopologyUnchanged, false);
    assert.equal(result.bridgeDeletionAcknowledged, null);
    assert.equal(result.bridgeTopologyUnchanged, null);
    assert.equal(result.settlement, 'unconfirmed');
  }
  const ordered = cleanupFixture({ listings: [[ownedLink, other, foreign], [foreign, ownedLink, other], [other, foreign]] });
  assert.equal((await ordered.result).settlement, 'confirmed');
  assert.deepEqual(ordered.effects, [['link', 'delete', 'dev', name]]);
});

test('negative control issues a delete on unrelated membership drift without the pre-delete gate', async () => {
  const mutant = loadTestCopy(require.resolve('./stage-c-linux-bootstrap-r5.cjs'), source =>
    source.replace('cleanup.bridgePreDeleteTopologyUnchanged === true && !unresolved()', '!unresolved()'));
  const other = { ifname: 'other0', ifindex: 56 };
  const foreign = { ifname: 'foreign', ifindex: 65 };
  const moved = { ...other, master: 'foreign' };
  const fixture = cleanupFixture({ implementation: mutant,
    listings: [[ownedLink, other, foreign], [ownedLink, moved, foreign], [moved, foreign]] });
  const result = await fixture.result;
  assert.deepEqual(fixture.effects, [['link', 'delete', 'dev', name]]);
  assert.equal(result.bridgeTopologyUnchanged, true);
  assert.equal(result.settlement, 'unconfirmed');
});

function loadTestCopy(file, modify) {
  const copy = new Module(file, module);
  copy.filename = file;
  copy.paths = Module._nodeModulePaths(path.dirname(file));
  const source = fs.readFileSync(file, 'utf8');
  const changed = modify(source);
  assert.notEqual(changed, source);
  copy._compile(changed, file);
  return copy.exports;
}

test('negative control issues forbidden deletion if the targeted empty-port guard is bypassed', async () => {
  const mutant = loadTestCopy(require.resolve('./stage-c-linux-bootstrap-r5.cjs'), source =>
    source.replace('if (ports.length === 0) {', 'if (true) {'));
  const fixture = cleanupFixture({ implementation: mutant, ports: [attached] });
  assert.equal((await fixture.result).settlement, 'confirmed');
  assert.deepEqual(fixture.effects, [['link', 'delete', 'dev', name]]);
});

const admittedUtilities = {
  '/usr/bin/setpriv': { executable: '/usr/bin/setpriv', digest: '1'.repeat(64) },
  '/usr/bin/mount': { executable: '/usr/bin/mount', digest: '2'.repeat(64) },
  '/usr/sbin/ip': { executable: '/usr/bin/ip', digest: 'ea200fcc3a7bf723a8e0e2a21ceb3805324812fef36f6ba0552362a9a9e65f92' },
};

function resourceObservation() {
  return { availableMiB: 2600, freeMiB: 12000 };
}

function utilityObservation(utilities = admittedUtilities) {
  return Object.fromEntries(Object.entries(utilities).map(([file, info]) => [file, info.digest]));
}

function completeReport() {
  return {
    schema: 'BELT_LINUX_BOOTSTRAP_V2', scope: 'pinned_dependency_acquisition_only', pricingCertified: false,
    runtimeGranted: false, status: 'PASS', assertion: null, stagingExit: 0, phase: 'read_only_observer',
    checks: ['dependency_acquisition', 'private_mounts', 'owned_bridge', 'private_daemon', 'six_image_acquisition', 'read_only_observer'],
    resources: resourceObservation(), afterAcquisition: resourceObservation(), beforeDaemon: resourceObservation(),
    hostUtilities: utilityObservation(),
    acquisition: { status: 'PASS', scope: 'pinned_dependency_acquisition_only', pricingCertified: false,
      runtimeGranted: false, archives: ['node', 'deno', 'docker'], cacheFiles: 115, npmScriptsExecuted: false },
    imageCount: 6, observerPacket: { metadataSha256: 'e'.repeat(64),
      files: { 'evidence.sealed.json': 'Zml4dHVyZQ==', 'integrity.json': 'Zml4dHVyZQ==' } },
    bridgeOwned: true, bridgePending: false, unresolvedNative: false, remainingNamespaceProcesses: 0, settlement: 'confirmed',
    daemonResult: { failureCategory: null, nativeExit: 0, terminationSignal: null, elapsedMs: 5, readinessEstablished: true },
    cleanup: {
      daemonExitAcknowledged: true, bridgeIdentityMatch: true, bridgePortCount: 0, bridgePreDeleteTopologyUnchanged: true, bridgeDeletionAcknowledged: true,
      bridgeAbsenceReadback: true, bridgeTopologyUnchanged: true, remainingNamespaceProcesses: 0, settlement: 'confirmed',
    },
  };
}

function projected(report, utilities = report.phase ? admittedUtilities : {}) {
  return r5.sealReport(report, null, null, null, utilities, value => value);
}

test('valid PASS, earlier failure, attached-port HOLD and prior bridge absence remain sealable', () => {
  assert.equal(projected(completeReport()).status, 'PASS');
  const absent = completeReport();
  Object.assign(absent.cleanup, { bridgeIdentityMatch: null, bridgePortCount: null,
    bridgePreDeleteTopologyUnchanged: null, bridgeDeletionAcknowledged: null, bridgeTopologyUnchanged: null });
  assert.equal(projected(absent).status, 'PASS');
  const attachedHold = completeReport();
  Object.assign(attachedHold, { status: 'HOLD', assertion: 'settlement_unconfirmed', settlement: 'unconfirmed' });
  Object.assign(attachedHold.cleanup, { bridgePortCount: 1, bridgeDeletionAcknowledged: null,
    bridgePreDeleteTopologyUnchanged: null, bridgeAbsenceReadback: false, bridgeTopologyUnchanged: null, settlement: 'unconfirmed' });
  assert.equal(projected(attachedHold).status, 'HOLD');
  const early = completeReport();
  Object.assign(early, {
    status: 'HOLD', assertion: 'daemon_early_exit', stagingExit: 2, phase: 'private_daemon',
    checks: early.checks.slice(0, 3), diagnostic: {
      phase: 'private_daemon', assertion: 'daemon_early_exit', category: 'operation',
      nativeExit: null, elapsedMs: null, childAssertion: null,
    },
    daemonResult: { failureCategory: 'configuration', nativeExit: 1, terminationSignal: null, elapsedMs: 5, readinessEstablished: false },
  });
  delete early.observerPacket;
  delete early.imageCount;
  assert.equal(projected(early).status, 'HOLD');
  early.daemonResult = { ...early.daemonResult, failureCategory: 'spawn_failed', nativeExit: null };
  early.assertion = early.diagnostic.assertion = 'daemon_spawn';
  early.cleanup.daemonExitAcknowledged = null;
  assert.equal(projected(early).status, 'HOLD');
});

test('admission and acquisition readback HOLD retain only their actually observed state', () => {
  const early = completeReport();
  Object.assign(early, {
    status: 'HOLD', assertion: 'resource_admission', stagingExit: 2, checks: [], bridgeOwned: false,
    diagnostic: { phase: 'admission', assertion: 'resource_admission', category: 'operation',
      nativeExit: null, elapsedMs: null, childAssertion: null,
      resources: { requiredMiB: 2368, observedMiB: 900, requiredDiskMiB: 10240, observedDiskMiB: 12000 } },
    daemonResult: { failureCategory: null, nativeExit: null, terminationSignal: null, elapsedMs: null, readinessEstablished: null },
    cleanup: { daemonExitAcknowledged: null, bridgeIdentityMatch: null, bridgePortCount: null, bridgePreDeleteTopologyUnchanged: null, bridgeDeletionAcknowledged: null,
      bridgeAbsenceReadback: null, bridgeTopologyUnchanged: null, remainingNamespaceProcesses: 0, settlement: 'confirmed' },
  });
  for (const field of ['phase', 'observerPacket', 'imageCount', 'acquisition', 'resources', 'hostUtilities',
    'afterAcquisition', 'beforeDaemon']) delete early[field];
  assert.equal(projected(early).status, 'HOLD');
  early.phase = early.diagnostic.phase = 'dependency_acquisition';
  early.assertion = early.diagnostic.assertion = 'acquisition_report';
  early.checks = ['dependency_acquisition'];
  early.resources = resourceObservation();
  early.hostUtilities = utilityObservation();
  delete early.diagnostic.resources;
  assert.equal(projected(early).status, 'HOLD');
  early.assertion = early.diagnostic.assertion = 'daemon_early_exit';
  assert.throws(() => projected(early), /producer_state_invalid/);
});

const incomplete = report => { report.checks = []; };
const rejectedDeletion = report => { report.cleanup.bridgeDeletionAcknowledged = false; };
const remainingProcess = report => { report.remainingNamespaceProcesses = report.cleanup.remainingNamespaceProcesses = 1; };
const conflictingExit = report => { report.daemonResult.terminationSignal = 'SIGTERM'; };
const contradictoryReports = [
  ['incomplete PASS', incomplete],
  ['duplicate phase', report => { report.checks[1] = report.checks[2]; }],
  ['invalid current phase', report => { report.phase = 'owned_bridge'; }],
  ['failed deletion', rejectedDeletion],
  ['missing deletion acknowledgement', report => { report.cleanup.bridgeDeletionAcknowledged = null; }],
  ['missing absence', report => { report.cleanup.bridgeAbsenceReadback = null; }],
  ['changed topology', report => { report.cleanup.bridgeTopologyUnchanged = false; }],
  ['pre-delete drift with acknowledged deletion', report => { report.cleanup.bridgePreDeleteTopologyUnchanged = false; }],
  ['missing pre-delete observation with acknowledged deletion', report => { report.cleanup.bridgePreDeleteTopologyUnchanged = null; }],
  ['remaining processes', remainingProcess],
  ['unknown remaining processes', report => { report.remainingNamespaceProcesses = report.cleanup.remainingNamespaceProcesses = null; }],
  ['exit code and signal', conflictingExit],
  ['daemon never ready', report => { report.daemonResult.readinessEstablished = false; }],
  ['ready without timing', report => { report.daemonResult.elapsedMs = null; }],
  ['daemon acknowledgement without exit', report => { report.daemonResult.nativeExit = null; }],
  ['pending and verified ownership', report => { report.bridgePending = true; }],
  ['deleted without ownership', report => { report.bridgeOwned = false; }],
  ['attached port and deletion', report => { report.cleanup.bridgePortCount = 1; }],
  ['unresolved native operation', report => { report.unresolvedNative = true; }],
  ['observer exit disagrees with completion', report => { report.stagingExit = 2; }],
  ['missing acquisition proof', report => { delete report.acquisition; }],
  ['changed acquisition inventory', report => { report.acquisition.archives = ['docker']; }],
  ['invalid observer packet inventory', report => { report.observerPacket.files = {}; }],
  ['unexpected report field', report => { report.daemonStderr = rawMarker; }],
  ['raw diagnostic field', report => { report.daemonResult.stderr = rawMarker; }],
];

test('contradictory producer records reject before packet construction', () => {
  for (const [label, mutate] of contradictoryReports) {
    const report = completeReport();
    mutate(report);
    assert.throws(() => r5.sealReport(report, null, null, null, admittedUtilities, () => assert.fail('packet constructed')),
      /producer_state_invalid/, label);
  }
});

test('invalid resource and utility measurements cannot reach the packet builder', () => {
  for (const [label, mutate] of [
    ['reviewed payload', report => {
      report.resources = { availableMiB: '2600', freeMiB: -1 };
      report.hostUtilities['/usr/sbin/ip'] = 'invalid';
    }],
    ['string memory', report => { report.resources.availableMiB = '2600'; }],
    ['negative disk', report => { report.resources.freeMiB = -1; }],
    ['unsafe integer', report => { report.resources.availableMiB = Number.MAX_SAFE_INTEGER + 1; }],
    ['fractional disk', report => { report.beforeDaemon.freeMiB = 11000.5; }],
    ['low RAM admitted', report => { report.afterAcquisition.availableMiB = 2367; }],
    ['low disk admitted', report => { report.beforeDaemon.freeMiB = 10239; }],
    ['missing disk', report => { delete report.resources.freeMiB; }],
    ['extra resource field', report => { report.beforeDaemon.raw = rawMarker; }],
    ['missing after-acquisition observation', report => { delete report.afterAcquisition; }],
    ['premature daemon observation', report => {
      Object.assign(report, { phase: 'private_mounts', checks: ['dependency_acquisition'], status: 'HOLD',
        assertion: 'private_mounts', stagingExit: 2, bridgeOwned: false, unresolvedNative: false,
        daemonResult: { failureCategory: null, nativeExit: null, terminationSignal: null, elapsedMs: null, readinessEstablished: null },
        cleanup: { ...report.cleanup, daemonExitAcknowledged: null, bridgeIdentityMatch: null,
          bridgePortCount: null, bridgePreDeleteTopologyUnchanged: null, bridgeDeletionAcknowledged: null,
          bridgeAbsenceReadback: null, bridgeTopologyUnchanged: null },
        diagnostic: { phase: 'private_mounts', assertion: 'private_mounts', category: 'operation', nativeExit: null,
          elapsedMs: null, childAssertion: null },
      });
      delete report.imageCount;
      delete report.observerPacket;
    }],
    ['missing pre-daemon observation', report => { delete report.beforeDaemon; }],
    ['null pre-daemon observation', report => { report.beforeDaemon = null; }],
    ['missing utilities', report => { delete report.hostUtilities; }],
    ['missing setpriv', report => { delete report.hostUtilities['/usr/bin/setpriv']; }],
    ['extra utility', report => { report.hostUtilities['/usr/bin/other'] = 'a'.repeat(64); }],
    ['malformed ip digest', report => { report.hostUtilities['/usr/sbin/ip'] = 'invalid'; }],
    ['unadmitted ip digest', report => { report.hostUtilities['/usr/sbin/ip'] = 'a'.repeat(64); }],
    ['unadmitted mount digest', report => { report.hostUtilities['/usr/bin/mount'] = 'a'.repeat(64); }],
  ]) {
    const report = completeReport();
    mutate(report);
    assert.throws(() => r5.sealReport(report, null, null, null, admittedUtilities, () => assert.fail('packet constructed')),
      /producer_state_invalid/, label);
  }
});

test('utility digests bind the actual admission and the approved alias pins', () => {
  const unpinnedAlias = structuredClone(admittedUtilities);
  unpinnedAlias['/usr/sbin/ip'].digest = 'a'.repeat(64);
  const report = completeReport();
  report.hostUtilities = utilityObservation(unpinnedAlias);
  assert.throws(() => projected(report, unpinnedAlias), /producer_state_invalid/);
  // The approved R3 regular-file branch binds the particular admitted file.
  const regular = structuredClone(unpinnedAlias);
  regular['/usr/sbin/ip'].executable = '/usr/sbin/ip';
  assert.equal(projected(report, regular).status, 'PASS');
  assert.throws(() => projected(report, {}), /producer_state_invalid/);
});

test('admission failure requires truthful resource thresholds and canonical utility diagnostics', () => {
  const report = completeReport();
  Object.assign(report, {
    status: 'HOLD', assertion: 'resource_admission', stagingExit: 2, checks: [], bridgeOwned: false,
    diagnostic: { phase: 'admission', assertion: 'resource_admission', category: 'operation',
      nativeExit: null, elapsedMs: null, childAssertion: null,
      resources: { requiredMiB: 2368, observedMiB: 0, requiredDiskMiB: 10240, observedDiskMiB: 12000 } },
    daemonResult: { failureCategory: null, nativeExit: null, terminationSignal: null, elapsedMs: null, readinessEstablished: null },
    cleanup: { daemonExitAcknowledged: null, bridgeIdentityMatch: null, bridgePortCount: null, bridgePreDeleteTopologyUnchanged: null,
      bridgeDeletionAcknowledged: null, bridgeAbsenceReadback: null, bridgeTopologyUnchanged: null,
      remainingNamespaceProcesses: 0, settlement: 'confirmed' },
  });
  for (const field of ['phase', 'observerPacket', 'imageCount', 'acquisition', 'resources', 'hostUtilities',
    'afterAcquisition', 'beforeDaemon']) delete report[field];
  assert.equal(projected(report).status, 'HOLD');
  for (const changed of [{ observedMiB: -1 }, { observedDiskMiB: '2000' }, { requiredDiskMiB: 4000 },
    { observedMiB: 2600 }, { extra: 10 }]) {
    const invalid = structuredClone(report);
    Object.assign(invalid.diagnostic.resources, changed);
    assert.throws(() => projected(invalid), /producer_state_invalid/);
  }
  report.assertion = report.diagnostic.assertion = 'host_utility_readable';
  report.resources = resourceObservation();
  delete report.diagnostic.resources;
  report.diagnostic.utility = r4.hostDiagnostics.sanitizeUtility({
    expectedPath: '/usr/sbin/ip', actualFileType: 'unavailable', uid: null, mode: null, failedCondition: 'readable',
  });
  assert.equal(projected(report).status, 'HOLD');
  for (const changed of [{ uid: '0' }, { mode: '0999' }, { extra: rawMarker }, { expectedPath: '/usr/bin/wrong' },
    { failedCondition: 'root_owner' }]) {
    const invalid = structuredClone(report);
    Object.assign(invalid.diagnostic.utility, changed);
    assert.throws(() => projected(invalid), /producer_state_invalid/);
  }
  delete report.diagnostic.utility;
  assert.throws(() => projected(report), /producer_state_invalid/);
});

test('negative control reproduces encrypted contradictory PASS when the producer gate is bypassed', () => {
  const key = crypto.createPublicKey({ key: {
    kty: 'RSA', n: Buffer.alloc(384, 0xa7).toString('base64url'), e: 'AQAB',
  }, format: 'jwk' });
  const pem = Buffer.from(key.export({ type: 'spki', format: 'pem' }));
  const pemHash = r4.sha(pem);
  const spkiHash = r4.sha(key.export({ type: 'spki', format: 'der' }));
  const staging = loadTestCopy(require.resolve('./stage-c-linux-staging.cjs'), source => source
    .replace(/const pemSha='[a-f0-9]{64}';/, "const pemSha='" + pemHash + "';")
    .replace(/const spkiSha='[a-f0-9]{64}';/, "const spkiSha='" + spkiHash + "';"));
  const mutant = loadTestCopy(require.resolve('./stage-c-linux-bootstrap-r5.cjs'), source =>
    source.replace('  verifyReport(report, admittedUtilities);', ''));
  const run = { repository: 'appmeshach/myapp-backend', commit: 'a'.repeat(40), runId: '53079242905', runAttempt: '1' };
  const approved = 'b'.repeat(64);
  const invalid = completeReport();
  for (const mutate of [incomplete, rejectedDeletion, remainingProcess, conflictingExit]) mutate(invalid);
  const validPacket = r5.sealReport(completeReport(), pem, run, approved, admittedUtilities, staging.packet);
  staging.verifyPacket(validPacket, staging.sha(validPacket['integrity.json']), pem, run, approved);
  assert.throws(() => r5.sealReport(invalid, pem, run, approved, admittedUtilities, staging.packet), /producer_state_invalid/);
  const invalidPacket = mutant.sealReport(invalid, pem, run, approved, admittedUtilities, staging.packet);
  staging.verifyPacket(invalidPacket, staging.sha(invalidPacket['integrity.json']), pem, run, approved);

  const withoutObservations = loadTestCopy(require.resolve('./stage-c-linux-bootstrap-r5.cjs'), source =>
    source.replace('  verifyObservations(report, phase, admittedUtilities, requireState);', ''));
  const malformed = completeReport();
  malformed.resources = { availableMiB: '2600', freeMiB: -1 };
  malformed.hostUtilities['/usr/sbin/ip'] = 'invalid';
  assert.throws(() => r5.sealReport(malformed, pem, run, approved, admittedUtilities, staging.packet), /producer_state_invalid/);
  const malformedPacket = withoutObservations.sealReport(malformed, pem, run, approved, admittedUtilities, staging.packet);
  staging.verifyPacket(malformedPacket, staging.sha(malformedPacket['integrity.json']), pem, run, approved);
});

test('closed diagnostics survive approved encryption with a synthetic public-only recipient', async () => {
  const fixture = daemonFixture();
  const drained = once(fixture.child.stderr, 'end');
  fixture.child.stderr.end('unexpected diagnostic ' + rawMarker);
  fixture.child.exitCode = 2;
  await drained;
  await assert.rejects(r5.waitForDaemon(fixture.daemon, { ...fixture, signal: new AbortController().signal }), /daemon_early_exit/);
  const diagnostics = {
    daemonResult: r5.daemonResult(fixture.daemon),
    cleanup: await cleanupFixture({ ...fixture, deletionError: true }).result,
  };
  assert.deepEqual(Object.keys(diagnostics.daemonResult), [
    'failureCategory', 'nativeExit', 'terminationSignal', 'elapsedMs', 'readinessEstablished',
  ]);
  assert.deepEqual(Object.keys(diagnostics.cleanup), [
    'daemonExitAcknowledged', 'bridgeIdentityMatch', 'bridgePortCount', 'bridgePreDeleteTopologyUnchanged', 'bridgeDeletionAcknowledged', 'bridgeAbsenceReadback',
    'bridgeTopologyUnchanged', 'remainingNamespaceProcesses', 'settlement',
  ]);
  const plaintext = r4.json(diagnostics);
  assert.doesNotMatch(plaintext.toString(), new RegExp(rawMarker));
  assert.match(plaintext.toString(), /"settlement":"unconfirmed"/);
  // This fixture has only a public RSA modulus and exponent. No private key exists in the test.
  const modulus = Buffer.alloc(384, 0xa7);
  const key = crypto.createPublicKey({ key: { kty: 'RSA', n: modulus.toString('base64url'), e: 'AQAB' }, format: 'jwk' });
  const pem = Buffer.from(key.export({ type: 'spki', format: 'pem' }));
  const pins = { pemSha256: r4.sha(pem), spkiSha256: r4.sha(key.export({ type: 'spki', format: 'der' })) };
  const sealed = encryptEnvelope(plaintext, pem, pins.pemSha256);
  assert.doesNotMatch(sealed.toString(), /daemonResult|test-only-private-sentinel/);
  assert.ok(envelope(sealed, pem, pins));
});

test('R5 verifies its external package and sends only the approved R4 digest to the acquisition child', () => {
  const packageBytes = fs.readFileSync(path.join(__dirname, 'stage-c-linux-daemon-fix-package.json'));
  assert.equal(r5.verify(r4.sha(packageBytes)).runtimeAuthorized, false);
  assert.throws(() => r5.verify('0'.repeat(64)), /daemon_fix_package_digest/);
  const p = { work: '/private/work', node: '/private/node' };
  const child = r5.acquisition(p, { APPROVED_BOOTSTRAP_SHA256: 'x', UNRELATED: rawMarker }, 1001, 1002);
  assert.equal(path.basename(child.args.at(-3)), 'stage-c-linux-bootstrap-r4.cjs');
  assert.equal(child.args.at(-2), 'acquire');
  assert.equal(child.args.at(-1), child.env.APPROVED_BOOTSTRAP_SHA256);
  assert.equal(child.args.at(-1), '42032b347484b54294d7cba160ded958856cc52879330c57d91fd4b7efbd1e08');
  assert.equal(child.env.UNRELATED, undefined);
  const source = fs.readFileSync(path.join(__dirname, 'stage-c-linux-bootstrap-r5.cjs'), 'utf8');
  assert.match(source, /\['session', 'confirm'\]\.includes\(args\[0\]\)/);
  assert.match(source, /sealReport\(report, pem, ctx, approved, admittedUtilities\)/);
  assert.match(source, /\['--host', 'unix:\/\/\/var\/run\/docker\.sock', 'version'/);
  assert.doesNotMatch(source, /entry\.main|\.sql['"]|INSERT INTO|acquireClaim|deployment|link', 'set', 'dev', 'eth0'/i);
});
