'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { createHostUtilityChecks } = require('./stage-c-noble-ip-utility.cjs');
const { hostExecutable, verify } = require('./stage-c-linux-bootstrap-r3.cjs');

const ip = '/usr/sbin/ip';
const target = '/usr/bin/ip';
const bytes = Buffer.from('synthetic executable bytes');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function fixture() {
  let inode = 0;
  function record(type, mode, extra = {}) {
    return {
      dev: 1, ino: ++inode, uid: 0, gid: 0, mode, nlink: 1, size: bytes.length,
      mtimeMs: 1, ctimeMs: 1, isSymbolicLink: () => type === 'link',
      isFile: () => type === 'file', isDirectory: () => type === 'directory', ...extra,
    };
  }
  const files = new Map();
  for (const name of ['/', '/usr', '/usr/bin', '/usr/sbin']) {
    files.set(name, record('directory', 0o40755));
  }
  for (const name of ['/usr/bin/setpriv', '/usr/bin/mount', target]) {
    files.set(name, record('file', 0o100755));
  }
  files.set(ip, record('link', 0o120777));
  files.set('/bin', record('link', 0o120777));
  const links = new Map([[ip, '/bin/ip'], ['/bin', 'usr/bin']]);
  const opens = [], closed = [];
  const io = {
    lstatSync: name => ({ ...files.get(name) }),
    readlinkSync: name => links.get(name),
    realpathSync: name => name,
    openSync: name => {
      const fd = { name, stat: io.lstatSync(name) };
      opens.push(fd);
      return fd;
    },
    fstatSync: fd => fd.stat,
    readFileSync: () => bytes,
    closeSync: fd => closed.push(fd),
  };
  return { io, files, links, opens, closed, record, checks: createHostUtilityChecks(io, [digest(bytes)]) };
}

function rejects(f, condition) {
  assert.throws(() => f.checks.executableFor(ip), error =>
    error.utility?.expectedPath === ip && error.utility.failedCondition === condition);
}

test('exact package alias and merged /bin admit a pinned regular target and invoke only the canonical path', () => {
  const f = fixture();
  const helpers = f.checks.admit();
  assert.deepEqual(helpers[ip], { executable: target, digest: digest(bytes) });
  assert.equal(hostExecutable(ip, helpers, f.checks), target);
  assert.equal(f.opens.filter(fd => fd.name === target).length, 2);
  assert.ok(f.opens.every(fd => fd.name !== ip));
  assert.deepEqual(f.closed, f.opens);
  assert.throws(() => hostExecutable(ip, {}, f.checks), /host_utility_not_admitted/);
});

for (const [label, link] of [
  ['unexpected target', '/usr/bin/ip'],
  ['relative escape', '../../../tmp/ip'],
  ['absolute escape', '/tmp/ip'],
  ['loop', '/usr/sbin/ip'],
]) {
  test('rejects ' + label + ' without opening the ip executable', () => {
    const f = fixture();
    f.links.set(ip, link);
    rejects(f, 'no_symlink');
    assert.ok(f.opens.every(fd => fd.name !== target && fd.name !== ip));
  });
}

test('rejects a second-hop loop, redirected /bin, or a symlink at the final target', () => {
  for (const link of ['bin', '/tmp/bin']) {
    const f = fixture();
    f.links.set('/bin', link);
    rejects(f, 'ancestor_trust');
  }
  const f = fixture();
  f.files.set(target, f.record('link', 0o120777));
  rejects(f, 'no_symlink');
});

test('rejects non-root or writable parents, redirected parents and non-root link ownership', () => {
  for (const [directory, changes] of [
    ['/usr/sbin', { uid: 1000 }], ['/usr/bin', { mode: 0o40775 }], ['/', { uid: 1000 }],
  ]) {
    const f = fixture();
    Object.assign(f.files.get(directory), changes);
    rejects(f, 'ancestor_trust');
  }
  const redirected = fixture();
  redirected.io.realpathSync = name => name === '/usr/sbin' ? '/tmp/redirect' : name;
  rejects(redirected, 'ancestor_trust');
  const alias = fixture();
  alias.files.get(ip).uid = 1000;
  rejects(alias, 'root_owner');
  const bin = fixture();
  bin.files.get('/bin').uid = 1000;
  rejects(bin, 'ancestor_trust');
});

test('rejects non-root, group-writable, other-writable or nonregular targets', () => {
  for (const [type, mode, uid, condition] of [
    ['file', 0o100755, 1000, 'root_owner'],
    ['file', 0o100775, 0, 'write_restriction'],
    ['file', 0o100757, 0, 'write_restriction'],
    ['directory', 0o40755, 0, 'regular_file'],
  ]) {
    const f = fixture();
    f.files.set(target, f.record(type, mode, { uid }));
    rejects(f, condition);
    assert.ok(f.opens.every(fd => fd.name !== target));
  }
});

test('rejects descriptor swap, target replacement and link changes during hashing', () => {
  const wrongDescriptor = fixture();
  wrongDescriptor.io.fstatSync = fd => fd.name === target ? { ...fd.stat, ino: 999 } : fd.stat;
  rejects(wrongDescriptor, 'file_identity');
  for (const change of [
    f => f.files.set(target, f.record('file', 0o100755)),
    f => f.links.set(ip, '/tmp/ip'),
    f => f.links.set('/bin', 'tmp/bin'),
  ]) {
    const f = fixture();
    f.io.readFileSync = fd => {
      if (fd.name === target) change(f);
      return bytes;
    };
    assert.throws(() => f.checks.admit(), error =>
      ['file_identity', 'ancestor_trust'].includes(error.utility?.failedCondition));
    assert.deepEqual(f.closed, f.opens);
  }
});

test('requires a package digest at admission and repeats target identity and digest checks before use', () => {
  const f = fixture();
  f.io.readFileSync = fd => fd.name === target ? Buffer.from('unexpected bytes') : bytes;
  rejects(f, 'digest');
  assert.throws(() => createHostUtilityChecks(fs, [digest(bytes)]), /host_utility_digest_policy/);
  const changed = fixture(), helpers = changed.checks.admit();
  changed.links.set(ip, '/tmp/ip');
  assert.throws(() => hostExecutable(ip, helpers, changed.checks), error => error.utility.failedCondition === 'no_symlink');
  changed.links.set(ip, '/bin/ip');
  changed.io.readFileSync = () => Buffer.from('changed bytes');
  assert.throws(() => hostExecutable(ip, helpers, changed.checks), error => error.utility.failedCondition === 'digest');
  changed.files.set(ip, changed.record('file', 0o100755));
  assert.throws(() => hostExecutable(ip, helpers, changed.checks), error => error.utility.failedCondition === 'file_identity');
});

test('original regular helpers still use R2 restrictions and have no symlink exception', () => {
  const f = fixture();
  f.files.set(ip, f.record('file', 0o100755));
  const helpers = f.checks.admit();
  assert.equal(hostExecutable(ip, helpers, f.checks), ip);
  assert.equal(hostExecutable('/usr/bin/mount', helpers, f.checks), '/usr/bin/mount');
  for (const name of ['/usr/bin/setpriv', '/usr/bin/mount']) {
    f.files.set(name, f.record('link', 0o120777));
    assert.throws(() => f.checks.admit(), error => error.utility.expectedPath === name && error.utility.failedCondition === 'no_symlink');
    f.files.set(name, f.record('file', 0o100755));
  }
});

test('R3 session differs from R2 only in helper admission, native executable choice and source bindings', () => {
  const r2 = fs.readFileSync('development/stage-c-linux-bootstrap-r2.cjs', 'utf8');
  const r3 = fs.readFileSync('development/stage-c-linux-bootstrap-r3.cjs', 'utf8');
  const section = s => s.slice(s.indexOf('async function session('), s.indexOf('\nasync function cli('));
  assert.equal(section(r3)
    .replace('const executable=hostExecutable(file,helpers);', "if(Object.hasOwn(helpers,file))hostDiagnostics.checkHostUtility(file,helpers[file]);")
    .replace('await run(executable,args,', 'await run(file,args,')
    .replace('report.hostUtilities=Object.fromEntries(Object.entries(helpers).map(([file,record])=>[file,record.digest]));', 'report.hostUtilities=helpers;'), section(r2));
  assert.equal(r3.slice(r3.indexOf('async function cli('), r3.indexOf('module.exports=')),
    r2.slice(r2.indexOf('async function cli('), r2.indexOf('module.exports=')));
});

test('new candidate verifies external digest and preserves the approved R2 package chain', () => {
  const record = fs.readFileSync('development/stage-c-linux-ip-fix-package.json');
  const result = verify(digest(record));
  assert.equal(result.runtimeAuthorized, false);
  assert.throws(() => verify('0'.repeat(64)), /ip_fix_package_digest/);
});
