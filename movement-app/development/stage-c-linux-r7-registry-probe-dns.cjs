'use strict';

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const https = require('node:https');
const { isIP } = require('node:net');

const host = 'public.ecr.aws';
const manifest = '/v2/supabase/postgres/manifests/sha256:0450166354dc9c1d25f0322ac8b580774d4fb0184d2b087f6e4fe9499c66cf53';
const accept = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const milestones = ['resolver_admitted', 'dns_resolved', 'tcp_connected', 'tls_verified', 'http_response_received'];
const resolverKeys = ['symlink', 'underRun', 'state', 'stubFile', 'upstreamFile', 'resolveSocket'];
const resolverStates = ['absent', 'unreadable', 'indeterminate', 'verified_readable'];
const packetKeys = ['namespaceMatched', 'before', 'after', 'milestone', 'outcome', 'httpStatus'];
const failedAt = ['resolver_unavailable', 'dns_failure', 'tcp_failure', 'tls_failure', 'http_failure'];
const caFile = '/etc/ssl/certs/ca-certificates.crt';

function underRun(file) {
  return ['/run/', '/var/run/'].some(prefix => file.startsWith(prefix));
}

function entryType(io, file, predicate) {
  try { return io.lstatSync(file)[predicate](); }
  catch (error) { return error.code === 'ENOENT' ? false : null; }
}

function resolverTarget(io) {
  const file = '/etc/resolv.conf';
  let symlink = null;
  let inRun = null;
  const record = state => ({ symlink, underRun: inRun, state });
  const sameIdentity = (original, current) => original.dev === current.dev && original.ino === current.ino &&
    original.ctimeNs === current.ctimeNs;
  const statOptions = { bigint: true };
  let originalEntry;
  try {
    originalEntry = io.lstatSync(file, statOptions);
    symlink = originalEntry.isSymbolicLink();
    if (!symlink && !originalEntry.isFile()) return record('indeterminate');
  } catch (error) { return record(error.code === 'ENOENT' ? 'absent' : 'indeterminate'); }

  let link;
  try {
    if (symlink) link = io.readlinkSync(file);
    inRun = link !== undefined && underRun(path.posix.resolve('/etc', link));
  } catch { return record('indeterminate'); }
  const matchesEntry = () => {
    const current = io.lstatSync(file, statOptions);
    return sameIdentity(originalEntry, current) &&
      (symlink ? current.isSymbolicLink() && io.readlinkSync(file) === link : current.isFile());
  };
  let target;
  try { target = io.realpathSync(file); }
  catch (error) {
    // A previously observed symlink can remain visible with its target hidden by the bind.
    if (link !== undefined && error.code === 'ENOENT') {
      try { if (matchesEntry()) return record('absent'); }
      catch { /* The link itself could no longer be verified. */ }
    }
    return record('indeterminate');
  }
  inRun ||= underRun(target);
  try {
    const entry = io.lstatSync(target, statOptions);
    if (!entry.isFile()) return record('indeterminate');
    const matchesTarget = () => {
      if (!matchesEntry() || io.realpathSync(file) !== target) return false;
      const current = io.statSync(file, statOptions);
      return current.isFile() && sameIdentity(entry, current) && matchesEntry();
    };
    let fd;
    try { fd = io.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) {
      return record(['EACCES', 'EPERM'].includes(error.code) && matchesTarget() ? 'unreadable' : 'indeterminate');
    }
    try {
      const opened = io.fstatSync(fd, statOptions);
      if (!opened.isFile() || !sameIdentity(entry, opened)) return record('indeterminate');
      const current = io.fstatSync(fd, statOptions);
      return record(current.isFile() && sameIdentity(opened, current) && matchesTarget() ? 'verified_readable' : 'indeterminate');
    } finally { io.closeSync(fd); }
  } catch { return record('indeterminate'); }
}

function resolverSnapshot(io = fs) {
  const systemd = {
    stubFile: entryType(io, '/run/systemd/resolve/stub-resolv.conf', 'isFile'),
    upstreamFile: entryType(io, '/run/systemd/resolve/resolv.conf', 'isFile'),
    resolveSocket: entryType(io, '/run/systemd/resolve/io.systemd.Resolve', 'isSocket'),
  };
  // Keep other filesystem observations ahead of the identity check used to admit DNS.
  return { ...resolverTarget(io), ...systemd };
}

function daemonNamespace(pid, io = fs) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const readStart = () => {
    const stat = io.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (!stat.startsWith(`${pid} (`) || end < `${pid} (`.length) return null;
    const fields = stat.slice(end + 2).split(' ');
    // A zombie still has a PID and start time, but is no longer a live daemon.
    return /^[RSDTtI]$/.test(fields[0]) && /^\d+$/.test(fields[19] ?? '') ? fields[19] : null;
  };
  try {
    const start = readStart();
    if (start === null) return null;
    const processDir = `/proc/${pid}`;
    const processEntry = io.statSync(processDir, { bigint: true });
    const executablePath = `${processDir}/exe`;
    if (io.readlinkSync(executablePath) !== '/usr/bin/dockerd') return null;
    const executable = io.statSync(executablePath, { bigint: true });
    if (!processEntry.isDirectory() || !executable.isFile()) return null;
    const namespaces = ['mnt', 'net', 'pid'].map(name => {
      const child = io.readlinkSync(`/proc/${pid}/ns/${name}`);
      const self = io.readlinkSync(`/proc/self/ns/${name}`);
      return child === self && new RegExp(`^${name}:\\[\\d+\\]$`).test(child) ? child : null;
    });
    return namespaces.every(Boolean) && readStart() === start ?
      [pid, start, processEntry.dev, processEntry.ino, executable.dev, executable.ino, ...namespaces].join(' ') : null;
  } catch { return null; }
}

function attemptHead({ address, family, ca, request, signal, reached }) {
  let req;
  return new Promise((resolve, reject) => {
    req = request({
      protocol: 'https:', hostname: host, port: 443, path: manifest,
      method: 'HEAD', headers: { Accept: accept }, agent: false, signal,
      family, autoSelectFamily: false,
      lookup: (_name, _options, callback) => callback(null, address, family),
      ca, servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2', maxHeaderSize: 8192,
    });
    req.once('socket', socket => {
      socket.once('connect', () => reached('tcp_connected'));
      socket.once('secureConnect', () => {
        if (socket.authorized === true) reached('tls_verified');
      });
    });
    req.once('response', response => resolve(response.statusCode));
    req.once('error', reject);
    req.end();
  }).finally(() => req?.destroy());
}

async function observe(pid, identity, before, {
  io = fs, lookup = dns.lookup, request = https.request, signal = AbortSignal.timeout(8000),
  resolverBinding, verifyResolver,
} = {}) {
  const rejectedIdentity = {
    namespaceMatched: false, before, after: null, milestone: null,
    outcome: 'namespace_identity', httpStatus: null,
  };
  const matchesDaemon = () => typeof identity === 'string' && daemonNamespace(pid, io) === identity;
  if (!matchesDaemon()) return rejectedIdentity;
  const result = { ...rejectedIdentity, namespaceMatched: true, after: resolverSnapshot(io) };
  const reached = milestone => {
    if (milestones.indexOf(milestone) === milestones.indexOf(result.milestone) + 1) result.milestone = milestone;
  };
  try {
    try { verifyResolver(resolverBinding, io); }
    catch { result.after.state = 'indeterminate'; }
    if (result.after.state !== 'verified_readable') throw Error();
    reached('resolver_admitted');
    signal.throwIfAborted();
    const { address, family } = await lookup(host, { all: false });
    signal.throwIfAborted();
    if (!isIP(address) || isIP(address) !== family) throw Error();
    reached('dns_resolved');
    let ca;
    try { ca = io.readFileSync(caFile); }
    catch { result.outcome = 'tls_trust_unavailable'; }
    if (ca !== undefined) {
      signal.throwIfAborted();
      if (!matchesDaemon()) return rejectedIdentity;
      const status = await attemptHead({ address, family, ca, request, signal, reached });
      signal.throwIfAborted();
      if (result.milestone !== 'tls_verified' || !Number.isInteger(status) || status < 200 || status > 599) throw Error();
      reached('http_response_received');
      result.httpStatus = status;
      result.outcome = 'response';
    }
  } catch {
    result.outcome = signal.aborted ? 'interrupted' : failedAt[milestones.indexOf(result.milestone) + 1];
  }
  return matchesDaemon() ? result : rejectedIdentity;
}

function exact(object, keys) {
  return object !== null && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
}

function validRecord(record) {
  const snapshot = value => exact(value, resolverKeys) && resolverStates.includes(value.state) &&
    resolverKeys.filter(key => key !== 'state').every(key => value[key] === null || typeof value[key] === 'boolean');
  if (!exact(record, packetKeys) || !snapshot(record.before)) return false;
  const { namespaceMatched, after, milestone, outcome, httpStatus } = record;
  if (namespaceMatched === false || namespaceMatched === null) {
    return after === null && milestone === null && httpStatus === null &&
      (namespaceMatched === false ? outcome === 'namespace_identity' : outcome === 'interrupted' || outcome === 'child_unverified');
  }
  if (namespaceMatched !== true || !snapshot(after) || (milestone !== null && !milestones.includes(milestone)) ||
      (after.state === 'verified_readable') !== (milestone !== null)) return false;
  if (milestone === milestones.at(-1)) return outcome === 'response' && Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus <= 599;
  return httpStatus === null && (outcome === failedAt[milestones.indexOf(milestone) + 1] || outcome === 'interrupted' ||
    (milestone === 'dns_resolved' && outcome === 'tls_trust_unavailable'));
}

async function child(args, verifyResolver) {
  try {
    const resolverBinding = Object.freeze(JSON.parse(args[3]));
    const record = await observe(Number(args[0]), args[1], JSON.parse(args[2]), { resolverBinding, verifyResolver });
    if (validRecord(record)) return process.stdout.write(JSON.stringify(record), () => process.exit(0));
  } catch { /* Never render a startup, resolver or HTTP error. */ }
  process.exit(2);
}

// The prepared splice supplies the exact verified source bytes and the R7 native runner.
async function run({ pid, identity, verifyIdentity, before, node, source, resolverSource, resolverBinding, runNative, signal, io = fs }) {
  const absent = outcome => ({ namespaceMatched: null, before, after: null, milestone: null, outcome, httpStatus: null });
  const verify = () => {
    verifyIdentity(pid);
    if (typeof identity !== 'string' || daemonNamespace(pid, io) !== identity) throw Error();
  };
  try { verify(); }
  catch { return { record: { ...absent('namespace_identity'), namespaceMatched: false }, settled: true }; }
  let result;
  try {
    const resolverEntry = 'const resolverModule = { exports: {} };\n' +
      'require("node:vm").compileFunction(' + JSON.stringify(resolverSource) + ', ["require", "module"])(require, resolverModule);\n' +
      'void child(process.argv.slice(1), resolverModule.exports.verifyBoundResolver);';
    result = await runNative(node, ['-e', source + '\n' + resolverEntry, '--',
      String(pid), identity, JSON.stringify(before), JSON.stringify(resolverBinding)],
    { env: { LANG: 'C.UTF-8' }, signal, timeoutMs: 10000, maxBytes: 2048 });
  } catch (error) {
    const interrupted = error.code === 'ABORT_ERR' || error.code === 'ETIMEDOUT';
    const settled = error.settled === true || (error.code === 'ABORT_ERR' && error.pid === undefined);
    return { record: absent(interrupted ? 'interrupted' : 'child_unverified'), settled };
  }
  try {
    verify();
  } catch { return { record: { ...absent('namespace_identity'), namespaceMatched: false }, settled: true }; }
  if (result.exitCode === 0 && result.signal === null && result.stderr.length === 0) {
    try {
      const record = JSON.parse(result.stdout.toString('utf8'));
      if (validRecord(record) && record.namespaceMatched !== null && JSON.stringify(record.before) === JSON.stringify(before)) {
        return { record, settled: true };
      }
    } catch { /* The child closed, but no valid observation can be attributed to it. */ }
  }
  return { record: absent('child_unverified'), settled: true };
}

module.exports = { resolverSnapshot, daemonNamespace, observe, validRecord, run };
