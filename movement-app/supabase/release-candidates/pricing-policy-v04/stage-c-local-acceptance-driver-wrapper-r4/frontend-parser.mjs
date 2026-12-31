import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const manifestPath = path.join(repo, 'supabase/release-candidates/pricing-policy-v04/stage-c-development-acceptance/SHA256SUMS.txt');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function loadProductionFrontendParser() {
  const manifest = fs.readFileSync(manifestPath);
  assert.equal(sha(manifest), '8f1475ab231232cf72ca72c6a38407daf3b7fc224d164d46c922a39bc7925851');
  const relative = 'src/services/developmentFinancialCommitment.ts';
  const row = manifest.toString('utf8').trimEnd().split(/\r?\n/).filter(line => line.endsWith('  ' + relative));
  assert.equal(row.length, 1);
  const source = fs.readFileSync(path.join(repo, relative));
  assert.equal(sha(source), row[0].slice(0, 64));
  const text = source.toString('utf8');
  const first = text.indexOf('function parseConfirmation(');
  const last = text.indexOf('export function developmentCommitmentEnabled()');
  assert.ok(first > 0 && last > first);
  const script = "const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;\n"
    + stripTypeScriptTypes(text.slice(first, last)) + '\nparseConfirmation;';
  // Only byte-pinned production source is evaluated. No frontend connection
  // or runtime configuration is replaced, and no credentials enter this VM.
  return vm.runInNewContext(script, {}, { timeout: 1000 });
}
