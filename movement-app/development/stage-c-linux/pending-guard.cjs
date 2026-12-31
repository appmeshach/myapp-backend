'use strict';
// Same persisted-operation predicate used by the certified adapter.
function hasPendingQualificationOperation(saved) {
  return Boolean(saved.bootstrapPending || saved.socketTransitionPending || saved.ledgerInitializationPending
    || saved.replayPending || saved.matrixPending || saved.activeOperation);
}
module.exports = { hasPendingQualificationOperation };
