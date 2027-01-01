'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const r4 = require('./stage-c-linux-bootstrap-r4.cjs');
const r5 = require('./stage-c-linux-bootstrap-r5.cjs');

const sourceName = 'stage-c-linux-bootstrap-r5.cjs';
const baselinePath = path.join(__dirname, sourceName);
const baseline = fs.readFileSync(baselinePath, 'utf8');
const delta = path.join(__dirname, 'stage-c-linux-r5-image-diagnostic.patch');
const readJSON = file => JSON.parse(fs.readFileSync(path.join(__dirname, file)));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pins = readJSON('stage-c-linux-prerequisites.json');
const profile = readJSON('stage-c-linux/runner-profile.json');
const paths = { node: '/synthetic/stage-c/node/bin/node', work: '/synthetic/stage-c' };
const order = ['database', 'storageInitializer', 'authInitializer', 'auth', 'postgrest', 'edge'];
const calls = r4.commandPlan(paths, pins).images;
const env = r4.cleanEnv(paths, {
  DOCKER_HOST: 'synthetic_wrong_host', DOCKER_CONTEXT: 'synthetic_wrong_context',
  DOCKER_CONFIG: 'synthetic_wrong_config', DOCKER_TLS_VERIFY: '1', DOCKER_DEFAULT_PLATFORM: 'linux/arm64',
  HTTPS_PROXY: 'synthetic_proxy', DOCKER_AUTH_CONFIG: 'synthetic_auth', DOCKER_API_VERSION: '1.12',
});

function applyInFixture() {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'belt-r5-image-delta-test-'));
  try {
    const destination = path.join(root, 'development', sourceName);
    fs.mkdirSync(path.dirname(destination));
    fs.copyFileSync(baselinePath, destination);
    const applied = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=error-all', '--', delta], {
      cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(applied.error);
    assert.equal(applied.status, 0, applied.stderr);
    return fs.readFileSync(destination, 'utf8').replace(/\r\n/g, '\n');
  } finally {
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true });
  }
}

const candidate = applyInFixture();
const reviewed = new Module(baselinePath, module);
reviewed.filename = baselinePath;
reviewed._compile(candidate + '\nmodule.exports.imageFailure = imageFailure;\n', baselinePath);
const { imageFailure, sealReport } = reviewed.exports;

test('uses the unchanged approved six-image inventory and Docker 29.10.2 pull command', () => {
  r5.verify('0b9869cf49d507e71fd9cac6c7f696e6a45d8cb683e495d6aecc02612fec7809');
  const pinnedSources = [
    [sourceName, '1c0116f7efbf2666ac79c7f600c1af31f4d96a2cf74686858510c687f5fcc094'],
    ['stage-c-linux-prerequisites.json', '05bd0fcf819595f5573a643e241b9d9177b7306edba605fc8dcf2f09faaa3b8e'],
    ['stage-c-linux/source-allowlist.json', '1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe'],
    ['stage-c-linux-bootstrap-r4.cjs', 'becbb5cf3bff950c78b1ad13bf91b781755bc6d7ea72aa1f55676cb3e81e6a20'],
    ['stage-c-noble-ip-utility.cjs', '9721403bce40658e7777386ba109436f385fbd44ab794b5a438afb52f267ccb4'],
  ];
  for (const [file, expected] of pinnedSources) assert.equal(sha(fs.readFileSync(path.join(__dirname, file))), expected);
  const allowlist = readJSON('stage-c-linux/source-allowlist.json');
  const profilePin = [...allowlist.files, ...allowlist.reviewFiles]
    .find(row => row.path === 'development/stage-c-linux/runner-profile.json');
  assert.equal(sha(fs.readFileSync(path.join(__dirname, 'stage-c-linux/runner-profile.json'))), profilePin.sha256);
  assert.equal(pins.tools.docker.version, '29.10.2');
  assert.equal(profile.tools.docker.version, '29.10.2');
  assert.equal(pins.tools.docker.members[0].sha256, 'ba6d228b6ef3e1d9e2c57c489d499c8679a32079578cf411a1da70c100d38968');
  assert.deepEqual(calls.map(call => call.name), order);
  assert.equal(calls[0].args.at(-1),
    'public.ecr.aws/supabase/postgres@sha256:0450166354dc9c1d25f0322ac8b580774d4fb0184d2b087f6e4fe9499c66cf53');
  for (const { name, file, args, timeoutMs } of calls) {
    const { indexSha256, linuxAmd64ManifestSha256, configSha256 } = pins.images[name];
    const reference = profile.images[name].registryManifest;
    assert.match(reference, /^(?:public\.ecr\.aws|ghcr\.io)\/[a-z0-9/-]+@sha256:[a-f0-9]{64}$/);
    assert.ok(reference.endsWith('@sha256:' + indexSha256));
    assert.match(linuxAmd64ManifestSha256, /^[a-f0-9]{64}$/);
    assert.match(configSha256, /^[a-f0-9]{64}$/);
    assert.equal(file, '/usr/bin/docker');
    assert.deepEqual(args, ['--host', pins.tools.docker.endpoint, 'pull', '--platform', 'linux/amd64', reference]);
    assert.equal(timeoutMs, 180000);
  }
});

test('preserves the filtered client environment, private daemon socket, and bridge-only daemon config', () => {
  assert.deepEqual(Object.keys(env), ['PATH', 'HOME', 'TMPDIR', 'LANG', 'DOCKER_CONFIG']);
  assert.equal(env.DOCKER_CONFIG, path.join(paths.work, 'docker-client'));
  assert.equal(env.HOME, path.join(paths.work, 'home'));
  assert.equal(env.TMPDIR, paths.work);
  assert.match(candidate, /\['run', '\/run'\]/);
  assert.ok(candidate.includes("fs.realpathSync('/var/run') === '/run'"));
  assert.ok(candidate.includes("['/run/docker.sock', '/run/docker.pid', '/run/containerd/containerd.sock']"));
  const owned = { name: 'belt0123456789', cidr: '192.168.251.1/24' };
  assert.deepEqual(reviewed.exports.daemonConfig(owned), r5.daemonConfig(owned));
  assert.equal(reviewed.exports.daemonConfig(owned)['max-download-attempts'], 1);
});

test('classifies only fixed signatures and omits Docker text, responses, credentials and paths', () => {
  for (const [sample, category] of [
    ['unknown flag: --synthetic', 'cli_syntax'],
    ['invalid reference format', 'cli_syntax'],
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'private_socket'],
    ['dial unix /run/docker.sock: connect: permission denied', 'private_socket'],
    ['error getting credentials - err: synthetic_credential_secret', 'credential_helper'],
    ['Error response from daemon: no matching manifest for linux/amd64 in the manifest list entries', 'platform'],
    ['failed commit on ref: unexpected commit digest', 'digest'],
    ['Head "https://public.ecr.aws/v2/synthetic": dial tcp: lookup public.ecr.aws: no such host', 'registry'],
    ['synthetic arbitrary output with no known problem', 'unknown'],
    ['dial unix /tmp/foreign.sock: connect: permission denied', 'unknown'],
    ['no matching manifest for linux/amd64\nmanifest unknown', 'unknown'],
    ['', 'unknown'],
  ]) {
    const result = imageFailure('database', 0, Buffer.from(sample));
    assert.deepEqual(result, { image: 'database', completedPulls: 0, category });
    assert.ok(!JSON.stringify(result).includes('synthetic'));
  }
  assert.equal(imageFailure('database', 0, Buffer.from('manifest unknown\n' + 'x'.repeat(8200))).category, 'unknown');
});

test('registry attribution requires an approved request endpoint or a registry-specific protocol error', () => {
  const samples = [
    ['failed to register layer: /var/lib/containerd/snapshots/17: permission denied: mkdir', 'unknown'],
    ['local containerd request to http://127.0.0.1:5000: unexpected HTTP status 503', 'unknown'],
    ['failed to resolve reference: unexpected HTTP status 429', 'unknown'],
    ['denied: requested access to the resource is denied', 'unknown'],
    ['unauthorized: permission denied', 'unknown'],
    ['failed to resolve image ghcr.io/supabase/cli/auth: unexpected HTTP status 503', 'unknown'],
    ['Head "https://ghcr.io.invalid/v2/synthetic": unexpected HTTP status 503', 'unknown'],
    ['Head "https://public.ecr.aws@localhost/v2/synthetic": unexpected HTTP status 503', 'unknown'],
    ['unexpected status from HEAD request to https://ghcr.io/v2/synthetic: 503 Service Unavailable', 'registry'],
    ['Get "https://public.ecr.aws/v2/synthetic": dial tcp: lookup public.ecr.aws: no such host', 'registry'],
    ['Error response from daemon: manifest unknown', 'registry'],
    ['Error response from daemon: blob unknown', 'registry'],
    ['Error response from daemon: toomanyrequests: rate exceeded', 'registry'],
  ];
  assert.deepEqual(samples.map(([message]) => imageFailure('database', 0, Buffer.from(message)).category),
    samples.map(([, category]) => category));
});

test('rejects incidental registry text and recognizes standalone request or protocol failures', () => {
  const samples = [
    ['Error response from daemon: failed to open /var/lib/containerd/manifest_unknown: permission denied', 'unknown'],
    ['Error response from daemon: local snapshot write failed after successful GET "https://ghcr.io/v2/synthetic": permission denied', 'unknown'],
    ['local snapshot error: previous request was \'Head "https://ghcr.io/v2/synthetic": dial tcp: lookup ghcr.io: no such host\'', 'unknown'],
    ['local permission denied: "manifest unknown"', 'unknown'],
    ['manifest_unknown: open /var/lib/containerd/image: permission denied', 'unknown'],
    ['Get "https://ghcr.io/v2/synthetic": 200 OK\nfailed to write snapshot: permission denied', 'unknown'],
    ['Head "https://ghcr.io/v2/synthetic": dial tcp: lookup ghcr.io: no such host\nfailed to write snapshot: permission denied', 'unknown'],
    ['unexpected status from GET request to https://ghcr.io/v2/synthetic: 200 OK', 'unknown'],
    ['Get "https://ghcr.io/v2/synthetic": snapshot write failed: permission denied', 'unknown'],
    ['containerd unexpected HTTP status 503 for image ghcr.io/synthetic', 'unknown'],
    ['Error response from daemon: failed to resolve reference "ghcr.io/synthetic": failed to do request: Head "https://ghcr.io/v2/synthetic": dial tcp: lookup ghcr.io: no such host', 'registry'],
    ['Error response from daemon: unexpected status from HEAD request to https://public.ecr.aws/v2/synthetic: 503 Service Unavailable', 'registry'],
    ['Error response from daemon: manifest unknown: manifest unknown', 'registry'],
    ['Error response from daemon: toomanyrequests: rate exceeded', 'registry'],
  ];
  assert.deepEqual(samples.map(([message]) => imageFailure('database', 0, Buffer.from(message)).category),
    samples.map(([, category]) => category));
});

test('registry attribution rejects competing, cached and truncated stderr context', () => {
  const local = 'Error response from daemon: open /var/lib/containerd/snapshot: permission denied';
  const protocol = 'manifest unknown';
  const request = 'Head "https://ghcr.io/v2/synthetic": dial tcp: lookup ghcr.io: no such host';
  const classify = message => imageFailure('database', 0, Buffer.from(message)).category;
  const competing = [
    local + '\nCached diagnostic from an earlier pull:\n' + protocol,
    local + '\nCached diagnostic from an earlier pull:\n' + request,
    local + '\r\n' + protocol,
    request + '\n' + local,
    protocol + '\n' + local,
    local + '\nCached diagnostic: ' + 'x'.repeat(8200) + '\n' + protocol,
    local + '\nCached diagnostic: ' + 'x'.repeat(8200) + '\n' + request,
  ];
  assert.deepEqual(competing.map(classify), competing.map(() => 'unknown'));
  assert.equal(classify(protocol + '\n'), 'registry');
  assert.equal(classify(request + '\r\n\r\n'), 'registry');
});

// Exercise the actual changed invoke/loop/catch statements with a fake bounded
// child. The rest of session() is unreachable in this fixture.
function acquisition(failAt, stderr, failure = 'exit') {
  const text = (first, last) => {
    const begin = candidate.indexOf(first);
    const end = candidate.indexOf(last, begin + 1);
    assert.ok(begin >= 0 && end > begin);
    return candidate.slice(begin, end);
  };
  const invoke = text('  const invoke = async', '  const step = async');
  const loop = text("    await step('six_image_acquisition'", "    await step('read_only_observer'");
  const evidence = text('    report.diagnostic = {', '    r4.hostDiagnostics.attachUtility');
  const capture = new Function('r4', 'pins', 'p', 'safeEnv', 'runNative', 'imageFailure', `
    return (async () => {
      const report = { phase: 'six_image_acquisition' };
      const helpers = {};
      const ipFile = '/usr/sbin/ip';
      const controller = new AbortController();
      const acquisitionAssertions = new Set();
      const check = () => { throw Error('unexpected ip check'); };
      let unresolvedNative = false;
      ${invoke}
      const step = (_name, operation) => operation();
      try {
        ${loop}
      } catch (error) {
        report.assertion = error.assertion ?? 'six_image_acquisition';
        ${evidence}
      }
      return report;
    })();
  `);
  const observed = [];
  let admissionChecks = 0;
  const mock = { ...r4, resource: work => {
    assert.equal(work, paths.work);
    admissionChecks++;
  }, hostExecutable: file => file };
  const runNative = async (file, args, options) => {
    assert.equal(options.env, env);
    assert.equal(options.timeoutMs, 180000);
    assert.equal(options.maxBytes, 1048576);
    const index = observed.push({ file, args }) - 1;
    if (index === failAt && failure === 'timeout') {
      throw Object.assign(Error('synthetic timeout'), { code: 'ETIMEDOUT', settled: true });
    }
    const signal = index === failAt && failure === 'signal' ? 'SIGTERM' : null;
    return { exitCode: signal === null ? Number(index === failAt) : null, signal, elapsedMs: 15,
      stdout: Buffer.from('synthetic_stdout_must_not_escape'), stderr: Buffer.from(stderr) };
  };
  return capture(mock, pins, paths, env, runNative, imageFailure).then(report => {
    assert.equal(admissionChecks, observed.length);
    assert.deepEqual(observed, calls.slice(0, observed.length).map(({ file, args }) => ({ file, args })));
    return { report, observed };
  });
}

test('seals all six failing operation positions and preserves stop-on-first-failure behavior', async () => {
  for (const [failed, image] of order.entries()) {
    const { report, observed } = await acquisition(failed, 'Error response from daemon: manifest unknown');
    assert.equal(observed.length, failed + 1);
    assert.equal(report.imageCount, undefined);
    assert.equal(report.diagnostic.nativeExit, 1);
    assert.equal(report.diagnostic.elapsedMs, 15);
    assert.equal(report.diagnostic.childAssertion, null);
    assert.deepEqual(report.diagnostic.imagePull, { image, completedPulls: failed, category: 'registry' });
    assert.deepEqual(captureSealed(heldReport(report.diagnostic)).diagnostic.imagePull, report.diagnostic.imagePull);
    assert.ok(!JSON.stringify(report).includes('synthetic'));
  }
  const timedOut = await acquisition(2, '', 'timeout');
  assert.equal(timedOut.observed.length, 3);
  assert.equal(timedOut.report.diagnostic.category, 'timeout');
  assert.equal(timedOut.report.diagnostic.imagePull, undefined);
  const success = await acquisition(-1, '');
  assert.equal(success.observed.length, 6);
  assert.equal(success.report.imageCount, 6);
  assert.equal(success.report.diagnostic, undefined);
});

function heldReport(diagnostic) {
  const resource = { availableMiB: 15039, freeMiB: 80000 };
  const utility = 'a'.repeat(64);
  return {
    schema: 'BELT_LINUX_BOOTSTRAP_V2', scope: 'pinned_dependency_acquisition_only',
    pricingCertified: false, runtimeGranted: false,
    status: 'HOLD', assertion: diagnostic.assertion, phase: 'six_image_acquisition',
    checks: ['dependency_acquisition', 'private_mounts', 'owned_bridge', 'private_daemon'], stagingExit: 2,
    diagnostic, resources: resource, afterAcquisition: resource, beforeDaemon: resource,
    hostUtilities: { '/usr/bin/setpriv': utility, '/usr/bin/mount': utility, '/usr/sbin/ip': utility },
    acquisition: {
      status: 'PASS', scope: 'pinned_dependency_acquisition_only', pricingCertified: false,
      runtimeGranted: false, archives: ['node', 'deno', 'docker'], cacheFiles: 115, npmScriptsExecuted: false,
    },
    daemonResult: { failureCategory: null, nativeExit: 0, terminationSignal: null, elapsedMs: 15, readinessEstablished: true },
    bridgePending: false, bridgeOwned: true, unresolvedNative: false, remainingNamespaceProcesses: 0, settlement: 'confirmed',
    cleanup: {
      daemonExitAcknowledged: true, bridgeIdentityMatch: true, bridgePortCount: 0, bridgePreDeleteTopologyUnchanged: true,
      bridgeDeletionAcknowledged: true, bridgeAbsenceReadback: true, bridgeTopologyUnchanged: true,
      remainingNamespaceProcesses: 0, settlement: 'confirmed',
    },
  };
}

function captureSealed(report, packet = value => value) {
  const admitted = Object.fromEntries(Object.entries(report.hostUtilities).map(([file, digest]) =>
    [file, { executable: file, digest }]));
  return sealReport(report, null, null, null, admitted, packet);
}

test('imagePull requires a measured native result and preserves a null exit for signal termination', async () => {
  const { report: fromExit } = await acquisition(0, 'manifest unknown');
  const { report: fromSignal } = await acquisition(0, '', 'signal');
  assert.equal(captureSealed(heldReport(fromExit.diagnostic)).diagnostic.nativeExit, 1);
  const signal = captureSealed(heldReport(fromSignal.diagnostic));
  assert.equal(signal.diagnostic.nativeExit, null);
  assert.equal(signal.diagnostic.elapsedMs, 15);
  assert.equal(signal.diagnostic.imagePull.category, 'unknown');
  assert.equal(captureSealed(heldReport({ ...fromExit.diagnostic, elapsedMs: 0 })).diagnostic.elapsedMs, 0);
  assert.equal(captureSealed(heldReport({ ...fromSignal.diagnostic, category: 'cancelled' })).diagnostic.category, 'cancelled');

  const { report: fromTimeout } = await acquisition(2, '', 'timeout');
  assert.equal(captureSealed(heldReport(fromTimeout.diagnostic)).diagnostic.imagePull, undefined);
  for (const diagnostic of [
    { ...fromTimeout.diagnostic, assertion: 'native_result', imagePull: fromExit.diagnostic.imagePull },
    { ...fromTimeout.diagnostic, imagePull: fromExit.diagnostic.imagePull },
    { ...fromExit.diagnostic, category: 'timeout' },
    { ...fromExit.diagnostic, elapsedMs: null },
    { ...fromSignal.diagnostic, elapsedMs: null },
    { ...fromExit.diagnostic, elapsedMs: -1 },
    { ...fromExit.diagnostic, elapsedMs: '15' },
    { ...fromExit.diagnostic, nativeExit: 0 },
  ]) {
    assert.throws(() => captureSealed(heldReport(diagnostic), () => assert.fail('invalid report sealed')),
      /producer_state_invalid/);
  }
});

test('requires the closed image diagnostic at the existing producer seal boundary and preserves HOLD', async () => {
  const { report: captured } = await acquisition(2, 'error getting credentials - err: synthetic_hidden');
  const report = heldReport(captured.diagnostic);
  const out = captureSealed(report);
  assert.equal(out.status, 'HOLD');
  assert.equal(out.cleanup.settlement, 'confirmed');
  assert.deepEqual(out.diagnostic.imagePull, { image: 'authInitializer', completedPulls: 2, category: 'credential_helper' });
  assert.ok(!JSON.stringify(out).includes('synthetic_hidden'));
  for (const change of [
    copy => { delete copy.diagnostic.imagePull; },
    copy => { copy.diagnostic.imagePull.image = 'database'; },
    copy => { copy.diagnostic.imagePull.completedPulls = 6; },
    copy => { copy.diagnostic.imagePull.category = ['registry']; },
    copy => { copy.diagnostic.imagePull.category = 'synthetic_unknown_string'; },
    copy => { copy.diagnostic.imagePull.stderr = 'raw synthetic text'; },
    copy => { copy.imageCount = 6; },
    copy => { copy.status = 'PASS'; },
    copy => { copy.phase = 'private_daemon'; copy.diagnostic.phase = 'private_daemon'; copy.checks.pop(); },
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => captureSealed(copy, () => assert.fail('invalid report sealed')),
      /producer_state_invalid/);
  }
});
