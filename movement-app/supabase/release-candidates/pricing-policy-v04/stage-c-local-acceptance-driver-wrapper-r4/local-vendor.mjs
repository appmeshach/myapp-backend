import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Export already acquired bytes only. No resolver, registry or process runs.
export async function exportLockedCache(cacheDirectory, destination, lock) {
  const cached = new Map();
  for (const name of await fs.readdir(cacheDirectory)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const filename = path.join(cacheDirectory, name);
    const stat = await fs.lstat(filename); assert.ok(stat.isFile() && !stat.isSymbolicLink());
    const bytes = await fs.readFile(filename);
    const marker = Buffer.from('\n// denoCacheMetadata=');
    const split = bytes.lastIndexOf(marker); if (split < 0) continue;
    const metadata = JSON.parse(bytes.subarray(split + marker.length).toString('utf8'));
    const url = new URL(metadata.url);
    if (url.origin !== 'https://jsr.io' || url.search || url.hash) continue;
    cached.set(url.pathname, bytes.subarray(0, split));
  }
  const files = []; const packages = new Map();
  for (const [pkg, binding] of Object.entries(lock.jsr)) {
    const hit = /^(@[a-z0-9-]+\/[a-z0-9-]+)@([0-9.]+)$/.exec(pkg); assert.ok(hit);
    const [, name, version] = hit;
    const body = cached.get(`/${name}/${version}_meta.json`); assert.ok(body, 'Missing locked JSR metadata');
    assert.equal(sha(body), binding.integrity, 'Cached JSR metadata differs from lock');
    const meta = JSON.parse(body);
    packages.set(name, { version, exports: meta.exports });
    for (const [file, info] of Object.entries(meta.manifest)) {
      assert.ok(file.startsWith('/') && !file.split('/').some(part => ['..','.'].includes(part)));
      const source = cached.get(`/${name}/${version}${file}`);
      // Only downloaded graph files are required; unused exports may be absent.
      if (!source) continue;
      assert.equal(sha(source), info.checksum.replace(/^sha256-/, ''), 'Cached JSR source differs');
      const relative = `vendor/${name}/${version}${file}`;
      if(destination){const target = path.join(destination, relative);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, source, { flag: 'wx', mode: 0o600 });}
      files.push({ path: relative, sha256: sha(source), source });
    }
  }
  const specifiers = new Set(['jsr:@db/postgres@0.19.5']);
  for (const file of files) {
    if (!/\.(?:[cm]?js|ts|json)$/.test(file.path)) continue;
    for (const match of file.source.toString('utf8').matchAll(/["'](jsr:\/?@[^"'\s]+)["']/g)) specifiers.add(match[1]);
  }
  const imports = {};
  for (const original of specifiers) {
    const normalized = original.replace(/^jsr:\//, 'jsr:');
    const match = /^jsr:(@[a-z0-9-]+\/[a-z0-9-]+)(?:@([^/]+))?(\/.*)?$/.exec(normalized);
    assert.ok(match, 'Invalid cached JSR specifier');
    const [, name, range, subpath] = match; const pkg = packages.get(name); assert.ok(pkg);
    if (range) assert.equal(lock.specifiers[`jsr:${name}@${range}`], pkg.version);
    const exported = pkg.exports[subpath ? '.' + subpath : '.'];
    assert.ok(typeof exported === 'string' && exported.startsWith('./'));
    const relative = `vendor/${name}/${pkg.version}/${exported.slice(2)}`;
    assert.ok(files.some(file => file.path === relative), 'Locked export is not acquired locally');
    imports[original] = 'file:///stage-c/' + relative;
  }
  if(destination)await fs.writeFile(path.join(destination, 'import-map.json'), JSON.stringify({ imports }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  return { files: files.map(({ path: p, sha256 }) => ({ path: p, sha256 })), imports };
}
