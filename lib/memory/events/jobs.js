import { createHash, randomUUID } from 'node:crypto';
import { validateSkippedEventOutcome } from './outcome.js';
import { eventJobInputIdentity, stableEventJobKey } from './job-input.js';
import { validateEventInputV19 } from './input-v19.js';
import { PURPOSE_V19_LIMITS } from './purpose-v19.js';
import { validateEventJobV19Schema } from './job-outcome-v19.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const failure = (code = 'MEMORY_EVENT_JOB_INVALID') => Object.assign(new Error(code), { code });
const states = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'];
const stages = new Set(['atomize', 'group', 'resolve', 'compose', 'validate']);
const errorCodes = new Set(['CANCELLED', 'INTERRUPTED', 'PROVIDER_ERROR', 'INVALID_OUTPUT', 'INTERNAL_ERROR',
  'CAPACITY_EXCEEDED',
  'SERVICE_EPOCH_CHANGED', 'SERVICE_CANCELLED', 'SESSION_CHANGED', 'SOURCE_CHANGED', 'LEASE_EXPIRED',
  'DEADLINE_EXCEEDED', 'CALL_LIMIT_EXCEEDED']);
const layouts = {
  event_service_epochs: ['scope_key', 'epoch_id', 'revision', 'state', 'recorded_at'],
  event_jobs: ['scope_key', 'id', 'job_key', 'source_session_id', 'session_fence', 'epoch_id', 'input_snapshot',
    'input_hash', 'quota_day', 'state', 'revision', 'attempt_token', 'lease_until', 'deadline_at', 'max_calls',
    'call_count', 'last_stage', 'recorded_at', 'finished_at', 'error_code'],
  event_job_calls: ['scope_key', 'job_id', 'call_id', 'recorded_at'],
  event_job_outcomes: ['scope_key', 'job_id', 'outcome', 'input_hash', 'eligibility_fingerprint',
    'source_count', 'clause_count', 'call_count', 'recorded_at'],
};
const OUTCOME_DDL = `CREATE TABLE event_job_outcomes (
  scope_key TEXT NOT NULL, job_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome='skipped'),
  input_hash TEXT NOT NULL CHECK(length(input_hash)=64 AND input_hash NOT GLOB '*[^a-f0-9]*'),
  eligibility_fingerprint TEXT NOT NULL CHECK(length(eligibility_fingerprint)=64 AND eligibility_fingerprint NOT GLOB '*[^a-f0-9]*'),
  source_count INTEGER NOT NULL CHECK(source_count>=1 AND source_count<=32),
  clause_count INTEGER NOT NULL CHECK(clause_count>=1 AND clause_count<=64),
  call_count INTEGER NOT NULL CHECK(call_count>=1 AND call_count<=8), recorded_at TEXT NOT NULL,
  PRIMARY KEY(scope_key,job_id), FOREIGN KEY(scope_key,job_id) REFERENCES event_jobs(scope_key,id))`;

// The owning store supplies the migration transaction and its schema version.
// These helpers deliberately never BEGIN, COMMIT, or set PRAGMA user_version.
export function createEventJobSchema(db) {
  db.exec(`CREATE TABLE event_service_epochs (
    scope_key TEXT PRIMARY KEY, epoch_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 1),
    state TEXT NOT NULL CHECK(state IN ('active','cancelled')), recorded_at TEXT NOT NULL);
    CREATE TABLE event_jobs (
    scope_key TEXT NOT NULL, id TEXT NOT NULL, job_key TEXT NOT NULL, source_session_id TEXT NOT NULL,
    session_fence TEXT NOT NULL, epoch_id TEXT NOT NULL, input_snapshot TEXT NOT NULL, input_hash TEXT NOT NULL,
    quota_day TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','completed','failed','cancelled','interrupted')),
    revision INTEGER NOT NULL CHECK(revision >= 1), attempt_token TEXT, lease_until TEXT,
    deadline_at TEXT NOT NULL, max_calls INTEGER NOT NULL CHECK(max_calls >= 1 AND max_calls <= 1000),
    call_count INTEGER NOT NULL CHECK(call_count >= 0 AND call_count <= max_calls), last_stage TEXT,
    recorded_at TEXT NOT NULL, finished_at TEXT, error_code TEXT,
    PRIMARY KEY(scope_key,id), UNIQUE(scope_key,job_key));
    CREATE INDEX event_job_quota ON event_jobs(scope_key,quota_day);
    CREATE INDEX event_job_state ON event_jobs(scope_key,state,recorded_at);
    CREATE TABLE event_job_calls (
    scope_key TEXT NOT NULL, job_id TEXT NOT NULL, call_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
    PRIMARY KEY(scope_key,job_id,call_id),
    FOREIGN KEY(scope_key,job_id) REFERENCES event_jobs(scope_key,id));
    ${OUTCOME_DDL};`);
}

export function validateEventJobSchema(db) {
  const fail = () => { throw failure('MEMORY_SCHEMA_VERSION'); };
  for (const [table, columns] of Object.entries(layouts)) {
    if (JSON.stringify(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)) !== JSON.stringify(columns)) fail();
  }
  const hasUnique = (table, columns) => db.prepare(`PRAGMA index_list(${table})`).all().some(index => index.unique &&
    JSON.stringify(db.prepare(`PRAGMA index_info('${index.name.replaceAll("'", "''")}')`).all().map(row => row.name)) === JSON.stringify(columns));
  for (const [table, columns] of [['event_service_epochs', ['scope_key']], ['event_jobs', ['scope_key', 'id']],
    ['event_jobs', ['scope_key', 'job_key']], ['event_job_calls', ['scope_key', 'job_id', 'call_id']],
    ['event_job_outcomes', ['scope_key', 'job_id']]]) {
    if (!hasUnique(table, columns)) fail();
  }
  for (const [index, columns] of [['event_job_quota', ['scope_key', 'quota_day']], ['event_job_state', ['scope_key', 'state', 'recorded_at']]]) {
    if (JSON.stringify(db.prepare(`PRAGMA index_info(${index})`).all().map(row => row.name)) !== JSON.stringify(columns)) fail();
  }
  const foreign = db.prepare('PRAGMA foreign_key_list(event_job_calls)').all();
  if (foreign.length !== 2 || foreign.some(row => row.table !== 'event_jobs') ||
    !foreign.some(row => row.from === 'scope_key' && row.to === 'scope_key') ||
    !foreign.some(row => row.from === 'job_id' && row.to === 'id')) fail();
  const outcomeForeign = db.prepare('PRAGMA foreign_key_list(event_job_outcomes)').all();
  if (outcomeForeign.length !== 2 || outcomeForeign.some(row => row.table !== 'event_jobs')
    || !outcomeForeign.some(row => row.from === 'scope_key' && row.to === 'scope_key')
    || !outcomeForeign.some(row => row.from === 'job_id' && row.to === 'id')) fail();
  const normalizeDDL = value => value.replace(/\s+/gu, '').replace(/;$/u, '').toLowerCase();
  if (normalizeDDL(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='event_job_outcomes'").get().sql)
    !== normalizeDDL(OUTCOME_DDL)) fail();
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='event_jobs'").get().sql.replace(/\s/g, '').toLowerCase();
  for (const constraint of ['check(revision>=1)', 'check(max_calls>=1andmax_calls<=1000)', 'check(call_count>=0andcall_count<=max_calls)',
    "check(statein('queued','running','completed','failed','cancelled','interrupted'))"]) {
    if (!sql.includes(constraint)) fail();
  }
  return true;
}

function id(value, max = 256) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > max || value.includes('\0')) throw failure();
  return value;
}
function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw failure();
  return value;
}
function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw failure();
}
function digest(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw failure();
  return value;
}
function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw failure();
  if (new Date(value).toISOString() !== value) throw failure();
  return value;
}
function sync(value) {
  if (value && typeof value.then === 'function') throw failure('MEMORY_EVENT_JOB_ASYNC_CALLBACK');
  return value;
}
function publicJob(row) {
  return row ? { jobId: row.id, jobKey: row.job_key, sourceSessionId: row.source_session_id, epochId: row.epoch_id,
    inputHash: row.input_hash, inputSnapshot: JSON.parse(row.input_snapshot), quotaDay: row.quota_day,
    state: row.state, revision: row.revision, attemptToken: row.attempt_token, leaseUntil: row.lease_until,
    deadlineAt: row.deadline_at, maxCalls: row.max_calls, callCount: row.call_count, lastStage: row.last_stage,
    recordedAt: row.recorded_at, finishedAt: row.finished_at, errorCode: row.error_code } : null;
}

/**
 * All callbacks are synchronous, internal store closures, never Worker arguments.
 * transaction must hold the parent's SQLite IMMEDIATE writer transaction.
 * sessionFence must be a persistent authorization revision/witness (not a boolean
 * or timestamp); it must change even when access is revoked then granted again.
 * legacyQuotaCount is mandatory: explicitly pass () => 0 only without legacy jobs.
 * inputSnapshot reads the event store's stable refs; verifyInputSnapshot checks
 * scope, active source/clause revisions and hashes without returning raw text.
 * readInputSources is an internal synchronous reader for the exact snapshot.
 * It is required only for an all-transient completion, and must verify whole
 * sources and their native provenance before reconstructing them in memory.
 * enableV19 is explicitly supplied by the owning schema7+ store. When true,
 * readV19Input reconstructs the exact host input and validateV19Completion
 * independently checks every completion before any candidate/outcome write.
 * Register a fresh epoch at every runtime start; old running work is interrupted,
 * never reclaimed, retried, or dispatched automatically by this module.
 */
export function createEventJobs(options = {}) {
  const { db, assertOpen, scopeKey, sessionPermits, sessionFence, inputSnapshot, verifyInputSnapshot,
    legacyQuotaCount, commitCandidates, readInputSources, enableV19 = false, readV19Input, validateV19Completion, now = Date.now } = options;
  const transaction = options.parentTransaction ?? options.parenttransaction ?? options.transaction;
  for (const callback of [transaction, assertOpen, scopeKey, sessionPermits, sessionFence, inputSnapshot,
    verifyInputSnapshot, legacyQuotaCount, commitCandidates, now]) {
    if (typeof callback !== 'function' || callback.constructor?.name === 'AsyncFunction') throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
  }
  if (readInputSources !== undefined && (typeof readInputSources !== 'function'
    || readInputSources.constructor?.name === 'AsyncFunction')) throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
  if (typeof enableV19 !== 'boolean') throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
  if (enableV19) for (const callback of [readV19Input, validateV19Completion]) {
    if (typeof callback !== 'function' || callback.constructor?.name === 'AsyncFunction') throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
  }
  if (!db || typeof db.prepare !== 'function') throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
  if (enableV19) validateEventJobV19Schema(db);
  const stamp = () => new Date(integer(now(), 0, 8640000000000000)).toISOString();
  const context = scope => { assertOpen(); return scopeKey(scope); };
  const tx = fn => sync(transaction(() => sync(fn())));
  const find = (key, jobId) => db.prepare('SELECT * FROM event_jobs WHERE scope_key=? AND id=?').get(key, jobId);
  const storedInput = row => {
    try {
      const identity = eventJobInputIdentity(JSON.parse(row.input_snapshot), row.scope_key, row.source_session_id);
      if (identity.serialized !== row.input_snapshot || identity.inputHash !== digest(row.input_hash)) throw failure();
      if (identity.snapshot.version === 2 && (!enableV19 || row.job_key !== stableEventJobKey({ scopeKey: row.scope_key,
        sourceSessionId: row.source_session_id, focusSourceIds: identity.snapshot.focusSourceIds }))) throw failure();
      return identity;
    } catch { throw failure('MEMORY_EVENT_JOB_INPUT_CORRUPT'); }
  };
  // Completed v2 skips retain every charged physical call. Bound this indexed
  // scope/job lookup to the largest legal count plus one, so corrupted excess
  // rows cannot turn a status read into an unbounded ledger scan.
  const physicalSkipCalls = row => db.prepare(`SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM event_job_calls WHERE scope_key=? AND job_id=? LIMIT 10)`)
    .get(row.scope_key, row.id).n;
  const record = row => {
    if (!row) return null;
    const { snapshot, evidence } = storedInput(row);
    const saved = db.prepare('SELECT * FROM event_job_outcomes WHERE scope_key=? AND job_id=?').get(row.scope_key, row.id);
    const savedV2 = enableV19 ? db.prepare('SELECT * FROM event_job_outcomes_v2 WHERE scope_key=? AND job_id=?').get(row.scope_key, row.id) : null;
    if (snapshot.version === 2) {
      if (saved || row.last_stage === 'eligibility_skipped') throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
      if (!savedV2) {
        if (row.last_stage === 'purpose_skipped') throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
        return { ...publicJob(row), outcome: null };
      }
      try {
        const focus = new Set(snapshot.focusSourceIds), focusClauses = evidence.clauses.filter(clause => focus.has(clause.sourceId));
        if (row.state !== 'completed' || row.error_code !== null || row.last_stage !== 'purpose_skipped'
          || savedV2.outcome !== 'no_new_assertion' || savedV2.input_hash !== row.input_hash || savedV2.recorded_at !== row.finished_at
          || savedV2.call_count !== row.call_count || savedV2.call_count !== physicalSkipCalls(row)
          || ![Math.ceil(evidence.clauses.length / PURPOSE_V19_LIMITS.pageMatterLimit),
            Math.ceil(evidence.clauses.length / PURPOSE_V19_LIMITS.pageMatterLimit) + 1].includes(savedV2.call_count)
          || savedV2.source_count !== evidence.sources.length
          || savedV2.clause_count !== evidence.clauses.length || savedV2.focus_source_count !== focus.size
          || savedV2.focus_clause_count !== focusClauses.length) throw failure();
        const outcome = { version: 2, kind: 'skipped', reason: 'no_new_assertion', inputHash: digest(savedV2.input_hash),
          inputFingerprint: digest(savedV2.input_fingerprint), purposeFingerprint: digest(savedV2.purpose_fingerprint),
          sourceCount: integer(savedV2.source_count, 1, 32), clauseCount: integer(savedV2.clause_count, 1, 64),
          focusSourceCount: integer(savedV2.focus_source_count, 1, evidence.sources.length),
          focusClauseCount: integer(savedV2.focus_clause_count, 1, evidence.clauses.length),
          callCount: integer(savedV2.call_count, 1, 9), recordedAt: iso(savedV2.recorded_at) };
        return { ...publicJob(row), outcome };
      } catch { throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT'); }
    }
    if (savedV2 || row.last_stage === 'purpose_skipped') throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
    if (!saved) {
      if (row.last_stage === 'eligibility_skipped') throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
      return { ...publicJob(row), outcome: null };
    }
    if (row.state !== 'completed' || row.error_code !== null || row.last_stage !== 'eligibility_skipped'
      || saved.outcome !== 'skipped' || saved.input_hash !== row.input_hash || saved.recorded_at !== row.finished_at
      || saved.call_count !== row.call_count || saved.source_count !== evidence.sources.length
      || saved.clause_count !== evidence.clauses.length) throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
    const outcome = { version: 1, kind: 'skipped', reason: 'all_transient', inputHash: digest(saved.input_hash),
      eligibilityFingerprint: digest(saved.eligibility_fingerprint), sourceCount: integer(saved.source_count, 1, 32),
      clauseCount: integer(saved.clause_count, 1, 64), callCount: integer(saved.call_count, 1, 8), recordedAt: iso(saved.recorded_at) };
    if (outcome.callCount !== Math.ceil(outcome.sourceCount / 4)) throw failure('MEMORY_EVENT_JOB_OUTCOME_CORRUPT');
    return { ...publicJob(row), outcome };
  };
  const epoch = key => db.prepare('SELECT * FROM event_service_epochs WHERE scope_key=?').get(key);
  const getFence = (scope, key, sessionId) => {
    const value = sync(sessionFence(scope, key, sessionId));
    if (!(typeof value === 'string' && value.length > 0 && value.length <= 1024) &&
      !(Number.isSafeInteger(value) && value >= 1)) throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
    return hash(JSON.stringify(value));
  };
  const permits = (scope, key, sessionId) => sync(sessionPermits(scope, key, sessionId)) === true;
  const verify = (scope, snapshot) => {
    try { return sync(verifyInputSnapshot({ scope, snapshot })) === true; }
    catch (cause) {
      if (cause?.code === 'MEMORY_EVENT_JOB_ASYNC_CALLBACK') throw cause;
      // Store source checks may throw when deleted/changed/unauthorized. Keep
      // the terminal record's fixed code, never the free-form exception text.
      return false;
    }
  };
  const snapshotValid = (scope, row) => verify(scope, storedInput(row).evidence);
  const checkedV19Input = (context, row, snapshot) => {
    const input = validateEventInputV19(sync(readV19Input(context))), evidence = snapshot.evidence;
    const sources = new Map(input.sources.map(source => [source.id, {
      id: 'es_' + hash(JSON.stringify([row.scope_key, row.source_session_id, source.id])),
      contentHash: hash(JSON.stringify({ text: source.text, speaker: source.speaker, recordedAt: source.recordedAt })),
    }]));
    const ids = [...sources.values()].map(source => source.id).sort();
    const focus = input.focusSourceIds.map(sourceId => sources.get(sourceId).id).sort();
    const clauses = input.segments.map(segment => {
      const source = sources.get(segment.sourceId);
      return { id: 'ec_' + hash(JSON.stringify([source.id, source.contentHash, segment.start, segment.end])),
        sourceId: source.id, textHash: hash(segment.quote), start: segment.start, end: segment.end };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(ids, evidence.sources.map(source => source.id).sort()) || !same(focus, [...snapshot.focusSourceIds].sort())
      || !same(input.window, snapshot.window) || !same(clauses, evidence.clauses.map(({ id, sourceId, textHash, start, end }) =>
        ({ id, sourceId, textHash, start, end })))) throw failure();
    return input;
  };
  const checkedV19Skip = (value, input, row, snapshot) => {
    object(value, ['version', 'kind', 'reason', 'inputFingerprint', 'purposeFingerprint', 'sourceCount', 'clauseCount',
      'focusSourceCount', 'focusClauseCount', 'callCount']);
    const focus = new Set(snapshot.focusSourceIds), evidence = snapshot.evidence;
    const focusClauseCount = evidence.clauses.filter(clause => focus.has(clause.sourceId)).length;
    if (value.version !== 2 || value.kind !== 'skipped' || value.reason !== 'no_new_assertion'
      || digest(value.inputFingerprint) !== input.inputFingerprint || value.sourceCount !== evidence.sources.length
      || value.clauseCount !== evidence.clauses.length || value.focusSourceCount !== focus.size
      || value.focusClauseCount !== focusClauseCount || value.callCount !== row.call_count || value.callCount !== physicalSkipCalls(row)
      || ![Math.ceil(evidence.clauses.length / PURPOSE_V19_LIMITS.pageMatterLimit),
        Math.ceil(evidence.clauses.length / PURPOSE_V19_LIMITS.pageMatterLimit) + 1].includes(value.callCount)) throw failure();
    return { version: 2, kind: 'skipped', reason: 'no_new_assertion', inputFingerprint: digest(value.inputFingerprint),
      purposeFingerprint: digest(value.purposeFingerprint), sourceCount: integer(value.sourceCount, 1, 32),
      clauseCount: integer(value.clauseCount, 1, 64), focusSourceCount: integer(value.focusSourceCount, 1, 32),
      focusClauseCount: integer(value.focusClauseCount, 1, 64), callCount: integer(value.callCount, 1, 9) };
  };
  const stopped = (key, row, reason, at) => {
    const state = ['SESSION_CHANGED', 'SOURCE_CHANGED', 'SERVICE_CANCELLED'].includes(reason) ? 'cancelled' : 'interrupted';
    db.prepare(`UPDATE event_jobs SET state=?,revision=revision+1,finished_at=?,error_code=?
      WHERE scope_key=? AND id=? AND revision=? AND state IN ('queued','running')`).run(state, at, reason, key, row.id, row.revision);
    return { accepted: false, reason, job: record(find(key, row.id)) };
  };
  const fences = (scope, key, row, at) => {
    const active = epoch(key);
    if (!active || active.state !== 'active' || active.epoch_id !== row.epoch_id) return 'SERVICE_EPOCH_CHANGED';
    if (at >= row.deadline_at) return 'DEADLINE_EXCEEDED';
    if (row.state === 'running' && (!row.lease_until || at >= row.lease_until)) return 'LEASE_EXPIRED';
    if (!permits(scope, key, row.source_session_id) || getFence(scope, key, row.source_session_id) !== row.session_fence) return 'SESSION_CHANGED';
    if (!snapshotValid(scope, row)) return 'SOURCE_CHANGED';
    return null;
  };
  const running = (scope, key, args, at) => {
    const row = find(key, id(args.jobId));
    if (!row) return { rejected: { accepted: false, reason: 'NOT_FOUND', job: null } };
    // An invalid token must never cancel a different, legitimate attempt.
    if (row.state !== 'running' || row.attempt_token !== id(args.attemptToken) || row.epoch_id !== id(args.epochId) ||
      (args.expectedRevision !== undefined && row.revision !== integer(args.expectedRevision, 1, Number.MAX_SAFE_INTEGER))) {
      return { rejected: { accepted: false, reason: 'STALE_ATTEMPT', job: record(row) } };
    }
    const reason = fences(scope, key, row, at);
    return reason ? { rejected: stopped(key, row, reason, at) } : { row };
  };
  const result = (key, jobId, extra = {}) => ({ accepted: true, ...record(find(key, jobId)), ...extra });

  return {
    retainedShutdownSourcesInTransaction({ scope, since, at, sourceIds, sessionIds }) {
      const { scope: normalized, key } = context(scope);
      const eligibleSources = new Set(sourceIds), retained = new Set();
      if (!eligibleSources.size || sessionIds?.size === 0) return retained;
      // Each scope has at most two UTC quota days in the source buffer window.
      // Keep the range on the existing quota index and skip irrelevant snapshots.
      const rows = db.prepare(`SELECT * FROM event_jobs INDEXED BY event_job_quota
        WHERE scope_key=? AND quota_day BETWEEN ? AND ? AND recorded_at BETWEEN ? AND ? AND finished_at BETWEEN recorded_at AND ?
        AND ((state='failed' AND error_code IN ('CAPACITY_EXCEEDED','DEADLINE_EXCEEDED','CALL_LIMIT_EXCEEDED','INVALID_OUTPUT','PROVIDER_ERROR'))
          OR (state='interrupted' AND error_code IN ('DEADLINE_EXCEEDED','CALL_LIMIT_EXCEEDED'))
          OR (state='cancelled' AND error_code='CANCELLED'))`)
        .iterate(key, since.slice(0, 10), at.slice(0, 10), since, at, at);
      for (const row of rows) {
        if (sessionIds && !sessionIds.has(row.source_session_id)) continue;
        if (!permits(normalized, key, row.source_session_id)) continue;
        let input;
        try {
          if (getFence(normalized, key, row.source_session_id) !== row.session_fence) continue;
          input = storedInput(row);
        } catch { continue; }
        if (input.snapshot.version !== 2 || !input.evidence.sources.some(source => eligibleSources.has(source.id))
          || !verify(normalized, input.evidence)) continue;
        for (const source of input.evidence.sources) if (eligibleSources.has(source.id)) retained.add(source.id);
        if (retained.size === eligibleSources.size) break;
      }
      return retained;
    },
    registerServiceEpoch({ scope } = {}) {
      const { scope: normalized, key } = context(scope);
      return tx(() => {
        const at = stamp(), old = epoch(key), epochId = randomUUID(), revision = (old?.revision ?? 0) + 1;
        integer(revision, 1, Number.MAX_SAFE_INTEGER);
        db.prepare(`INSERT INTO event_service_epochs(scope_key,epoch_id,revision,state,recorded_at) VALUES(?,?,?,'active',?)
          ON CONFLICT(scope_key) DO UPDATE SET epoch_id=excluded.epoch_id,revision=excluded.revision,state='active',recorded_at=excluded.recorded_at`)
          .run(key, epochId, revision, at);
        db.prepare(`UPDATE event_jobs SET state='interrupted',revision=revision+1,finished_at=?,error_code='SERVICE_EPOCH_CHANGED'
          WHERE scope_key=? AND state IN ('queued','running')`).run(at, key);
        return { scope: normalized, epochId, revision, state: 'active', recordedAt: at };
      });
    },
    cancelServiceEpoch({ scope, epochId } = {}) {
      const { key } = context(scope); epochId = id(epochId);
      return tx(() => {
        const at = stamp(), active = epoch(key);
        if (!active || active.state !== 'active' || active.epoch_id !== epochId) return { accepted: false, reason: 'STALE_EPOCH' };
        db.prepare("UPDATE event_service_epochs SET state='cancelled',revision=revision+1 WHERE scope_key=? AND epoch_id=? AND state='active'").run(key, epochId);
        const count = db.prepare(`UPDATE event_jobs SET state='cancelled',revision=revision+1,finished_at=?,error_code='SERVICE_CANCELLED'
          WHERE scope_key=? AND epoch_id=? AND state IN ('queued','running')`).run(at, key, epochId).changes;
        return { accepted: true, epochId, cancelledCount: count };
      });
    },
    reserveEventJob({ scope, jobKey, sourceSessionId, epochId, sourceIds, clauseIds, snapshot, deadlineAt, maxCalls, maxPerDay } = {}) {
      const { scope: normalized, key } = context(scope);
      jobKey = id(jobKey); sourceSessionId = id(sourceSessionId); epochId = id(epochId); deadlineAt = iso(deadlineAt);
      maxCalls = integer(maxCalls, 1, 1000); maxPerDay = integer(maxPerDay, 1, 10000);
      return tx(() => {
        const suppliedV2 = snapshot?.version === 2 ? eventJobInputIdentity(snapshot, key, sourceSessionId) : null;
        if (suppliedV2 && (!enableV19 || jobKey !== stableEventJobKey({ scopeKey: key, sourceSessionId, focusSourceIds: suppliedV2.snapshot.focusSourceIds }))) throw failure();
        const existing = db.prepare('SELECT * FROM event_jobs WHERE scope_key=? AND job_key=?').get(key, jobKey);
        if (existing) return { accepted: false, reason: 'DUPLICATE', ...record(existing) };
        const at = stamp(), active = epoch(key);
        if (!active || active.state !== 'active' || active.epoch_id !== epochId) return { accepted: false, reason: 'STALE_EPOCH' };
        if (deadlineAt <= at) return { accepted: false, reason: 'DEADLINE_EXCEEDED' };
        if (!permits(normalized, key, sourceSessionId)) return { accepted: false, reason: 'SESSION_CHANGED' };
        const identity = suppliedV2 ?? eventJobInputIdentity(snapshot ?? sync(inputSnapshot({ scope: normalized, sourceIds, clauseIds })), key, sourceSessionId);
        const stable = identity.snapshot;
        if (stable.version === 2 && (!enableV19 || jobKey !== stableEventJobKey({ scopeKey: key, sourceSessionId, focusSourceIds: stable.focusSourceIds }))) throw failure();
        if (!verify(normalized, identity.evidence)) return { accepted: false, reason: 'SOURCE_CHANGED' };
        const session = getFence(normalized, key, sourceSessionId), quotaDay = at.slice(0, 10);
        const legacy = integer(sync(legacyQuotaCount({ scope: normalized, key, quotaDay })), 0, Number.MAX_SAFE_INTEGER);
        const used = db.prepare('SELECT COUNT(*) AS count FROM event_jobs WHERE scope_key=? AND quota_day=?').get(key, quotaDay).count;
        if (legacy >= maxPerDay || used >= maxPerDay - legacy) return { accepted: false, reason: 'DAILY_LIMIT' };
        const jobId = randomUUID(), serialized = identity.serialized;
        db.prepare(`INSERT INTO event_jobs(scope_key,id,job_key,source_session_id,session_fence,epoch_id,input_snapshot,input_hash,
          quota_day,state,revision,deadline_at,max_calls,call_count,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,'queued',1,?,?,0,?)`)
          .run(key, jobId, jobKey, sourceSessionId, session, epochId, serialized, identity.inputHash, quotaDay, deadlineAt, maxCalls, at);
        return result(key, jobId);
      });
    },
    claimEventJob({ scope, jobId, epochId, expectedRevision, leaseMs } = {}) {
      const { scope: normalized, key } = context(scope);
      jobId = id(jobId); epochId = id(epochId); expectedRevision = integer(expectedRevision, 1, Number.MAX_SAFE_INTEGER);
      leaseMs = integer(leaseMs, 1, 3600000);
      return tx(() => {
        const row = find(key, jobId);
        if (!row) return { accepted: false, reason: 'NOT_FOUND', job: null };
        if (row.state !== 'queued' || row.revision !== expectedRevision || row.epoch_id !== epochId) return { accepted: false, reason: 'STALE_CLAIM', job: record(row) };
        const at = stamp(), reason = fences(normalized, key, row, at);
        if (reason) return stopped(key, row, reason, at);
        const token = randomUUID(), leaseUntil = new Date(Math.min(Date.parse(at) + leaseMs, Date.parse(row.deadline_at))).toISOString();
        const changed = db.prepare(`UPDATE event_jobs SET state='running',revision=revision+1,attempt_token=?,lease_until=?
          WHERE scope_key=? AND id=? AND revision=? AND epoch_id=? AND state='queued'`)
          .run(token, leaseUntil, key, jobId, expectedRevision, epochId).changes;
        if (changed !== 1) throw failure('MEMORY_EVENT_JOB_CONFLICT');
        return result(key, jobId);
      });
    },
    recordCallUsage(args = {}) {
      const { scope: normalized, key } = context(args.scope), callId = id(args.callId);
      return tx(() => {
        const at = stamp(), { row, rejected } = running(normalized, key, args, at);
        if (rejected) return rejected;
        if (db.prepare('SELECT 1 FROM event_job_calls WHERE scope_key=? AND job_id=? AND call_id=?').get(key, row.id, callId)) {
          return { accepted: false, reason: 'DUPLICATE_CALL', job: record(row) };
        }
        if (row.call_count >= row.max_calls) return stopped(key, row, 'CALL_LIMIT_EXCEEDED', at);
        db.prepare('INSERT INTO event_job_calls(scope_key,job_id,call_id,recorded_at) VALUES(?,?,?,?)').run(key, row.id, callId, at);
        const changed = db.prepare(`UPDATE event_jobs SET call_count=call_count+1,revision=revision+1
          WHERE scope_key=? AND id=? AND state='running' AND attempt_token=? AND epoch_id=? AND revision=? AND call_count<max_calls`)
          .run(key, row.id, row.attempt_token, row.epoch_id, row.revision).changes;
        if (changed !== 1) throw failure('MEMORY_EVENT_JOB_CONFLICT');
        return result(key, row.id);
      });
    },
    stageCompleted(args = {}) {
      const { scope: normalized, key } = context(args.scope);
      if (!stages.has(args.stage)) throw failure();
      return tx(() => {
        const at = stamp(), { row, rejected } = running(normalized, key, args, at);
        if (rejected) return rejected;
        db.prepare(`UPDATE event_jobs SET last_stage=?,revision=revision+1
          WHERE scope_key=? AND id=? AND revision=? AND state='running' AND attempt_token=? AND epoch_id=?`)
          .run(args.stage, key, row.id, row.revision, row.attempt_token, row.epoch_id);
        return result(key, row.id);
      });
    },
    finishEventJob(args = {}) {
      const { scope: normalized, key } = context(args.scope);
      const state = args.state ?? 'completed';
      if (!['completed', 'failed', 'cancelled'].includes(state)) throw failure();
      return tx(() => {
        const at = stamp(), { row, rejected } = running(normalized, key, args, at);
        if (rejected) return rejected;
        let committed, skipped, skippedV2;
        if (state === 'completed') {
          const { snapshot, evidence } = storedInput(row);
          const context = { scope: normalized, job: record(row), inputSnapshot: snapshot };
          if (snapshot.version === 2) {
            // Every v2 completion, including candidates, must be independently
            // validated against the exact trusted whole source input first.
            const input = checkedV19Input(context, row, snapshot);
            if (snapshot.statementProtocol && args.output?.skipped !== true && args.output?.statementReview?.version !== snapshot.statementProtocol) throw failure();
            const completion = sync(validateV19Completion({ input, output: args.output, callCount: row.call_count }));
            object(completion, ['skipped']);
            if (completion.skipped !== null) {
              if (args.output?.skipped !== true) throw failure();
              skippedV2 = checkedV19Skip(completion.skipped, input, row, snapshot);
              committed = { skipped: true, count: 0 };
            } else {
              if (args.output?.skipped === true) throw failure();
              committed = sync(commitCandidates({ ...context, output: args.output }));
            }
          } else if (args.output?.skipped === true) {
            if (typeof readInputSources !== 'function') throw failure('MEMORY_EVENT_JOB_CONFIGURATION');
            const sources = sync(readInputSources(context));
            skipped = validateSkippedEventOutcome(args.output, { sources, callCount: row.call_count });
            if (skipped.sourceCount !== evidence.sources.length
              || skipped.clauseCount !== evidence.clauses.length) throw failure('MEMORY_EVENT_SKIP_INVALID');
            committed = { skipped: true, count: 0 };
          } else committed = sync(commitCandidates({ ...context, output: args.output }));
        }
        // A store callback must be atomic and synchronous. Recheck fences to roll
        // back its writes if it changes source authorization or exceeds deadline.
        const after = stamp(), reason = fences(normalized, key, row, after);
        if (reason) throw failure(`MEMORY_EVENT_JOB_${reason}`);
        const code = state === 'completed' ? null : errorCodes.has(args.errorCode) ? args.errorCode : state === 'cancelled' ? 'CANCELLED' : 'PROVIDER_ERROR';
        if (skipped) db.prepare('INSERT INTO event_job_outcomes VALUES (?,?,?,?,?,?,?,?,?)')
          .run(key, row.id, 'skipped', row.input_hash, skipped.eligibilityFingerprint, skipped.sourceCount,
            skipped.clauseCount, skipped.callCount, after);
        if (skippedV2) db.prepare('INSERT INTO event_job_outcomes_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(key, row.id, 'no_new_assertion', row.input_hash, skippedV2.inputFingerprint, skippedV2.purposeFingerprint,
            skippedV2.sourceCount, skippedV2.clauseCount, skippedV2.focusSourceCount, skippedV2.focusClauseCount, skippedV2.callCount, after);
        const changed = db.prepare(`UPDATE event_jobs SET state=?,revision=revision+1,finished_at=?,error_code=?,last_stage=?
          WHERE scope_key=? AND id=? AND revision=? AND state='running' AND attempt_token=? AND epoch_id=?`)
          .run(state, after, code, skippedV2 ? 'purpose_skipped' : skipped ? 'eligibility_skipped' : row.last_stage,
            key, row.id, row.revision, row.attempt_token, row.epoch_id).changes;
        if (changed !== 1) throw failure('MEMORY_EVENT_JOB_CONFLICT');
        return result(key, row.id, state === 'completed' ? { committed } : {});
      });
    },
    interruptEventJob(args = {}) {
      const { scope: normalized, key } = context(args.scope);
      return tx(() => {
        const at = stamp(), { row, rejected } = running(normalized, key, args, at);
        if (rejected) return rejected;
        const code = errorCodes.has(args.errorCode) ? args.errorCode : 'INTERRUPTED';
        const interrupted = stopped(key, row, code, at);
        return { ...interrupted, accepted: true };
      });
    },
    getEventJob({ scope, jobId } = {}) {
      const { key } = context(scope);
      return record(find(key, id(jobId)));
    },
    listEventJobs({ scope, state, limit = 50 } = {}) {
      const { key } = context(scope); limit = integer(limit, 1, 100);
      if (state !== undefined && !states.includes(state)) throw failure();
      const rows = state === undefined ? db.prepare('SELECT * FROM event_jobs WHERE scope_key=? ORDER BY recorded_at DESC,id LIMIT ?').all(key, limit) :
        db.prepare('SELECT * FROM event_jobs WHERE scope_key=? AND state=? ORDER BY recorded_at DESC,id LIMIT ?').all(key, state, limit);
      return rows.map(record);
    },
  };
}
