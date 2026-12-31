'use strict';
// Verified source construction, shared by the actual Linux factory and tests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { builtinModules, createRequire } = require('node:module');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { readPlain, sha, baselinePlan } = require('./profile.cjs');
const fresh = 'supabase/qualification-candidates/early-path-b-persistent-a-k-fresh-corrected-20261217/';
const r19 = 'supabase/qualification-candidates/early-path-j-matrix-continuation-r19-20261220/';
const release = 'supabase/release-candidates/pricing-policy-v04/';
const suite = release + 'stage-c-local-acceptance-driver-wrapper-r4/';
const local = 'development/stage-c-linux/';
const builtins = new Set(builtinModules.flatMap(n => [n, 'node:' + n]));

function sourceAccess(root, list) {
  const pins = new Map([...list.files, ...list.reviewFiles].map(row => [row.path, row.sha256]));
  return relative => {
    assert.ok(pins.has(relative), 'unbound_source');
    const bytes = readPlain(root, relative);
    assert.equal(sha(bytes), pins.get(relative), 'changed_source');
    return bytes;
  };
}
function replaceBetween(source, first, last, replacement) {
  const a = source.indexOf(first), b = source.indexOf(last, a + first.length);
  assert.ok(a >= 0 && b > a && source.indexOf(first, a + first.length) < 0, 'source_layout_changed');
  return source.slice(0, a) + replacement + '\n' + source.slice(b);
}
function constructModules(root, list) {
  const read = sourceAccess(root, list), cache = new Map();
  const inputs = { migrations: baselinePlan(root, list).map(row => ({ ...row, bytes: read(row.source) })) };
  const builtinRequire = createRequire(path.join(root, 'package.json'));
  const redirects = {
    './bindings.cjs': local + 'bindings.cjs', './helper-plan.cjs': fresh + 'helper-plan.cjs',
    './platform-adapter.cjs': fresh + 'platform-adapter.cjs',
    './helper-capability.cjs': r19 + 'helper-capability.cjs', './diagnostics.cjs': r19 + 'diagnostics.cjs', './catalog.cjs':r19+'catalog.cjs',
  };
  function load(relative) {
    if (cache.has(relative)) return cache.get(relative).exports;
    const bytes = read(relative);
    if (relative.endsWith('.json')) return JSON.parse(bytes);
    let source = bytes.toString('utf8').replace(/\r\n/g, '\n');
    if (relative === fresh + 'path-b-transport.cjs') source = replaceBetween(source,
      'function platformPlan(', 'function classifyOfficialInitializer(',
      "function platformPlan(){return require('./linux-platform-plan.json').files;}");
    if (relative === fresh + 'platform-adapter.cjs') source = replaceBetween(source,
      'function historyProfiles(', 'function assertHistoryRows(',
      "function historyProfiles(){return require('./linux-platform-history.json').profiles;}");
    const module = { exports: {} }; cache.set(relative, module);
    const requireBound = specifier => {
      if (builtins.has(specifier)) return builtinRequire(specifier);
      if (specifier === './linux-platform-plan.json') return load(local + 'platform-plan.json');
      if (specifier === './linux-platform-history.json') return load(local + 'platform-history.json');
      const resolved = redirects[specifier] ?? path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier));
      assert.ok(specifier.startsWith('.'), 'unbound_cjs_dependency');
      return load(resolved);
    };
    const filename = path.join(root, relative);
    vm.runInThisContext('(function(require,module,exports,__dirname,__filename){\n' + source + '\n})',
      { filename })(requireBound, module, module.exports, path.dirname(filename), filename);
    return module.exports;
  }
  const bindings = load(local + 'bindings.cjs');
  bindings.review = root;
  bindings.configureInputs(inputs);
  return { read, load, bindings, inputs,
    bootstrap: load(fresh + 'database-bootstrap.cjs'),
    provision: load(local + 'reused-operations.cjs'),
    initializer: load(fresh + 'path-b-transport.cjs'),
    platform: load(fresh + 'platform-adapter.cjs'),
    catalog: load(r19 + 'catalog.cjs'),
    helper: load(r19 + 'helper-lifecycle.cjs'),
    socket: load(fresh + 'socket-transition.cjs'),
    seeds: load(release + 'b2-qualification-cases.cjs') };
}

// These transformations change resolution/OS interfaces only. All pricing,
// lifecycle, consent and financial bodies remain the approved production text.
async function stageSuite({ root, list, destination }) {
  const read = sourceAccess(root, list);
  fs.mkdirSync(destination, { mode: 0o700 });
  const changes = [];
  const write = (relative, bytes) => {
    const file = path.join(destination, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o444 });
    assert.equal(sha(fs.readFileSync(file)), sha(bytes));
  };
  const put = (relative, text) => {
    const file = path.join(destination, relative);
    const before = fs.existsSync(file) ? sha(fs.readFileSync(file)) : null;
    if (before) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, text); fs.chmodSync(file, 0o444); }
    else write(relative, text);
    changes.push({ path: relative, before, after: sha(Buffer.from(text)) });
  };
  for (const row of [...list.files,...list.reviewFiles]) write(row.path, read(row.path));
  const shim = "import fs from 'node:fs';import path from 'node:path';import{fileURLToPath}from'node:url';import{createHash}from'node:crypto';"
    + "export const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');"
    + "export const sha256=b=>createHash('sha256').update(b).digest('hex');";
  put(suite + 'authorization.mjs', shim);
  put('supabase/functions/_shared/package.json','{"type":"module"}\n');
  put(release + 'b2-qualification.cjs', read(local + 'reused-operations.cjs').toString()
    .replace("require('./runner-profile.json')", "require('../../../development/stage-c-linux/runner-profile.json')"));
  // Pending-marker guard is identical to the certified production predicate.
  put(fresh + 'production-adapter.cjs', read(local + 'pending-guard.cjs').toString());
  const graph = read(suite + 'service-graph.mjs').toString().replaceAll('path.win32.isAbsolute', 'path.posix.isAbsolute');
  put(suite + 'service-graph.mjs', graph);
  const executor = read(suite + 'service-executor.mjs').toString();
  const checkpoint = "await persist({ stage: 'services', status: 'started', kind: service.kind, owned });";
  assert.equal(executor.split(checkpoint).length,2);
  const running="assert.equal(rows[0].State.Running, bound.running);";assert.equal(executor.split(running).length,2);
  const effective="if(bound.running){const port={auth:9999,postgrest:3000,edge:9000}[bound.plan.kind];assert.deepEqual(rows[0].NetworkSettings.Ports[port+'/tcp'],[{HostIp:'127.0.0.1',HostPort:String(bound.plan.port)}],'effective_loopback_publication');}";
  put(suite + 'service-executor.mjs',executor.replace(checkpoint,checkpoint+"\n      if(service.kind==='auth')await production.assertAuthenticatedHost(signal);").replace(running,running+'\n    '+effective));
  put(suite + 'entry.mjs', read(local + 'acceptance-driver.mjs').toString());
  let disclosure = read(suite + 'rendered-disclosure.mjs').toString();
  disclosure = disclosure.replace('createRequire(import.meta.url)', 'createRequire(' + JSON.stringify(pathToFileURL(path.join(root, 'package.json')).href) + ')');
  put(suite + 'rendered-disclosure.mjs', disclosure);
  const classifier = read(release + 'stage-c-esm-fixture-continuation/classifier.edge.mjs');
  write('supabase/functions/_shared/belt-b2-approved-producer.edge.mjs', classifier);
  let edge = read(suite + 'overlay/edge-index.ts').toString().replace(/\r\n/g, '\n');
  assert.equal(edge.split("import { createRequire } from 'node:module';").length, 2);
  edge = edge.replace("import { createRequire } from 'node:module';", "import * as classifier from '../../../../functions/_shared/belt-b2-approved-producer.edge.mjs';")
    .replace("const require = createRequire(import.meta.url);\nconst classifier = require('../../../../functions/_shared/belt-b2-approved-producer.cjs') as FixtureClassifier;", '');
  assert.ok(!edge.includes('createRequire'));
  put(suite + 'overlay/edge-index.ts', edge);
  put(suite + 'overlay/index.ts', "import './edge-index.ts';\n");
  // Enforce Linux directory fsync after the unchanged receipt store readback.
  put(suite + 'evidence-base.mjs', read(suite + 'evidence.mjs').toString());
  put(suite + 'evidence.mjs', read(local + 'linux-evidence.mjs').toString());
  return { directory: destination, suiteDirectory: path.join(destination, suite), changes };
}
module.exports = { sourceAccess, constructModules, stageSuite, replaceBetween, fresh, r19, suite, release, local };
