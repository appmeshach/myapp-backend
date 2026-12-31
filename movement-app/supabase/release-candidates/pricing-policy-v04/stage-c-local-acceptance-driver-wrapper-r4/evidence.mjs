import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { ReceiptStore, verifyAuthoritativeTerminal } = require('../../../qualification-candidates/early-path-j-matrix-continuation-r19-20261220/receipt-store.cjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export const localCompletionStage = 'STAGE_C_LOCAL_SERVER_AND_WEB_RENDER_COMPLETE';
export const localFrontendCoverage = Object.freeze({
  presentation: 'server_rendered_react_native_web',
  consent: 'requester_consent_handler',
  nativeVisibleDisclosureAcceptance: 'pending',
});

function assertLocalScope(record) {
  assert.equal(record.stage, localCompletionStage);
  assert.deepEqual(record.frontendCoverage, localFrontendCoverage);
}

export async function verifyLocalTerminal(report, readFile = filename => fs.readFile(filename)) {
  assert.equal(report.status, 'PASS');
  assert.equal(report.confirmed, true);
  assertLocalScope(report);
  const bytes = await readFile(report.path);
  assert.equal(sha(bytes), report.receiptSha256);
  const { receipt, bindingPath } = await verifyAuthoritativeTerminal(path.dirname(report.path), report.path, bytes);
  assert.equal(bindingPath, report.commitmentPath);
  assertLocalScope(receipt);
  return receipt;
}

export class StageCEvidence {
  constructor(root, runId, { io = fs } = {}) {
    this.store = new ReceiptStore(root); this.runId = runId; this.io = io;
    this.uncertain = false; this.confirmed = [];
  }
  async publish(record) {
    assert.equal(this.uncertain, false, 'Uncertain evidence cannot be retried');
    const directory = this.store.directory(this.runId);
    const names = await this.io.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    const snapshots = names.filter(name => /^\d{6}\.json$/.test(name)).sort();
    const filename = String(Number(snapshots.at(-1)?.slice(0, 6) ?? 0) + 1).padStart(6, '0') + '.json';
    const value = { ...record, runId: this.runId };
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    let writeError;
    try { await this.store.save(this.runId, value); } catch (error) { writeError = error; }
    try {
      const actual = await this.io.readFile(path.join(directory, filename));
      assert.deepEqual(actual, bytes);
      const binding = { filename, sha256: sha(actual), confirmed: true, lostAcknowledgement: !!writeError };
      this.confirmed.push(binding);
      return binding;
    } catch (cause) {
      this.uncertain = true;
      throw Object.assign(new Error('Stage C receipt publication uncertain', { cause: writeError ?? cause }),
        { receiptUpdateUncertain: true });
    }
  }
  async confirm(binding) {
    assert.equal(this.uncertain, false, 'Uncertain evidence cannot authorize cleanup');
    assert.equal(binding.confirmed, true);
    assert.match(binding.filename, /^\d{6}\.json$/);
    try {
      const bytes = await this.io.readFile(path.join(this.store.directory(this.runId), binding.filename));
      assert.equal(sha(bytes), binding.sha256);
      return JSON.parse(bytes);
    } catch (cause) {
      this.uncertain = true;
      throw Object.assign(new Error('Stage C evidence no longer confirms', { cause }), { receiptUpdateUncertain: true });
    }
  }
  async publishLocalTerminal(value) {
    assert.equal(this.uncertain, false);
    assertLocalScope(value);
    const commitment = await this.store.publishTerminalPass(this.runId, value, {
      cleanupVerifiedWithinDeadline: value.cleanupVerifiedWithinDeadline,
    });
    const report = { ...commitment, status: 'PASS', stage: value.stage, frontendCoverage: value.frontendCoverage };
    try {
      const receipt = await verifyLocalTerminal(report, filename => this.io.readFile(filename));
      assert.deepEqual(receipt, value);
      return report;
    } catch (cause) {
      this.uncertain = true;
      throw Object.assign(new Error('Stage C terminal scope readback is uncertain', { cause }),
        { terminalPublicationUncertain: true });
    }
  }
}
