'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const r3 = require('./stage-c-linux-bootstrap-r3.cjs');
const r4 = require('./stage-c-linux-bootstrap-r4.cjs');
const pins = require('./stage-c-linux-prerequisites.json');

const uid = 1000;
const gid = 1001;
const bundle = process.platform === 'win32'
  ? path.join(path.dirname(process.execPath), 'node_modules', 'npm')
  : path.join(path.dirname(path.dirname(process.execPath)), 'lib', 'node_modules', 'npm');

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const work = fs.mkdtempSync(path.join(temp, 'belt-r4-npm-'));
  const user = path.join(work, 'npm-user.npmrc');
  const global = path.join(work, 'npm-global.npmrc');
  const targets = [user, global, path.join(work, 'target'), path.join(work, 'redirect'), path.join(work, 'missing')];
  const opened = [];
  const descriptors = new Map();
  t.after(() => {
    assert.equal(fs.realpathSync(work), work);
    for (const file of targets) {
      let entry;
      try { entry = fs.lstatSync(file); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (entry?.isDirectory()) {
        fs.rmdirSync(file);
      } else if (entry) {
        fs.unlinkSync(file);
      }
    }
    fs.rmdirSync(work);
  });
  // Exercise real exclusive opens and inode/size readbacks. Emulate Linux
  // UID/GID/modes at the stat boundary on workstations without POSIX metadata.
  const metadata = new Map();
  function decorate(file, stat) {
    const owner = file === work || file.startsWith(work + path.sep);
    const permissions = stat.isDirectory() ? (file === work ? 0o700 : 0o755) : 0o600;
    const { mode = permissions, ...override } = metadata.get(file) ?? {};
    return Object.assign(stat, { uid: owner ? uid : 0, gid, mode: (stat.mode & ~0o7777) | mode }, override);
  }
  const io = {
    lstatSync: file => decorate(file, fs.lstatSync(file)),
    realpathSync: fs.realpathSync,
    openSync(file, flags, mode) {
      opened.push({ file, flags, mode });
      const fd = fs.openSync(file, flags, mode);
      descriptors.set(fd, file);
      return fd;
    },
    fstatSync: fd => decorate(descriptors.get(fd), fs.fstatSync(fd)),
    fsyncSync: fs.fsyncSync,
    closeSync(fd) { descriptors.delete(fd); fs.closeSync(fd); },
  };
  const p = { work, node: process.execPath };
  const env = { HTTPS_PROXY: 'fixture-not-inherited', npm_config_userconfig: 'fixture-not-inherited' };
  const signal = new AbortController().signal;
  const install = (run, overrides = {}) => r4.installPinnedNpm(
    overrides.p ?? p, pins, { env, signal, run }, io, overrides.uid ?? uid, gid);
  const mustNotRun = () => { assert.fail('npm spawn boundary reached'); };
  return { work, user, global, targets, p, signal, metadata, opened, descriptors, io, install, mustNotRun };
}

test('pinned npm config loader rejects R3 and accepts distinct R4 config files without installing', async t => {
  const f = fixture(t);
  assert.equal(process.version, 'v24.13.1');
  assert.equal(require(path.join(bundle, 'package.json')).version, '11.8.0');
  const configPath = path.join(bundle, 'node_modules', '@npmcli', 'config');
  const Config = require(configPath);
  const { definitions, flatten, nerfDarts, shorthands } = require(path.join(configPath, 'lib', 'definitions'));
  function load(file, args, env) {
    const config = new Config({
      npmPath: bundle, definitions, flatten, nerfDarts, shorthands, platform: 'linux',
      cwd: f.work, env, argv: [file, ...args],
    });
    return config.load().then(() => config);
  }
  const original = r3.commandPlan(f.p, pins);
  await assert.rejects(load(original.npm.file, original.npm.args, { HOME: f.work }),
    /double-loading config .*dev.null" as "global", previously loaded as "user"/);

  await f.install(async (file, args, options) => {
    assert.equal(file, original.npm.file);
    assert.deepEqual(args.slice(0, -2), original.npm.args.slice(0, -2));
    assert.deepEqual(args.slice(-2), ['--userconfig=' + f.user, '--globalconfig=' + f.global]);
    assert.equal(options.cwd, path.resolve(__dirname, '..'));
    assert.equal(options.signal, f.signal);
    assert.equal(options.timeoutMs, original.npm.timeoutMs);
    assert.equal(options.maxBytes, 1048576);
    assert.equal(options.env.HOME, path.join(f.work, 'home'));
    assert.equal(options.env.TMPDIR, f.work);
    assert.equal(options.env.npm_config_cache, path.join(f.work, 'npm-cache'));
    assert.equal(options.env.HTTPS_PROXY, undefined);
    assert.equal(options.env.npm_config_userconfig, undefined);
    const config = await load(file, args, { ...options.env });
    assert.equal(config.get('userconfig'), f.user);
    assert.equal(config.get('globalconfig'), f.global);
    assert.equal(config.get('ignore-scripts'), true);
    assert.equal(config.get('audit'), false);
    assert.equal(config.get('fund'), false);
    assert.match(config.get('registry'), /^https:\/\/registry\.npmjs\.org\/?$/);
    assert.equal(config.get('cache'), path.join(f.work, 'npm-cache'));
    return { exitCode: 0, signal: null };
  });
  assert.deepEqual(f.opened.map(entry => entry.file), [f.user, f.global]);
  for (const { flags, mode, file } of f.opened) {
    assert.equal(flags, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0));
    assert.equal(mode, 0o600);
    assert.equal(fs.lstatSync(file).size, 0);
  }
  assert.equal(f.descriptors.size, 0);
  assert.deepEqual(r4.commandPlan(f.p, pins).images, original.images);
});

test('existing file and directory collisions never truncate or reach npm', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.user, 'preserve');
  await assert.rejects(f.install(f.mustNotRun), /npm_config_collision/);
  assert.equal(fs.readFileSync(f.user, 'utf8'), 'preserve');
  fs.unlinkSync(f.user);
  fs.mkdirSync(f.user);
  await assert.rejects(f.install(f.mustNotRun), /npm_config_collision/);
  assert.ok(fs.lstatSync(f.user).isDirectory());
  assert.ok(!fs.existsSync(f.global));
});

test('exclusive open rejects a file inserted after the absence check', async t => {
  const f = fixture(t);
  const open = f.io.openSync;
  f.io.openSync = (file, flags, mode) => {
    fs.writeFileSync(file, 'inserted', { flag: 'wx' });
    return open(file, flags, mode);
  };
  await assert.rejects(f.install(f.mustNotRun), /npm_config_collision/);
  assert.equal(fs.readFileSync(f.user, 'utf8'), 'inserted');
  assert.ok(!fs.existsSync(f.global));
});

test('rejects existing and dangling symlinks without writing through them', async t => {
  const f = fixture(t);
  const target = f.targets[2], missing = f.targets[4];
  fs.mkdirSync(target);
  for (const destination of [target, missing]) {
    fs.symlinkSync(destination, f.user, process.platform === 'win32' ? 'junction' : 'dir');
    const binding = fs.readlinkSync(f.user);
    await assert.rejects(f.install(f.mustNotRun), /npm_config_collision/);
    assert.equal(fs.readlinkSync(f.user), binding);
    fs.unlinkSync(f.user);
  }
  assert.deepEqual(fs.readdirSync(target), []);
  assert.ok(!fs.existsSync(missing));
});

test('rejects a redirected workspace and group-writable ancestry before creation', async t => {
  const f = fixture(t);
  if (process.platform === 'win32') {
    fs.symlinkSync(f.work, f.targets[3], 'junction');
  } else {
    fs.symlinkSync(f.work, f.targets[3], 'dir');
  }
  f.metadata.set(f.targets[3], { uid, gid, mode: 0o700 });
  await assert.rejects(f.install(f.mustNotRun, { p: { ...f.p, work: f.targets[3] } }), /npm_config_ancestry/);
  f.metadata.set(path.dirname(f.work), { mode: 0o775 });
  await assert.rejects(f.install(f.mustNotRun), /npm_config_ancestry/);
  assert.deepEqual(f.opened, []);
});

test('rejects the wrong workspace owner, group or mode, and requires an unprivileged identity', async t => {
  const f = fixture(t);
  for (const bad of [{ uid: 1002 }, { gid: 1003 }, { mode: 0o750 }]) {
    f.metadata.set(f.work, bad);
    await assert.rejects(f.install(f.mustNotRun), /npm_config_workspace/);
  }
  await assert.rejects(f.install(f.mustNotRun, { uid: 0 }), /npm_config_identity/);
  assert.deepEqual(f.opened, []);
});

test('rejects config owner, mode, hard-link count or nonzero size at descriptor readback', async t => {
  const f = fixture(t);
  for (const bad of [{ uid: 1002 }, { gid: 1003 }, { mode: 0o640 }, { nlink: 2 }, { size: 1 }]) {
    f.metadata.set(f.user, bad);
    await assert.rejects(f.install(f.mustNotRun), /npm_config_file/);
    assert.equal(f.descriptors.size, 0);
    fs.unlinkSync(f.user);
  }
});

test('rejects descriptor identity replacement before npm can use a path', async t => {
  const f = fixture(t);
  const pathnameIdentity = { dev: 21, ino: 101, ctimeMs: 123 };
  const descriptorIdentity = { dev: 21, ino: 102, ctimeMs: 123 };
  assert.notEqual(pathnameIdentity.ino, descriptorIdentity.ino);
  const lstat = f.io.lstatSync;
  const fstat = f.io.fstatSync;
  let observed = descriptorIdentity;
  f.io.lstatSync = file => Object.assign(lstat(file), file === f.user ? pathnameIdentity : {});
  f.io.fstatSync = fd => Object.assign(fstat(fd), f.descriptors.get(fd) === f.user ? observed : {});
  let launches = 0;
  const run = async () => {
    launches++;
    return { exitCode: 0, signal: null };
  };
  await assert.rejects(f.install(run), { assertion: 'npm_config_file_changed' });
  assert.equal(launches, 0);
  assert.equal(f.descriptors.size, 0);
  fs.unlinkSync(f.user);
  observed = pathnameIdentity;
  await f.install(run);
  assert.equal(launches, 1);
});

test('does not credit success when a config is changed during the native command', async t => {
  const f = fixture(t);
  let starts = 0;
  await assert.rejects(f.install(async () => {
    starts++;
    fs.writeFileSync(f.global, 'unexpected content');
    return { exitCode: 0, signal: null };
  }), /npm_config_file/);
  assert.equal(starts, 1);
});

test('second-file creation failure leaves the first private file and never starts npm', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.global, 'occupied');
  await assert.rejects(f.install(f.mustNotRun), /npm_config_collision/);
  assert.equal(fs.lstatSync(f.user).size, 0);
  assert.equal(fs.readFileSync(f.global, 'utf8'), 'occupied');
  assert.equal(f.descriptors.size, 0);
});

test('native failure and uncertain settlement propagate without retry', async t => {
  const f = fixture(t);
  let starts = 0;
  await assert.rejects(f.install(async () => {
    starts++;
    return { exitCode: 1, signal: null };
  }), /npm_install/);
  assert.equal(starts, 1);
  for (const file of [f.user, f.global]) fs.unlinkSync(file);
  const uncertain = Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT', settled: false });
  await assert.rejects(f.install(async () => {
    starts++;
    throw uncertain;
  }), error => error === uncertain);
  assert.equal(starts, 2);
});

test('the real bounded acquisition-child handoff preserves only the approved digest', async t => {
  const f = fixture(t);
  const packageFile = path.join(__dirname, 'stage-c-linux-npm-config-package.json');
  const approved = r4.sha(fs.readFileSync(packageFile));
  r4.verify(approved);
  const env = {
    APPROVED_BOOTSTRAP_SHA256: approved,
    RUNNER_TEMP: f.work,
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    RUNNER_ENVIRONMENT: 'offline-test',
    BELT_UNRELATED_TEST: 'synthetic',
    HTTPS_PROXY: 'synthetic',
  };
  const invocation = r4.acquisitionInvocation(f.p, env, uid, gid);
  assert.deepEqual(invocation.args.slice(0, 7), [
    '--reuid', String(uid), '--regid', String(gid), '--clear-groups', '--no-new-privs', process.execPath,
  ]);
  assert.deepEqual(invocation.env, { ...r4.cleanEnv(f.p, env), APPROVED_BOOTSTRAP_SHA256: approved });
  assert.equal(r4.cleanEnv(f.p, env).APPROVED_BOOTSTRAP_SHA256, undefined);
  const runner = path.join(__dirname, '..', 'supabase', 'release-candidates', 'pricing-policy-v04',
    'stage-c-local-acceptance-driver-wrapper-r4', 'native-command.mjs');
  const { runNative } = await import(pathToFileURL(runner));
  // Replace only the Linux privilege-drop boundary to run on Windows. The real
  // child CLI checks the package and digest, then the invalid host fence stops it.
  const childProbe = `
    const [entry, ...args] = process.argv.slice(1);
    const { cli } = require(entry);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    cli(args).then(() => { process.exitCode = 3; }).catch(error => {
      process.stdout.write(JSON.stringify({
        assertion: error.assertion,
        commandDigest: args[1],
        environmentDigest: process.env.APPROVED_BOOTSTRAP_SHA256 ?? null,
        unrelatedPresent: 'BELT_UNRELATED_TEST' in process.env || 'HTTPS_PROXY' in process.env,
      }));
      process.exitCode = 2;
    });
  `;
  const wrong = '0'.repeat(64);
  const missing = { ...invocation.env };
  delete missing.APPROVED_BOOTSTRAP_SHA256;
  for (const [childEnv, expectedDigest, assertion] of [
    [invocation.env, approved, 'ephemeral_github_only'],
    [{ ...invocation.env, APPROVED_BOOTSTRAP_SHA256: wrong }, wrong, 'bootstrap_environment_digest'],
    [missing, null, 'bootstrap_environment_digest'],
  ]) {
    const result = await runNative(invocation.args[6], ['-e', childProbe, ...invocation.args.slice(7)], {
      env: childEnv, timeoutMs: 10000, maxBytes: 4096,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.signal, null);
    assert.equal(result.stderr.length, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      assertion, commandDigest: approved, environmentDigest: expectedDigest, unrelatedPresent: false,
    });
  }
});

test('R4 reuses the pinned R3 staging, tool and dependency boundaries', () => {
  const read = name => fs.readFileSync(path.join(__dirname, name));
  const original = read('stage-c-linux-bootstrap-r3.cjs');
  const updated = read('stage-c-linux-bootstrap-r4.cjs').toString();
  assert.equal(r3.sha(original), '296a6f738d7032ca45c1158f7ac9abdbe95bc4d8792c450e142e875a0c598035');
  assert.equal(r3.sha(read('stage-c-noble-ip-utility.cjs')), '9721403bce40658e7777386ba109436f385fbd44ab794b5a438afb52f267ccb4');
  assert.equal(pins.tools.node.version, '24.13.1');
  const prerequisites = require('./stage-c-linux-prerequisites.cjs');
  assert.deepEqual(prerequisites.npmIntegrityIndex(read('../package-lock.json')), pins.dependencies.npm);

  function section(source, start, end) {
    const first = source.indexOf(start), last = source.indexOf(end, first + 1);
    assert.ok(first >= 0 && last > first);
    return source.slice(first, last);
  }
  const before = original.toString();
  for (const [start, end, updatedEnd = end] of [
    ['function safeName', 'function verify'],
    ['function paths', 'async function nativeRunner', 'function acquisitionInvocation'],
    ['async function nativeRunner', 'function commandPlan', 'function npmConfigPaths'],
    ['async function acquire', ' const plan=commandPlan(p,pins),result=await run', ' await installPinnedNpm(p,pins,'],
    [' return {status:', ' const invoke=async'],
    ['  if(r.exitCode!==0', "  await step('dependency_acquisition'"],
    ['  report.acquisition', 'async function cli'],
    [" const p=paths(env);check(env.GITHUB_ACTIONS", 'module.exports='],
  ]) {
    assert.equal(section(updated, start, updatedEnd), section(before, start, end));
  }
  assert.match(updated, /\['acquire','session','confirm'\]\.includes\(args\[0\]\)/);
  assert.match(updated, /env\.APPROVED_BOOTSTRAP_SHA256===args\[1\]/);
  assert.match(updated, /invoke\('\/usr\/bin\/setpriv',child\.args,900000,false,child\.env\)/);
  assert.doesNotMatch(updated, /entry\.main|pricing\.accept|acquireClaim|psql|migrat(e|ion)|deploy/);
  const install = updated.indexOf(' await installPinnedNpm(p,pins,');
  assert.ok(updated.indexOf("'npm_lock'") < install && install < updated.indexOf("'npm_lock_changed'"));
});

test('external package digest verifies only the scoped R4 delta and approved R3 ancestry', () => {
  const bytes = fs.readFileSync(path.join(__dirname, 'stage-c-linux-npm-config-package.json'));
  assert.equal(r4.verify(r4.sha(bytes)).schema, 'BELT_LINUX_NPM_CONFIG_FIX_V1');
  assert.throws(() => r4.verify('0'.repeat(64)), /npm_config_package_digest/);
});
