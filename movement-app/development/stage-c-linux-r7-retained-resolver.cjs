'use strict';

const fs = require('node:fs');
const path = require('node:path').posix;
const { isIP } = require('node:net');
const { createHash } = require('node:crypto');

const resolver = '/etc/resolv.conf';
const directory = 'systemd/resolve';
const leaves = ['stub-resolv.conf', 'resolv.conf', 'io.systemd.Resolve'];
const [stub, upstream, socket] = leaves.map(name => `/run/${directory}/${name}`);
const statOptions = { bigint: true };
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const stubAddresses = ['127.0.0.53', '127.0.0.54'];
const files = [stub, upstream, socket];
const identityFields = ['dev', 'ino', 'ctimeNs', 'size', 'mode', 'uid', 'nlink'];

function check(ok) {
  if (!ok) throw Object.assign(Error('private_resolver_admission'), { assertion: 'private_resolver_admission' });
}

function same(a, b) {
  return identityFields.every(key => a[key] === b[key]);
}

function identity(stat) {
  return identityFields.map(key => stat[key].toString());
}

function trustedDirectories(io, dirs, owners = [0n]) {
  for (const name of dirs) {
    const entry = io.lstatSync(name, statOptions);
    check(entry.isDirectory() && owners.includes(entry.uid) && (entry.mode & 0o022n) === 0n && io.realpathSync(name) === name);
  }
}

function trustedFile(entry) {
  return entry.isFile() && (entry.mode & 0o022n) === 0n && entry.size > 0n && entry.size <= 65536n;
}

function leafStat(io, file, owners, byHandle = false, entry = io.lstatSync(file, statOptions)) {
  check(owners.includes(entry.uid) && entry.nlink === 1n && (byHandle || io.realpathSync(file) === file));
  if (path.basename(file) === leaves[2]) check(entry.isSocket());
  else check(trustedFile(entry));
  return entry;
}

function readBounded(io, file, entry) {
  const fd = io.openSync(file, readFlags);
  try {
    check(same(entry, io.fstatSync(fd, statOptions)));
    const bytes = Buffer.alloc(Number(entry.size) + 1);
    const length = io.readSync(fd, bytes, 0, bytes.length, 0);
    check(length === Number(entry.size) && same(entry, io.fstatSync(fd, statOptions)) &&
      same(entry, io.lstatSync(file, statOptions)) && io.realpathSync(file) === file);
    return bytes.subarray(0, length).toString('utf8');
  } finally { io.closeSync(fd); }
}

function resolverOwners(io) {
  const file = '/etc/passwd';
  const entry = io.lstatSync(file, statOptions);
  check(entry.uid === 0n && entry.nlink === 1n && trustedFile(entry) && io.realpathSync(file) === file);
  const accounts = readBounded(io, file, entry).split('\n').filter(Boolean).map(line => line.split(':'));
  const service = accounts.filter(row => row[0] === 'systemd-resolve');
  if (service.length === 0) return [0n];
  const account = service[0];
  check(service.length === 1 && account.length === 7 && /^[1-9][0-9]{0,9}$/.test(account[2]) &&
    accounts.filter(row => Number(row[2]) === Number(account[2])).length === 1 &&
    ['/usr/sbin/nologin', '/sbin/nologin', '/bin/false'].includes(account[6]));
  return [0n, BigInt(account[2])];
}

function nameservers(io, file, entry) {
  const addresses = [];
  for (const line of readBounded(io, file, entry).split(/\r?\n/)) {
    const [key, address, extra] = line.split(/[;#]/, 1)[0].trim().split(/\s+/);
    if (key !== 'nameserver') continue;
    check(extra === undefined && typeof address === 'string' && isIP(address) !== 0);
    addresses.push(address);
  }
  check(addresses.length > 0);
  return addresses;
}

function resolverEntry(io) {
  const entry = io.lstatSync(resolver, statOptions);
  check(entry.isSymbolicLink() && entry.uid === 0n && entry.nlink === 1n);
  const link = io.readlinkSync(resolver);
  const target = io.realpathSync(resolver);
  check((target === stub || target === upstream) && path.resolve('/etc', link) === target);
  return { entry, link, target };
}

function mountInventory(io) {
  const mounts = io.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const parts = line.split(' - ');
    check(parts.length === 2 && parts[1].split(' ').length === 3);
    const [id, parent, device, sourceRoot, target, options, ...propagation] = parts[0].split(' ');
    check(/^[1-9]\d*$/.test(id ?? '') && /^\d+$/.test(parent ?? '') && /^\d+:\d+$/.test(device ?? '') &&
      sourceRoot?.startsWith('/') && target?.startsWith('/') && Boolean(options));
    const flags = options.split(',').sort();
    check(flags.every(flag => /^[a-z][a-z0-9_-]*$/.test(flag)) && new Set(flags).size === flags.length);
    return { id, parent, device, sourceRoot, target, flags, propagation, backing: parts[1] };
  });
  const byId = new Map(mounts.map(row => [row.id, row]));
  check(byId.size === mounts.length);
  const runMounts = mounts.filter(row => row.target === '/run');
  const covered = new Set(runMounts.map(row => row.parent));
  const visible = runMounts.filter(row => !covered.has(row.id));
  check(visible.length === 1);
  const root = visible[0];
  const stack = new Set();
  let row = root;
  for (; row?.target === '/run'; row = byId.get(row.parent)) {
    check(!stack.has(row.id));
    stack.add(row.id);
  }
  check(row?.target === '/' && stack.size === runMounts.length);
  const admitted = new Map([['/run', root]]);
  for (const row of mounts.filter(row => row.target.startsWith('/run/'))) {
    // Hidden mounts must trace to a known lower /run mount, never an orphan.
    let parent = byId.get(row.parent);
    const seen = new Set([row.id]);
    while (parent?.target.startsWith('/run/')) {
      check(!seen.has(parent.id));
      seen.add(parent.id);
      parent = byId.get(parent.parent);
    }
    check(parent?.target === '/run' && stack.has(parent.id));
    if (parent.id !== root.id) continue;
    check(row.parent === root.id && files.includes(row.target) && !admitted.has(row.target));
    admitted.set(row.target, row);
  }
  const visibleMounts = ['/run', ...files].map(file => {
    const row = admitted.get(file);
    check(row && !row.propagation.some(flag => /^(?:shared|master|propagate_from):/.test(flag)));
    const required = file === '/run' ? ['rw'] : ['ro', 'nosuid', 'nodev', 'noexec'];
    check(required.every(flag => row.flags.includes(flag)) && !row.flags.includes(file === '/run' ? 'ro' : 'rw'));
    return row;
  });
  const hiddenMounts = mounts.filter(row => (row.target === '/run' || row.target.startsWith('/run/')) &&
    !visibleMounts.includes(row));
  return [...visibleMounts, ...hiddenMounts.sort((a, b) => a.id.localeCompare(b.id))];
}

const retainedEntries = ['directory_descriptor', 'stub_resolver_file', 'upstream_resolver_file', 'resolver_socket'];

function retainedFailure(readback, entry, failure) {
  return Object.assign(recheckFailure('retained_source_identity'), { retainedSource: { readback, entry, failure } });
}

function originalSources(io, pid, fd, owners, readback = 'first_readback') {
  const directoryEntry = retainedEntries[0];
  const read = (entry, operation) => {
    try { return operation(); }
    catch { throw retainedFailure(readback, entry, 'read_failure'); }
  };
  const match = (entry, ok) => {
    if (!ok) throw retainedFailure(readback, entry, 'identity_mismatch');
  };
  match(directoryEntry, Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(fd) && fd >= 3);
  const handle = `/proc/${pid}/fd/${fd}`;
  const originalDir = read(directoryEntry, () => io.statSync(handle, statOptions));
  match(directoryEntry, originalDir.isDirectory() && owners.includes(originalDir.uid) && (originalDir.mode & 0o022n) === 0n);
  match(directoryEntry, read(directoryEntry, () => io.readlinkSync(handle)) === `/run/${directory}`);
  // procfs follows the retained directory handle even when /run covers its old path.
  const entries = leaves.map((name, index) => {
    const label = retainedEntries[index + 1];
    const file = `${handle}/${name}`;
    const entry = read(label, () => io.lstatSync(file, statOptions));
    try { return leafStat(io, file, owners, true, entry); }
    catch { throw retainedFailure(readback, label, 'identity_mismatch'); }
  });
  match(directoryEntry, same(originalDir, read(directoryEntry, () => io.statSync(handle, statOptions))));
  match(directoryEntry, read(directoryEntry, () => io.readlinkSync(handle)) === `/run/${directory}`);
  return [originalDir, ...entries].map(identity);
}

function liveResolver(io, owners) {
  const original = resolverEntry(io);
  const admitted = files.map(file => leafStat(io, file, owners));
  check(nameservers(io, stub, admitted[0]).every(address => stubAddresses.includes(address)));
  check(nameservers(io, upstream, admitted[1]).every(address => !stubAddresses.includes(address)));
  const after = resolverEntry(io);
  check(same(original.entry, after.entry) && original.link === after.link && original.target === after.target &&
    same(admitted[files.indexOf(original.target)], io.statSync(resolver, statOptions)));
  return { entry: identity(original.entry), link: original.link, target: original.target, leaves: admitted.map(identity) };
}

function recheckFailure(resolverComparison) {
  return Object.assign(Error('private_resolver_recheck'), { assertion: 'private_resolver_recheck', resolverComparison });
}

function compareState(comparison, observe, expected) {
  try {
    const value = observe();
    if (expected !== undefined) check(digest(value) === expected);
    return value;
  } catch {
    throw recheckFailure(comparison);
  }
}

function compareRetainedEntries(entries, expected, readback) {
  for (const [index, entry] of retainedEntries.entries()) {
    if (digest(entries[index]) !== expected[index]) throw retainedFailure(readback, entry, 'identity_mismatch');
  }
}

function mountedState(io, pid, fd, owners, expected, retainedDigests) {
  const mounts = compareState('mount_inventory', () => mountInventory(io), expected?.mounts);
  const rootIdentity = compareState('run_root_identity', () => {
    const run = io.lstatSync('/run', statOptions);
    check(run.isDirectory() && run.uid === 0n && (run.mode & 0o7777n) === 0o700n);
    return [run.dev.toString(), run.ino.toString()];
  }, expected?.rootIdentity);
  const host = originalSources(io, pid, fd, owners);
  if (expected !== undefined) {
    compareRetainedEntries(host, retainedDigests, 'first_readback');
    if (digest(host) !== expected.host) throw retainedFailure('first_readback', 'aggregate_snapshot', 'identity_mismatch');
  }
  const resolver = compareState('live_resolver_identity', () => liveResolver(io, owners), expected?.resolver);
  compareState('source_leaf_agreement', () => check(JSON.stringify(host.slice(1)) === JSON.stringify(resolver.leaves)));
  const hostReadback = originalSources(io, pid, fd, owners, 'second_readback');
  if (JSON.stringify(host) !== JSON.stringify(hostReadback)) {
    compareRetainedEntries(hostReadback, host.map(digest), 'second_readback');
    throw retainedFailure('second_readback', 'aggregate_snapshot', 'identity_mismatch');
  }
  compareState('mount_inventory', () => check(JSON.stringify(mounts) === JSON.stringify(mountInventory(io))));
  compareState('live_resolver_identity', () => {
    const after = resolverEntry(io);
    check(after.link === resolver.link && after.target === resolver.target &&
      JSON.stringify(identity(after.entry)) === JSON.stringify(resolver.entry) &&
      JSON.stringify(identity(io.statSync('/etc/resolv.conf', statOptions))) ===
        JSON.stringify(resolver.leaves[files.indexOf(after.target)]));
  });
  return { mounts, rootIdentity, host, resolver };
}

function digest(state) {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

const stateKeys = ['mounts', 'rootIdentity', 'host', 'resolver'];
const digestId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function verifyBoundResolver(binding, io = fs) {
  compareState('binding_integrity', () => {
    const components = binding?.components;
    const retainedDigests = binding?.retainedDigests;
    check(digestId(binding?.sha256) && components && Object.keys(components).length === stateKeys.length &&
      stateKeys.every(key => Object.hasOwn(components, key) && digestId(components[key])) &&
      Array.isArray(retainedDigests) && retainedDigests.length === retainedEntries.length &&
      retainedEntries.every((_, index) => digestId(retainedDigests[index])));
  });
  const owners = compareState('resolver_owner_trust', () => resolverOwners(io));
  const state = mountedState(io, binding.pid, binding.fd, owners, binding.components, binding.retainedDigests);
  compareState('binding_integrity', () => check(digest(state) === binding.sha256));
}

function closeSource(io, fd) {
  try { io.closeSync(fd); }
  catch {
    throw Object.assign(Error('private_resolver_handle_close'), { assertion: 'private_resolver_handle_close', settled: false });
  }
}

function admissionFailure(stage, error) {
  const assertion = 'private_resolver_' + stage;
  return Object.assign(Error(assertion), { assertion, ...(error?.settled === false && { settled: false }) });
}

async function mountResolverRun(privateRun, invoke, io = fs) {
  let sourceFd;
  let stage = 'workspace';
  try {
    check(path.isAbsolute(privateRun) && path.normalize(privateRun) === privateRun &&
      privateRun !== '/run' && !privateRun.startsWith('/run/') && io.realpathSync(privateRun) === privateRun);
    const runEntry = io.lstatSync(privateRun, statOptions);
    check(runEntry.isDirectory() && runEntry.uid === 0n && (runEntry.mode & 0o7777n) === 0o700n && !io.readdirSync(privateRun).length);
    stage = 'source_trust';
    trustedDirectories(io, ['/', '/etc', '/run', '/run/systemd']);
    const owners = resolverOwners(io);
    trustedDirectories(io, [`/run/${directory}`], owners);
    const sourceDirectory = io.lstatSync(`/run/${directory}`, statOptions);
    sourceFd = io.openSync(`/run/${directory}`, readFlags | fs.constants.O_DIRECTORY);
    check(same(sourceDirectory, io.fstatSync(sourceFd, statOptions)));
    const pid = process.pid;
    stage = 'source_identity';
    const original = liveResolver(io, owners);
    const host = originalSources(io, pid, sourceFd, owners);
    check(JSON.stringify(host[0]) === JSON.stringify(identity(sourceDirectory)) &&
      JSON.stringify(host.slice(1)) === JSON.stringify(original.leaves));

    stage = 'leaf_staging';
    const mount = args => invoke('/usr/bin/mount', args);
    io.mkdirSync(path.join(privateRun, 'systemd'), { mode: 0o700 });
    io.mkdirSync(path.join(privateRun, directory), { mode: 0o700 });
    for (const [i, file] of files.entries()) {
      stage = 'leaf_staging';
      const target = path.join(privateRun, directory, leaves[i]);
      io.closeSync(io.openSync(target, 'wx', 0o600));
      stage = 'leaf_bind';
      await mount(['--bind', file, target]);
      stage = 'leaf_remount';
      await mount(['-o', 'remount,bind,ro,nosuid,nodev,noexec', target]);
      stage = 'leaf_identity';
      check(JSON.stringify(original.leaves[i]) === JSON.stringify(identity(leafStat(io, target, owners))));
    }
    stage = 'source_readback';
    check(JSON.stringify(liveResolver(io, owners)) === JSON.stringify(original) &&
      JSON.stringify(originalSources(io, pid, sourceFd, owners)) === JSON.stringify(host));
    // Recursive bind copies the three staged submounts along with the empty run-owned root.
    stage = 'recursive_bind';
    await mount(['--rbind', privateRun, '/run']);
    stage = 'mounted_readback';
    const state = mountedState(io, pid, sourceFd, owners);
    check(JSON.stringify(state.host) === JSON.stringify(host) && JSON.stringify(state.resolver) === JSON.stringify(original) &&
      JSON.stringify(state.rootIdentity) === JSON.stringify([runEntry.dev.toString(), runEntry.ino.toString()]));
    check(io.readdirSync('/run').join() === 'systemd' && io.readdirSync('/run/systemd').join() === 'resolve' &&
      io.readdirSync(`/run/${directory}`).sort().join() === [...leaves].sort().join());
    const components = Object.freeze(Object.fromEntries(stateKeys.map(key => [key, digest(state[key])])));
    const retainedDigests = Object.freeze(state.host.map(digest));
    const binding = Object.freeze({ pid, fd: sourceFd, sha256: digest(state), components, retainedDigests });
    let closed = false;
    return Object.freeze({
      binding,
      recheck() {
        if (closed) throw recheckFailure('binding_integrity');
        verifyBoundResolver(binding, io);
      },
      close() {
        if (closed) return;
        closed = true;
        closeSource(io, binding.fd);
      },
    });
  } catch (error) {
    if (sourceFd !== undefined) closeSource(io, sourceFd);
    throw admissionFailure(stage, error);
  }
}

module.exports = { mountResolverRun, verifyBoundResolver };
