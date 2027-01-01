'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');
const r4 = require('./stage-c-linux-bootstrap-r4.cjs');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = name => fs.readFileSync('development/' + name);
const integration = 'stage-c-linux-r4-integration-package.json';
const configPackage = 'stage-c-linux-npm-config-package.json';
const launcherName = 'stage-c-linux-bootstrap-r4.sh';
const workflowName = 'stage-c-linux-bootstrap-r4.workflow.yml.review';
const workflowPath = '.github/workflows/stage-c-linux-bootstrap-r4.yml';
const chain = new Map([
  [configPackage, '42032b347484b54294d7cba160ded958856cc52879330c57d91fd4b7efbd1e08'],
  ['stage-c-linux-r3-integration-package.json', 'f4e278deabe40131607e409021828d6d0180b7d519ecbedbeb3ad51338a71aaa'],
  ['stage-c-linux-ip-fix-package.json', '6ad93d9265714a6966890c17298370e8b9168e275450c0549eda2df3b8f0ad18'],
  ['stage-c-linux-r2-integration-package.json', '487adc8c3dfb8748b2852db68c8e636c1bf8401fd4b371c26f6be57448c47f6e'],
  ['stage-c-linux-hold-diagnostic-package.json', '96deb405cf1afa0246d899b0bd22d03a98b949c8be760f3cc65888db23838aec'],
  ['stage-c-linux-bootstrap-package.json', '1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201'],
  ['stage-c-linux-runtime-package.json', 'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886'],
]);
const approvedBootstrap = chain.get(configPackage);
const paper = JSON.parse(read(integration));
const integrationSha = sha(read(integration));
const launcher = read(launcherName).toString();
const workflow = yaml.parse(read(workflowName).toString());
const job = workflow.jobs.staging;
const validation = job.steps.find(step => step.name?.startsWith('Verify externally')).run;
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/bash';
const guardStart = '# Verify the complete reviewed source chain before acquisition.';
const launcherGuard = launcher.slice(launcher.indexOf(guardStart), launcher.indexOf('phase=resource_ram')).trimEnd();
const packageNames = [integration, ...chain.keys()];

function runShell(script, cwd, bindings = {}) {
  const env = { ...process.env, ...bindings };
  delete env.BASH_ENV;
  delete env.ENV;
  return spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd, env, input: script, encoding: 'utf8', timeout: 12000, windowsHide: true,
  });
}

function tempTree(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'belt-r4-integration-'));
  t.after(() => {
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), parent);
    fs.rmSync(root, { recursive: true, maxRetries: 0 });
  });
  const checkout = path.join(root, 'movement-app');
  fs.mkdirSync(path.join(checkout, 'development'), { recursive: true });
  fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, workflowPath), read(workflowName), { flag: 'wx' });
  const written = new Set();
  function stage(file) {
    if (written.has(file)) return;
    written.add(file);
    const destination = path.join(checkout, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
  }
  for (const name of packageNames) {
    const bytes = read(name);
    stage('development/' + name);
    for (const row of JSON.parse(bytes).files) stage(row.path);
  }
  // Windows Git Bash has no jq. Only the JSON-to-checksum adapter is simulated.
  // Bash, the manifest and all bytes are real, including sha256sum and cmp.
  fs.writeFileSync(path.join(checkout, 'jq-fixture.cjs'), `
const fs = require('node:fs');
const [flags, expression, filename] = process.argv.slice(2);
if (flags !== '-er' || expression !== '.files[] | "\\\\(.sha256)  \\\\(.path)"') process.exit(2);
for (const row of JSON.parse(fs.readFileSync(filename)).files) console.log(row.sha256 + '  ' + row.path);
`, { flag: 'wx' });
  return { root, checkout };
}

function runGate(checkout, digest = integrationSha, bootstrap = approvedBootstrap, script = validation) {
  const command = process.platform === 'win32' ? script.replaceAll('/usr/bin/jq', 'node ./jq-fixture.cjs') : script;
  return runShell(command + "\nprintf 'R4_GATE_PASS\\n'\n", checkout, {
    APPROVED_INTEGRATION_SHA256: digest, APPROVED_BOOTSTRAP_SHA256: bootstrap,
  });
}

test('all eight manifest digests and source bytes match the approved chain', () => {
  assert.equal(paper.publicationAuthorized, false);
  assert.equal(paper.runtimeAuthorized, false);
  assert.deepEqual(paper.files.map(row => row.path), [launcherName, workflowName, 'stage-c-linux-r4-integration.test.cjs'].map(name => 'development/' + name));
  assert.deepEqual(paper.parents.map(row => [row.path, row.sha256]), [...chain].map(([name, hash]) => ['development/' + name, hash]));
  for (const name of packageNames) {
    const bytes = read(name);
    assert.equal(sha(bytes), name === integration ? integrationSha : chain.get(name));
    for (const row of JSON.parse(bytes).files) {
      const file = fs.readFileSync(row.path);
      assert.equal(sha(file), row.sha256, row.path);
      assert.equal(file.length, row.bytes, row.path);
    }
  }
  assert.equal(paper.entry, 'development/' + launcherName);
  assert.equal(paper.workflowSource, 'development/' + workflowName);
  assert.equal(paper.workflowDestination, workflowPath);
  assert.equal(paper.input, 'approved_integration_sha256');
  assert.equal(paper.evidencePackageSha256, approvedBootstrap);
  r4.verify(approvedBootstrap);
});

test('workflow and launcher select only R4 after checking the complete chain', () => {
  assert.ok(validation.includes(launcherGuard));
  assert.equal((launcherGuard.match(/^verify_package "/gm) || []).length, packageNames.length);
  assert.ok(launcher.indexOf(launcherGuard) < launcher.indexOf('phase=resource_ram'));
  assert.ok(launcher.indexOf(launcherGuard) < launcher.indexOf('phase=fresh_workspace'));
  assert.ok(launcher.includes('APPROVED_BOOTSTRAP_SHA256="$r4_sha"'));
  assert.ok(launcher.includes('"$node" development/stage-c-linux-bootstrap-r4.cjs session "$r4_sha"'));
  assert.equal(job.env.APPROVED_BOOTSTRAP_SHA256, approvedBootstrap);
  const child = r4.acquisitionInvocation({ work: os.tmpdir(), node: process.execPath }, job.env, 1000, 1000);
  assert.deepEqual(child.args.slice(-3), [require.resolve('./stage-c-linux-bootstrap-r4.cjs'), 'acquire', approvedBootstrap]);
  assert.equal(child.env.APPROVED_BOOTSTRAP_SHA256, approvedBootstrap);
  const readiness = job.steps.find(step => step.id === 'readiness').run;
  assert.ok(readiness.includes('/usr/bin/bash development/stage-c-linux-bootstrap-r4.sh "$APPROVED_INTEGRATION_SHA256"'));
  const confirm = job.steps.find(step => step.id === 'confirmed').run;
  assert.ok(confirm.indexOf('sha256sum --check --status') < confirm.indexOf(' confirm '));
  assert.ok(confirm.includes('"$node" development/stage-c-linux-bootstrap-r4.cjs confirm "$APPROVED_BOOTSTRAP_SHA256"'));
  assert.doesNotMatch([launcher, readiness, confirm].join('\n'), /stage-c-linux-bootstrap-r[23]\.(?:cjs|sh)\s/);
  assert.ok(job.steps.findIndex(step => step.run === validation) < job.steps.findIndex(step => step.id === 'readiness'));
});

test('matching independently supplied digest passes the shell gate and root workflow identity check', t => {
  const { checkout } = tempTree(t);
  const standalone = 'set -euo pipefail\nintegration_sha="$APPROVED_INTEGRATION_SHA256"\n' + launcherGuard;
  for (const gate of [validation, standalone]) {
    const result = runGate(checkout, integrationSha, approvedBootstrap, gate);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /R4_GATE_PASS/);
  }
  fs.appendFileSync(path.join(checkout, '..', workflowPath), '\n# drift\n');
  const drift = runGate(checkout);
  assert.equal(drift.status, 2, drift.stderr);
  assert.doesNotMatch(drift.stdout, /R4_GATE_PASS/);
});

test('missing or wrong approval, R3 digest substitution and local rehash fail before acquisition', t => {
  const { checkout } = tempTree(t);
  for (const [incoming, bootstrap] of [
    ['', approvedBootstrap],
    ['0'.repeat(64), approvedBootstrap],
    [integrationSha, chain.get('stage-c-linux-ip-fix-package.json')],
    [integrationSha, ''],
  ]) {
    const wrong = runGate(checkout, incoming, bootstrap);
    assert.equal(wrong.status, 2, wrong.stderr);
    assert.doesNotMatch(wrong.stdout, /R4_GATE_PASS/);
  }
  const record = structuredClone(paper);
  const changed = path.join(checkout, record.files[0].path);
  fs.appendFileSync(changed, '\n# changed launcher\n');
  record.files[0].sha256 = sha(fs.readFileSync(changed));
  record.files[0].bytes = fs.statSync(changed).size;
  fs.writeFileSync(path.join(checkout, 'development', integration), JSON.stringify(record));
  const stale = runGate(checkout);
  assert.equal(stale.status, 2, stale.stderr);
  assert.doesNotMatch(stale.stdout, /R4_GATE_PASS/);
});

test('each parent manifest and representative source row is independently enforced', t => {
  const { checkout } = tempTree(t);
  for (const name of chain.keys()) {
    for (const [file, bytes] of [['development/' + name, read(name)], [JSON.parse(read(name)).files[0].path, fs.readFileSync(JSON.parse(read(name)).files[0].path)]]) {
      const destination = path.join(checkout, file);
      fs.appendFileSync(destination, '\n# drift\n');
      const result = runGate(checkout);
      assert.equal(result.status, 2, file + ': ' + result.stderr);
      assert.doesNotMatch(result.stdout, /R4_GATE_PASS/);
      fs.writeFileSync(destination, bytes);
    }
  }
});

test('workflow stays manual and staging-only with the reviewed R3 isolation', () => {
  const baseline = yaml.parse(read('stage-c-linux-bootstrap-r3.workflow.yml.review').toString());
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['approved_integration_sha256']);
  assert.equal(workflow.on.workflow_dispatch.inputs.approved_integration_sha256.required, true);
  assert.equal(workflow.on.workflow_dispatch.inputs.approved_integration_sha256.type, 'string');
  assert.equal(job.env.APPROVED_INTEGRATION_SHA256, '${{ inputs.approved_integration_sha256 }}');
  const adjusted = structuredClone(workflow);
  adjusted.name = baseline.name;
  adjusted.on = baseline.on;
  adjusted.jobs.staging.env = baseline.jobs.staging.env;
  for (const id of ['readiness', 'confirmed']) {
    adjusted.jobs.staging.steps.find(step => step.id === id).run = baseline.jobs.staging.steps.find(step => step.id === id).run;
  }
  adjusted.jobs.staging.steps.find(step => step.run === validation).run =
    baseline.jobs.staging.steps.find(step => step.name?.startsWith('Verify externally')).run;
  adjusted.jobs.staging.steps[adjusted.jobs.staging.steps.length - 1] = baseline.jobs.staging.steps.at(-1);
  assert.deepEqual(adjusted, baseline);
  const original = read('stage-c-linux-bootstrap-r3.sh').toString();
  const tail = s => s.slice(s.indexOf('phase=resource_ram'));
  assert.equal(tail(launcher).replaceAll('$r4_sha', '$r3_sha').replace('stage-c-linux-bootstrap-r4.cjs session', 'stage-c-linux-bootstrap-r3.cjs session'), tail(original));
  for (const pattern of ['entry.main', 'psql', 'docker run', 'acquireClaim', 'verify-local-readiness', 'workflow_call', 'secrets.']) {
    assert.ok(!(launcher + JSON.stringify(workflow)).includes(pattern), pattern);
  }
});

test('terminal Bash returns 2 unless native readiness and exact artifact confirmation both pass', () => {
  const final = job.steps.at(-1).run;
  for (const [outcome, native, confirm, expected] of [
    ['success', '0', 'success', 0], ['success', '2', 'success', 2], ['success', '0', 'failure', 2],
    ['success', '0', 'skipped', 2], ['failure', '0', 'success', 2], ['', '', '', 2],
  ]) {
    const r = runShell(final, process.cwd(), { READINESS_OUTCOME: outcome, BOOTSTRAP_EXIT_CODE: native, CONFIRM_OUTCOME: confirm });
    assert.equal(r.status, expected, r.stderr);
    assert.match(r.stdout, /pricing_certified=no runtime_granted=no/);
    if (expected !== 0) assert.match(r.stdout, /HOLD.*no_retry=yes/);
  }
  const upload = job.steps.find(step => step.id === 'sealed');
  assert.equal(upload.with['retention-days'], 7);
  assert.equal(upload.with.overwrite, false);
  assert.deepEqual(upload.with.path.trim().split('\n').map(file => path.posix.basename(file)), ['evidence.sealed.json', 'integrity.json']);
  assert.equal(job.steps.find(step => step.id === 'downloaded').with['digest-mismatch'], 'error');
});

test('confirmation checks the Node pin first, then invokes R4 with identical environment and argv digests', t => {
  const { root, checkout } = tempTree(t);
  const executable = path.join(root, 'belt-stage-c-bootstrap-555-1', 'node', 'node-v24.13.1-linux-x64', 'bin', 'node');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  const probe = Buffer.from('#!/usr/bin/bash\nprintf "%s\\n" "$APPROVED_BOOTSTRAP_SHA256" "$@"\n');
  fs.writeFileSync(executable, probe, { flag: 'wx', mode: 0o700 });
  const env = { FIXTURE_TEMP: root, GITHUB_RUN_ID: '555', GITHUB_RUN_ATTEMPT: '1', APPROVED_BOOTSTRAP_SHA256: approvedBootstrap };
  const prelude = 'RUNNER_TEMP="$(cd "$FIXTURE_TEMP" && pwd -P)"\n';
  const confirm = job.steps.find(step => step.id === 'confirmed').run;
  const blocked = runShell(prelude + confirm, checkout, env);
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stdout, /HOLD check=encrypted_readback/);
  assert.doesNotMatch(blocked.stdout, /bootstrap-r4\.cjs/);
  // Bind only the synthetic executable at the native boundary. The actual
  // confirmation arguments and environment are exercised through Bash.
  const nodePin = 'd95de52ccb76fb2c5775bf176f29f3025e4b19352c092aad51ce5d930717359f';
  assert.ok(confirm.includes(nodePin));
  const result = runShell(prelude + confirm.replace(nodePin, sha(probe)), checkout, env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    approvedBootstrap, 'development/stage-c-linux-bootstrap-r4.cjs', 'confirm', approvedBootstrap,
  ]);
});

test('publication inventory binds the exact new files and byte-identical workflow destinations', () => {
  const publication = JSON.parse(read('stage-c-linux-r4-publication-manifest.json'));
  assert.equal(publication.publicationAuthorized, false);
  assert.equal(publication.runtimeAuthorized, false);
  assert.equal(publication.integrationPackageSha256, integrationSha);
  assert.equal(publication.approvedBootstrapPackageSha256, approvedBootstrap);
  const developmentPaths = [
    'stage-c-linux-bootstrap-r4.cjs', 'stage-c-linux-npm-config.test.cjs', configPackage,
    launcherName, workflowName, 'stage-c-linux-r4-integration.test.cjs', integration,
  ].map(name => 'movement-app/development/' + name);
  assert.deepEqual(publication.files.map(row => row.destination), [...developmentPaths, workflowPath]);
  assert.deepEqual(publication.defaultBranchFiles, [publication.files.at(-1)]);
  assert.equal(publication.developmentDestinationCount, 8);
  assert.equal(publication.mainDestinationCount, 1);
  for (const row of publication.files) {
    const bytes = fs.readFileSync(row.source);
    assert.equal(row.sha256, sha(bytes));
    assert.equal(row.bytes, bytes.length);
    assert.equal(row.gitMode, '100644');
    assert.equal(row.destination, row.source.endsWith(workflowName) && row.destination === workflowPath
      ? workflowPath : 'movement-app/' + row.source);
  }
});

test('Bash parses the new launcher and every workflow shell block without execution', () => {
  for (const source of [launcher, ...job.steps.filter(step => step.run).map(step => step.run)]) {
    const r = spawnSync(bash, ['--noprofile', '--norc', '-n'], { input: source, encoding: 'utf8', timeout: 6000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  }
});
