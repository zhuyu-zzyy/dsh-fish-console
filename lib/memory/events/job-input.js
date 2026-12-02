import { createHash } from 'node:crypto';
import { canonicalSourceWindow } from './input-v19.js';

// Pure host-owned job input. No database access, native-to-model ID mapping,
// model output, clock, epoch, or rolling-window lookup belongs in this module.
const invalid = () => Object.assign(new Error('MEMORY_EVENT_JOB_INVALID'), { code: 'MEMORY_EVENT_JOB_INVALID' });
const hash = value => createHash('sha256').update(value).digest('hex');
const persistentSource = /^es_[a-f0-9]{64}$/u;

function id(value, max = 256) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > max || value.includes('\0')) throw invalid();
  return value;
}
function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw invalid();
}
function digest(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw invalid();
  return value;
}

// Preserve the former jobs.js canonicalSnapshot's v1 field order, reference
// order, bounds and generic IDs, including historical non-es_ test/import IDs.
function canonicalEvidence(value, key, sessionId) {
  exact(value, ['version', 'scopeKey', 'sources', 'clauses']);
  if (value.version !== 1 || value.scopeKey !== key || !Array.isArray(value.sources) || !Array.isArray(value.clauses)
    || !value.sources.length || value.sources.length > 1000 || !value.clauses.length || value.clauses.length > 10000) throw invalid();
  const sourceIds = new Set(), clauseIds = new Set();
  const sources = value.sources.map(source => {
    exact(source, ['id', 'revision', 'contentHash', 'sessionId']);
    const sourceId = id(source.id);
    if (sourceIds.has(sourceId) || source.sessionId !== sessionId) throw invalid();
    sourceIds.add(sourceId);
    return { id: sourceId, revision: integer(source.revision, 1), contentHash: digest(source.contentHash), sessionId: id(source.sessionId) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const clauses = value.clauses.map(clause => {
    exact(clause, ['id', 'sourceId', 'revision', 'textHash', 'start', 'end']);
    const clauseId = id(clause.id);
    if (clauseIds.has(clauseId) || !sourceIds.has(clause.sourceId)) throw invalid();
    clauseIds.add(clauseId);
    return { id: clauseId, sourceId: id(clause.sourceId), revision: integer(clause.revision, 1), textHash: digest(clause.textHash),
      start: integer(clause.start, 0), end: integer(clause.end, clause.start + 1) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, scopeKey: key, sources, clauses };
}

function focusIds(value, allowed) {
  if (!Array.isArray(value) || !value.length || value.length > Math.min(32, allowed?.size ?? 32) || new Set(value).size !== value.length
    || value.some(sourceId => typeof sourceId !== 'string' || !persistentSource.test(sourceId) || (allowed && !allowed.has(sourceId)))) throw invalid();
  return [...value].sort((a, b) => a.localeCompare(b));
}

/** The expected scope/session are trusted caller inputs, never inferred from
 * the envelope. v1 remains v1; v2 contains the complete canonical v1 evidence. */
export function canonicalEventJobInput(value, scopeKey, sourceSessionId) {
  const key = id(scopeKey), sessionId = id(sourceSessionId);
  if (value?.version === 1) return canonicalEvidence(value, key, sessionId);
  const statement = value != null && Object.hasOwn(value, 'statementProtocol');
  exact(value, ['version', 'evidence', 'focusSourceIds', 'window', ...(statement ? ['statementProtocol'] : [])]);
  if (statement && ![1,2,3,4].includes(value.statementProtocol)) throw invalid();
  if (value.version !== 2) throw invalid();
  const evidence = canonicalEvidence(value.evidence, key, sessionId);
  if (evidence.sources.length > 32 || evidence.clauses.length > 64
    || evidence.sources.some(source => !persistentSource.test(source.id))
    || evidence.clauses.some(clause => !/^ec_[a-f0-9]{64}$/u.test(clause.id))) throw invalid();
  const focusSourceIds = focusIds(value.focusSourceIds, new Set(evidence.sources.map(source => source.id)));
  let window;
  try { window = canonicalSourceWindow(value.window); } catch { throw invalid(); }
  return { version: 2, evidence, focusSourceIds, window, ...(statement ? { statementProtocol: value.statementProtocol } : {}) };
}

/** Unwrap only an already-canonical input (or a trusted persisted canonical
 * input). This is not scope authorization or a substitute for canonicalizing
 * against host scope/session and checking evidence against SQLite. */
export function eventJobEvidence(canonical) {
  if (canonical?.version === 1) {
    exact(canonical, ['version', 'scopeKey', 'sources', 'clauses']);
    return canonical;
  }
  const statement = canonical != null && Object.hasOwn(canonical, 'statementProtocol');
  exact(canonical, ['version', 'evidence', 'focusSourceIds', 'window', ...(statement ? ['statementProtocol'] : [])]);
  if (statement && ![1,2,3,4].includes(canonical.statementProtocol)) throw invalid();
  if (canonical.version !== 2 || canonical.evidence?.version !== 1) throw invalid();
  return canonical.evidence;
}

/** The entire envelope, including focus and window, participates in inputHash.
 * This preserves v1 stored bytes/hashes without inventing default v2 metadata. */
export function eventJobInputIdentity(value, scopeKey, sourceSessionId) {
  const snapshot = canonicalEventJobInput(value, scopeKey, sourceSessionId), serialized = JSON.stringify(snapshot);
  return { snapshot, evidence: eventJobEvidence(snapshot), serialized, inputHash: hash(serialized) };
}

/** One host-submitted source set names one job. Authorization and persistent
 * es_ IDs come from the host store; never pass a model's aliases or ID mapping.
 * Growing context may change inputHash but must not charge another job. */
export function stableEventJobKey(value) {
  exact(value, ['scopeKey', 'sourceSessionId', 'focusSourceIds']);
  const key = id(value.scopeKey), sessionId = id(value.sourceSessionId), focus = focusIds(value.focusSourceIds);
  return 'event-v19:' + hash(JSON.stringify([key, sessionId, focus]));
}
