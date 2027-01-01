'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');
const r6 = require('./stage-c-linux-bootstrap-r6.cjs');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = file => fs.readFileSync(file);
const json = file => JSON.parse(read(file));
const dev = 'development/';
const launcher = dev + 'stage-c-linux-bootstrap-r6.sh';
const draft = dev + 'stage-c-linux-bootstrap-r6.workflow.yml.review';
const workflow = '.github/workflows/stage-c-linux-bootstrap-r6.yml';
const suite = dev + 'stage-c-linux-r6-integration.test.cjs';
const integration = dev + 'stage-c-linux-r6-integration-package.json';
const publication = dev + 'stage-c-linux-r6-publication-manifest.json';
const daemonPackage = dev + 'stage-c-linux-r6-bootstrap-package.json';
const r6Sha = 'ec7a857cd121f00d29cf6c24a9f7080f647b75411ce31694fe5062bc1d469641';
const r4Sha = '42032b347484b54294d7cba160ded958856cc52879330c57d91fd4b7efbd1e08';
const adapter = dev + 'stage-c-linux/source-allowlist.json';
const adapterSha = '1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe';
const parents = new Map([
  [daemonPackage, r6Sha],
  [dev + 'stage-c-linux-r5-integration-package.json', '87fdf4d16455fd04e4488b79006081aaac4929a3421fc78d5a564a1967b3a16d'],
  [dev + 'stage-c-linux-daemon-fix-package.json', '0b9869cf49d507e71fd9cac6c7f696e6a45d8cb683e495d6aecc02612fec7809'],
  [dev + 'stage-c-linux-r4-integration-package.json', '0b1406dc9bcec1c13fefae435ee8db0981557b99d12ad928216fdc47756f90cb'],
  [dev + 'stage-c-linux-npm-config-package.json', r4Sha],
  [dev + 'stage-c-linux-r3-integration-package.json', 'f4e278deabe40131607e409021828d6d0180b7d519ecbedbeb3ad51338a71aaa'],
  [dev + 'stage-c-linux-ip-fix-package.json', '6ad93d9265714a6966890c17298370e8b9168e275450c0549eda2df3b8f0ad18'],
  [dev + 'stage-c-linux-r2-integration-package.json', '487adc8c3dfb8748b2852db68c8e636c1bf8401fd4b371c26f6be57448c47f6e'],
  [dev + 'stage-c-linux-hold-diagnostic-package.json', '96deb405cf1afa0246d899b0bd22d03a98b949c8be760f3cc65888db23838aec'],
  [dev + 'stage-c-linux-bootstrap-package.json', '1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201'],
  [dev + 'stage-c-linux-runtime-package.json', 'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886'],
]);
const approvedIntegration = sha(read(integration));
const packages = [integration, ...parents.keys()];
const allowlist = json(adapter);
const sources = [...allowlist.files, ...allowlist.reviewFiles];
const sourcePaths = [...new Set([...packages, ...packages.flatMap(file => json(file).files.map(row => row.path)),
  adapter, ...sources.map(row => row.path)])];
const shell = read(launcher).toString();
const gate = shell.slice(shell.indexOf('# Verify the complete'), shell.indexOf('if [[ "\${2:-}" = confirm ]]'));
const spec = yaml.parse(read(draft).toString());
const job = spec.jobs.staging;
const block = id => job.steps.find(step => step.id === id).run;
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/bash';
const nodePin = 'd95de52ccb76fb2c5775bf176f29f3025e4b19352c092aad51ce5d930717359f';

function runShell(script, cwd, overrides = {}) {
  const env = { ...process.env, APPROVED_INTEGRATION_SHA256: approvedIntegration, APPROVED_BOOTSTRAP_SHA256: r6Sha, ...overrides };
  delete env.BASH_ENV;
  delete env.ENV;
  if (process.platform === 'win32') script = script.replaceAll('/usr/bin/jq', 'node ./jq-fixture.cjs');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd, env, input: script, encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'belt-r6-integration-'));
  t.after(() => {
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), parent);
    fs.rmSync(root, { recursive: true, maxRetries: 0 });
  });
  const checkout = path.join(root, 'movement-app');
  for (const file of sourcePaths) {
    const destination = path.join(checkout, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
  }
  const installed = path.join(root, workflow);
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.copyFileSync(draft, installed, fs.constants.COPYFILE_EXCL);
  // Windows Git Bash has no jq. Use JSON row formatting only in this fixture.
  // The manifests, Bash, sha256sum and cmp all use their real bytes and behavior.
  fs.writeFileSync(path.join(checkout, 'jq-fixture.cjs'), [
    'const fs=require("node:fs");',
    'const [flag, ...args]=process.argv.slice(2); if(flag!=="-er") process.exit(2);',
    'const manifest=JSON.parse(fs.readFileSync(args.at(-1)));',
    'if(args[0]==="--arg" && args[1]==="path" && args[3]===\'.files | map(select(.path == $path)) | if length == 1 then .[0].sha256 else error("launcher_binding") end\'){',
    '  const rows=manifest.files.filter(row=>row.path===args[2]); if(rows.length!==1) process.exit(2); console.log(rows[0].sha256);',
    '} else {',
    '  const expr=args[0]; const tail=\'[] | "\\\\(.sha256)  \\\\(.path)"\';',
    '  if(expr!==".files"+tail && expr!=="(.files + .reviewFiles)"+tail) process.exit(2);',
    '  for(const row of expr[0]==="(" ? [...manifest.files,...manifest.reviewFiles] : manifest.files) console.log(row.sha256+"  "+row.path);',
    '}',
  ].join('\n'), { flag: 'wx' });
  return { root, checkout, installed };
}

function runGate(checkout, overrides) {
  return runShell('set -euo pipefail\ntrap \'exit 2\' ERR\nintegration_sha="$APPROVED_INTEGRATION_SHA256"\n' +
    gate + "\nprintf 'R6_GATE_PASS\\n'\n", checkout, overrides);
}

test('integration binds all twelve manifest layers and all 187 approved adapter paths', () => {
  const paper = json(integration);
  assert.equal(paper.publicationAuthorized, false);
  assert.equal(paper.runtimeAuthorized, false);
  assert.deepEqual(paper.files.map(row => row.path), [launcher, draft, suite]);
  assert.deepEqual(paper.parents.map(row => [row.path, row.sha256]), [...parents]);
  assert.deepEqual([paper.sessionPackageSha256, paper.evidencePackageSha256, paper.acquisitionPackageSha256], [r6Sha, r6Sha, r4Sha]);
  assert.equal(paper.entry, launcher);
  assert.equal(paper.workflowSource, draft);
  assert.equal(paper.workflowDestination, workflow);
  assert.equal(paper.input, 'approved_integration_sha256');
  const checkRow = row => {
    const bytes = read(row.path);
    assert.equal(sha(bytes), row.sha256, row.path);
    assert.equal(bytes.length, row.bytes, row.path);
  };
  for (const file of packages) {
    assert.equal(sha(read(file)), parents.get(file) ?? approvedIntegration);
    json(file).files.forEach(checkRow);
  }
  for (const row of [...paper.files, ...paper.parents, paper.adapterAllowlist]) {
    checkRow(row);
    assert.equal(row.gitMode, '100644');
    assert.equal(row.destination, 'movement-app/' + row.path);
  }
  for (const row of paper.ownerLocalFiles) {
    checkRow(row);
    assert.equal(row.gitMode, '100644');
    assert.ok(!Object.hasOwn(row, 'destination'));
  }
  assert.equal(paper.adapterAllowlist.sha256, adapterSha);
  assert.equal(sources.length + 1, 187);
  assert.equal(require('./stage-c-linux/profile.cjs').baselinePlan(process.cwd(), allowlist).length, 109);
  sources.forEach(row => assert.equal(sha(read(row.path)), row.sha256, row.path));
  assert.equal(sha(read(dev + 'stage-c-linux-bootstrap-r6.cjs')), '34d72198c83d128ea2865b888706037368f0d568eec5a4e00ea4ba1ca6adbd90');
  r6.verify(r6Sha);
});

test('R6 producer reproduces the approved patch with only the version and package entry changed', t => {
  const { checkout } = fixture(t);
  const patch = path.resolve(dev + 'stage-c-linux-r5-image-diagnostic.patch');
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=error-all', '--', patch], {
    cwd: checkout, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sha(read(patch)), '2fbb5cf03ec9a715d9ed14cf5d5fbd99808cea130d38cdd48c0663ac51656338');
  assert.equal(sha(read(dev + 'stage-c-linux-r5-image-diagnostic.test.cjs')),
    'a745ee75bee105bb84e3d677bbcab1b4a8f59bf2112673b83a63030788d86ccf');
  const approved = read(path.join(checkout, dev, 'stage-c-linux-bootstrap-r5.cjs')).toString();
  const versioned = read(dev + 'stage-c-linux-bootstrap-r6.cjs').toString();
  const stripPackageEntry = source => {
    const begin = source.indexOf('function verify(expected) {');
    const end = source.indexOf('\nfunction acquisition(', begin);
    assert.ok(begin > 0 && end > begin);
    return source.slice(0, begin) + source.slice(end);
  };
  assert.equal(stripPackageEntry(versioned)
    .replace('// Staging-only R6 session.', '// Staging-only R5 session.')
    .replaceAll('BELT_LINUX_BOOTSTRAP_R6_V1', 'BELT_LINUX_BOOTSTRAP_V2'), stripPackageEntry(approved));
});

test('the Bash pre-acquisition guard passes the complete pinned graph and rejects the wrong digest routes', t => {
  const { checkout, installed } = fixture(t);
  assert.match(runGate(checkout).stdout, /R6_GATE_PASS/);
  for (const env of [
    { APPROVED_INTEGRATION_SHA256: '' },
    { APPROVED_INTEGRATION_SHA256: r6Sha },
    { APPROVED_INTEGRATION_SHA256: parents.get(dev + 'stage-c-linux-r4-integration-package.json') },
    { APPROVED_BOOTSTRAP_SHA256: r4Sha },
    { APPROVED_BOOTSTRAP_SHA256: '' },
  ]) {
    const result = runGate(checkout, env);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stdout, /R6_GATE_PASS/);
  }
  fs.appendFileSync(installed, '\n# drift\n');
  assert.equal(runGate(checkout).status, 2);
});

test('manifest drift, every parent source and an adapter or migration mirror mismatch stop the shell gate', t => {
  const { checkout } = fixture(t);
  const representatives = [...parents.keys()].flatMap(file => [file, json(file).files[0].path]);
  for (const file of [...representatives, adapter, sources[0].path, sources.at(-1).path]) {
    const copy = path.join(checkout, file);
    fs.appendFileSync(copy, '\n# fixture drift\n');
    const result = runGate(checkout);
    assert.equal(result.status, 2, file);
    assert.doesNotMatch(result.stdout, /R6_GATE_PASS/, file);
    fs.writeFileSync(copy, read(file));
  }
  const copy = path.join(checkout, integration);
  const rehashed = json(copy);
  rehashed.files[0].sha256 = '0'.repeat(64);
  fs.writeFileSync(copy, JSON.stringify(rehashed));
  assert.equal(runGate(checkout).status, 2);
});

test('the workflow verifies the external approval and launcher bytes before either invocation', t => {
  const { checkout } = fixture(t);
  for (const [id, mode] of [['readiness', ''], ['confirmed', ' confirm']]) {
    const run = block(id);
    const invocation = 'exec /usr/bin/env -u BASH_ENV -u ENV /usr/bin/bash --noprofile --norc "$launcher" "$APPROVED_INTEGRATION_SHA256"' + mode;
    assert.ok(run.includes(invocation));
    const probe = run.replace(invocation, 'printf \'BOUND_LAUNCHER %s %s\\n\' "$launcher" "$APPROVED_INTEGRATION_SHA256"' + mode);
    assert.match(runShell(probe, checkout).stdout, /BOUND_LAUNCHER/);
    assert.equal(runShell(probe, checkout, { APPROVED_INTEGRATION_SHA256: r6Sha }).status, 2);
    fs.appendFileSync(path.join(checkout, launcher), '\n# drift\n');
    const denied = runShell(probe, checkout);
    assert.equal(denied.status, 2);
    assert.doesNotMatch(denied.stdout, /BOUND_LAUNCHER/);
    fs.writeFileSync(path.join(checkout, launcher), read(launcher));
  }
});

test('R6 session and confirmation pass R6 digest via real shell framing, with inert test children', t => {
  const { root, checkout } = fixture(t);
  const executable = path.join(root, 'belt-stage-c-bootstrap-555-1/node/node-v24.13.1-linux-x64/bin/node');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  const probe = Buffer.from('#!/usr/bin/bash\nprintf "%s\\n" "$APPROVED_BOOTSTRAP_SHA256" "$@"\n');
  fs.writeFileSync(executable, probe, { mode: 0o700 });
  const prelude = 'set -euo pipefail\ntrap \'exit 2\' ERR\nRUNNER_TEMP="$(cd "$FIXTURE_TEMP" && pwd -P)"\nr6_sha="$APPROVED_BOOTSTRAP_SHA256"\n';
  const bindings = { FIXTURE_TEMP: root, GITHUB_RUN_ID: '555', GITHUB_RUN_ATTEMPT: '1' };
  const confirm = shell.slice(shell.indexOf('  phase=encrypted_readback'), shell.indexOf('\nfi\nphase=resource_ram'));
  assert.equal(runShell(prelude + confirm, checkout, bindings).status, 2);
  const confirmation = runShell(prelude + confirm.replace(nodePin, sha(probe)), checkout, bindings);
  assert.equal(confirmation.status, 0, confirmation.stderr);
  assert.deepEqual(confirmation.stdout.trim().split(/\r?\n/), [
    r6Sha, dev + 'stage-c-linux-bootstrap-r6.cjs', 'confirm', r6Sha,
  ]);
  const namespace = shell.slice(shell.indexOf('/usr/bin/env -i PATH='));
  const sessionPrelude = 'node="$RUNNER_TEMP/belt-stage-c-bootstrap-555-1/node/node-v24.13.1-linux-x64/bin/node"\n' +
    'work="$RUNNER_TEMP/belt-stage-c-bootstrap-555-1"\nparent_mnt=fixture parent_pid=fixture\n';
  const session = runShell(prelude + sessionPrelude + namespace, checkout, {
    ...bindings, GITHUB_REPOSITORY: 'fixture', GITHUB_REF: 'fixture', GITHUB_SHA: 'fixture',
    GITHUB_OUTPUT: 'fixture', RECIPIENT_PUBLIC_PEM: 'fixture',
  });
  assert.equal(session.status, 0, session.stderr);
  assert.deepEqual(session.stdout.trim().split(/\r?\n/), [
    r6Sha, dev + 'stage-c-linux-bootstrap-r6.cjs', 'session', r6Sha,
  ]);
  assert.ok(shell.indexOf(gate) < shell.indexOf('phase=fresh_workspace'));
  assert.ok(shell.indexOf('phase=node_archive_download') > shell.indexOf('exit 0\nfi'));
});

test('actual R6-to-R4 acquisition handoff rejects crossed or missing digests before native execution', () => {
  const repoEnv = { GITHUB_RUN_ID: '555', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: os.tmpdir(),
    APPROVED_BOOTSTRAP_SHA256: r6Sha, UNRELATED: 'reject_this_value' };
  const child = r6.acquisition({ work: os.tmpdir(), node: process.execPath }, repoEnv, 1000, 1000);
  assert.deepEqual(child.args.slice(-3), [require.resolve('./stage-c-linux-bootstrap-r4.cjs'), 'acquire', r4Sha]);
  assert.equal(child.env.APPROVED_BOOTSTRAP_SHA256, r4Sha);
  assert.equal(child.env.UNRELATED, undefined);
  // Permit only the Linux identity check in the test process. The deliberately
  // disallowed attempt 2 bounds even the matching path before any native calls.
  const command = [
    'Object.defineProperty(process,"platform",{value:"linux"});',
    'const file=process.argv[1];',
    'let cli=require(file).cli;',
    // Expose the unchanged R6 private CLI only in the offline child. Its gate
    // still rehashes the approved source on disk and rejects attempt 2.
    'if(!cli){const Module=require("node:module"), path=require("node:path");',
    'const copy=new Module(file,module);copy.filename=file;copy.paths=Module._nodeModulePaths(path.dirname(file));',
    'copy._compile(require("node:fs").readFileSync(file,"utf8")+"\\nmodule.exports.cli=cli;\\n",file);cli=copy.exports.cli;}',
    'cli(process.argv.slice(2)).then(()=>{process.exitCode=99}).catch(error=>{console.log(error.assertion);process.exitCode=2});',
  ].join('\n');
  for (const [version, mode, argSha, envSha, expected] of [
    ['r4', 'acquire', r4Sha, r4Sha, 'no_rerun'],
    ['r4', 'acquire', r4Sha, r6Sha, 'bootstrap_environment_digest'],
    ['r4', 'acquire', r4Sha, undefined, 'bootstrap_environment_digest'],
    ['r4', 'acquire', r6Sha, r6Sha, 'npm_config_package_digest'],
    ['r6', 'session', r6Sha, r6Sha, 'no_rerun'],
    ['r6', 'confirm', r6Sha, r6Sha, 'no_rerun'],
    ['r6', 'session', r6Sha, r4Sha, 'bootstrap_environment_digest'],
    ['r6', 'confirm', r6Sha, r4Sha, 'bootstrap_environment_digest'],
    ['r6', 'session', r4Sha, r4Sha, 'external_bootstrap_digest'],
    ['r6', 'confirm', r4Sha, r4Sha, 'external_bootstrap_digest'],
    ['r6', 'acquire', r6Sha, r6Sha, 'bootstrap_mode'],
  ]) {
    const env = { ...process.env, ...child.env, APPROVED_BOOTSTRAP_SHA256: envSha };
    if (envSha === undefined) delete env.APPROVED_BOOTSTRAP_SHA256;
    delete env.NODE_OPTIONS;
    const result = spawnSync(process.execPath, ['-e', command, require.resolve('./stage-c-linux-bootstrap-' + version + '.cjs'), mode, argSha],
      { env, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout.trim(), expected);
  }
});

test('manual staging job keeps the reviewed isolation, encryption, exact artifact ID and seven-day retention', () => {
  const baseline = yaml.parse(read(dev + 'stage-c-linux-bootstrap-r5.workflow.yml.review').toString());
  assert.deepEqual(Object.keys(spec.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(spec.on.workflow_dispatch.inputs), ['approved_integration_sha256']);
  assert.equal(spec.on.workflow_dispatch.inputs.approved_integration_sha256.required, true);
  assert.equal(spec.on.workflow_dispatch.inputs.approved_integration_sha256.type, 'string');
  assert.equal(job.env.APPROVED_BOOTSTRAP_SHA256, r6Sha);
  const previous = text => text.replaceAll('R6', 'R5').replaceAll('stage-c-linux-bootstrap-r6', 'stage-c-linux-bootstrap-r5')
    .replaceAll('stage-c-linux-r6-integration-package', 'stage-c-linux-r5-integration-package')
    .replace(r6Sha, '0b9869cf49d507e71fd9cac6c7f696e6a45d8cb683e495d6aecc02612fec7809');
  assert.deepEqual(yaml.parse(previous(read(draft).toString())), baseline);
  const upload = job.steps.find(step => step.id === 'sealed');
  assert.equal(upload.with['retention-days'], 7);
  assert.deepEqual(upload.with.path.trim().split('\n').map(file => path.posix.basename(file)), ['evidence.sealed.json', 'integrity.json']);
  assert.match(job.steps.find(step => step.id === 'downloaded').with['artifact-ids'], /steps\.sealed\.outputs\.artifact-id/);
  const original = read(dev + 'stage-c-linux-bootstrap-r5.sh').toString();
  const tail = text => text.slice(text.indexOf('phase=resource_ram'));
  assert.equal(tail(shell).replaceAll('$r6_sha', '$r5_sha').replace('stage-c-linux-bootstrap-r6.cjs session', 'stage-c-linux-bootstrap-r5.cjs session'), tail(original));
  const invoked = [shell, block('readiness'), block('confirmed')].join('\n');
  assert.doesNotMatch(invoked, /stage-c-linux-bootstrap-r[234]\.(?:cjs|sh) |entry\.main|psql|docker run|acquireClaim|verify-local-readiness|workflow_call|secrets\./);
});

test('terminal job returns HOLD unless native readiness and exact artifact confirmation all pass', () => {
  for (const [outcome, native, confirm, code] of [
    ['success', '0', 'success', 0], ['success', '2', 'success', 2], ['success', '0', 'failure', 2],
    ['success', '0', 'skipped', 2], ['failure', '0', 'success', 2], ['', '', '', 2],
  ]) {
    const result = runShell(job.steps.at(-1).run, process.cwd(), {
      READINESS_OUTCOME: outcome, BOOTSTRAP_EXIT_CODE: native, CONFIRM_OUTCOME: confirm,
    });
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stdout, /pricing_certified=no runtime_granted=no/);
  }
});

test('publication binds exactly nine development destinations and one byte-identical workflow on main', () => {
  const paper = json(publication);
  assert.equal(paper.publicationAuthorized, false);
  assert.equal(paper.runtimeAuthorized, false);
  assert.equal(paper.integrationPackageSha256, approvedIntegration);
  assert.equal(paper.approvedBootstrapPackageSha256, r6Sha);
  const files = [...json(daemonPackage).files.map(row => row.path), daemonPackage, launcher, draft, suite, integration];
  assert.deepEqual(paper.developmentFiles.map(row => row.source), [...files, draft]);
  assert.deepEqual(paper.developmentFiles.map(row => row.destination), [...files.map(file => 'movement-app/' + file), workflow]);
  assert.deepEqual(paper.mainFiles, [paper.developmentFiles.at(-1)]);
  assert.equal(paper.uniqueSources, 8);
  assert.equal(paper.developmentDestinationCount, 9);
  assert.equal(paper.mainDestinationCount, 1);
  assert.equal(paper.baseHeads.development, '9a9b9c4e33d165f80c87f792482e4d737fd7d938');
  assert.equal(paper.baseHeads.main, '4fe3566bffd567bf042157061105db2edf123a0d');
  assert.deepEqual(paper.localOnlyFiles, json(integration).ownerLocalFiles);
  for (const row of paper.developmentFiles) {
    const bytes = read(row.source);
    assert.equal(sha(bytes), row.sha256);
    assert.equal(bytes.length, row.bytes);
    assert.equal(row.gitMode, '100644');
  }
  assert.ok(paper.localOnlyFiles.every(row => !Object.hasOwn(row, 'destination')));
});

test('the launcher and every workflow shell block parse without execution', () => {
  for (const script of [shell, ...job.steps.filter(step => step.run).map(step => step.run)]) {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-n'], { input: script, encoding: 'utf8', timeout: 6000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }
});
