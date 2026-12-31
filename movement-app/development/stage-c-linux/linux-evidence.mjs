// Staged alongside the unchanged Stage C receipt implementation.
import fs from 'node:fs/promises';
import path from 'node:path';
import { StageCEvidence as Base, localCompletionStage, localFrontendCoverage, verifyLocalTerminal } from './evidence-base.mjs';
export { localCompletionStage, localFrontendCoverage, verifyLocalTerminal };
export class StageCEvidence extends Base {
  async flushDirectory() {
    const handle = await fs.open(this.store.directory(this.runId), 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async publish(record) {
    try { const result = await super.publish(record); await this.flushDirectory(); return result; }
    catch (error) { this.uncertain = true; throw Object.assign(new Error('linux_receipt_uncertain'), { receiptUpdateUncertain: true }); }
  }
  async publishLocalTerminal(record) {
    try { const result = await super.publishLocalTerminal(record); await this.flushDirectory(); return result; }
    catch (error) { this.uncertain = true; throw Object.assign(new Error('linux_terminal_uncertain'), { terminalPublicationUncertain: true }); }
  }
}
