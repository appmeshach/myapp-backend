'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');

class TerminalPublicationError extends Error {
  constructor(message, { terminalPublicationUncertain = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TerminalPublicationError';
    this.terminalPublicationUncertain = terminalPublicationUncertain;
  }
}

function parseBinding(bytes) {
  const binding = JSON.parse(bytes.toString('utf8'));
  const fields = ['schema', 'receiptFile', 'receiptSha256', 'cleanupVerifiedWithinDeadline'];
  assert.deepEqual(Object.keys(binding), fields, 'Terminal publication binding fields differ');
  assert.deepEqual(bytes, canonical(binding), 'Terminal publication binding is not canonical UTF-8 JSON');
  assert.equal(binding.schema, 'BELT_TERMINAL_PUBLICATION_V1');
  assert.match(binding.receiptFile, /^\d{6}\.json$/);
  assert.match(binding.receiptSha256, /^[a-f0-9]{64}$/);
  assert.equal(binding.cleanupVerifiedWithinDeadline, true);
  return binding;
}

async function verifyAuthoritativeTerminal(directory, receiptPath, receiptBytes) {
  const receiptFile = path.basename(receiptPath);
  const bindingPath = path.join(directory, receiptFile.replace(/\.json$/, '.commit.json'));
  const bindingBytes = await fs.readFile(bindingPath);
  const binding = parseBinding(bindingBytes);
  assert.equal(binding.receiptFile, receiptFile, 'Publication binding points to another receipt');
  assert.equal(binding.receiptSha256, sha256(receiptBytes), 'Publication binding receipt digest differs');
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
    assert.equal(receipt.runId, path.basename(directory), 'Terminal receipt run identity differs');
    assert.equal(receipt.finalStatus, 'PASS');
  assert.equal(receipt.terminalPublication?.state, 'provisional');
  assert.equal(receipt.cleanupVerifiedWithinDeadline, true);
  assert.ok(receipt.events?.some(event => event.name === 'K' && event.status === 'PASS'));
  return { receipt, binding, bindingPath, bindingSha256: sha256(bindingBytes) };
}

class ReceiptStore {
  constructor(root) { this.root = root; }
  directory(runId) {
    assert.match(runId, /^[a-f0-9]{24}$/);
    return path.join(this.root, runId);
  }
  async save(runId, value) {
    const directory = this.directory(runId);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const names = (await fs.readdir(directory)).filter(name => /^\d{6}\.json$/.test(name)).sort();
    if (names.length) {
      const lastBytes = await fs.readFile(path.join(directory, names.at(-1)));
      const last = JSON.parse(lastBytes.toString('utf8'));
      assert.notEqual(last.finalStatus, 'PASS',
        'A terminal PASS snapshot is final and cannot be followed by a contradictory receipt');
    }
    const next = (Number(names.at(-1)?.slice(0, 6) ?? '0') + 1);
    assert.ok(next <= 999999, 'Receipt journal exhausted');
    const filename = String(next).padStart(6, '0') + '.json';
    const handle = await fs.open(path.join(directory, filename), 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    try {
      const folder = await fs.open(directory, 'r');
      try { await folder.sync(); } finally { await folder.close(); }
    } catch { /* Directory fsync is not supported on all Windows filesystems. */ }
    return path.join(directory, filename);
  }
  async publishTerminalPass(runId, value, { cleanupVerifiedWithinDeadline, afterStage,
    link = (stagedPath, finalPath) => fs.link(stagedPath, finalPath),
    readback = filePath => fs.readFile(filePath),
    syncDirectory = async directory => {
      try { const folder = await fs.open(directory, 'r'); try { await folder.sync(); } finally { await folder.close(); } }
      catch (error) { if (!['EINVAL','ENOTSUP','EISDIR','EPERM'].includes(error?.code)) throw error; }
    } } = {}) {
    assert.equal(cleanupVerifiedWithinDeadline, true,
      'Terminal PASS requires cleanup and final verification to have completed within the aggregate deadline');
    assert.equal(value?.finalStatus, 'PASS');
    assert.ok(value?.events?.some(event => event.name === 'K' && event.status === 'PASS'),
      'Terminal PASS receipt must include Phase K PASS');
    assert.equal(value?.cleanupVerifiedWithinDeadline, true);
    assert.equal(value?.terminalPublication?.state, 'provisional');

    const directory = this.directory(runId);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const names = (await fs.readdir(directory)).filter(name => /^\d{6}\.json$/.test(name)).sort();
    const next = Number(names.at(-1)?.slice(0, 6) ?? '0') + 1;
    assert.ok(next <= 999999, 'Receipt journal exhausted');
    const filename = String(next).padStart(6, '0') + '.json';
    const stagedPath = path.join(directory, `.terminal-${randomUUID()}.pending`);
    const finalPath = path.join(directory, filename);
    const bytes = canonical(value);
    const expectedHash = sha256(bytes);
    await writeFlushed(stagedPath, bytes);
    if (afterStage) await afterStage({ stagedPath, finalPath, bytes, expectedHash });

    // A hard-link error is not proof of non-commit. Readback must positively
    // establish the exact receipt bytes before the publication can advance.
    let linkError;
    try { await link(stagedPath, finalPath); }
    catch (error) { linkError = error; }
    let actual;
    try { actual = await readback(finalPath); }
    catch (cause) {
      throw uncertain('Terminal receipt link/readback outcome is uncertain; preserve the journal', cause ?? linkError);
    }
    if (!Buffer.from(actual).equals(bytes)) {
      throw uncertain('Terminal receipt readback did not confirm the staged bytes; preserve the journal', linkError);
    }

    // A successful exact readback resolves a lost link acknowledgement. Keep
    // the provisional PASS non-authoritative until its digest binding exists.
    await syncDirectory(directory).catch(cause => {
      throw uncertain('Terminal receipt directory settlement is uncertain; preserve the journal', cause);
    });

    const binding = { schema: 'BELT_TERMINAL_PUBLICATION_V1', receiptFile: filename,
      receiptSha256: expectedHash, cleanupVerifiedWithinDeadline: true };
    const bindingBytes = canonical(binding);
    const bindingStage = path.join(directory, `.binding-${randomUUID()}.pending`);
    const bindingPath = path.join(directory, filename.replace(/\.json$/, '.commit.json'));
    await writeFlushed(bindingStage, bindingBytes).catch(cause => {
      throw uncertain('Terminal publication binding could not be staged; preserve the journal', cause);
    });
    try { await link(bindingStage, bindingPath); }
    catch { /* The following exact readback decides whether binding committed. */ }
    let committedBinding;
    try { committedBinding = await readback(bindingPath); }
    catch (cause) {
      throw uncertain('Terminal publication binding outcome is uncertain; preserve the journal', cause);
    }
    if (!Buffer.from(committedBinding).equals(bindingBytes)) {
      throw uncertain('Terminal publication binding readback did not match; preserve the journal');
    }
    // Confirmation is the successful readback of the canonical digest binding.
    // Directory sync is attempted after that confirmation; failure is still
    // uncertain because crash durability cannot then be established.
    await syncDirectory(directory).catch(cause => {
      throw uncertain('Terminal publication directory settlement is uncertain; preserve the journal', cause);
    });
    await fs.unlink(stagedPath).catch(() => {});
    await fs.unlink(bindingStage).catch(() => {});
    return { path: finalPath, commitmentPath: bindingPath, receiptSha256: expectedHash,
      confirmed: true, cleanupVerifiedWithinDeadline: true };
  }
  async read(runId) {
    const directory = this.directory(runId);
    const names = (await fs.readdir(directory)).filter(name => /^\d{6}\.json$/.test(name)).sort();
    assert.ok(names.length, 'No durable receipt snapshots');
    const filename = names.at(-1);
    const receiptPath = path.join(directory, filename);
    const bytes = await fs.readFile(receiptPath);
    const value = JSON.parse(bytes.toString('utf8'));
    assert.equal(value.runId, runId);
    if (value.finalStatus === 'PASS') throw new TerminalPublicationError(
      'Numbered terminal PASS is provisional; a confirmed publication digest is required');
    return value;
  }
  async readCertified(runId, { receiptSha256, reviewedSettlement } = {}) {
    assert.equal(reviewedSettlement, true,
      'Terminal PASS inspection requires a separately reviewed read-only settlement');
    assert.match(receiptSha256 ?? '', /^[a-f0-9]{64}$/,
      'An explicit confirmed terminal publication digest is required');
    const directory = this.directory(runId);
    const names = (await fs.readdir(directory)).filter(name => /^\d{6}\.json$/.test(name)).sort();
    assert.ok(names.length, 'No durable receipt snapshots');
    const receiptPath = path.join(directory, names.at(-1));
    const bytes = await fs.readFile(receiptPath);
    assert.equal(sha256(bytes), receiptSha256, 'Confirmed terminal receipt digest differs');
    return (await verifyAuthoritativeTerminal(directory, receiptPath, bytes)).receipt;
  }
  async readLatestSnapshot(runId) {
    const directory = this.directory(runId);
    const names = (await fs.readdir(directory)).filter(name => /^\d{6}\.json$/.test(name)).sort();
    assert.ok(names.length, 'No durable receipt snapshots');
    const filename = names.at(-1);
    return { path: path.join(directory, filename), bytes: await fs.readFile(path.join(directory, filename)) };
  }
}

async function writeFlushed(filePath, bytes) {
  const handle = await fs.open(filePath, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}
function uncertain(message, cause) {
  return new TerminalPublicationError(message, { terminalPublicationUncertain: true, cause });
}

module.exports = { ReceiptStore, TerminalPublicationError, verifyAuthoritativeTerminal, parseBinding, sha256 };
