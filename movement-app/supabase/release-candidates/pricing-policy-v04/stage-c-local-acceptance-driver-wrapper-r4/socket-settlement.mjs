import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { hasPendingQualificationOperation } = require('../../../qualification-candidates/early-path-b-persistent-a-k-fresh-corrected-20261217/production-adapter.cjs');

export function assertSettledTarget(target) {
  assert.equal(target?.socketOnlyVerified, true, 'Socket-only settlement is absent');
  assert.equal(hasPendingQualificationOperation(target), false, 'Inherited operation remains unresolved');
  return target;
}

export async function settleSocketTransition({ target, read, save, verify, signal }) {
  const initial = await read();
  assert.equal(hasPendingQualificationOperation(initial), false, 'Inherited operation remains unresolved');
  assert.ok(!initial.socketOnlyVerified);
  for (const key of ['runId', 'containerId', 'volumeName', 'databaseOid', 'systemIdentifier']) {
    assert.equal(initial[key], target[key]);
  }
  const pending = { ...initial, socketTransitionPending: true };
  await save(pending);
  assert.deepEqual(await read(), pending);
  await verify();
  signal.throwIfAborted();
  assert.deepEqual(await read(), pending);
  const final = { ...pending, socketOnlyVerified: true };
  delete final.socketTransitionPending;
  await save(final);
  const confirmed = await read();
  assert.deepEqual(confirmed, final);
  return assertSettledTarget(confirmed);
}
