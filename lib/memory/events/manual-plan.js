// Pure grouping validation. Only the Store supplies authorized immutable snapshots.
// A valid plan is not an approval and never grants access to source evidence.
import { createHash } from 'node:crypto';
import { normalizeEventPayloadV19 } from './payload-v19.js';
import { EVENT_REVIEW_HOST_REASONS } from './audit-review.js';
import { MANUAL_CORRECTION_SOFT_REASONS } from './manual-correction-v19.js';

export const MANUAL_EDIT_LIMITS = Object.freeze({ inputs: 8, outputs: 8, evidence: 64 });
const facets = ['date', 'time', 'notification', 'conditions', 'roles', 'references'];
const nonIsolating = new Set(['repair_failed', 'repair_no_change']);
const fail = code => Object.assign(new Error('Invalid manual edit plan'), { code });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const identifier = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}_[a-f0-9]{64}$`, 'u').test(value);
const revision = value => Number.isSafeInteger(value) && value > 0;
const sorted = values => [...values].sort();
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail('EDIT_SHAPE');
}
function list(value, max, nonempty = false) {
  if (!Array.isArray(value) || value.length > max || (nonempty && !value.length)
    || Reflect.ownKeys(value).length !== value.length + 1
    || Object.keys(value).some((key, index) => key !== String(index))) throw fail('EDIT_LIMIT');
  return value;
}
function payload(value) {
  try { return normalizeEventPayloadV19(value); } catch { throw fail('EDIT_PAYLOAD'); }
}

/**
 * Resolve a complete grouping plan over immutable, already-authorized snapshots.
 * It deliberately cannot approve, alter purpose, fabricate source text or clear
 * hard protection. The Store alone may supply a full-review-qualified set of
 * model candidates for manual correction. A ready result still requires
 * preview/CAS/human approval and never changes the original candidate.
 */
export function planManualEventEdit(request, { correctableCandidateIds = [] } = {}) {
  exact(request, ['version', 'scopeKey', 'inputs', 'evidence', 'outputs', 'exclusions', 'eventActions', 'candidateActions']);
  if (request.version !== 1 || !hex(request.scopeKey)) throw fail('EDIT_SCOPE');
  const correctable = new Set(list(correctableCandidateIds, MANUAL_EDIT_LIMITS.inputs));
  if (correctable.size !== correctableCandidateIds.length) throw fail('EDIT_GUARD');
  const inputs = [], byInput = new Map(), roles = new Map(), guards = new Set();
  for (const row of list(request.inputs, MANUAL_EDIT_LIMITS.inputs)) {
    exact(row, ['type', 'id', 'revision', 'status', 'fingerprint', 'taskStatus', 'guardReasons', 'payload']);
    if (!['event', 'candidate'].includes(row.type) || !identifier(row.id, row.type === 'event' ? 'ev' : 'ca')
      || !revision(row.revision) || byInput.has(row.id) || !hex(row.fingerprint)) throw fail('EDIT_INPUT');
    if (row.type === 'event' ? row.status !== 'active' : !['pending', 'quarantined'].includes(row.status)) throw fail('EDIT_STALE_INPUT');
    if (![null, 'open', 'done', 'cancelled'].includes(row.taskStatus) || (row.type === 'candidate' && row.taskStatus !== null)) throw fail('EDIT_INPUT');
    const data = payload(row.payload);
    if (data.kind === 'standalone' && row.taskStatus !== null) throw fail('EDIT_INPUT');
    if (digest(row.type === 'event' ? [data, row.taskStatus] : data) !== row.fingerprint) throw fail('EDIT_FINGERPRINT');
    const reasons = list(row.guardReasons, EVENT_REVIEW_HOST_REASONS.length);
    if (new Set(reasons).size !== reasons.length || reasons.some(code => !EVENT_REVIEW_HOST_REASONS.includes(code))) throw fail('EDIT_GUARD');
    const correction = correctable.has(row.id);
    if (correction && (row.type !== 'candidate' || row.status !== 'quarantined'
      || data.uncertainIds.length || data.dependencies.some(edge => edge.kind === 'adoption')
      || reasons.some(code => !MANUAL_CORRECTION_SOFT_REASONS.includes(code)))) throw fail('EDIT_GUARD');
    for (const code of reasons) if (!nonIsolating.has(code) && !(correction && MANUAL_CORRECTION_SOFT_REASONS.includes(code))) guards.add(`input:${row.id}:${code}`);
    if (row.status === 'quarantined' && !correction) guards.add(`input:${row.id}:initial_quarantine`);
    if (data.dependencies.some(edge => edge.kind === 'adoption')) guards.add(`input:${row.id}:initial_adoption`);
    for (const [field, purpose] of [['assertionIds', 'asserted'], ['contextIds', 'context_only'], ['uncertainIds', 'uncertain']]) {
      for (const id of data[field]) {
        if (!roles.has(id)) roles.set(id, new Set());
        roles.get(id).add(purpose);
      }
    }
    const canonical = { type: row.type, id: row.id, revision: row.revision, status: row.status,
      fingerprint: row.fingerprint, taskStatus: row.taskStatus, guardReasons: sorted(reasons), payload: data };
    inputs.push(canonical); byInput.set(row.id, canonical);
  }
  if ([...correctable].some(id => !byInput.has(id))) throw fail('EDIT_GUARD');
  inputs.sort((a, b) => a.id.localeCompare(b.id));
  const evidence = [], byClause = new Map(), sourceStates = new Map();
  for (const row of list(request.evidence, MANUAL_EDIT_LIMITS.evidence, true)) {
    exact(row, ['id', 'scopeKey', 'sourceId', 'sourceRevision', 'revision', 'textHash', 'origin', 'purpose']);
    if (row.scopeKey !== request.scopeKey) throw fail('EDIT_SCOPE');
    if (!identifier(row.id, 'ec') || !identifier(row.sourceId, 'es') || !revision(row.sourceRevision)
      || !revision(row.revision) || !hex(row.textHash) || !['native', 'manual'].includes(row.origin)
      || !['asserted', 'context_only', 'uncertain'].includes(row.purpose) || byClause.has(row.id)) throw fail('EDIT_EVIDENCE');
    const sourceState = [row.sourceRevision, row.origin];
    if (sourceStates.has(row.sourceId) && !equal(sourceStates.get(row.sourceId), sourceState)) throw fail('EDIT_SOURCE_CONFLICT');
    sourceStates.set(row.sourceId, sourceState);
    const known = roles.get(row.id);
    // Context use in one event does not erase a proven assertion in another.
    // An uncertain original always remains uncertain, even if another input
    // labels the same clause asserted. Such a disagreement cannot clear a guard.
    const inherited = known?.has('uncertain') ? 'uncertain' : known?.has('asserted') ? 'asserted' : known ? 'context_only' : null;
    if ((inherited && inherited !== row.purpose) || (!known && row.origin !== 'manual')) throw fail('EDIT_PURPOSE');
    if (row.purpose === 'uncertain') guards.add(`clause:${row.id}:initial_uncertainty`);
    const canonical = { id: row.id, scopeKey: row.scopeKey, sourceId: row.sourceId, sourceRevision: row.sourceRevision,
      revision: row.revision, textHash: row.textHash, origin: row.origin, purpose: row.purpose };
    evidence.push(canonical); byClause.set(row.id, canonical);
  }
  if ([...roles.keys()].some(id => !byClause.has(id))) throw fail('EDIT_MISSING_EVIDENCE');
  evidence.sort((a, b) => a.id.localeCompare(b.id));
  const outputs = [], byOutput = new Map(), assigned = new Set(), owned = new Set(), revised = new Map();
  for (const row of list(request.outputs, MANUAL_EDIT_LIMITS.outputs, true)) {
    exact(row, ['key', 'targetEventId', 'taskStatus', 'payload']);
    if (typeof row.key !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(row.key) || byOutput.has(row.key)
      || ![null, 'open', 'done', 'cancelled'].includes(row.taskStatus)) throw fail('EDIT_OUTPUT');
    const data = payload(row.payload);
    if (data.kind === 'standalone' && row.taskStatus !== null) throw fail('EDIT_OUTPUT');
    if (row.targetEventId !== null) {
      if (byInput.get(row.targetEventId)?.type !== 'event' || revised.has(row.targetEventId)) throw fail('EDIT_OUTPUT_TARGET');
      revised.set(row.targetEventId, row.key);
    }
    for (const id of data.memberIds) { if (!byClause.has(id)) throw fail('EDIT_UNKNOWN_REFERENCE'); assigned.add(id); }
    if (data.assertionIds.some(id => byClause.get(id).purpose !== 'asserted')
      || data.contextIds.some(id => byClause.get(id).purpose === 'uncertain')
      || data.uncertainIds.some(id => byClause.get(id).purpose !== 'uncertain')) throw fail('EDIT_PURPOSE');
    for (const id of [...data.assertionIds, ...data.uncertainIds]) owned.add(id);
    if (data.dependencies.some(edge => edge.kind === 'adoption')) guards.add(`output:${row.key}:adoption`);
    const canonical = { key: row.key, targetEventId: row.targetEventId, taskStatus: row.taskStatus, payload: data };
    outputs.push(canonical); byOutput.set(row.key, canonical);
  }
  outputs.sort((a, b) => a.key.localeCompare(b.key));
  // Validate the actual post-edit disposition before deciding which existing
  // owners survive. A historical version, revised/replaced event or retained
  // pending candidate cannot supply an active owner for the proposed outputs.
  const eventActions = [], seenEvents = new Set(), retainedOwners = new Set(), retainedMembers = new Set();
  for (const row of list(request.eventActions, MANUAL_EDIT_LIMITS.inputs)) {
    exact(row, ['id', 'expectedRevision', 'mode', 'outputKeys']);
    const input = byInput.get(row.id), keys = list(row.outputKeys, MANUAL_EDIT_LIMITS.outputs);
    if (input?.type !== 'event' || seenEvents.has(row.id) || row.expectedRevision !== input.revision
      || !['retain', 'revise', 'replace'].includes(row.mode) || new Set(keys).size !== keys.length
      || keys.some(key => !byOutput.has(key))) throw fail('EDIT_EVENT_ACTION');
    if ((row.mode === 'retain' && (keys.length || revised.has(row.id)))
      || (row.mode === 'revise' && (keys.length !== 1 || revised.get(row.id) !== keys[0]))
      || (row.mode === 'replace' && (!keys.length || revised.has(row.id)))) throw fail('EDIT_EVENT_ACTION');
    if (row.mode === 'retain') {
      for (const id of [...input.payload.assertionIds, ...input.payload.uncertainIds]) retainedOwners.add(id);
      for (const id of input.payload.memberIds) retainedMembers.add(id);
    }
    eventActions.push({ id: row.id, expectedRevision: row.expectedRevision, mode: row.mode, outputKeys: sorted(keys) }); seenEvents.add(row.id);
  }
  if (inputs.some(row => row.type === 'event' && !seenEvents.has(row.id))) throw fail('EDIT_MISSING_EVENT_ACTION');
  eventActions.sort((a, b) => a.id.localeCompare(b.id));
  const candidateActions = [], seenCandidates = new Set();
  for (const row of list(request.candidateActions, MANUAL_EDIT_LIMITS.inputs)) {
    exact(row, ['id', 'expectedRevision', 'mode']);
    const input = byInput.get(row.id);
    if (input?.type !== 'candidate' || seenCandidates.has(row.id) || row.expectedRevision !== input.revision
      || !['retain', 'dismiss'].includes(row.mode)
      || (correctable.has(row.id) && row.mode !== 'retain')) throw fail('EDIT_CANDIDATE_ACTION');
    candidateActions.push({ id: row.id, expectedRevision: row.expectedRevision, mode: row.mode }); seenCandidates.add(row.id);
  }
  if (inputs.some(row => row.type === 'candidate' && !seenCandidates.has(row.id))) throw fail('EDIT_MISSING_CANDIDATE_ACTION');
  candidateActions.sort((a, b) => a.id.localeCompare(b.id));
  const exclusions = [], excluded = new Set();
  for (const row of list(request.exclusions, MANUAL_EDIT_LIMITS.evidence)) {
    exact(row, ['clauseId', 'reason']);
    if (!byClause.has(row.clauseId) || excluded.has(row.clauseId)
      || !['unrelated', 'duplicate', 'incorrect', 'superseded', 'retain_separately'].includes(row.reason)) throw fail('EDIT_EXCLUSION');
    if (row.reason === 'superseded') {
      const previous = inputs.filter(input => input.payload.assertionIds.includes(row.clauseId));
      const previousIds = new Set(previous.flatMap(input => input.payload.assertionIds));
      if (!previous.length || !outputs.some(output => output.payload.assertionIds.some(id => !previousIds.has(id)))) throw fail('EDIT_EXCLUSION');
    }
    // "Retain separately" is a verifiable disposition, not a free-form excuse
    // to drop evidence. It may coexist with new contextual use, but never with
    // a new owner or without an actually retained original owner.
    if (row.reason === 'retain_separately'
      ? !retainedOwners.has(row.clauseId) || owned.has(row.clauseId)
      : assigned.has(row.clauseId)) throw fail('EDIT_EXCLUSION');
    exclusions.push({ clauseId: row.clauseId, reason: row.reason }); excluded.add(row.clauseId);
  }
  exclusions.sort((a, b) => a.clauseId.localeCompare(b.clauseId));
  if (evidence.some(row => !(row.purpose === 'context_only'
    ? assigned.has(row.id) || retainedMembers.has(row.id)
    : owned.has(row.id) || retainedOwners.has(row.id)) && !excluded.has(row.id))) throw fail('EDIT_INCOMPLETE_GROUPING');
  const basis = { version: 1, scopeKey: request.scopeKey, inputs, evidence };
  const plan = { ...basis, outputs, exclusions, eventActions, candidateActions, guards: sorted(guards) };
  return freeze({ ...plan, basisHash: digest(basis), planHash: digest(plan),
    state: guards.size ? 'quarantined' : 'ready_for_review', automaticallyAccepted: false, semanticCorrectnessProven: false });
}

