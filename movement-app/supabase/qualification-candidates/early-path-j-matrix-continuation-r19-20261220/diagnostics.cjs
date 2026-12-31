'use strict';

const phases = new Set(['A','B','C','D','E','F','G','H','I','J','K','ENTRY']);
const operations = new Set([
  'runtime_admission','bootstrap_target_identity','storage_helper_settlement','auth_helper_settlement',
  'socket_transition_identity','security_probe','platform_target_identity',
  'platform_catalog_auth_owner','platform_catalog_storage_owners','platform_catalog_storage_rls',
  'platform_catalog_auth_uid','platform_catalog_email_confirmed','platform_catalog_auth_grants',
  'platform_catalog_storage_grants','platform_catalog_extension','platform_catalog_roles',
  'platform_catalog_ledger_count','platform_catalog_retired_passwords','platform_catalog_belt_relations',
  'platform_catalog_belt_triggers','platform_catalog_belt_policies','platform_catalog_records',
  'platform_gate','migration_replay','post_replay_target_identity','post_replay_catalog_sql',
  'post_replay_output_parse','post_replay_gate','concurrency_matrix','owned_cleanup','qualification_entry',
]);
const categories = new Set(['assertion','sql','native_process','transport','output_parse','deadline_or_cancellation','operation']);
const causes = new Set(['deadline','cancellation','process_exit','process_signal']);
const sqlStates = new Set(['00000']);
const validSqlState = value => typeof value === 'string' && value.length === 5 && /^[0-9A-Z]{5}$/.test(value);
const ordinalHas = (set, value) => typeof value === 'string' && set.has(value);

function attachDiagnostic(error, detail) {
  const safe = {};
  if (detail && typeof detail === 'object') {
    if (ordinalHas(operations, detail.operation)) safe.operation = detail.operation;
    if (ordinalHas(categories, detail.category)) safe.category = detail.category;
    const cause = causes.has(detail.cause) ? detail.cause : null;
    if (cause) safe.cause = cause;
    if (validSqlState(detail.sqlstate) && !sqlStates.has(detail.sqlstate)) safe.sqlstate = detail.sqlstate;
  }
  if (Object.keys(safe).length) {
    try { Object.defineProperty(error, 'beltDiagnostic', { value: safe, configurable: true }); } catch {}
  }
  return error;
}

function processDetail(error, operation) {
  const result = { operation, category: 'transport' };
  if (error?.message === 'Owned Docker client deadline exceeded' && error?.diagnostics && typeof error.diagnostics === 'object') {
    result.category = 'deadline_or_cancellation'; result.cause = 'deadline'; return result;
  }
  if (error?.message === 'Owned Docker client cancelled' && error?.diagnostics && typeof error.diagnostics === 'object') {
    result.category = 'deadline_or_cancellation'; result.cause = 'cancellation'; return result;
  }
  const validated = error?.beltDiagnostic;
  if (validated?.category === 'sql') {
    result.category = 'sql';
    if (validSqlState(validated.sqlstate) && !sqlStates.has(validated.sqlstate)) result.sqlstate = validated.sqlstate;
    return result;
  }
  const producer = validated?.category ?? error?.category;
  if (producer === 'output_parse' || producer === 'deadline_or_cancellation' || producer === 'transport') {
    result.category = producer;
    if (producer === 'deadline_or_cancellation') result.cause = error?.beltDiagnostic?.cause
      ?? (error?.name === 'TimeoutError' ? 'deadline' : 'cancellation');
    return result;
  }
  if (producer === 'native_process') {
    if (Number.isInteger(error?.diagnostics?.cliExitCode) || Number.isInteger(error?.exitCode)) {
      result.category = 'native_process'; result.cause = 'process_exit';
    } else if (typeof error?.diagnostics?.cliSignal === 'string' || typeof error?.signal === 'string') {
      result.category = 'native_process'; result.cause = 'process_signal';
    }
    return result;
  }
  if (['AbortError','TimeoutError'].includes(error?.name) || error?.code === 'ABORT_ERR') {
    result.category = 'deadline_or_cancellation';
    result.cause = error?.name === 'TimeoutError' ? 'deadline' : 'cancellation';
    return result;
  }
  if (error?.name === 'SyntaxError') { result.category = 'output_parse'; return result; }
  if (error?.name === 'AssertionError' || error?.code === 'ERR_ASSERTION') {
    result.category = 'assertion'; return result;
  }
  const process = error?.diagnostics;
  if (process && typeof process === 'object') {
    if (Number.isInteger(process.cliExitCode)) {
      result.category = 'native_process'; result.cause = 'process_exit';
    } else if (typeof process.cliSignal === 'string') {
      result.category = 'native_process'; result.cause = 'process_signal';
    }
  }
  return result;
}

function sanitizeDiagnostic(error, phase, operation) {
  const safePhase = phases.has(phase) ? phase : 'ENTRY';
  const supplied = error?.beltDiagnostic && typeof error.beltDiagnostic === 'object' ? error.beltDiagnostic : {};
  const safeOperation = ordinalHas(operations, operation) ? operation
    : ordinalHas(operations, supplied.operation) ? supplied.operation : 'qualification_entry';
  let category = categories.has(supplied.category) ? supplied.category : null;
  let detail = {};
  if (!category) {
    detail = processDetail(error, safeOperation);
    category = detail.category;
  }
  const record = { phase: safePhase, operation: safeOperation, category };
  const sqlstate = validSqlState(supplied.sqlstate) ? supplied.sqlstate
    : validSqlState(detail.sqlstate) ? detail.sqlstate
      : null;
  if (category === 'sql' && sqlstate && !sqlStates.has(sqlstate)) record.sqlstate = sqlstate;
  const cause = causes.has(supplied.cause) ? supplied.cause : causes.has(detail.cause) ? detail.cause : null;
  if ((category === 'deadline_or_cancellation' && ['deadline','cancellation'].includes(cause))
    || (category === 'native_process' && ['process_exit','process_signal'].includes(cause))) record.cause = cause;
  if (category === 'deadline_or_cancellation' && !record.cause) {
    record.cause = error?.name === 'TimeoutError' ? 'deadline' : 'cancellation';
  }
  return Object.freeze(record);
}

function sanitizeDiagnostics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.some(key => key !== 'primary' && key !== 'cleanup')) return null;
  const clean = (entry, cleanupSlot) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const keys = Object.keys(entry);
    const allowed = ['phase','operation','category','sqlstate','cause'];
    if (keys.some(key => !allowed.includes(key))) return null;
    if (!['phase','operation','category'].every(key => Object.hasOwn(entry, key))) return null;
    if (!ordinalHas(phases, entry.phase) || !ordinalHas(operations, entry.operation) || !ordinalHas(categories, entry.category)) return null;
    if (cleanupSlot && entry.phase !== 'K') return null;
    if (Object.hasOwn(entry, 'sqlstate') && (entry.category !== 'sql' || !validSqlState(entry.sqlstate) || sqlStates.has(entry.sqlstate))) return null;
    if (entry.category === 'deadline_or_cancellation' && !['deadline','cancellation'].includes(entry.cause)) return null;
    if (Object.hasOwn(entry, 'cause')) {
      if (!ordinalHas(causes, entry.cause)) return null;
      if (entry.category === 'deadline_or_cancellation' && !['deadline','cancellation'].includes(entry.cause)) return null;
      if (entry.category === 'native_process' && !['process_exit','process_signal'].includes(entry.cause)) return null;
      if (!['deadline_or_cancellation','native_process'].includes(entry.category)) return null;
    }
    const normalized = { phase: entry.phase, operation: entry.operation, category: entry.category };
    if (Object.hasOwn(entry, 'sqlstate')) normalized.sqlstate = entry.sqlstate;
    if (Object.hasOwn(entry, 'cause')) normalized.cause = entry.cause;
    return Object.freeze(normalized);
  };
  const hasPrimary = Object.hasOwn(value, 'primary');
  const hasCleanup = Object.hasOwn(value, 'cleanup');
  const primary = hasPrimary ? clean(value.primary, false) : null;
  if (hasPrimary && !primary) return null;
  const cleanup = hasCleanup ? clean(value.cleanup, true) : null;
  if (hasCleanup && !cleanup) return null;
  if (!primary && !cleanup) return null;
  const result = {};
  if (primary) result.primary = primary;
  if (cleanup) result.cleanup = cleanup;
  return result;
}

function sanitizeDiagnosticsJson(json) {
  if (typeof json !== 'string') return null;
  let value;
  try { value = JSON.parse(json); } catch { return null; }
  const clean = sanitizeDiagnostics(value);
  if (!clean || JSON.stringify(clean) !== json) return null;
  return clean;
}

module.exports = { attachDiagnostic, processDetail, sanitizeDiagnostic, sanitizeDiagnostics,
  sanitizeDiagnosticsJson, operations, categories, causes };
