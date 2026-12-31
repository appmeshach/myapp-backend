'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');
const r3 = require('./stage-c-linux-bootstrap-r3.cjs');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = name => fs.readFileSync('development/' + name);
const integration = 'stage-c-linux-r3-integration-package.json';
const launcherName = 'stage-c-linux-bootstrap-r3.sh';
const workflowName = 'stage-c-linux-bootstrap-r3.workflow.yml.review';
const workflowPath = '.github/workflows/stage-c-linux-bootstrap-r3.yml';
const chain = new Map([
  ['stage-c-linux-ip-fix-package.json', '6ad93d9265714a6966890c17298370e8b9168e275450c0549eda2df3b8f0ad18'],
  ['stage-c-linux-r2-integration-package.json', '487adc8c3dfb8748b2852db68c8e636c1bf8401fd4b371c26f6be57448c47f6e'],
  ['stage-c-linux-hold-diagnostic-package.json', '96deb405cf1afa0246d899b0bd22d03a98b949c8be760f3cc65888db23838aec'],
  ['stage-c-linux-bootstrap-package.json', '1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201'],
]);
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
  const root = fs.mkdtempSync(path.join(parent, 'belt-r3-integration-'));
  t.after(() => {
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), parent);
    fs.rmSync(root, { recursive: true, maxRetries: 0 });
  });
  const checkout = path.join(root, 'movement-app');
  fs.mkdirSync(path.join(checkout, 'development'), { recursive: true });
  fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, workflowPath), read(workflowName), { flag: 'wx' });
  for (const name of packageNames) {
    const bytes = read(name);
    fs.copyFileSync('development/' + name, path.join(checkout, 'development', name), fs.constants.COPYFILE_EXCL);
    for (const row of JSON.parse(bytes).files) {
      const destination = path.join(checkout, row.path);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(row.path, destination, fs.constants.COPYFILE_EXCL);
    }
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

function workflowGate(checkout, digest = integrationSha) {
  const command = process.platform === 'win32' ? validation.replaceAll('/usr/bin/jq', 'node ./jq-fixture.cjs') : validation;
  return runShell(command + "\nprintf 'R3_GATE_PASS\\n'\n", checkout, { APPROVED_INTEGRATION_SHA256: digest });
}

test('all five manifest digests and file bytes match the approved complete source chain', () => {
  assert.equal(paper.publicationAuthorized, false);
  assert.equal(paper.runtimeAuthorized, false);
  assert.deepEqual(paper.files.map(row => row.path), [launcherName, workflowName, 'stage-c-linux-r3-integration.test.cjs'].map(name => 'development/' + name));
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
  r3.verify(chain.get('stage-c-linux-ip-fix-package.json'));
});

test('workflow and standalone launcher both verify the complete chain before R3 can start', () => {
  assert.ok(validation.includes(launcherGuard));
  assert.equal((launcherGuard.match(/^verify_package "/gm) || []).length, 5);
  assert.ok(launcher.indexOf(launcherGuard) < launcher.indexOf('phase=resource_ram'));
  assert.ok(launcher.indexOf(launcherGuard) < launcher.indexOf('phase=fresh_workspace'));
  assert.ok(launcher.includes('APPROVED_BOOTSTRAP_SHA256="$r3_sha"'));
  assert.ok(launcher.includes('"$node" development/stage-c-linux-bootstrap-r3.cjs session "$r3_sha"'));
  assert.equal(job.env.APPROVED_BOOTSTRAP_SHA256, chain.get('stage-c-linux-ip-fix-package.json'));
  const confirm = job.steps.find(step => step.id === 'confirmed').run;
  assert.ok(confirm.indexOf('sha256sum --check --status') < confirm.indexOf(' confirm '));
  assert.ok(confirm.includes('"$node" development/stage-c-linux-bootstrap-r3.cjs confirm "$APPROVED_BOOTSTRAP_SHA256"'));
  assert.ok(job.steps.findIndex(step => step.run === validation) < job.steps.findIndex(step => step.id === 'readiness'));
});

test('matching independently supplied digest passes the shell gate and root workflow identity check', t => {
  const { checkout } = tempTree(t);
  const result = workflowGate(checkout);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /R3_GATE_PASS/);
  fs.appendFileSync(path.join(checkout, '..', workflowPath), '\n# drift\n');
  const drift = workflowGate(checkout);
  assert.equal(drift.status, 2, drift.stderr);
  assert.doesNotMatch(drift.stdout, /R3_GATE_PASS/);
});

test('wrong external digest and an internally consistent changed package fail before acquisition', t => {
  const { checkout } = tempTree(t);
  const wrong = workflowGate(checkout, '0'.repeat(64));
  assert.equal(wrong.status, 2, wrong.stderr);
  assert.doesNotMatch(wrong.stdout, /R3_GATE_PASS/);
  const record = structuredClone(paper);
  const changed = path.join(checkout, record.files[0].path);
  fs.appendFileSync(changed, '\n# changed launcher\n');
  record.files[0].sha256 = sha(fs.readFileSync(changed));
  record.files[0].bytes = fs.statSync(changed).size;
  fs.writeFileSync(path.join(checkout, 'development', integration), JSON.stringify(record));
  const stale = workflowGate(checkout);
  assert.equal(stale.status, 2, stale.stderr);
  assert.doesNotMatch(stale.stdout, /R3_GATE_PASS/);
});

test('each parent manifest and representative source row is independently enforced', t => {
  const { checkout } = tempTree(t);
  for (const name of chain.keys()) {
    for (const [file, bytes] of [['development/' + name, read(name)], [JSON.parse(read(name)).files[0].path, fs.readFileSync(JSON.parse(read(name)).files[0].path)]]) {
      const destination = path.join(checkout, file);
      fs.appendFileSync(destination, '\n# drift\n');
      const result = workflowGate(checkout);
      assert.equal(result.status, 2, file + ': ' + result.stderr);
      assert.doesNotMatch(result.stdout, /R3_GATE_PASS/);
      fs.writeFileSync(destination, bytes);
    }
  }
});

test('workflow and launcher retain R2 behavior outside the reviewed chain and invocation bindings', () => {
  const baseline = yaml.parse(read('stage-c-linux-bootstrap-r2.workflow.yml.review').toString());
  const adjusted = structuredClone(workflow);
  adjusted.name = baseline.name;
  adjusted.on = baseline.on;
  adjusted.jobs.staging.env = baseline.jobs.staging.env;
  for (const id of ['readiness', 'confirmed']) {
    adjusted.jobs.staging.steps.find(step => step.id === id).run = baseline.jobs.staging.steps.find(step => step.id === id).run;
  }
  adjusted.jobs.staging.steps.find(step => step.run === validation).run =
    baseline.jobs.staging.steps.find(step => step.name?.startsWith('Verify externally')).run;
  assert.deepEqual(adjusted, baseline);
  const original = read('stage-c-linux-bootstrap-r2.sh').toString();
  const tail = s => s.slice(s.indexOf('phase=resource_ram'));
  assert.equal(tail(launcher).replaceAll('$r3_sha', '$diagnostic_sha').replace('stage-c-linux-bootstrap-r3.cjs session', 'stage-c-linux-bootstrap-r2.cjs session'), tail(original));
  for (const pattern of ['entry.main', 'psql', 'docker run', 'acquireClaim', 'verify-local-readiness', 'workflow_call', 'secrets.']) {
    assert.ok(!(launcher + JSON.stringify(workflow)).includes(pattern), pattern);
  }
});

test('terminal Bash returns 2 unless native readiness and exact artifact confirmation both pass', () => {
  const final = job.steps.at(-1).run;
  for (const [native, confirm, expected] of [
    ['0', 'success', 0], ['2', 'success', 2], ['0', 'failure', 2], ['0', 'skipped', 2], ['', '', 2],
  ]) {
    const r = runShell(final, process.cwd(), { BOOTSTRAP_EXIT_CODE: native, CONFIRM_OUTCOME: confirm });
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

test('Bash parses the new launcher and every workflow shell block without execution', () => {
  for (const source of [launcher, ...job.steps.filter(step => step.run).map(step => step.run)]) {
    const r = spawnSync(bash, ['--noprofile', '--norc', '-n'], { input: source, encoding: 'utf8', timeout: 6000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  }
});
