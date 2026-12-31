'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { builtinModules } = require('node:module');
const { sha } = require('./profile.cjs');
const { noRedirect } = require('./private-evidence.cjs');
const { fresh, r19, suite, local } = require('./construction.cjs');
const builtins = new Set(builtinModules.flatMap(x => [x, 'node:' + x]));

function treeDigest(directory, { excludeBin = false } = {}) {
  noRedirect(directory); const records = [];
  function walk(at) {
    for (const name of fs.readdirSync(at).sort()) {
      if (excludeBin && name === '.bin') continue; // no package executable is invoked
      const filename = path.join(at, name), st = fs.lstatSync(filename);
      assert.ok(!st.isSymbolicLink(), 'dependency_redirected');
      if (st.isDirectory()) walk(filename);
      else { assert.ok(st.isFile(), 'dependency_special'); records.push([path.relative(directory, filename).split(path.sep).join('/'), sha(fs.readFileSync(filename))]); }
    }
  }
  walk(directory); return sha(Buffer.from(JSON.stringify(records)));
}
function verifyPackageTree(root, expected) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json')));
  assert.equal(treeDigest(path.join(root, 'node_modules'), { excludeBin: true }), expected, 'npm_tree_binding');
  for (const [relative, record] of Object.entries(lock.packages)) {
    if (!relative || !fs.existsSync(path.join(root, relative, 'package.json'))) continue;
    assert.equal(record.link, undefined, 'npm_link_not_permitted');
    const actual = JSON.parse(fs.readFileSync(path.join(root, relative, 'package.json')));
    assert.equal(actual.version, record.version, 'npm_version_binding');
    assert.match(record.integrity ?? '', /^sha(?:256|384|512)-/);
  }
  for (const name of ['typescript','react','react-dom','react-native-web']) {
    const relative = 'node_modules/' + name; assert.ok(lock.packages[relative]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, relative, 'package.json'))).version, lock.packages[relative].version);
  }
  const seen=new Set();
  function packageClosure(name,from) {
    let candidate;
    for(let at=from;at.startsWith(path.join(root,'node_modules'));at=path.dirname(at)){
      const f=path.join(at,'node_modules',name,'package.json');if(fs.existsSync(f)){candidate=f;break;}if(path.dirname(at)===at)break;
    }
    candidate??=path.join(root,'node_modules',name,'package.json');assert.ok(fs.existsSync(candidate),'required_npm_dependency_missing');
    const directory=path.dirname(candidate),relative=path.relative(root,directory).split(path.sep).join('/');
    assert.ok(lock.packages[relative],'unbound_installed_package');if(seen.has(directory))return;seen.add(directory);
    const metadata=JSON.parse(fs.readFileSync(candidate));assert.equal(metadata.version,lock.packages[relative].version);
    for(const dependency of Object.keys(metadata.dependencies??{}))if(!Object.hasOwn(metadata.optionalDependencies??{},dependency))packageClosure(dependency,directory);
  }
  for(const name of ['typescript','react','react-dom','react-native-web'])packageClosure(name,path.join(root,'node_modules'));
  return lock;
}

function importsOf(ts, filename, text) {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const imports = [];
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      assert.ok(ts.isStringLiteralLike(node.moduleSpecifier)); imports.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      assert.ok(node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]), 'dynamic_dependency_unbound');
      imports.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source); return imports;
}
function verifyStagedGraph(directory, packageRoot, ts) {
  const visited = new Set(), npm = new Set();
  const entrypoints = [suite+'entry.mjs', suite+'lifecycle-runtime.mjs', suite+'service-executor.mjs', suite+'local-vendor.mjs'];
  function walk(relative) {
    if (visited.has(relative)) return;
    assert.ok(!relative.startsWith('../') && !path.posix.isAbsolute(relative));
    const file = path.join(directory, relative); noRedirect(file); assert.ok(fs.statSync(file).isFile(), 'missing_runtime_dependency');
    visited.add(relative);
    for (const dependency of importsOf(ts, relative, fs.readFileSync(file, 'utf8'))) {
      if (builtins.has(dependency)) continue;
      if (!dependency.startsWith('.')) {
        assert.ok(['typescript','react','react/jsx-runtime','react-dom/server','react-native-web'].includes(dependency), 'unbound_package_import');
        npm.add(dependency); continue;
      }
      walk(path.posix.normalize(path.posix.join(path.posix.dirname(relative), dependency)));
    }
  }
  entrypoints.forEach(walk);
  return { files: [...visited].sort(), npm: [...npm].sort() };
}
function verifyConstructionGraph(root, list, ts) {
  const allowed = new Set([...list.files,...list.reviewFiles].map(row => row.path));
  const redirects = { './bindings.cjs':local+'bindings.cjs','./helper-plan.cjs':fresh+'helper-plan.cjs',
    './platform-adapter.cjs':fresh+'platform-adapter.cjs','./helper-capability.cjs':r19+'helper-capability.cjs','./diagnostics.cjs':r19+'diagnostics.cjs','./catalog.cjs':r19+'catalog.cjs',
    './linux-platform-plan.json':local+'platform-plan.json','./linux-platform-history.json':local+'platform-history.json' };
  const files = new Set();
  function walk(relative) {
    assert.ok(allowed.has(relative), 'construction_dependency_not_allowlisted');
    if (files.has(relative)) return; files.add(relative);
    if (relative.endsWith('.json')) return;
    let source = fs.readFileSync(path.join(root, relative),'utf8').replace(/\r\n/g,'\n');
    const { replaceBetween } = require('./construction.cjs');
    if(relative===fresh+'path-b-transport.cjs')source=replaceBetween(source,'function platformPlan(','function classifyOfficialInitializer(',"function platformPlan(){return require('./linux-platform-plan.json').files;}");
    if(relative===fresh+'platform-adapter.cjs')source=replaceBetween(source,'function historyProfiles(','function assertHistoryRows(',"function historyProfiles(){return require('./linux-platform-history.json').profiles;}");
    for(const dependency of importsOf(ts,relative,source)) {
      if(builtins.has(dependency))continue;
      assert.ok(dependency.startsWith('.'),'unbound_construction_package');
      walk(redirects[dependency]??path.posix.normalize(path.posix.join(path.posix.dirname(relative),dependency)));
    }
  }
  for(const file of [local+'bindings.cjs',local+'reused-operations.cjs',fresh+'database-bootstrap.cjs',fresh+'path-b-transport.cjs',
    fresh+'platform-adapter.cjs',r19+'catalog.cjs',r19+'helper-lifecycle.cjs',fresh+'socket-transition.cjs',
    'supabase/release-candidates/pricing-policy-v04/b2-qualification-cases.cjs'])walk(file);
  return [...files].sort();
}
function verifyAdapterGraph(root,list,ts) {
  const allowed=new Set([...list.files,...list.reviewFiles].map(row=>row.path));const visited=new Set();
  const dynamic={
    "pathToFileURL(path.join(staged.suiteDirectory,'local-vendor.mjs'))":suite+'local-vendor.mjs',
    "pathToFileURL(path.join(root,suite,'native-command.mjs'))":suite+'native-command.mjs',
    "pathToFileURL(path.join(__dirname,'runtime.mjs'))":local+'runtime.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory,'entry.mjs'))":local+'acceptance-driver.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory, 'lifecycle-sql.mjs'))":suite+'lifecycle-sql.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory, 'service-graph.mjs'))":suite+'service-graph.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory, 'service-executor.mjs'))":suite+'service-executor.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory,'lifecycle-runtime.mjs'))":suite+'lifecycle-runtime.mjs',
    "pathToFileURL(path.join(staged.suiteDirectory,'supervision.mjs'))":suite+'supervision.mjs',
  };
  // Staged suite dependencies are checked separately after deterministic recipe
  // construction; these bindings close the adapter's own computed imports.
  function walk(relative){assert.ok(allowed.has(relative),'adapter_dependency_not_allowlisted');if(visited.has(relative))return;visited.add(relative);
    if(!relative.startsWith(local)||relative.endsWith('.json')||relative.endsWith('.sql'))return;
    const source=ts.createSourceFile(relative,fs.readFileSync(path.join(root,relative),'utf8'),ts.ScriptTarget.Latest,true);
    function visit(node){
      let value;
      if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier)value=node.moduleSpecifier.text;
      if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||ts.isIdentifier(node.expression)&&node.expression.text==='require')){
        assert.equal(node.arguments.length,1);const arg=node.arguments[0];if(ts.isStringLiteralLike(arg))value=arg.text;
        else {assert.ok(Object.hasOwn(dynamic,arg.getText(source)),'unbound_adapter_dynamic_import');walk(dynamic[arg.getText(source)]);}
      }
      if(value&&!builtins.has(value)){assert.ok(value.startsWith('.'),'unbound_adapter_package');const target=path.posix.normalize(path.posix.join(path.posix.dirname(relative),value));
        if(relative===local+'acceptance-driver.mjs')return; // staged closure is verified, not this source-template location
        walk(target);}
      ts.forEachChild(node,visit);
    }visit(source);
  }walk(local+'entry.cjs');walk(local+'runtime.mjs');return [...visited].sort();
}
function verifyEdgeGraph(directory,ts) {
  const config=JSON.parse(fs.readFileSync(path.join(directory,suite,'overlay/deno.json'))),visited=new Set();
  function walk(relative){assert.ok(!relative.startsWith('../'));if(visited.has(relative))return;visited.add(relative);
    const file=path.join(directory,relative);noRedirect(file);
    for(const dep of importsOf(ts,relative,fs.readFileSync(file,'utf8'))){if(builtins.has(dep))continue;
      const next=dep.startsWith('.')?path.posix.normalize(path.posix.join(path.posix.dirname(relative),dep)):
        Object.hasOwn(config.imports,dep)?path.posix.normalize(path.posix.join(suite,'overlay',config.imports[dep])):null;
      assert.ok(next,'unbound_edge_import');walk(next);}
  }walk(suite+'overlay/index.ts');return [...visited].sort();
}
module.exports = { treeDigest, verifyPackageTree, importsOf, verifyStagedGraph, verifyConstructionGraph,verifyAdapterGraph,verifyEdgeGraph };
