'use strict';

// Staging-only R7 session. The externally approved R4 acquisition entry is reused verbatim.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { setTimeout: pause } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const r4 = require('./stage-c-linux-bootstrap-r4.cjs');
const { check, plain, sha } = r4;
const stage = require('./stage-c-linux-staging.cjs');
let registrySubtype = require.main === module ? undefined : require('./stage-c-linux-postgres-registry-subtype.cjs');

const root = path.resolve(__dirname, '..');
const r4Package = '42032b347484b54294d7cba160ded958856cc52879330c57d91fd4b7efbd1e08';
const r4Integration = '0b1406dc9bcec1c13fefae435ee8db0981557b99d12ad928216fdc47756f90cb';
const observerPackage = 'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886';
const nativeSource = 'supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/native-command.mjs';
const packetNames = ['evidence.sealed.json', 'integrity.json'];
const ipFile = '/usr/sbin/ip';
const approvedIpDigests = require('./stage-c-linux-ip-fix-package.json').packageEvidence.iproute2
  .map(item => item.executableSha256);
const daemonFile = '/usr/bin/dockerd';
const signals = new Set(Object.keys(require('node:os').constants.signals));
const diagnosticLimit = 8192;
const imageOrder = ['database', 'storageInitializer', 'authInitializer', 'auth', 'postgrest', 'edge'];
const registryEndpoint = String.raw`https://(?:public\.ecr\.aws|ghcr\.io)(?:/[^"'\s]*)?`;
const registryStatus = String.raw`[45]\d{2}(?: [^\r\n]+)?`;
const registryRequest = new RegExp(String.raw`^(?:get|head|post) "${registryEndpoint}": (.+)$`, 'i');
const registryStatusFailure = new RegExp(
  String.raw`^unexpected status from (?:get|head|post) request to ${registryEndpoint}: ${registryStatus}$`, 'i',
);
const registryHttpFailure = new RegExp(String.raw`^(?:unexpected (?:HTTP )?status(?: code)?:? )?${registryStatus}$`, 'i');
const registryProtocolFailure = /^(?:manifest unknown(?:: (?:manifest unknown|requested image not found))?|blob unknown(?:: blob unknown)?|toomanyrequests: .+)$/i;

function matchesRegistryFailure(line) {
  const error = line.replace(/^(?:error response from daemon: )?(?:failed to pull and unpack image "[^"\s]+": )?(?:failed to resolve reference "[^"\s]+": )?(?:failed to do request: )?/i, '');
  if (registryProtocolFailure.test(error) || registryStatusFailure.test(error)) return true;
  const request = registryRequest.exec(error);
  if (!request) return false;
  const reason = request[1];
  return registryHttpFailure.test(reason) ||
    /^(?:dial (?:tcp|udp)|(?:read|write) tcp)\b.*: (?:no such host|i\/o timeout|connection refused|connection reset by peer|network is unreachable|no route to host|broken pipe|server misbehaving)$/i.test(reason) ||
    /^(?:(?:net\/http: )?TLS handshake timeout|context deadline exceeded|(?:unexpected )?EOF|(?:tls: failed to verify certificate: )?x509: .+)$/i.test(reason);
}

const imageFailurePatterns = {
  cli_syntax: /^(?:docker: )?(?:unknown (?:flag|shorthand flag):|invalid reference format\b|(?:'docker pull'|docker pull) requires exactly)/im,
  private_socket: /(?:\bcannot connect to the docker daemon at unix:\/\/\/(?:var\/)?run\/docker\.sock(?=[:\s.]|$)|\bdial unix \/(?:var\/)?run\/docker\.sock:)/i,
  credential_helper: /^error getting credentials(?=[\s:-])/im,
  platform: /\b(?:no matching manifest for linux\/amd64|no match for platform in manifest)\b/i,
  digest: /\b(?:unexpected (?:commit )?digest|(?:digest|checksum) mismatch|failed to verify (?:the )?digest)\b/i,
  registry: { test: matchesRegistryFailure },
};

function imageFailure(image, completedPulls, stderr) {
  const tail = stderr.subarray(Math.max(0, stderr.length - diagnosticLimit)).toString('utf8');
  const firstNewline = tail.indexOf('\n');
  const text = stderr.length <= diagnosticLimit ? tail : firstNewline < 0 ? '' : tail.slice(firstNewline + 1);
  const lines = text.trimEnd().split(/\r\n|[\r\n\u2028\u2029]/);
  // Registry-shaped lines can make the evidence ambiguous without establishing attribution.
  const categories = Object.entries(imageFailurePatterns).filter(([category, signature]) =>
    category === 'registry' ? lines.some(line => signature.test(line)) : signature.test(text));
  const category = categories.length === 1 ? categories[0][0] : 'unknown';
  const completeRecord = stderr.length <= diagnosticLimit && lines.length === 1;
  return { image, completedPulls, category: category === 'registry' && !completeRecord ? 'unknown' : category };
}
const acquisitionAssertions = new Set([
  'bootstrap_gate', 'bootstrap_environment_digest', 'npm_config_package_digest', 'resource_admission',
  'publisher_checksum', 'archive_digest', 'node_archive', 'node_bundle_member', 'tool_inventory',
  'tool_member_missing', 'elf_digest', 'elf_amd64', 'cache_acquisition', 'cache_tree',
  'npm_config_workspace', 'npm_config_ancestry', 'npm_config_file', 'npm_config_file_changed',
  'npm_config_workspace_changed', 'npm_config_collision', 'npm_config_io', 'npm_config_identity',
  'npm_config_alias', 'npm_lock', 'npm_install', 'npm_lock_changed',
]);

function verify(expected) {
  const bytes = plain(path.join(__dirname, 'stage-c-linux-r7-bootstrap-package.json'));
  check(sha(bytes) === expected, 'external_bootstrap_digest');
  const manifest = JSON.parse(bytes);
  check(manifest.schema === 'BELT_LINUX_R7_BOOTSTRAP_V1' && manifest.preparationOnly === true &&
    manifest.runtimeAuthorized === false && manifest.publicationAuthorized === false, 'r7_package_scope');
  const files = ['development/stage-c-linux-bootstrap-r7.cjs', 'development/stage-c-linux-postgres-registry-subtype.cjs'];
  check(JSON.stringify(manifest.files.map(row => row.path)) === JSON.stringify(files), 'r7_package_files');
  for (const row of manifest.files) {
    const source = plain(path.join(root, row.path));
    check(source.length === row.bytes && sha(source) === row.sha256, 'r7_package_source');
  }
  check(manifest.r6PackageSha256 === 'ec7a857cd121f00d29cf6c24a9f7080f647b75411ce31694fe5062bc1d469641' &&
    manifest.acquisitionPackageSha256 === r4Package && manifest.r4IntegrationSha256 === r4Integration, 'r7_parent_binding');
  require('./stage-c-linux-bootstrap-r6.cjs').verify(manifest.r6PackageSha256);
  return manifest;
}

function loadRuntimeRegistrySubtype() {
  const file = path.join(__dirname, 'stage-c-linux-postgres-registry-subtype.cjs');
  const bytes = plain(file);
  check(sha(bytes) === '562ef821b0c605f83f137016a66a93f0214357ffe64dfebdd0253abec67ccb99', 'registry_subtype_digest');
  const compile = require('node:vm').compileFunction(bytes.toString('utf8'), ['require', 'module'], { filename: file });
  const helper = { exports: {} };
  compile(name => {
    check(name === 'node:http', 'registry_subtype_dependency');
    return require(name);
  }, helper);
  return helper.exports;
}

function acquisition(p, env, uid, gid) {
  return r4.acquisitionInvocation(p, { ...env, APPROVED_BOOTSTRAP_SHA256: r4Package }, uid, gid);
}

async function inspectLinks(invoke, independent = false) {
  const links = JSON.parse(await invoke(ipFile, ['-j', '-d', 'link', 'show'], 3000, independent));
  check(Array.isArray(links) && links.length > 0 && links.every(validLink), 'bridge_inventory');
  const names = new Set(links.map(link => link.ifname));
  check(names.size === links.length && new Set(links.map(link => link.ifindex)).size === links.length &&
    links.every(link => !link.master || names.has(link.master)), 'bridge_inventory');
  return links;
}

function validLink(link) {
  return typeof link?.ifname === 'string' && link.ifname.length > 0 &&
    Number.isSafeInteger(link.ifindex) && link.ifindex > 0 &&
    ['master', 'address', 'link_type', 'link'].every(key =>
      !Object.hasOwn(link, key) || (typeof link[key] === 'string' && link[key].length > 0)) &&
    ['link_index', 'link_netnsid'].every(key => !Object.hasOwn(link, key) || Number.isSafeInteger(link[key])) &&
    (!Object.hasOwn(link, 'linkinfo') || (link.linkinfo && typeof link.linkinfo === 'object' &&
      !Array.isArray(link.linkinfo) && ['info_kind', 'info_slave_kind'].every(key =>
        !Object.hasOwn(link.linkinfo, key) || (typeof link.linkinfo[key] === 'string' && link.linkinfo[key].length > 0))));
}

function matchesBridge(link, owned) {
  return link?.ifname === owned.name && link.address === owned.address &&
    link.ifindex === owned.ifindex && link.linkinfo?.info_kind === 'bridge' && !link.master;
}

async function verifyBridge(invoke, owned, beforeAssignment = false) {
  // A family-filtered dump omits links without an address of that family.
  const rows = JSON.parse(await invoke(ipFile, ['-j', '-d', 'address', 'show', 'dev', owned.name], 3000));
  const row = rows?.[0];
  check(Array.isArray(rows) && rows.length === 1 && matchesBridge(row, owned), 'bridge_identity');
  check(Array.isArray(row.flags) && row.flags.includes('UP') === !beforeAssignment, 'bridge_admin_state');
  check(Array.isArray(row.addr_info) && row.addr_info.every(item => ['inet', 'inet6'].includes(item?.family)),
    'bridge_address_inventory');
  const addresses = row.addr_info.filter(item => item.family === 'inet');
  if (beforeAssignment) {
    check(addresses.length === 0, 'bridge_address_occupied');
  } else {
    const [ip, prefix] = owned.cidr.split('/');
    check(addresses.length === 1 && addresses[0].local === ip &&
      addresses[0].prefixlen === Number(prefix) && addresses[0].scope === 'global', 'bridge_address_readback');
  }
}

async function prepareBridge(invoke, env, state) {
  const name = r4.bridgeName(env);
  check(/^belt[a-f0-9]{10}$/.test(name), 'bridge_binding');
  // Supply a locally administered MAC in the exclusive creation command.
  const address = '02:' + name.slice(4).match(/../g).join(':');
  const links = await inspectLinks(invoke);
  check(!links.some(link => link.ifname === name), 'bridge_absent');
  check(!links.some(link => link.address === address), 'bridge_mac_collision');
  const routes = async () => {
    const rows = JSON.parse(await invoke(ipFile, ['-j', '-4', 'route', 'show', 'table', 'all'], 3000));
    check(Array.isArray(rows) && rows.length > 0 && rows.every(row => typeof row?.dst === 'string'), 'bridge_routes');
    return rows;
  };
  const cidr = r4.subnet(await routes());
  state.pending = true;
  await invoke(ipFile, ['link', 'add', 'name', name, 'address', address, 'type', 'bridge'], 3000);
  const link = (await inspectLinks(invoke)).find(item => item.ifname === name);
  const owned = { name, address, ifindex: link?.ifindex, cidr };
  check(matchesBridge(link, owned), 'bridge_created_identity');
  state.owned = owned;
  state.pending = false;
  check(r4.subnet(await routes()) === cidr, 'bridge_subnet_changed');
  await verifyBridge(invoke, owned, true);
  await invoke(ipFile, ['-4', 'address', 'add', cidr, 'dev', name], 3000);
  check(matchesBridge((await inspectLinks(invoke)).find(item => item.ifname === name), owned), 'bridge_identity');
  await invoke(ipFile, ['link', 'set', 'dev', name, 'up'], 3000);
  await verifyBridge(invoke, owned);
  return owned;
}

function daemonConfig(owned) {
  // Preserve the reviewed config options and subnet validation. Moby requires
  // an address on the user-managed device and rejects a simultaneous bip.
  const { bip, ...config } = r4.daemonConfig(owned.name, owned.cidr);
  return config;
}

function daemonCategory(bytes) {
  const text = bytes.toString('utf8');
  if (/mutually exclusive options/i.test(text)) return 'configuration';
  if (/failed to (?:start|dial) containerd\b|could not determine whether the system containerd/i.test(text)) return 'containerd';
  if (/error initializing network controller|error creating default "bridge" network/i.test(text)) return 'network';
  if (/failed to load listeners|can't create unix socket/i.test(text)) return 'socket';
  if (/error initializing graphdriver|failed to .*snapshotter/i.test(text)) return 'storage';
  return 'unknown';
}

function monitorDaemon(child, startedAt) {
  const sample = Buffer.alloc(diagnosticLimit);
  let used = 0;
  let failedToSpawn = false;
  let drained = false;
  child.stdout.resume();
  child.stderr.on('data', chunk => {
    const tail = chunk.subarray(Math.max(0, chunk.length - sample.length));
    const keep = Math.min(used, sample.length - tail.length);
    if (keep > 0) sample.copyWithin(0, used - keep, used);
    tail.copy(sample, keep);
    used = keep + tail.length;
  });
  child.stderr.once('end', () => { drained = true; });
  child.once('error', () => { failedToSpawn = !child.pid; });
  return {
    child, startedAt, failure: null, elapsedMs: null, ready: false,
    spawnFailed: () => failedToSpawn,
    category: () => drained ? daemonCategory(sample.subarray(0, used)) : 'unknown',
  };
}

function exited(daemon) {
  const { exitCode, signalCode } = daemon.child;
  return Number.isInteger(exitCode) || signals.has(signalCode);
}

async function waitForDaemon(daemon, { probe, verifyIdentity, signal, now = () => performance.now(), sleep = pause }) {
  const deadline = daemon.startedAt + 30000;
  const fail = (category, assertion) => {
    daemon.failure = category;
    check(false, assertion);
  };
  try {
    while (now() < deadline && !signal.aborted) {
      if (daemon.spawnFailed()) fail('spawn_failed', 'daemon_spawn');
      if (exited(daemon)) fail('early_exit', 'daemon_early_exit');
      let ready;
      try { ready = await probe(Math.min(2000, Math.max(1, Math.floor(deadline - now())))); } catch {}
      if (daemon.spawnFailed()) fail('spawn_failed', 'daemon_spawn');
      if (exited(daemon)) fail('early_exit', 'daemon_early_exit');
      if (ready && !signal.aborted && now() < deadline) {
        try { verifyIdentity(daemon.child.pid); } catch { fail('identity', 'daemon_readiness_identity'); }
        daemon.ready = true;
        return;
      }
      if (!signal.aborted) await sleep(Math.min(250, Math.max(0, deadline - now())));
    }
    fail(signal.aborted ? 'cancelled' : 'timeout', 'daemon_readiness');
  } finally {
    daemon.elapsedMs = Math.max(0, Math.ceil(now() - daemon.startedAt));
  }
}

function daemonResult(daemon) {
  const code = daemon?.child.exitCode;
  const signal = daemon?.child.signalCode;
  const failure = daemon?.failure;
  return {
    failureCategory: failure === 'early_exit' ? daemon.category() : failure ?? null,
    nativeExit: Number.isInteger(code) && code >= 0 && code <= 255 ? code : null,
    terminationSignal: signals.has(signal) ? signal : null,
    elapsedMs: daemon?.elapsedMs ?? null,
    readinessEstablished: daemon?.ready ?? null,
  };
}

async function acknowledgeDaemonExit(daemon, verifyIdentity, { now = () => performance.now(), sleep = pause } = {}) {
  if (!daemon || daemon.spawnFailed()) return null;
  if (exited(daemon)) {
    if (daemon.ready) daemon.failure = 'unexpected_exit';
    return true;
  }
  try {
    verifyIdentity(daemon.child.pid);
    daemon.child.kill('SIGTERM');
    const until = now() + 10000;
    while (!exited(daemon) && now() < until) await sleep(50);
    if (!exited(daemon)) {
      verifyIdentity(daemon.child.pid);
      daemon.child.kill('SIGKILL');
      await sleep(250);
    }
  } catch {}
  return exited(daemon) ? true : null;
}

async function settle({ daemon, bridge, invoke, verifyIdentity, namespaceProcesses, unresolved, now = () => performance.now(), sleep = pause }) {
  const cleanup = {
    daemonExitAcknowledged: await acknowledgeDaemonExit(daemon, verifyIdentity, { now, sleep }),
    bridgeIdentityMatch: null,
    bridgePortCount: null,
    bridgePreDeleteTopologyUnchanged: null,
    bridgeDeletionAcknowledged: null,
    bridgeAbsenceReadback: null,
    bridgeTopologyUnchanged: null,
    remainingNamespaceProcesses: null,
    settlement: 'unconfirmed',
  };
  const daemonSettled = !daemon || daemon.spawnFailed() || cleanup.daemonExitAcknowledged === true;
  let bridgeSettled = !bridge.pending && !bridge.owned;
  if (bridge.owned && !bridge.pending && daemonSettled) {
    try {
      const { name, address, ifindex } = bridge.owned;
      const carriesIdentity = item => item.ifname === name || item.ifindex === ifindex || item.address === address;
      const topology = links => JSON.stringify(links.filter(item => !carriesIdentity(item))
        .sort((a, b) => a.ifindex - b.ifindex)
        .map(item => [item.ifindex, item.ifname, item.address ?? null, item.master ?? null, item.link_type ?? null,
          item.linkinfo?.info_kind ?? null, item.linkinfo?.info_slave_kind ?? null,
          item.link ?? null, item.link_index ?? null, item.link_netnsid ?? null]));
      const inventory = await inspectLinks(invoke, true);
      const initialTopology = topology(inventory);
      const candidates = inventory.filter(carriesIdentity);
      const link = candidates[0];
      let beforeDeletion;
      if (link) {
        cleanup.bridgeIdentityMatch = candidates.length === 1 && matchesBridge(link, bridge.owned);
        if (cleanup.bridgeIdentityMatch) {
          try {
            const knownPorts = inventory.filter(item => item.master === name);
            if (knownPorts.length) {
              cleanup.bridgePortCount = knownPorts.length;
            } else {
              const ports = JSON.parse(await invoke(ipFile, ['-j', '-d', 'link', 'show', 'master', name], 3000, true));
              check(Array.isArray(ports) && ports.every(port => validLink(port) && port.master === name) &&
                new Set(ports.map(port => port.ifindex)).size === ports.length, 'bridge_port_inventory');
              cleanup.bridgePortCount = ports.length || null;
              if (ports.length === 0) {
                const fresh = await inspectLinks(invoke, true);
                const exact = fresh.filter(carriesIdentity);
                cleanup.bridgeIdentityMatch = exact.length === 1 && matchesBridge(exact[0], bridge.owned);
                cleanup.bridgePortCount = cleanup.bridgeIdentityMatch ?
                  fresh.filter(item => item.master === name).length : null;
                const freshTopology = topology(fresh);
                cleanup.bridgePreDeleteTopologyUnchanged = freshTopology === initialTopology;
                // Cleanup runs on an exclusive ephemeral runner. The queries and
                // deletion are separate netlink operations, so require fresh
                // observations, local quiescence and independent post-readback.
                const active = namespaceProcesses();
                if (cleanup.bridgeIdentityMatch && cleanup.bridgePortCount === 0 &&
                  cleanup.bridgePreDeleteTopologyUnchanged === true && !unresolved() &&
                  Array.isArray(active) && active.length === 0) {
                  beforeDeletion = freshTopology;
                  try {
                    await invoke(ipFile, ['link', 'delete', 'dev', name], 3000, true);
                    cleanup.bridgeDeletionAcknowledged = true;
                  } catch (error) {
                    if (error.assertion === 'native_result' && Number.isInteger(error.nativeExit) && error.nativeExit !== 0) {
                      cleanup.bridgeDeletionAcknowledged = false;
                    }
                  }
                }
              }
            }
          } catch {}
        }
      }
      const after = await inspectLinks(invoke, true);
      cleanup.bridgeAbsenceReadback = !after.some(carriesIdentity);
      if (beforeDeletion) {
        cleanup.bridgeTopologyUnchanged = beforeDeletion === topology(after);
      }
      bridgeSettled = cleanup.bridgeAbsenceReadback &&
        (!link || (cleanup.bridgeIdentityMatch === true && cleanup.bridgePortCount === 0 &&
          cleanup.bridgePreDeleteTopologyUnchanged === true &&
          cleanup.bridgeDeletionAcknowledged === true && cleanup.bridgeTopologyUnchanged === true));
    } catch {}
  }
  try {
    const until = now() + 3000;
    let active = namespaceProcesses();
    check(Array.isArray(active), 'namespace_readback');
    while (active.length && now() < until) {
      await sleep(50);
      active = namespaceProcesses();
      check(Array.isArray(active), 'namespace_readback');
    }
    cleanup.remainingNamespaceProcesses = active.length;
  } catch {}
  if (daemonSettled && bridgeSettled && !bridge.pending && !unresolved() && cleanup.remainingNamespaceProcesses === 0) {
    cleanup.settlement = 'confirmed';
  }
  return cleanup;
}

async function privateMounts(p, pins, invoke) {
  await invoke('/usr/bin/mount', ['--make-rprivate', '/']);
  const isolated = path.join(p.work, 'isolated');
  fs.mkdirSync(isolated, { mode: 0o700 });
  for (const [name, target] of [
    ['run', '/run'], ['docker', '/var/lib/docker'], ['containerd', '/var/lib/containerd'],
    ['etc-docker', '/etc/docker'], ['etc-containerd', '/etc/containerd'],
  ]) {
    const source = path.join(isolated, name);
    fs.mkdirSync(source, { mode: 0o700 });
    const entry = fs.lstatSync(target);
    check(entry.isDirectory() && !entry.isSymbolicLink(), 'mount_target');
    await invoke('/usr/bin/mount', ['--bind', source, target]);
  }
  check(fs.realpathSync('/var/run') === '/run', 'private_socket_ancestry');
  for (const socketEntry of ['/run/docker.sock', '/run/docker.pid', '/run/containerd/containerd.sock']) r4.absent(socketEntry);
  for (const name of ['bin-upper', 'bin-work']) fs.mkdirSync(path.join(isolated, name), { mode: 0o700 });
  check(!p.work.includes(',') && !p.work.includes(':'), 'overlay_path');
  await invoke('/usr/bin/mount', ['-t', 'overlay', 'overlay', '-o',
    `lowerdir=/usr/bin,upperdir=${isolated}/bin-upper,workdir=${isolated}/bin-work`, '/usr/bin']);
  for (const member of pins.tools.docker.members) {
    const name = path.posix.basename(member.member);
    const source = plain(path.join(p.work, 'docker', name));
    r4.elf(source, member);
    const temporary = '/usr/bin/.belt-' + name;
    r4.exclusive(temporary, source, 0o500);
    fs.renameSync(temporary, '/usr/bin/' + name);
  }
}

function verifyDaemonIdentity(pid, pin) {
  check(Number.isSafeInteger(pid) && pid > 1, 'daemon_pid');
  const procExe = `/proc/${pid}/exe`;
  check(fs.readlinkSync(procExe) === daemonFile && sha(fs.readFileSync(procExe)) === pin.sha256,
    'daemon_identity');
}

const phaseOrder = [
  'dependency_acquisition', 'private_mounts', 'owned_bridge',
  'private_daemon', 'six_image_acquisition', 'read_only_observer',
];
const readinessFailures = ['configuration', 'containerd', 'network', 'socket', 'storage', 'unknown'];
const otherDaemonFailures = ['timeout', 'cancelled', 'identity', 'spawn_failed'];
const daemonAssertions = ['daemon_early_exit', 'daemon_spawn', 'daemon_readiness', 'daemon_readiness_identity', 'daemon_cancelled_before_start'];
const acquisitionProof = {
  status: 'PASS', scope: 'pinned_dependency_acquisition_only', pricingCertified: false,
  runtimeGranted: false, archives: ['node', 'deno', 'docker'], cacheFiles: 115, npmScriptsExecuted: false,
};

function verifyObservations(report, phase, admittedUtilities, requireState) {
  const stageIndex = phaseOrder.indexOf(phase);
  const { resources, hostUtilities, afterAcquisition, beforeDaemon, diagnostic } = report;
  const minMemory = 2368;
  const minDisk = 10240;
  const fields = (value, names) => value && typeof value === 'object' &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
  const quantity = value => Number.isSafeInteger(value) && value >= 0;
  const admittedResources = value => fields(value, ['availableMiB', 'freeMiB']) &&
    quantity(value.availableMiB) && quantity(value.freeMiB) &&
    value.availableMiB >= minMemory && value.freeMiB >= minDisk;
  requireState(resources === undefined ? stageIndex < 0 : admittedResources(resources));
  requireState(stageIndex >= 1 ? admittedResources(afterAcquisition) : afterAcquisition === undefined);
  requireState(beforeDaemon === undefined ? stageIndex < 4 && report.daemonResult.readinessEstablished === null :
    stageIndex >= 3 && admittedResources(beforeDaemon));
  if (phase === 'private_daemon' && beforeDaemon === undefined) {
    requireState(['private_daemon', 'resource_admission'].includes(diagnostic?.assertion));
  }

  const tools = r4.hostDiagnostics.paths;
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (stageIndex >= 0) {
    requireState(fields(hostUtilities, tools) && fields(admittedUtilities, tools) && tools.every(file => {
      const actual = admittedUtilities[file];
      return digest(hostUtilities[file]) && hostUtilities[file] === actual?.digest &&
        (actual.executable === file || (file === ipFile && actual.executable === '/usr/bin/ip' &&
          approvedIpDigests.includes(actual.digest)));
    }));
  } else {
    requireState(hostUtilities === undefined && fields(admittedUtilities, []));
  }

  if (diagnostic?.assertion === 'resource_admission') {
    const observed = diagnostic.resources;
    requireState(fields(observed, ['requiredMiB', 'observedMiB', 'requiredDiskMiB', 'observedDiskMiB']) &&
      observed.requiredMiB === minMemory && observed.requiredDiskMiB === minDisk &&
      quantity(observed.observedMiB) && quantity(observed.observedDiskMiB) &&
      (observed.observedMiB < minMemory || observed.observedDiskMiB < minDisk));
    requireState((phase === 'admission' && resources === undefined) ||
      (phase === 'dependency_acquisition' && report.acquisition !== undefined && afterAcquisition === undefined) ||
      (phase === 'private_daemon' && beforeDaemon === undefined && report.daemonResult.readinessEstablished === null) ||
      phase === 'six_image_acquisition');
  } else {
    requireState(diagnostic?.resources === undefined);
  }

  const utilityFailure = /^host_utility_(?:owner_mode|regular_file|no_symlink|ancestor_trust|file_identity|digest|readable)$/
    .test(diagnostic?.assertion ?? '');
  if (utilityFailure) {
    let utility;
    try { utility = r4.hostDiagnostics.sanitizeUtility(diagnostic.utility); } catch {}
    requireState(utility && resources !== undefined && r4.json(utility).equals(r4.json(diagnostic.utility)));
    const condition = utility.failedCondition;
    const assertion = ['root_owner', 'write_restriction'].includes(condition) ? 'owner_mode' : condition;
    requireState(diagnostic.assertion === 'host_utility_' + assertion);
  } else {
    requireState(diagnostic?.utility === undefined);
  }
}

function verifyReport(report, admittedUtilities) {
  const requireState = value => check(value, 'producer_state_invalid');
  const flag = value => typeof value === 'boolean';
  const optional = (value, predicate) => value === null || predicate(value);
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const exitCode = value => count(value) && value <= 255;
  const assertionId = value => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value);
  const exactFields = (value, names) => value && typeof value === 'object' &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify(names.sort());

  requireState(report?.schema === 'BELT_LINUX_BOOTSTRAP_R7_V1' && report.scope === 'pinned_dependency_acquisition_only' &&
    report.pricingCertified === false && report.runtimeGranted === false && ['PASS', 'HOLD'].includes(report.status));
  requireState(Object.keys(report).every(key => [
    'schema', 'scope', 'pricingCertified', 'runtimeGranted', 'status', 'assertion', 'phase', 'checks', 'stagingExit',
    'resources', 'hostUtilities', 'acquisition', 'afterAcquisition', 'beforeDaemon', 'imageCount', 'diagnostic',
    'cleanup', 'daemonResult', 'settlement', 'bridgePending', 'bridgeOwned', 'unresolvedNative',
    'remainingNamespaceProcesses', 'observerEvidence', 'observerPacket',
  ].includes(key)));
  const { checks, diagnostic, daemonResult: daemon, cleanup } = report;
  requireState(Array.isArray(checks) && checks.length <= phaseOrder.length &&
    JSON.stringify(checks) === JSON.stringify(phaseOrder.slice(0, checks.length)));
  const n = checks.length;
  const complete = n === phaseOrder.length;
  const phase = report.phase ?? 'admission';
  if (complete) {
    requireState(phase === phaseOrder.at(-1) && diagnostic === undefined && report.stagingExit === 0);
  } else {
    const afterAcquisition = n === 1 && phase === phaseOrder[0];
    requireState((phase === phaseOrder[n] || afterAcquisition || (n === 0 && phase === 'admission')) &&
      diagnostic?.phase === phase && assertionId(diagnostic.assertion) &&
      ['operation', 'timeout', 'cancelled'].includes(diagnostic.category) &&
      optional(diagnostic.nativeExit, value => exitCode(value) && value !== 0) &&
      optional(diagnostic.elapsedMs, count) &&
      (diagnostic.childAssertion === null ||
        (phase === phaseOrder[0] && acquisitionAssertions.has(diagnostic.childAssertion))));
    requireState(Object.keys(diagnostic).every(key =>
      ['phase', 'assertion', 'category', 'nativeExit', 'elapsedMs', 'childAssertion', 'utility', 'resources', 'imagePull'].includes(key)));
    if (phase === 'six_image_acquisition' && diagnostic.assertion === 'native_result') {
      const image = diagnostic.imagePull;
      requireState(['operation', 'cancelled'].includes(diagnostic.category) && count(diagnostic.elapsedMs) &&
        exactFields(image, registrySubtype.requiresRegistryFailure(image ?? {}, diagnostic) ?
          ['image', 'completedPulls', 'category', 'registryFailure'] : ['image', 'completedPulls', 'category']) &&
        registrySubtype.validRegistryFailure(image, diagnostic) &&
        count(image.completedPulls) && image.completedPulls < imageOrder.length &&
        image.image === imageOrder[image.completedPulls] &&
        typeof image.category === 'string' &&
        (Object.hasOwn(imageFailurePatterns, image.category) || image.category === 'unknown'));
    } else {
      requireState(diagnostic.imagePull === undefined);
    }
    requireState(!daemonAssertions.includes(diagnostic.assertion) || phase === 'private_daemon');
    requireState(diagnostic.assertion !== 'staging_hold' || phase === 'read_only_observer');
    requireState(diagnostic.assertion === 'native_result' ||
      (diagnostic.nativeExit === null && diagnostic.elapsedMs === null && diagnostic.childAssertion === null));
    requireState(phase === 'read_only_observer' ?
      optional(report.stagingExit, value => exitCode(value) && value !== 0) : report.stagingExit === 2);
  }
  requireState(report.acquisition === undefined ? n < 2 :
    n >= 1 && r4.json(report.acquisition).equals(r4.json(acquisitionProof)));
  requireState(n >= 5 ? report.imageCount === 6 : report.imageCount === undefined);

  requireState(exactFields(daemon, ['failureCategory', 'nativeExit', 'terminationSignal', 'elapsedMs', 'readinessEstablished']) &&
    optional(daemon.nativeExit, exitCode) && optional(daemon.terminationSignal, value => signals.has(value)) &&
    (daemon.nativeExit === null || daemon.terminationSignal === null));
  const exited = daemon.nativeExit !== null || daemon.terminationSignal !== null;
  const attempted = daemon.readinessEstablished !== null;
  const spawnFailed = daemon.failureCategory === 'spawn_failed';
  if (!attempted) {
    requireState(!exited && daemon.failureCategory === null && daemon.elapsedMs === null && n < 4);
  } else {
    requireState(n >= 3 && flag(daemon.readinessEstablished) && count(daemon.elapsedMs));
    if (daemon.readinessEstablished) {
      requireState(daemon.failureCategory === null || (daemon.failureCategory === 'unexpected_exit' && exited));
    } else {
      requireState(n === 3 && (readinessFailures.includes(daemon.failureCategory) ? exited :
        otherDaemonFailures.includes(daemon.failureCategory) && (!spawnFailed || !exited)));
    }
  }
  if (phase === 'private_daemon') {
    const assertion = diagnostic.assertion;
    if (assertion === 'daemon_early_exit') requireState(attempted && !daemon.readinessEstablished && readinessFailures.includes(daemon.failureCategory));
    if (assertion === 'daemon_spawn') requireState(spawnFailed);
    if (assertion === 'daemon_readiness') requireState(['timeout', 'cancelled'].includes(daemon.failureCategory));
    if (assertion === 'daemon_readiness_identity') requireState(daemon.failureCategory === 'identity');
    if (attempted && !daemon.readinessEstablished) {
      const expected = readinessFailures.includes(daemon.failureCategory) ? 'daemon_early_exit' :
        { timeout: 'daemon_readiness', cancelled: 'daemon_readiness', identity: 'daemon_readiness_identity', spawn_failed: 'daemon_spawn' }[daemon.failureCategory];
      requireState(assertion === expected);
    }
  }
  requireState(n < 4 || daemon.readinessEstablished === true);
  verifyObservations(report, phase, admittedUtilities, requireState);

  requireState(flag(report.bridgeOwned) && flag(report.bridgePending) && flag(report.unresolvedNative) &&
    !(report.bridgeOwned && report.bridgePending) && (n < 3 || report.bridgeOwned) &&
    ((!report.bridgeOwned && !report.bridgePending) || n >= 2) &&
    (!report.bridgePending || (n === 2 && phase === 'owned_bridge')));
  requireState(exactFields(cleanup, ['daemonExitAcknowledged', 'bridgeIdentityMatch', 'bridgePortCount', 'bridgePreDeleteTopologyUnchanged',
    'bridgeDeletionAcknowledged', 'bridgeAbsenceReadback', 'bridgeTopologyUnchanged', 'remainingNamespaceProcesses', 'settlement']));
  const { daemonExitAcknowledged: ack, bridgeIdentityMatch: match, bridgePortCount: ports, bridgePreDeleteTopologyUnchanged: preTopology,
    bridgeDeletionAcknowledged: deleted, bridgeAbsenceReadback: absent, bridgeTopologyUnchanged: topology,
    remainingNamespaceProcesses: processes } = cleanup;
  requireState(ack === (exited ? true : null) && optional(match, flag) && optional(ports, count) && optional(preTopology, flag) &&
    optional(deleted, flag) && optional(absent, flag) && optional(topology, flag) && optional(processes, count) &&
    processes === report.remainingNamespaceProcesses);
  const daemonSettled = !attempted || spawnFailed || ack === true;
  const noBridgeObservation = match === null && ports === null && preTopology === null &&
    deleted === null && absent === null && topology === null;
  requireState(report.bridgeOwned && daemonSettled || noBridgeObservation);
  requireState(ports === null || match === true);
  requireState((deleted === null && topology === null) || (match === true && ports === 0 && preTopology === true));
  requireState(topology === null || absent !== null);
  const alreadyAbsent = absent === true && match === null && ports === null && preTopology === null && deleted === null && topology === null;
  const deletionVerified = absent === true && match === true && ports === 0 && preTopology === true && deleted === true && topology === true;
  const bridgeSettled = report.bridgeOwned ? alreadyAbsent || deletionVerified : !report.bridgePending;
  const settled = daemonSettled && bridgeSettled && !report.unresolvedNative && processes === 0;
  requireState(cleanup.settlement === (settled ? 'confirmed' : 'unconfirmed') && report.settlement === cleanup.settlement);

  const observerHold = report.observerEvidence === 'unconfirmed';
  requireState(report.observerEvidence === undefined || (observerHold && report.observerPacket === undefined));
  requireState(report.stagingExit !== 0 || observerHold || !!report.observerPacket);
  if (report.observerPacket !== undefined) {
    requireState(n >= 5 && exactFields(report.observerPacket, ['metadataSha256', 'files']) &&
      /^[a-f0-9]{64}$/.test(report.observerPacket.metadataSha256) &&
      exactFields(report.observerPacket.files, [...packetNames]) &&
      packetNames.every(name => typeof report.observerPacket.files[name] === 'string' && report.observerPacket.files[name].length > 0));
  }
  const expectedAssertion = observerHold ? 'observer_evidence_unconfirmed' : !settled ? 'settlement_unconfirmed' :
    diagnostic ? diagnostic.assertion : daemon.failureCategory === 'unexpected_exit' ? 'daemon_exited_after_readiness' : null;
  requireState(report.assertion === expectedAssertion && report.status === (expectedAssertion === null ? 'PASS' : 'HOLD'));
}

function sealReport(report, pem, ctx, approved, admittedUtilities, packet = stage.packet) {
  verifyReport(report, admittedUtilities);
  return packet({ ...report, scope: stage.scope, bootstrapScope: report.scope }, pem, ctx, approved);
}

function publishReport(p, env, uid, gid, report, approved, admittedUtilities) {
  const parent = path.join(p.work, 'evidence');
  fs.mkdirSync(parent, { mode: 0o700 });
  const ctx = stage.context(env);
  const pem = Buffer.from(env.RECIPIENT_PUBLIC_PEM ?? '');
  const observer = path.join(p.temp, `belt-stage-c-staging-${ctx.runId}-${ctx.runAttempt}`);
  try {
    if (fs.existsSync(observer)) {
      const inner = Object.fromEntries(packetNames.map(name => [name, plain(path.join(observer, name))]));
      const outputs = fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n').filter(x => x.startsWith('metadata_sha256='));
      check(outputs.length === 1, 'observer_digest_output');
      report.observerPacket = r4.observerReadback(inner, outputs[0].slice('metadata_sha256='.length), pem, ctx);
    } else {
      check(report.stagingExit !== 0, 'observer_evidence_absent');
    }
  } catch {
    report.status = 'HOLD';
    report.assertion = 'observer_evidence_unconfirmed';
    report.observerEvidence = 'unconfirmed';
  }
  const packet = sealReport(report, pem, ctx, approved, admittedUtilities);
  const metadata = stage.sha(packet['integrity.json']);
  const directory = stage.writePacket(parent, ctx, packet);
  stage.verifyPacket(packet, metadata, pem, ctx, approved);
  for (const name of packetNames) fs.chownSync(path.join(directory, name), uid, gid);
  fs.chownSync(directory, uid, gid);
  fs.chownSync(parent, uid, gid);
  const plainReport = path.join(p.work, 'acquisition.json');
  if (fs.existsSync(plainReport)) {
    const entry = fs.lstatSync(plainReport);
    check(entry.isFile() && entry.uid === uid && entry.nlink === 1, 'owned_acquisition_report');
    fs.unlinkSync(plainReport);
  }
  fs.appendFileSync(env.GITHUB_OUTPUT,
    `bootstrap_ready=true\nbootstrap_metadata_sha256=${metadata}\nbootstrap_exit_code=${report.status === 'PASS' ? 0 : 2}\n`);
}

async function session(env, approved, signal) {
  const p = r4.paths(env);
  const pins = JSON.parse(plain(path.join(__dirname, 'stage-c-linux-prerequisites.json')));
  check(process.getuid() === 0 && process.pid === 1, 'private_pid_init');
  for (const name of ['mnt', 'pid']) {
    const parent = env['BELT_PARENT_' + name.toUpperCase() + '_NS'];
    const current = fs.readlinkSync('/proc/self/ns/' + name);
    check(typeof parent === 'string' && new RegExp('^' + name + ':\\[[0-9]+\\]$').test(parent) &&
      current !== parent, 'private_namespace');
  }
  const uid = Number(env.BELT_RUNNER_UID);
  const gid = Number(env.BELT_RUNNER_GID);
  check(Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0, 'runner_identity');
  const { runNative } = await import(pathToFileURL(path.join(root, nativeSource)));
  const safeEnv = r4.cleanEnv(p, env);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const wholeTimer = setTimeout(abort, 2100000);
  const pinsDaemon = pins.tools.docker.members[1];
  const verifyIdentity = pid => verifyDaemonIdentity(pid, pinsDaemon);
  let helpers = {};
  let daemon = null;
  let unresolvedNative = false;
  const bridge = { pending: false, owned: null };
  const report = {
    schema: 'BELT_LINUX_BOOTSTRAP_R7_V1', scope: 'pinned_dependency_acquisition_only',
    pricingCertified: false, runtimeGranted: false, status: 'HOLD', checks: [],
    assertion: null, stagingExit: 2,
  };
  const invoke = async (file, args, timeoutMs = 15000, independent = false, childEnv = safeEnv, pull) => {
    const executable = r4.hostExecutable(file, helpers);
    let result;
    try {
      result = await runNative(executable, args, {
        env: childEnv, timeoutMs, maxBytes: 1048576,
        signal: independent ? new AbortController().signal : controller.signal,
      });
    } catch (error) {
      if (error.settled === false) unresolvedNative = true;
      throw error;
    }
    const output = result.stdout.toString();
    if (result.exitCode !== 0 || result.signal !== null) {
      if (output.includes('settlement=unconfirmed')) unresolvedNative = true;
      const child = file === '/usr/bin/setpriv' ?
        output.match(/^BELT_LINUX_BOOTSTRAP=HOLD check=([a-z0-9_]{1,64}) settlement=(?:unconfirmed|not_started_or_unverified) pricing_certified=no no_retry=yes\r?\n$/) : null;
      const imagePull = pull ? imageFailure(pull.image, pull.completedPulls, result.stderr) : undefined;
      const registryFailure = imagePull?.category === 'registry' && result.signal === null &&
        registrySubtype.requiresRegistryFailure(imagePull, {
          category: 'operation', nativeExit: result.exitCode, elapsedMs: result.elapsedMs,
        }) ? registrySubtype.classifyRegistryFailure(result.stderr, args.at(-1)) : undefined;
      throw Object.assign(Error('native_result'), {
        assertion: 'native_result', nativeExit: result.exitCode, elapsedMs: result.elapsedMs,
        childAssertion: acquisitionAssertions.has(child?.[1]) ? child[1] : null,
        imagePull, registryFailure,
      });
    }
    if (independent && file === ipFile) check(result.stderr.length === 0, 'bridge_cleanup_stderr');
    return output;
  };
  const step = async (id, operation) => {
    report.phase = report.assertion = id;
    await operation();
    report.checks.push(id);
  };
  try {
    report.resources = r4.resource(p.work);
    helpers = r4.hostHelpers();
    report.hostUtilities = Object.fromEntries(Object.entries(helpers).map(([name, record]) => [name, record.digest]));
    await step('dependency_acquisition', async () => {
      const child = acquisition(p, env, uid, gid);
      await invoke('/usr/bin/setpriv', child.args, 900000, false, child.env);
    });
    const acquisitionRecord = JSON.parse(plain(path.join(p.work, 'acquisition.json')));
    check(r4.json(acquisitionRecord).equals(r4.json(acquisitionProof)), 'acquisition_report');
    report.acquisition = acquisitionProof;
    report.afterAcquisition = r4.resource(p.work);

    await step('private_mounts', () => privateMounts(p, pins, invoke));
    await step('owned_bridge', async () => {
      const owned = await prepareBridge(invoke, env, bridge);
      r4.exclusive('/etc/docker/daemon.json', r4.json(daemonConfig(owned)));
      r4.exclusive('/etc/containerd/config.toml', Buffer.from('version = 2\nroot = "/var/lib/containerd"\n'));
    });
    await step('private_daemon', async () => {
      report.beforeDaemon = r4.resource(p.work);
      await verifyBridge(invoke, bridge.owned);
      check(!controller.signal.aborted, 'daemon_cancelled_before_start');
      r4.elf(plain(daemonFile), pinsDaemon);
      const startedAt = performance.now();
      const { PATH, HOME, TMPDIR, LANG } = safeEnv;
      const child = spawn(daemonFile, [], { env: { PATH, HOME, TMPDIR, LANG }, stdio: ['ignore', 'pipe', 'pipe'] });
      daemon = monitorDaemon(child, startedAt);
      await waitForDaemon(daemon, {
        signal: controller.signal,
        probe: async ms => {
          const version = JSON.parse(await invoke('/usr/bin/docker',
            ['--host', 'unix:///var/run/docker.sock', 'version', '--format', '{{json .}}'], ms));
          return version.Server?.Version === pins.tools.docker.version;
        },
        verifyIdentity: pid => {
          verifyIdentity(pid);
          check(plain('/run/docker.pid').toString().trim() === String(pid), 'daemon_pid_file');
        },
      });
      await verifyBridge(invoke, bridge.owned);
    });
    await step('six_image_acquisition', async () => {
      for (const [completedPulls, image] of r4.commandPlan(p, pins).images.entries()) {
        r4.resource(p.work);
        await invoke(image.file, image.args, image.timeoutMs, false, safeEnv, { image: image.name, completedPulls });
      }
      report.imageCount = 6;
    });
    await step('read_only_observer', async () => {
      const result = await runNative(p.node, [path.join(__dirname, 'stage-c-linux-staging.cjs'), 'stage', observerPackage], {
        env: safeEnv, signal: controller.signal, timeoutMs: 305000, maxBytes: 1048576,
      });
      report.stagingExit = result.exitCode;
      check(result.exitCode === 0 && result.signal === null, 'staging_hold');
    });
    report.status = 'PASS';
    report.assertion = null;
  } catch (error) {
    if (error.settled === false) unresolvedNative = true;
    report.assertion = /^[a-z0-9_]+$/.test(error.assertion ?? '') ? error.assertion : report.assertion ?? 'bootstrap_operation';
    report.diagnostic = {
      phase: report.phase ?? 'admission', assertion: report.assertion,
      category: controller.signal.aborted ? 'cancelled' : error.code === 'ETIMEDOUT' ? 'timeout' : 'operation',
      nativeExit: Number.isInteger(error.nativeExit) ? error.nativeExit : null,
      elapsedMs: Number.isFinite(error.elapsedMs) ? error.elapsedMs : null,
      childAssertion: error.childAssertion ?? null,
    };
    if (error.imagePull !== undefined) {
      const image = error.imagePull;
      report.diagnostic.imagePull = image;
      if (registrySubtype.requiresRegistryFailure(image, report.diagnostic)) {
        image.registryFailure = error.registryFailure ?? registrySubtype.unknown();
      }
    }
    r4.hostDiagnostics.attachUtility(report.diagnostic, error);
    if (error.resources) {
      report.diagnostic.resources = { requiredMiB: 2368, observedMiB: error.resources.availableMiB,
        requiredDiskMiB: 10240, observedDiskMiB: error.resources.freeMiB };
    }
  } finally {
    report.cleanup = await settle({
      daemon, bridge, invoke, verifyIdentity, namespaceProcesses: r4.namespaceProcesses, unresolved: () => unresolvedNative,
    });
    report.daemonResult = daemonResult(daemon);
    report.settlement = report.cleanup.settlement;
    report.bridgePending = bridge.pending;
    report.bridgeOwned = bridge.owned !== null;
    report.unresolvedNative = unresolvedNative;
    report.remainingNamespaceProcesses = report.cleanup.remainingNamespaceProcesses;
    if (report.settlement !== 'confirmed') {
      report.status = 'HOLD';
      report.assertion = 'settlement_unconfirmed';
    } else if (report.status === 'PASS' && report.daemonResult.failureCategory === 'unexpected_exit') {
      report.status = 'HOLD';
      report.assertion = 'daemon_exited_after_readiness';
    }
    try {
      publishReport(p, env, uid, gid, report, approved, helpers);
    } catch (error) {
      report.status = 'HOLD';
      report.assertion = error.assertion === 'producer_state_invalid' ? 'producer_state_invalid' : 'encrypted_publication';
    }
    clearTimeout(wholeTimer);
    signal.removeEventListener('abort', abort);
  }
  console.log(`BELT_LINUX_BOOTSTRAP=${report.status} scope=acquisition_and_readiness_only check=${report.assertion ?? 'complete'} pricing_certified=no no_retry=yes`);
  return report.status === 'PASS' ? 0 : 2;
}

async function cli(args, env = process.env) {
  check(process.platform === 'linux' && process.arch === 'x64', 'linux_amd64');
  check(args.length === 2 && ['session', 'confirm'].includes(args[0]), 'bootstrap_mode');
  verify(args[1]);
  check(env.APPROVED_BOOTSTRAP_SHA256 === args[1], 'bootstrap_environment_digest');
  registrySubtype ??= loadRuntimeRegistrySubtype();
  const p = r4.paths(env);
  check(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted', 'ephemeral_github_only');
  const ctx = stage.context(env);
  const pem = Buffer.from(env.RECIPIENT_PUBLIC_PEM ?? '');
  stage.recipient(pem);
  if (args[0] === 'confirm') {
    check(env.UPLOAD_OUTCOME === 'success' && /^[1-9][0-9]*$/.test(env.ARTIFACT_ID ?? '') &&
      /^[a-f0-9]{64}$/.test(env.ARTIFACT_DIGEST ?? ''), 'artifact_ack');
    const directory = path.join(p.temp, `belt-stage-c-bootstrap-download-${ctx.runId}-${ctx.runAttempt}`);
    check(fs.readdirSync(directory).sort().join() === packetNames.join(), 'artifact_files');
    stage.verifyPacket(Object.fromEntries(packetNames.map(name => [name, plain(path.join(directory, name))])),
      env.EXPECTED_METADATA_SHA256, pem, ctx, args[1]);
    console.log('BELT_LINUX_BOOTSTRAP=PASS scope=encrypted_acquisition_readback_only pricing_certified=no');
    return 0;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGTERM', cancel);
  process.once('SIGINT', cancel);
  try { return await session(env, args[1], controller.signal); }
  finally {
    process.off('SIGTERM', cancel);
    process.off('SIGINT', cancel);
  }
}

// Ending namespace init is bounded even if a child still holds output pipes.
if (require.main === module) {
  cli(process.argv.slice(2)).then(code => process.stdout.write('', () => process.exit(code))).catch(error => {
    const id = /^[a-z0-9_]{1,64}$/.test(error.assertion ?? '') ? error.assertion : 'bootstrap_gate';
    process.stdout.write(`BELT_LINUX_BOOTSTRAP=HOLD check=${id} settlement=unconfirmed pricing_certified=no no_retry=yes\n`,
      () => process.exit(2));
  });
}

module.exports = { verify, acquisition, prepareBridge, verifyBridge, daemonConfig, monitorDaemon, waitForDaemon, daemonResult, settle, sealReport };
