import { DatabaseSync } from 'node:sqlite';
import { explicitCorrection } from './correction.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { indexText, matchQuery, tokenize, TOKENIZER_VERSION } from './tokenizer.js';
import { createRetrievalSchema, validateRetrievalSchema, createRetrievalIndex } from './retrieval.js';
import { migrateRetrievalClearPhase, RETRIEVAL_POSTINGS_PHASE } from './retrieval-clear.js';
import { validateSchema5Retrieval } from './retrieval-schema5.js';
import { createEventSchema, validateEventSchema, migrateEventRevisionSchema, migrateManualRevisionSchema, EVENT_TABLES } from './events/schema.js';
import { createManualSchema, validateManualSchema, MANUAL_SCHEMA_OBJECTS } from './events/manual-schema.js';
import { preparePassageSchema } from './events/source-passages.js';
import { createEventStore } from './events/store.js';
import { createEventJobSchema, validateEventJobSchema, createEventJobs } from './events/jobs.js';
import { createEventJobV19Schema, validateEventJobV19Schema, migrateEventJobV19Schema } from './events/job-outcome-v19.js';
import { createEventReviewSchema, validateEventReviewSchema, EVENT_REVIEW_SCHEMA_OBJECTS } from './events/audit-schema.js';
import { createEventInput, validateEventMemory } from './events/contract.js';
import { validateEventMemoryV19, validateV19Completion } from './events/completion-v19.js';
import { renderMemoryBundle } from './events/projection.js';
import { MEMORY_SCHEMA_VERSION as SCHEMA_VERSION, MEMORY_APPLICATION_ID as APPLICATION_ID } from './schema-version.js';
import { revokeSession, policySettled, legacySourceVisible } from './session-policy.js';
const LEGACY_EVENT_FTS_AUX_DDL = {
  event_fts_links: `CREATE TABLE event_fts_links (
    scope_key TEXT NOT NULL, event_id TEXT NOT NULL, clause_id TEXT NOT NULL, fts_rowid INTEGER NOT NULL UNIQUE,
    PRIMARY KEY(scope_key,event_id,clause_id))`,
  event_fts_clause_links: 'CREATE INDEX event_fts_clause_links ON event_fts_links(scope_key,clause_id)',
};
const RETRIEVAL_AUX_DDL = {
  memory_retrieval_build: 'CREATE INDEX memory_retrieval_build ON memories(scope_key,id)',
  event_retrieval_build: 'CREATE INDEX event_retrieval_build ON events(scope_key,id)',
};
const SESSION_REVISION_DDL = `CREATE TABLE session_authorization_revisions (
  profile TEXT NOT NULL, session_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1 AND revision<=9007199254740991),
  PRIMARY KEY(profile,session_id),
  FOREIGN KEY(profile,session_id) REFERENCES session_bindings(profile,session_id))`;
const eventMethods = ['appendEventSources', 'eventSourceSnapshot', 'readEventSourceWindow', 'readEventJobInput', 'cleanupEventSourceBuffer',
  'readEventSourcePassages', 'stageEvents', 'getEventCandidate', 'listEventCandidates', 'reviewEventCandidate', 'getEvent', 'listEvents', 'searchEvents',
  'getEventHistory', 'reviseEvent', 'setEventTaskStatus', 'previewEventDeletion', 'forgetEvent', 'previewEventSourceDeletion',
  'forgetEventSource', 'rebuildEventIndex', 'eventStats', 'startEventEdit', 'getEventEdit', 'listEventEdits', 'reviseEventEdit', 'previewEventEdit', 'reviewEventEdit'];
const jobMethods = ['registerServiceEpoch', 'cancelServiceEpoch', 'reserveEventJob', 'claimEventJob', 'recordCallUsage',
  'stageCompleted', 'finishEventJob', 'interruptEventJob', 'getEventJob', 'listEventJobs'];
// The Worker imports only names; transaction helpers and database callbacks are
// never public operations, even though child stores use them internally.
export const EVENT_PUBLIC_METHODS = Object.freeze([...eventMethods, ...jobMethods, 'recallBundle', 'searchBundle']);
const scopeFields = ['profile', 'kind', 'roleId', 'principalId', 'audience', 'spaceId'];
const memoryKinds = new Set(['fact', 'preference', 'event', 'task', 'reference']);
const taskStatuses = new Set(['open', 'done', 'cancelled']);
const liveRecall = "(m.kind!='task' OR COALESCE(m.task_status,'open')='open')";
const visibleLegacy = `(${legacySourceVisible('m')} AND (json_extract(m.source_json,'$.kind') IS NOT 'manual-revision'
  OR NOT EXISTS (SELECT 1 FROM memory_revisions r WHERE r.memory_id=m.id AND NOT (${legacySourceVisible('r')}))))`;
const hash = value => createHash('sha256').update(value).digest('hex');
const error = (message, code = 'MEMORY_INVALID_INPUT') => Object.assign(new Error(message), { code });
function textValue(value, label, max = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw error(`Invalid ${label}`);
  return value.trim();
}
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error(`Invalid ${label}`);
}
export function normalizeScope(value) {
  object(value, 'memory scope');
  if (Object.keys(value).length !== scopeFields.length || Object.keys(value).some(key => !scopeFields.includes(key))) throw error('Memory scope requires exactly six ownership fields');
  const scope = Object.fromEntries(scopeFields.map(key => [key, textValue(value[key], `scope.${key}`)]));
  if (!['companion', 'work'].includes(scope.kind)) throw error('Invalid scope.kind');
  return scope;
}
function scopeKey(value) {
  const scope = normalizeScope(value), json = JSON.stringify(scope);
  return { scope, json, key: hash(json) };
}
function bounded(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw error(`Limit must be an integer between 0 and ${max}`);
  return value;
}
function revisionValue(value, { optional = false } = {}) {
  if (optional && value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw error('expectedRevision must be a positive safe integer');
  return value;
}
function normalizeSource(value) {
  if (value === undefined || value === null) return null;
  object(value, 'memory source');
  if (Object.keys(value).some(key => !['sessionId', 'eventId', 'kind', 'excerpt', 'recordedAt'].includes(key))) throw error('Invalid memory source fields');
  const source = Object.fromEntries(['sessionId', 'eventId', 'kind'].map(key => [key, textValue(value[key], `source.${key}`)]));
  if (value.excerpt !== undefined) {
    if (typeof value.excerpt !== 'string' || value.excerpt.length > 2048 || value.excerpt.includes('\0')) throw error('Invalid source.excerpt');
    source.excerpt = value.excerpt;
  }
  if (value.recordedAt !== undefined) {
    source.recordedAt = normalizeDate(value.recordedAt);
    if (source.recordedAt === null) throw error('Invalid source.recordedAt');
  }
  return source;
}
function normalizeDate(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value)) throw error('occurredAt must be a calendar date or UTC ISO timestamp');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) throw error('Invalid occurredAt');
  return value;
}
function normalizeTaskStatus(kind, value) {
  if (kind !== 'task') {
    if (value !== undefined && value !== null) throw error('Only task memories can have taskStatus');
    return null;
  }
  const status = value === undefined ? 'open' : value;
  if (!taskStatuses.has(status)) throw error('taskStatus must be open, done or cancelled');
  return status;
}
function normalizeVector(vector) {
  if (!Array.isArray(vector) || vector.length < 1 || vector.length > 4096 || vector.some(value => typeof value !== 'number' || !Number.isFinite(value))) throw error('Vector must contain 1..4096 finite numbers');
  const scale = Math.max(...vector.map(Math.abs));
  if (!scale) throw error('Vector norm must be nonzero');
  // Scaling first avoids overflow/underflow for otherwise finite components.
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + (value / scale) ** 2, 0));
  return vector.map(value => (value / scale) / norm);
}
function record(row) {
  return { id: row.id, scope: JSON.parse(row.scope_json), sourceId: row.source_id,
    source: JSON.parse(row.source_json), text: row.text, kind: row.kind, pinned: !!row.pinned,
    recordedAt: row.recorded_at, occurredAt: row.occurred_at, taskStatus: row.task_status ?? null, revision: row.revision,
    status: row.status, contentHash: row.content_hash };
}
function binding(row) {
  return row ? { profile: row.profile, sessionId: row.session_id,
    scope: row.scope_json ? JSON.parse(row.scope_json) : null, blocked: !!row.blocked,
    createdAt: row.created_at, authorizationRevision: row.authorization_revision } : null;
}
function normalizedSession(value) {
  const id = textValue(value, 'sourceSessionId');
  return textValue(id.startsWith('session-') ? id.slice(8) : id, 'sourceSessionId');
}
function extractionJob(row) {
  return { jobId: row.id, scope: JSON.parse(row.scope_json), sourceId: row.source_id,
    sourceSessionId: row.source_session_id, quotaDay: row.quota_day, state: row.state,
    recordedAt: row.recorded_at, finishedAt: row.finished_at, errorCode: row.error_code,
    candidateCount: row.candidate_count };
}
function candidateRecord(row) {
  return { id: row.id, scope: JSON.parse(row.scope_json), jobId: row.job_id, text: row.text,
    kind: row.kind, occurredAt: row.occurred_at, source: JSON.parse(row.source_json),
    recordedAt: row.recorded_at, revision: row.revision, status: row.status, memoryId: row.memory_id };
}

// Synchronous SQLite is confined to worker.js in normal plugin operation.
export function openMemoryDatabase({ file, offlineMigration = false, deferPostingsOnOpen = false, requireExisting = false } = {}) {
  if (typeof offlineMigration !== 'boolean') throw error('Invalid offline memory schema migration option');
  if (typeof requireExisting !== 'boolean' || (requireExisting && file === ':memory:')) throw error('An existing database file is required');
  if (file !== ':memory:' && (typeof file !== 'string' || !path.isAbsolute(file))) throw error('Database file must be absolute');
  if (file !== ':memory:') {
    if (!requireExisting) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw error('Memory database cannot be a symbolic link');
  }
  const db = new DatabaseSync(requireExisting ? `${pathToFileURL(file).href}?mode=rw` : file);
  let closed = false, transactionDepth = 0, retrievalIndex;
  const transaction = (fn, mode = 'IMMEDIATE') => {
    // Only reuse a transaction opened by this parent. Child reads inside the
    // combined recall and job completion share its exact SQLite snapshot.
    if (transactionDepth) return fn();
    db.exec(`BEGIN ${mode}`);
    transactionDepth++;
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (cause) { try { db.exec('ROLLBACK'); } catch {} throw cause; }
    finally { transactionDepth--; }
  };
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    // Ownership inspection and first creation share the same writer lock. A
    // second worker must see the committed schema instead of also creating it.
    transaction(() => {
      const appId = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      const legacyEventFts = version < 14;
      const auxiliaryDDL = legacyEventFts ? { ...LEGACY_EVENT_FTS_AUX_DDL, ...RETRIEVAL_AUX_DDL } : RETRIEVAL_AUX_DDL;
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%'").all();
      if (appId !== APPLICATION_ID && (requireExisting || appId || version || tables.length)) throw error('Refusing a database owned by another application', 'MEMORY_FOREIGN_DATABASE');
      if (appId === APPLICATION_ID && ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, SCHEMA_VERSION].includes(version)) throw error('Unsupported memory database schema version', 'MEMORY_SCHEMA_VERSION');
      if (appId === APPLICATION_ID && legacyEventFts && !offlineMigration) {
        throw error('Memory database requires offline migration before activation', 'MEMORY_MIGRATION_REQUIRED');
      }
      if (version < 12 && db.prepare('SELECT 1 FROM sqlite_master WHERE name IN (' + MANUAL_SCHEMA_OBJECTS.map(() => '?').join(',') + ') LIMIT 1').get(...MANUAL_SCHEMA_OBJECTS)) throw error('Unexpected manual evidence objects in legacy schema', 'MEMORY_SCHEMA_VERSION');
      if (version < 8 && db.prepare('SELECT 1 FROM sqlite_master WHERE name IN (' + EVENT_REVIEW_SCHEMA_OBJECTS.map(() => '?').join(',') + ') LIMIT 1')
        .get(...EVENT_REVIEW_SCHEMA_OBJECTS)) throw error('Unexpected event audit objects in legacy schema', 'MEMORY_SCHEMA_VERSION');
      if (!appId) {
        db.exec(`CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE memories (
            id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, scope_json TEXT NOT NULL,
            source_id TEXT NOT NULL, source_json TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
            pinned INTEGER NOT NULL CHECK (pinned IN (0,1)), recorded_at TEXT NOT NULL,
            occurred_at TEXT, revision INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK (status IN ('active','deleted')), content_hash TEXT NOT NULL,
            UNIQUE(scope_key, source_id));
          CREATE INDEX memory_scope ON memories(scope_key, status, pinned, recorded_at);
          CREATE TABLE session_bindings (
            profile TEXT NOT NULL, session_id TEXT NOT NULL, scope_key TEXT, scope_json TEXT,
            blocked INTEGER NOT NULL CHECK (blocked IN (0,1)), created_at TEXT NOT NULL,
            PRIMARY KEY(profile,session_id));
          CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED, scope_key UNINDEXED, tokens, tokenize='unicode61');
          PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1;`);
        db.prepare('INSERT INTO memory_meta VALUES (?,?)').run('tokenizer_version', String(TOKENIZER_VERSION));
      }
      // Detect a stale/incomplete layout before changing journal mode or writing.
      for (const [table, columns] of Object.entries({
        memory_meta: ['key', 'value'],
        memories: ['id', 'scope_key', 'scope_json', 'source_id', 'source_json', 'text', 'kind', 'pinned', 'recorded_at', 'occurred_at', 'revision', 'status', 'content_hash', ...(version >= 3 ? ['task_status'] : [])],
        session_bindings: ['profile', 'session_id', 'scope_key', 'scope_json', 'blocked', 'created_at'],
        memory_fts: ['id', 'scope_key', 'tokens'],
      })) {
        const actual = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
        if (JSON.stringify(actual) !== JSON.stringify(columns)) throw error('Unsupported memory database layout', 'MEMORY_SCHEMA_VERSION');
      }
      const tokenizer = db.prepare("SELECT value FROM memory_meta WHERE key='tokenizer_version'").get()?.value;
      if (tokenizer !== String(TOKENIZER_VERSION)) throw error('Memory search index needs an explicit tokenizer migration', 'MEMORY_TOKENIZER_VERSION');
      // Validate the old layout before migration. Do not silently recreate an
      // index/constraint or "repair" a foreign or partially damaged database.
      const hasUnique = (table, columns) => db.prepare(`PRAGMA index_list(${table})`).all().some(index =>
        index.unique && JSON.stringify(db.prepare(`PRAGMA index_info('${index.name.replaceAll("'", "''")}')`).all().map(row => row.name)) === JSON.stringify(columns));
      for (const [table, columns] of [['memory_meta', ['key']], ['memories', ['id']], ['memories', ['scope_key', 'source_id']], ['session_bindings', ['profile', 'session_id']]]) {
        if (!hasUnique(table, columns)) throw error('Unsupported memory database constraints', 'MEMORY_SCHEMA_VERSION');
      }
      if (JSON.stringify(db.prepare('PRAGMA index_info(memory_scope)').all().map(row => row.name)) !== JSON.stringify(['scope_key', 'status', 'pinned', 'recorded_at'])) throw error('Missing memory scope index', 'MEMORY_SCHEMA_VERSION');
      const ftsDefinition = db.prepare("SELECT sql FROM sqlite_master WHERE name='memory_fts'").get()?.sql || '';
      if (!/CREATE\s+VIRTUAL\s+TABLE\s+.*\bUSING\s+fts5\b/i.test(ftsDefinition)) throw error('Unsupported memory search table', 'MEMORY_SCHEMA_VERSION');
      for (const suffix of ['data', 'idx', 'content', 'docsize', 'config']) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`memory_fts_${suffix}`)) throw error('Incomplete memory search index', 'MEMORY_SCHEMA_VERSION');
      }
      // Version 1 -> 2 is one transaction with the schema checks above. Existing
      // memory rows, FTS entries, immutable hashes and session fences stay intact.
      if (version < 2) {
        db.exec(`CREATE TABLE extraction_jobs (
          id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, scope_json TEXT NOT NULL,
          source_id TEXT NOT NULL, source_session_id TEXT NOT NULL, quota_day TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('running','completed','failed','cancelled')),
          recorded_at TEXT NOT NULL, finished_at TEXT, error_code TEXT,
          candidate_count INTEGER NOT NULL DEFAULT 0,
          UNIQUE(scope_key,source_id));
          CREATE INDEX extraction_quota ON extraction_jobs(scope_key,quota_day);
          CREATE TABLE extraction_candidates (
            id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, scope_json TEXT NOT NULL,
            job_id TEXT NOT NULL REFERENCES extraction_jobs(id), source_json TEXT NOT NULL,
            text TEXT NOT NULL, kind TEXT NOT NULL, occurred_at TEXT, recorded_at TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK (status IN ('pending','accepted','dismissed')),
            memory_id TEXT REFERENCES memories(id));
          CREATE INDEX extraction_pending ON extraction_candidates(scope_key,status,recorded_at,id);
          PRAGMA user_version=2;`);
      }
      for (const [table, columns] of Object.entries({
        extraction_jobs: ['id', 'scope_key', 'scope_json', 'source_id', 'source_session_id', 'quota_day', 'state', 'recorded_at', 'finished_at', 'error_code', 'candidate_count'],
        extraction_candidates: ['id', 'scope_key', 'scope_json', 'job_id', 'source_json', 'text', 'kind', 'occurred_at', 'recorded_at', 'revision', 'status', 'memory_id'],
      })) {
        if (JSON.stringify(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)) !== JSON.stringify(columns)) throw error('Unsupported extraction database layout', 'MEMORY_SCHEMA_VERSION');
      }
      if (!hasUnique('extraction_jobs', ['id']) || !hasUnique('extraction_jobs', ['scope_key', 'source_id']) || !hasUnique('extraction_candidates', ['id'])) throw error('Unsupported extraction database constraints', 'MEMORY_SCHEMA_VERSION');
      for (const [name, columns] of [['extraction_quota', ['scope_key', 'quota_day']], ['extraction_pending', ['scope_key', 'status', 'recorded_at', 'id']]]) {
        if (JSON.stringify(db.prepare(`PRAGMA index_info(${name})`).all().map(row => row.name)) !== JSON.stringify(columns)) throw error('Missing extraction index', 'MEMORY_SCHEMA_VERSION');
      }
      if (version < 3) {
        db.exec(`ALTER TABLE memories ADD COLUMN task_status TEXT CHECK (task_status IS NULL OR task_status IN ('open','done','cancelled'));
          UPDATE memories SET task_status='open' WHERE kind='task';
          CREATE TABLE memory_revisions (
            memory_id TEXT NOT NULL REFERENCES memories(id), revision INTEGER NOT NULL,
            scope_key TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL, pinned INTEGER NOT NULL,
            recorded_at TEXT NOT NULL, occurred_at TEXT, task_status TEXT, source_json TEXT NOT NULL,
            status TEXT NOT NULL, changed_at TEXT NOT NULL, change_kind TEXT NOT NULL,
            PRIMARY KEY(memory_id,revision));
          CREATE TABLE embedding_models (model_key TEXT PRIMARY KEY, dimensions INTEGER NOT NULL CHECK (dimensions BETWEEN 1 AND 4096));
          CREATE TABLE memory_embeddings (
            memory_id TEXT NOT NULL REFERENCES memories(id), scope_key TEXT NOT NULL,
            model_key TEXT NOT NULL REFERENCES embedding_models(model_key), revision INTEGER NOT NULL,
            dimensions INTEGER NOT NULL, vector BLOB NOT NULL,
            PRIMARY KEY(memory_id,model_key));
          CREATE INDEX memory_embeddings_scope ON memory_embeddings(scope_key,model_key);
          PRAGMA user_version=3;`);
        // Earlier versions did not record history. Preserve only the current
        // known snapshot and label it as migrated; never invent missing edits.
        db.prepare(`INSERT INTO memory_revisions SELECT id,revision,scope_key,text,kind,pinned,recorded_at,occurred_at,task_status,source_json,status,?,'migration' FROM memories`)
          .run(new Date().toISOString());
      }
      for (const [table, columns] of Object.entries({
        memory_revisions: ['memory_id', 'revision', 'scope_key', 'text', 'kind', 'pinned', 'recorded_at', 'occurred_at', 'task_status', 'source_json', 'status', 'changed_at', 'change_kind'],
        embedding_models: ['model_key', 'dimensions'],
        memory_embeddings: ['memory_id', 'scope_key', 'model_key', 'revision', 'dimensions', 'vector'],
      })) {
        if (JSON.stringify(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)) !== JSON.stringify(columns)) throw error('Unsupported memory revision/vector layout', 'MEMORY_SCHEMA_VERSION');
      }
      for (const [table, columns] of [['memory_revisions', ['memory_id', 'revision']], ['embedding_models', ['model_key']], ['memory_embeddings', ['memory_id', 'model_key']]]) {
        if (!hasUnique(table, columns)) throw error('Unsupported memory revision/vector constraints', 'MEMORY_SCHEMA_VERSION');
      }
      if (JSON.stringify(db.prepare('PRAGMA index_info(memory_embeddings_scope)').all().map(row => row.name)) !== JSON.stringify(['scope_key', 'model_key'])) throw error('Missing embedding scope index', 'MEMORY_SCHEMA_VERSION');
      if (version < 4) {
        const childTables = new Set([...Object.keys(EVENT_TABLES), 'event_service_epochs', 'event_jobs', 'event_job_calls', 'event_job_outcomes', 'session_authorization_revisions']);
        if (tables.some(row => childTables.has(row.name))) throw error('Unexpected event tables in legacy schema', 'MEMORY_SCHEMA_VERSION');
        createEventSchema(db, { legacyRevisions: true });
        createEventJobSchema(db);
        db.exec(SESSION_REVISION_DDL);
        db.exec('INSERT INTO session_authorization_revisions(profile,session_id,revision) SELECT profile,session_id,1 FROM session_bindings');
        db.exec('PRAGMA user_version=4');
      }
      // v4 is validated, never repaired. A missing table/index/constraint must
      // fail before WAL or ordinary writes can change this file.
      validateEventSchema(db, { legacyRevisions: version < 9, legacyManual: version < 12, legacyEventFts });
      validateEventJobSchema(db);
      const normalizeDDL = sql => sql.replace(/\s+/gu, '').replace(/;$/u, '').toLowerCase();
      const authorizationDDL = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_authorization_revisions'").get()?.sql;
      if (!authorizationDDL || normalizeDDL(authorizationDDL) !== normalizeDDL(SESSION_REVISION_DDL)
        || db.prepare(`SELECT 1 FROM session_bindings b LEFT JOIN session_authorization_revisions r
          ON r.profile=b.profile AND r.session_id=b.session_id WHERE r.revision IS NULL LIMIT 1`).get()
        || db.prepare(`SELECT 1 FROM session_authorization_revisions r LEFT JOIN session_bindings b
          ON r.profile=b.profile AND r.session_id=b.session_id
          WHERE b.session_id IS NULL OR typeof(r.revision)!='integer' OR r.revision<1 OR r.revision>9007199254740991 LIMIT 1`).get()) {
        throw error('Unsupported session authorization revision layout', 'MEMORY_SCHEMA_VERSION');
      }
      if (version < 5) {
        // All old structures were validated above. Replace only derived FTS
        // data; authoritative rows are rebuilt in resumable bounded batches.
        // Legacy FTS rowids now equal memories.rowid, eliminating unindexed
        // document deletes. Event FTS gets explicit document/clause rowid links.
        for (const name of Object.keys(auxiliaryDDL)) {
          if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name)) throw error('Unexpected retrieval objects in legacy schema', 'MEMORY_SCHEMA_VERSION');
        }
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name GLOB 'memory_retrieval_*' LIMIT 1").get()) throw error('Unexpected retrieval objects in legacy schema', 'MEMORY_SCHEMA_VERSION');
        createRetrievalSchema(db, { needsBuild: !!appId });
        db.exec("DROP TABLE memory_fts; CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED, scope_key UNINDEXED, tokens, tokenize='unicode61')");
        db.exec("DROP TABLE event_fts; CREATE VIRTUAL TABLE event_fts USING fts5(event_id UNINDEXED, revision UNINDEXED, clause_id UNINDEXED, scope_key UNINDEXED, tokens, tokenize='unicode61')");
        for (const ddl of Object.values(auxiliaryDDL)) db.exec(ddl);
        db.exec('PRAGMA user_version=6');
      }
      for (const [name, ddl] of Object.entries(auxiliaryDDL)) {
        const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql;
        if (!actual || normalizeDDL(actual) !== normalizeDDL(ddl)) throw error('Unsupported retrieval auxiliary layout', 'MEMORY_SCHEMA_VERSION');
      }
      if (version === 5) {
        // Never reinterpret a schema5 table as a compact table. Validate the
        // frozen old contract before replacing only its derived index. The
        // canonical records, tombstones and existing FTS rowid links survive.
        validateSchema5Retrieval(db);
        for (const table of ['memory_retrieval_postings', 'memory_retrieval_documents', 'memory_retrieval_frequencies',
          'memory_retrieval_scopes', 'memory_retrieval_builds', 'memory_retrieval_meta']) db.exec(`DROP TABLE ${table}`);
        createRetrievalSchema(db, { needsBuild: true });
        db.exec('PRAGMA user_version=6');
      }
      validateRetrievalSchema(db, { legacyEventFts });
      if (version < 7) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='event_job_outcomes_v2'").get()) {
          throw error('Unexpected mixed-source outcome table in legacy schema', 'MEMORY_SCHEMA_VERSION');
        }
        createEventJobV19Schema(db);
        db.exec('PRAGMA user_version=7');
      }
      validateEventJobV19Schema(db, { legacyCallCount: version >= 7 && version < 11 });
      if (version < 8) {
        createEventReviewSchema(db);
        db.exec('PRAGMA user_version=8');
      }
      validateEventReviewSchema(db);
      if (version < 9) {
        migrateEventRevisionSchema(db);
        db.exec('PRAGMA user_version=9');
      }
      validateEventSchema(db, { legacyManual: version < 12, legacyEventFts });
      // Format-2 audit bodies preserve a directional typed dependency witness.
      // SQL layout is unchanged, but old schema9 readers must reject the file
      // before any write instead of opening a database they cannot interpret.
      // Advance only after every existing layout check, in this same transaction.
      if (version < 10) db.exec('PRAGMA user_version=10');
      // Schema11 records the single shared qualification recovery as a real
      // call in v2 skip outcomes. Existing layouts are validated above before
      // rebuilding the sole changed table inside this same transaction.
      if (version >= 7 && version < 11) migrateEventJobV19Schema(db);
      validateEventJobV19Schema(db);
      if (version < 11) db.exec('PRAGMA user_version=11');
      if (version < 12) { migrateManualRevisionSchema(db); createManualSchema(db); db.exec('PRAGMA user_version=12'); }
      validateEventSchema(db, { legacyEventFts }); validateManualSchema(db);
      // Long v19 audit reasons retain the same SQL layout and full text. A
      // schema12 reader rejects that payload, so advance its compatibility
      // fence only after every layout check succeeds in this transaction.
      if (version < 13) db.exec('PRAGMA user_version=13');
      if (legacyEventFts) {
        // Proof only. Both objects are derived. No canonical or bounded-index
        // rows are rewritten, and no old schema13 opener can admit version14.
        migrateRetrievalClearPhase(db);
        db.exec('DROP TABLE event_fts_links; DROP TABLE event_fts; PRAGMA user_version=14;');
        validateEventSchema(db, { legacyEventFts: false });
        validateRetrievalSchema(db);
      }
      // All schema14 layouts have been validated. Publish the format fence in
      // this transaction before any Worker can stage a new audit review.
      preparePassageSchema(db, version < 16, version < 17);
      if (version < 17) db.exec('PRAGMA user_version=17');
    });
    // A different opener may acquire BEGIN IMMEDIATE after our migration
    // commits. The DELETE->WAL transition can then return SQLITE_BUSY without
    // invoking busy_timeout. Retry only this completed statement, outside all
    // transactions; never repeat migrations or change an unvalidated file.
    const walDeadline = performance.now() + 5000, walPause = new Int32Array(new SharedArrayBuffer(4));
    // This transition has one outer deadline; an inner SQLite busy handler
    // must not add another five seconds to the last attempt.
    db.exec('PRAGMA busy_timeout=0;');
    let walLastBusy;
    try {
      for (;;) {
        if (walLastBusy && performance.now() >= walDeadline) throw walLastBusy;
        try { db.exec('PRAGMA journal_mode=WAL;'); break; }
        catch (cause) {
          const remaining = walDeadline - performance.now();
          if (!Number.isInteger(cause.errcode) || (cause.errcode & 255) !== 5 || remaining <= 0) throw cause;
          walLastBusy = cause;
          Atomics.wait(walPause, 0, 0, Math.min(10, remaining));
        }
      }
    } finally { db.exec('PRAGMA busy_timeout=5000;'); }
    const journalMode = db.prepare('PRAGMA journal_mode').get().journal_mode;
    if (journalMode !== (file === ':memory:' ? 'memory' : 'wal')) throw error('Unsupported memory database journal mode', 'MEMORY_DATABASE_ERROR');
    db.exec('PRAGMA synchronous=FULL;');
    if (file !== ':memory:') fs.chmodSync(file, 0o600);
    // A concurrent Worker may finish clearing during initialization. Read
    // the reset marker and both cursors from one snapshot when validating.
    retrievalIndex = transaction(() => createRetrievalIndex(db), 'DEFERRED');
  } catch (cause) { db.close(); throw cause; }

  const assertOpen = () => { if (closed) throw error('Memory database is closed', 'MEMORY_CLOSED'); };
  const searchDetailed = ({ scope, query, limit, includeCompleted = false } = {}) => {
    assertOpen(); const { key } = scopeKey(scope), count = bounded(limit, 8, 100);
    if (typeof includeCompleted !== 'boolean') throw error('Invalid includeCompleted flag');
    if (typeof query !== 'string' || query.length > 16384) throw error('Invalid search query');
    return transaction(() => {
      const found = retrievalIndex.search({ channel: 'memory', scopeKey: key, query, includeCompleted });
      const records = [], retrieval = { ...found.retrieval, outputLimitReached: false };
      if (retrieval.reason === 'collection_unmapped' && retrievalIndex.progress('memory').state === 'ready'
        && !db.prepare('SELECT 1 FROM memories INDEXED BY memory_retrieval_build WHERE scope_key=? LIMIT 1').get(key)) {
        retrieval.indexComplete = true; retrieval.reason = 'empty_scope';
      }
      const queryTokens = new Set(tokenize(query, { query: true }));
      for (const candidate of found.candidates) {
        // At most 200 canonical point checks; a stale posting still consumes
        // its budget and cannot cause a fresh unbounded fill-up query.
        const row = db.prepare(`SELECT m.* FROM memories m WHERE m.scope_key=? AND m.id=? AND ${visibleLegacy}`).get(key, candidate.id);
        if (!row || row.revision !== candidate.revision || row.status !== 'active'
          || (!includeCompleted && row.kind === 'task' && (row.task_status ?? 'open') !== 'open')
          || !tokenize(row.text).some(token => queryTokens.has(token))) {
          retrieval.indexComplete = false; continue;
        }
        if (records.length >= count) { retrieval.outputLimitReached = true; break; }
        records.push(record(row));
      }
      return { records, retrieval };
    }, 'DEFERRED');
  };
  const search = input => searchDetailed(input).records;
  const sessionBinding = ({ profile, sessionId } = {}) => {
    assertOpen(); profile = textValue(profile, 'profile'); sessionId = textValue(sessionId, 'sessionId');
    return binding(db.prepare(`SELECT b.*,r.revision AS authorization_revision FROM session_bindings b
      JOIN session_authorization_revisions r ON r.profile=b.profile AND r.session_id=b.session_id
      WHERE b.profile=? AND b.session_id=?`).get(profile, sessionId));
  };
  const sessionPermits = (scope, key, sessionId) => {
    const current = db.prepare(`SELECT b.scope_key,b.blocked FROM session_bindings b JOIN session_authorization_revisions a USING(profile,session_id)
      WHERE b.profile=? AND b.session_id=? AND ${policySettled}`).get(scope.profile, sessionId);
    return !!current && !current.blocked && current.scope_key === key;
  };
  const advanceSessionRevision = (profile, sessionId) => {
    db.prepare(`INSERT INTO session_authorization_revisions(profile,session_id,revision) VALUES(?,?,1)
      ON CONFLICT(profile,session_id) DO UPDATE SET revision=revision+1`).run(profile, sessionId);
  };
  const eventStore = createEventStore({ db, transaction, assertOpen, scopeKey, sessionPermits, enableSourcePassages:true,
    retainedShutdownSources: args => eventJobs.retainedShutdownSourcesInTransaction(args),
    prepareSources: createEventInput, validateMemory: (value,options) => value?.version === 19 ? validateEventMemoryV19(value,options) : validateEventMemory(value), retrievalIndex });
  const eventJobs = createEventJobs({ db, transaction, assertOpen, scopeKey, sessionPermits,
    enableV19: true, validateV19Completion,
    readV19Input: ({ scope, job, inputSnapshot }) => eventStore.readEventJobInputInTransaction({
      scope, sourceSessionId: job.sourceSessionId, snapshot: inputSnapshot }),
    sessionFence: (scope, _key, sessionId) => db.prepare('SELECT revision FROM session_authorization_revisions WHERE profile=? AND session_id=?').get(scope.profile, sessionId)?.revision,
    inputSnapshot: eventStore.eventSourceSnapshotInTransaction,
    verifyInputSnapshot: eventStore.verifyEventSourceSnapshot,
    readInputSources: ({ scope, job, inputSnapshot }) => eventStore.readEventSnapshotSourcesInTransaction({
      scope, sourceSessionId: job.sourceSessionId, snapshot: inputSnapshot }),
    legacyQuotaCount: ({ key, quotaDay }) => db.prepare('SELECT COUNT(*) AS count FROM extraction_jobs WHERE scope_key=? AND quota_day=?').get(key, quotaDay).count,
    commitCandidates: ({ scope, job, inputSnapshot, output }) => eventStore.stageEventsInTransaction({ scope,
      memory: output, sourceSessionId: job.sourceSessionId, snapshot: inputSnapshot }),
  });
  const appendHistory = (row, changeKind, changedAt = new Date().toISOString()) => {
    db.prepare(`INSERT INTO memory_revisions (memory_id,revision,scope_key,text,kind,pinned,recorded_at,occurred_at,task_status,source_json,status,changed_at,change_kind)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.revision, row.scope_key, row.text, row.kind, row.pinned,
      row.recorded_at, row.occurred_at, row.task_status, row.source_json, row.status, changedAt, changeKind);
  };
  const indexMemory = row => {
    // Clearing publishes no derived rows. The canonical ingest or revision
    // commits normally and the subsequent build sees it in SQLite.
    if (retrievalIndex.reset.clearing()) return;
    const reference = { channel: 'memory', scopeKey: row.scope_key, id: row.id };
    const rowid = db.prepare('SELECT rowid FROM memories WHERE scope_key=? AND id=?').get(row.scope_key, row.id)?.rowid;
    if (rowid === undefined) throw error('Missing canonical memory', 'MEMORY_DATABASE_ERROR');
    db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(rowid);
    if (row.status !== 'active') { retrievalIndex.remove(reference); return; }
    db.prepare('INSERT INTO memory_fts(rowid,id,scope_key,tokens) VALUES (?,?,?,?)').run(rowid, row.id, row.scope_key, indexText(row.text));
    retrievalIndex.replace({ ...reference, revision: row.revision, recallable: row.kind !== 'task' || (row.task_status ?? 'open') === 'open',
      updatedAt: row.recorded_at, tokens: tokenize(row.text), pinned: !!row.pinned });
  };
  // Called only inside the caller's transaction, so candidate review and its
  // authoritative memory/FTS writes commit or roll back together.
  const saveMemory = ({ key, json, sourceId, source, text, kind, pinned, occurredAt }) => {
    if (!db.prepare(`SELECT (${legacySourceVisible('m')}) AS allowed FROM (SELECT ? AS scope_json,? AS scope_key,? AS source_json) m`)
      .get(json,key,JSON.stringify(source)).allowed) throw error('来源会话没有当前空间的记忆权限','MEMORY_AUTHORIZATION');
    // Immutable fingerprint of the original ingest request, including its
    // initial pinned value. Later management edits change revision/pinned,
    // never this fingerprint: replay returns the current record, not a reset.
    const sourceJson = JSON.stringify(source), contentHash = hash(JSON.stringify({ text, kind, pinned, occurredAt, source }));
    const existing = db.prepare('SELECT * FROM memories WHERE scope_key=? AND source_id=?').get(key, sourceId);
    if (existing) {
      if (existing.status === 'deleted') throw error('Source was deleted and cannot be replayed', 'MEMORY_SOURCE_DELETED');
      if (!db.prepare(`SELECT 1 FROM memories m WHERE m.id=? AND ${visibleLegacy}`).get(existing.id))
        throw error('来源会话没有当前空间的记忆权限','MEMORY_AUTHORIZATION');
      if (existing.content_hash !== contentHash) throw error('Source already exists with different content', 'MEMORY_SOURCE_CONFLICT');
      return record(existing);
    }
    const id = randomUUID(), recordedAt = new Date().toISOString();
    db.prepare(`INSERT INTO memories (id,scope_key,scope_json,source_id,source_json,text,kind,pinned,recorded_at,occurred_at,revision,status,content_hash,task_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,1,'active',?,?)`).run(id, key, json, sourceId, sourceJson, text, kind, Number(pinned), recordedAt, occurredAt, contentHash, normalizeTaskStatus(kind));
    const saved = db.prepare('SELECT * FROM memories WHERE id=?').get(id);
    indexMemory(saved);
    appendHistory(saved, 'created', recordedAt);
    return record(saved);
  };
  const api = {
    remember({ scope, sourceId, source, text, kind = 'fact', pinned = false, occurredAt } = {}) {
      assertOpen(); const { key, json } = scopeKey(scope);
      sourceId = textValue(sourceId, 'sourceId'); text = textValue(text, 'text', 16384);
      source = normalizeSource(source); occurredAt = normalizeDate(occurredAt);
      if (!memoryKinds.has(kind) || typeof pinned !== 'boolean') throw error('Invalid memory kind or pinned flag');
      return transaction(() => saveMemory({ key, json, sourceId, source, text, kind, pinned, occurredAt }));
    },
    search, searchDetailed,
    list({ scope, query = '', limit, offset, kind, taskStatus, occurredFrom, occurredTo } = {}) {
      assertOpen(); const { key } = scopeKey(scope), count = bounded(limit, 20, 100), start = bounded(offset, 0, Number.MAX_SAFE_INTEGER);
      if (typeof query !== 'string' || query.length > 16384) throw error('Invalid list query');
      if (kind !== undefined && !memoryKinds.has(kind)) throw error('Invalid kind filter');
      if (taskStatus !== undefined && (!taskStatuses.has(taskStatus) || (kind !== undefined && kind !== 'task'))) throw error('Invalid taskStatus filter');
      const fromDate = occurredFrom === undefined ? null : normalizeDate(occurredFrom), toDate = occurredTo === undefined ? null : normalizeDate(occurredTo);
      if ((occurredFrom !== undefined && !fromDate) || (occurredTo !== undefined && !toDate)) throw error('Invalid occurredAt range');
      const fromTime = fromDate?.length === 10 ? `${fromDate}T00:00:00.000Z` : fromDate;
      const toTime = toDate?.length === 10 ? `${toDate}T23:59:59.999Z` : toDate;
      if (fromTime && toTime && Date.parse(fromTime) > Date.parse(toTime)) throw error('Invalid occurredAt range');
      const filtered = !!query.trim(), match = filtered ? matchQuery(query) : '';
      if (filtered && !match) return { records: [], total: 0, limit: count, offset: start };
      // Both SELECTs share a read snapshot, including with another worker
      // writing concurrently. Management pagination is chronological, not BM25.
      return transaction(() => {
        if (filtered && retrievalIndex.reset.clearing()) throw error('Memory index is being rebuilt', 'MEMORY_RETRIEVAL_BUILDING');
        const from = filtered ? 'memory_fts JOIN memories m ON m.id=memory_fts.id' : 'memories m';
        let where = filtered ? "memory_fts MATCH ? AND memory_fts.scope_key=? AND m.scope_key=? AND m.status='active'" : "m.scope_key=? AND m.status='active'";
        where += ' AND '+visibleLegacy;
        const args = filtered ? [match, key, key] : [key];
        if (kind !== undefined) { where += ' AND m.kind=?'; args.push(kind); }
        if (taskStatus !== undefined) { where += " AND m.kind='task' AND COALESCE(m.task_status,'open')=?"; args.push(taskStatus); }
        if (fromTime) { where += ' AND m.occurred_at IS NOT NULL AND julianday(m.occurred_at)>=julianday(?)'; args.push(fromTime); }
        if (toTime) { where += ' AND m.occurred_at IS NOT NULL AND julianday(m.occurred_at)<=julianday(?)'; args.push(toTime); }
        const total = db.prepare(`SELECT COUNT(*) AS count FROM ${from} WHERE ${where}`).get(...args).count;
        const records = db.prepare(`SELECT m.* FROM ${from} WHERE ${where} ORDER BY m.recorded_at DESC,m.id LIMIT ? OFFSET ?`).all(...args, count, start).map(record);
        return { records, total, limit: count, offset: start };
      }, 'DEFERRED');
    },
    recall({ scope, query, limit, coreLimit } = {}) {
      assertOpen(); const { key } = scopeKey(scope), coreCount = bounded(coreLimit, 20, 20), count = bounded(limit, 8, 100);
      return transaction(() => {
        const pinned = retrievalIndex.core({ scopeKey: key, limit: coreCount }), core = [];
        const found = searchDetailed({ scope, query, limit: Math.min(100, count + pinned.candidates.length) });
        const retrieval = { ...found.retrieval };
        if (pinned.indexComplete === false
          && (retrievalIndex.progress('memory').state !== 'ready'
            || db.prepare('SELECT 1 FROM memories INDEXED BY memory_retrieval_build WHERE scope_key=? LIMIT 1').get(key))) {
          retrieval.indexComplete = false; retrieval.reason = pinned.reason || 'core_coverage_unknown';
        }
        for (const candidate of pinned.candidates) {
          const row = db.prepare(`SELECT m.* FROM memories m WHERE m.scope_key=? AND m.id=? AND ${visibleLegacy}`).get(key, candidate.id);
          if (!row || row.status !== 'active' || !row.pinned || row.revision !== candidate.revision
            || (row.kind === 'task' && (row.task_status ?? 'open') !== 'open')) { retrieval.indexComplete = false; continue; }
          core.push(record(row));
        }
        const selected = new Set(core.map(row => row.id)), matches = found.records.filter(row => !selected.has(row.id));
        if (matches.length > count) retrieval.outputLimitReached = true;
        return { core, matches: matches.slice(0, count), coreTotal: pinned.total, coreOmitted: Math.max(0, pinned.total - core.length),
          coreTotalExact: retrieval.indexComplete, retrieval };
      }, 'DEFERRED');
    },
    recallBundle({ scope, query, limit, coreLimit, readerSessionId } = {}) {
      assertOpen();
      return transaction(() => {
        if(readerSessionId && !sessionPermits(scope,scopeKey(scope).key,readerSessionId)) throw error('Reader has no access to this memory scope','MEMORY_EVENT_AUTHORIZATION');
        const legacy = api.recall({ scope, query, limit, coreLimit });
        const found = eventStore.searchEvents({ scope, query, limit: 3 });
        // The legacy store accepts longer rows than the context renderer. Keep
        // those records intact in SQLite and omit them whole from this context.
        const core = legacy.core.filter(row => row.text.length <= 8000);
        const matches = legacy.matches.filter(row => row.text.length <= 8000);
        const coreOmitted = legacy.coreOmitted + legacy.core.length - core.length + legacy.matches.length - matches.length;
        const retrieval = { legacy: legacy.retrieval, event: found.retrieval };
        const projection = renderMemoryBundle({ core, matches, events: found.events, coreOmitted, retrieval,
          candidateLimitReached: found.candidateLimitReached }, { budget: 4000 });
        const passages = readerSessionId ? eventStore.readEventSourcePassages({scope,query,readerSessionId}) : [];
        return { ...legacy, events: found.events, ...projection, retrieval, ...(passages.length ? {sourcePassages:passages} : {}) };
      }, 'DEFERRED');
    },
    searchBundle({ scope, query, limit, includeCompleted = false, readerSessionId } = {}) {
      assertOpen(); const count = bounded(limit, 8, 20);
      if (!count) throw error('Limit must be an integer between 1 and 20');
      return transaction(() => {
        if (readerSessionId && !sessionPermits(scope,scopeKey(scope).key,readerSessionId)) throw error('无当前会话授权','MEMORY_AUTHORIZATION');
        const legacy = searchDetailed({ scope, query, limit: count, includeCompleted });
        const found = eventStore.searchEvents({ scope, query, limit: Math.min(3, count), includeCompleted });
        // Active searches contain query matches only. Oversized legacy rows
        // stay intact in storage and are omitted whole, as in recallBundle.
        const core = [], matches = legacy.records.filter(row => row.text.length <= 8000);
        const coreOmitted = legacy.records.length - matches.length;
        const retrieval = { legacy: legacy.retrieval, event: found.retrieval };
        const projection = renderMemoryBundle({ core, matches, events: found.events, coreOmitted, retrieval,
          candidateLimitReached: found.candidateLimitReached }, { budget: 4000 });
        return { core, matches, events: found.events, coreOmitted, ...projection, retrieval };
      }, 'DEFERRED');
    },
    pin({ scope, id, pinned, expectedRevision } = {}) {
      assertOpen(); const { key } = scopeKey(scope); id = textValue(id, 'id');
      expectedRevision = revisionValue(expectedRevision);
      if (typeof pinned !== 'boolean') throw error('Invalid pinned flag');
      return transaction(() => {
        const existing = db.prepare(`SELECT m.* FROM memories m WHERE scope_key=? AND id=? AND ${visibleLegacy}`).get(key, id);
        if (!existing) throw error('Memory was not found', 'MEMORY_NOT_FOUND');
        if (existing.status !== 'active' || existing.revision !== expectedRevision) throw error('Memory changed; reload before editing', 'MEMORY_CONFLICT');
        // Even an unchanged checkbox is a successful revisioned command. The
        // next editor must reload this revision before another pin or delete.
        db.prepare('UPDATE memories SET pinned=?,revision=revision+1 WHERE scope_key=? AND id=?').run(Number(pinned), key, id);
        db.prepare('DELETE FROM memory_embeddings WHERE scope_key=? AND memory_id=?').run(key, id);
        const updated = db.prepare('SELECT * FROM memories WHERE scope_key=? AND id=?').get(key, id);
        indexMemory(updated);
        appendHistory(updated, 'pin');
        return record(updated);
      });
    },
    revise({ scope, id, expectedRevision, text, kind, occurredAt, taskStatus, correctionSource } = {}) {
      assertOpen(); const { key } = scopeKey(scope); id = textValue(id, 'id'); expectedRevision = revisionValue(expectedRevision);
      return transaction(() => {
        const existing = db.prepare(`SELECT m.* FROM memories m WHERE scope_key=? AND id=? AND ${visibleLegacy}`).get(key, id);
        if (!existing) throw error('Memory was not found', 'MEMORY_NOT_FOUND');
        let source;
        if (correctionSource !== undefined) {
          source = normalizeSource(correctionSource);
          const correction = explicitCorrection(source?.excerpt);
          if (!correction || source.kind !== 'explicit-correction' || [text, kind, occurredAt, taskStatus].some(value => value !== undefined)) throw error('更正内容需要来自本轮完整的用户原话');
          if (!sessionPermits(scope, key, normalizedSession(source.sessionId))) throw error('来源会话没有当前空间的记忆权限', 'MEMORY_CONFLICT');
          if (existing.status !== 'active') throw error('记录已移除', 'MEMORY_CONFLICT');
          const sourceJson = JSON.stringify(source);
          if (existing.revision === expectedRevision + 1 && existing.source_json === sourceJson && existing.text === correction.after) return record(existing);
          if (existing.text !== correction.before || db.prepare("SELECT 1 FROM memories WHERE scope_key=? AND status='active' AND text=? AND id!=? LIMIT 1").get(key, correction.before, id)) throw error('原文未唯一匹配当前有效记忆，请在记忆页核对记录', 'MEMORY_CONFLICT');
          if (db.prepare('SELECT 1 FROM memory_revisions WHERE memory_id=? AND source_json=? LIMIT 1').get(id, sourceJson)) throw error('该更正已处理，记录随后发生了变化', 'MEMORY_CONFLICT');
          text = correction.after;
        }
        if (existing.status !== 'active' || existing.revision !== expectedRevision) throw error('Memory changed; reload before revising', 'MEMORY_CONFLICT');
        text = text === undefined ? existing.text : textValue(text, 'text', 16384);
        kind = kind === undefined ? existing.kind : kind;
        if (!memoryKinds.has(kind)) throw error('Invalid memory kind');
        occurredAt = occurredAt === undefined ? existing.occurred_at : normalizeDate(occurredAt);
        const nextTask = normalizeTaskStatus(kind, taskStatus === undefined && kind === existing.kind ? existing.task_status ?? undefined : taskStatus);
        const revision = existing.revision + 1;
        // A local edit is a new assertion. Keep the original user evidence in
        // history rather than attributing the edited text to that old message.
        source ??= { sessionId: 'fish-console', eventId: `revision:${id}:${revision}`, kind: 'manual-revision' };
        db.prepare('UPDATE memories SET text=?,kind=?,occurred_at=?,task_status=?,source_json=?,revision=? WHERE scope_key=? AND id=?')
          .run(text, kind, occurredAt, nextTask, JSON.stringify(source), revision, key, id);
        db.prepare('DELETE FROM memory_embeddings WHERE scope_key=? AND memory_id=?').run(key, id);
        const updated = db.prepare('SELECT * FROM memories WHERE scope_key=? AND id=?').get(key, id);
        indexMemory(updated);
        appendHistory(updated, 'revision');
        return record(updated);
      });
    },
    history({ scope, id } = {}) {
      assertOpen(); const { key } = scopeKey(scope); id = textValue(id, 'id');
      const current = db.prepare(`SELECT m.* FROM memories m WHERE scope_key=? AND id=? AND ${visibleLegacy}`).get(key, id);
      if (!current) throw error('Memory was not found', 'MEMORY_NOT_FOUND');
      return db.prepare(`SELECT r.* FROM memory_revisions r JOIN memories m ON m.id=r.memory_id
        WHERE r.scope_key=? AND r.memory_id=? AND ${legacySourceVisible('r')}
        AND (json_extract(r.source_json,'$.kind') IS NOT 'manual-revision' OR NOT EXISTS (
          SELECT 1 FROM memory_revisions previous WHERE previous.memory_id=r.memory_id AND previous.revision<r.revision
          AND NOT (${legacySourceVisible('previous')}))) ORDER BY r.revision DESC`).all(key, id)
        .map(row => ({ ...record({ ...current, ...row }), changedAt: row.changed_at, changeKind: row.change_kind }));
    },
    forget({ scope, id, expectedRevision } = {}) {
      assertOpen(); const { key } = scopeKey(scope); id = textValue(id, 'id');
      expectedRevision = revisionValue(expectedRevision, { optional: true });
      return transaction(() => {
        const existing = db.prepare('SELECT status,revision FROM memories WHERE scope_key=? AND id=?').get(key, id);
        if (expectedRevision !== undefined) {
          if (!existing) throw error('Memory was not found', 'MEMORY_NOT_FOUND');
          if (existing.status !== 'active' || existing.revision !== expectedRevision) throw error('Memory changed; reload before deleting', 'MEMORY_CONFLICT');
        }
        if (!existing) return { id, deleted: false };
        if (existing.status === 'active') {
          // Retain the source key/hash as a tombstone, not the private body.
          db.prepare("UPDATE memories SET text='', source_json='null', pinned=0, status='deleted', revision=revision+1 WHERE id=? AND scope_key=?").run(id, key);
          db.prepare('DELETE FROM memory_embeddings WHERE memory_id=? AND scope_key=?').run(id, key);
          db.prepare("UPDATE memory_revisions SET text='',source_json='null',status='deleted' WHERE memory_id=? AND scope_key=?").run(id, key);
          const updated = db.prepare('SELECT * FROM memories WHERE scope_key=? AND id=?').get(key, id);
          indexMemory(updated); appendHistory(updated, 'forget');
        }
        return { id, deleted: true };
      });
    },
    importRecords({ scope, sourceKey, records } = {}) {
      assertOpen(); const { key, json } = scopeKey(scope); sourceKey = textValue(sourceKey, 'sourceKey');
      if (!Array.isArray(records) || records.length > 200) throw error('Import batch must contain at most 200 records');
      const prepared = records.map(value => {
        object(value, 'import record');
        if (Object.keys(value).some(field => !['externalId', 'text', 'kind', 'pinned', 'occurredAt', 'source'].includes(field))) throw error('Invalid import record fields');
        const externalId = textValue(value.externalId, 'externalId'), text = textValue(value.text, 'text', 16384);
        const kind = value.kind ?? 'fact', pinned = value.pinned ?? false;
        if (!memoryKinds.has(kind) || typeof pinned !== 'boolean') throw error('Invalid import kind or pinned flag');
        return { key, json, sourceId: `import:${hash(JSON.stringify([sourceKey, externalId]))}`, text, kind, pinned,
          occurredAt: normalizeDate(value.occurredAt), source: normalizeSource(value.source) };
      });
      return transaction(() => {
        let imported = 0, duplicates = 0; const saved = [];
        for (const value of prepared) {
          const exists = db.prepare('SELECT 1 FROM memories WHERE scope_key=? AND source_id=?').get(key, value.sourceId);
          saved.push(saveMemory(value));
          if (exists) duplicates++; else imported++;
        }
        return { imported, duplicates, records: saved };
      });
    },
    putEmbedding({ scope, id, expectedRevision, modelKey, vector } = {}) {
      assertOpen(); const { key } = scopeKey(scope); id = textValue(id, 'id'); expectedRevision = revisionValue(expectedRevision);
      modelKey = textValue(modelKey, 'modelKey', 512); const normalized = normalizeVector(vector), dimensions = normalized.length;
      return transaction(() => {
        const memory = db.prepare(`SELECT revision,status FROM memories m WHERE scope_key=? AND id=? AND ${visibleLegacy}`).get(key, id);
        if (!memory) throw error('Memory was not found', 'MEMORY_NOT_FOUND');
        if (memory.status !== 'active' || memory.revision !== expectedRevision) throw error('Memory changed before embedding completed', 'MEMORY_CONFLICT');
        const model = db.prepare('SELECT dimensions FROM embedding_models WHERE model_key=?').get(modelKey);
        if (model && model.dimensions !== dimensions) throw error('Embedding model dimensions differ', 'MEMORY_VECTOR_DIMENSION');
        if (!model) db.prepare('INSERT INTO embedding_models(model_key,dimensions) VALUES (?,?)').run(modelKey, dimensions);
        const bytes = Buffer.alloc(dimensions * 4);
        normalized.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
        db.prepare(`INSERT INTO memory_embeddings(memory_id,scope_key,model_key,revision,dimensions,vector) VALUES (?,?,?,?,?,?)
          ON CONFLICT(memory_id,model_key) DO UPDATE SET scope_key=excluded.scope_key,revision=excluded.revision,dimensions=excluded.dimensions,vector=excluded.vector`)
          .run(id, key, modelKey, expectedRevision, dimensions, bytes);
        return { stored: true, id, revision: expectedRevision, modelKey, dimensions };
      });
    },
    embeddingCandidates({ scope, modelKey, limit } = {}) {
      assertOpen(); const { key } = scopeKey(scope), count = bounded(limit, 16, 200); modelKey = textValue(modelKey, 'modelKey', 512);
      return db.prepare(`SELECT m.* FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id=m.id AND e.scope_key=m.scope_key AND e.model_key=?
        WHERE m.scope_key=? AND m.status='active' AND ${liveRecall} AND ${visibleLegacy} AND (e.memory_id IS NULL OR e.revision!=m.revision)
        ORDER BY m.recorded_at,m.id LIMIT ?`).all(modelKey, key, count).map(record);
    },
    vectorSearch({ scope, modelKey, vector, limit, minScore = 0.35 } = {}) {
      assertOpen(); const { key } = scopeKey(scope), count = bounded(limit, 8, 100); modelKey = textValue(modelKey, 'modelKey', 512);
      if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < -1 || minScore > 1) throw error('minScore must be between -1 and 1');
      const normalized = normalizeVector(vector), dimensions = normalized.length;
      return transaction(() => {
        const model = db.prepare('SELECT dimensions FROM embedding_models WHERE model_key=?').get(modelKey);
        if (!model || !count) return [];
        if (model.dimensions !== dimensions) throw error('Embedding model dimensions differ', 'MEMORY_VECTOR_DIMENSION');
        // Charge stale entries too. Scope/model indexed metadata is bounded
        // before canonical filtering or loading any vector body.
        const candidates = db.prepare(`SELECT memory_id,revision,dimensions,length(vector) AS byte_length,typeof(vector) AS vector_type
          FROM memory_embeddings INDEXED BY memory_embeddings_scope
          WHERE scope_key=? AND model_key=? LIMIT 5001`).all(key, modelKey);
        if (candidates.some(row => !Number.isSafeInteger(row.dimensions) || row.dimensions < 1 || row.dimensions > 4096)) throw error('Invalid stored vector metadata', 'MEMORY_VECTOR_CORRUPT');
        if (candidates.length > 5000 || candidates.reduce((sum, row) => sum + row.dimensions, 0) > 1000000) throw error('Vector scan budget exceeded; use keyword retrieval', 'MEMORY_VECTOR_LIMIT');
        // SQLite reads BLOB length from its record metadata, without loading
        // the full payload. Corrupt oversized bodies cannot bypass the cap.
        if (candidates.some(row => row.vector_type !== 'blob' || row.byte_length !== row.dimensions * 4)) throw error('Invalid stored vector size', 'MEMORY_VECTOR_CORRUPT');
        const rows = [];
        for (const candidate of candidates) {
          const memory = db.prepare(`SELECT m.* FROM memories m WHERE scope_key=? AND m.id=? AND ${visibleLegacy}`).get(key, candidate.memory_id);
          if (!memory || memory.status !== 'active' || candidate.revision !== memory.revision
            || (memory.kind === 'task' && (memory.task_status ?? 'open') !== 'open')) continue;
          const vector = db.prepare('SELECT vector FROM memory_embeddings WHERE scope_key=? AND model_key=? AND memory_id=?').get(key, modelKey, memory.id)?.vector;
          rows.push({ ...memory, embedding_dimensions: candidate.dimensions, vector });
        }
        const results = [];
        for (const row of rows) {
          const bytes = Buffer.from(row.vector);
          if (row.embedding_dimensions !== dimensions || bytes.length !== dimensions * 4) throw error('Invalid stored vector', 'MEMORY_VECTOR_CORRUPT');
          let product = 0, squared = 0;
          for (let i = 0; i < dimensions; i++) {
            const value = bytes.readFloatLE(i * 4);
            if (!Number.isFinite(value)) throw error('Invalid stored vector', 'MEMORY_VECTOR_CORRUPT');
            product += normalized[i] * value; squared += value * value;
          }
          if (!squared) throw error('Invalid stored vector', 'MEMORY_VECTOR_CORRUPT');
          const semanticScore = Math.max(-1, Math.min(1, product / Math.sqrt(squared)));
          if (semanticScore >= minScore) results.push({ ...record(row), semanticScore });
        }
        results.sort((a, b) => b.semanticScore - a.semanticScore || b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id));
        return results.slice(0, count);
      }, 'DEFERRED');
    },
    sessionBinding,
    bindSession({ profile, sessionId, scope } = {}) {
      assertOpen(); profile = textValue(profile, 'profile'); sessionId = textValue(sessionId, 'sessionId');
      const { key, json, scope: normalized } = scopeKey(scope);
      if (normalized.profile !== profile) throw error('Session profile and memory scope disagree');
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM session_bindings WHERE profile=? AND session_id=?').get(profile, sessionId);
        if (!existing) {
          if (db.prepare('SELECT 1 FROM memory_meta WHERE key=?').get('session-policy:'+profile)) throw error('Session requires explicit enrollment','MEMORY_AUTHORIZATION');
          db.prepare('INSERT INTO session_bindings VALUES (?,?,?,?,0,?)').run(profile, sessionId, key, json, new Date().toISOString());
          advanceSessionRevision(profile, sessionId);
        } else if (!existing.blocked && existing.scope_key !== key) {
          revokeSession(db,profile,sessionId);
        }
        return sessionBinding({ profile, sessionId });
      });
    },
    blockSession({ profile, sessionId } = {}) {
      assertOpen(); profile = textValue(profile, 'profile'); sessionId = textValue(sessionId, 'sessionId');
      return transaction(() => {
        revokeSession(db,profile,sessionId);
        return sessionBinding({ profile, sessionId });
      });
    },
    reserveExtraction({ scope, sourceId, sourceSessionId, maxPerDay = 20 } = {}) {
      assertOpen(); const { key, json, scope: normalized } = scopeKey(scope);
      sourceId = textValue(sourceId, 'sourceId'); sourceSessionId = normalizedSession(sourceSessionId);
      maxPerDay = bounded(maxPerDay, 20, 100);
      if (maxPerDay < 1) throw error('maxPerDay must be between 1 and 100');
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM extraction_jobs WHERE scope_key=? AND source_id=?').get(key, sourceId);
        if (existing) return { ...extractionJob(existing), accepted: false, reason: 'duplicate' };
        if (!sessionPermits(normalized, key, sourceSessionId)) return { accepted: false, jobId: null, reason: 'session-blocked' };
        const now = new Date().toISOString(), day = now.slice(0, 10);
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM extraction_jobs WHERE scope_key=? AND quota_day=?)
          + (SELECT COUNT(*) FROM event_jobs WHERE scope_key=? AND quota_day=?) AS count`).get(key, day, key, day).count;
        if (used >= maxPerDay) return { accepted: false, jobId: null, reason: 'daily-limit' };
        const id = randomUUID();
        // Keep identifiers and quota only while running; never persist the
        // conversation, model request, response, or exception message here.
        db.prepare(`INSERT INTO extraction_jobs (id,scope_key,scope_json,source_id,source_session_id,quota_day,state,recorded_at)
          VALUES (?,?,?,?,?,?,'running',?)`).run(id, key, json, sourceId, sourceSessionId, day, now);
        return { ...extractionJob(db.prepare('SELECT * FROM extraction_jobs WHERE id=?').get(id)), accepted: true };
      });
    },
    finishExtraction({ scope, jobId, state, candidates = [], errorCode } = {}) {
      assertOpen(); const { key, json, scope: normalized } = scopeKey(scope); jobId = textValue(jobId, 'jobId');
      if (!['completed', 'failed', 'cancelled'].includes(state)) throw error('Invalid extraction completion state');
      if (!Array.isArray(candidates) || candidates.length > 10 || (state !== 'completed' && candidates.length)) throw error('Invalid extraction candidates');
      if (errorCode !== undefined && (typeof errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(errorCode))) throw error('Invalid extraction error code');
      return transaction(() => {
        const job = db.prepare('SELECT * FROM extraction_jobs WHERE scope_key=? AND id=?').get(key, jobId);
        if (!job) throw error('Extraction job was not found', 'MEMORY_NOT_FOUND');
        if (job.state !== 'running') throw error('Extraction job already finished', 'MEMORY_CONFLICT');
        if (!sessionPermits(normalized, key, job.source_session_id)) {
          state = 'cancelled'; candidates = []; errorCode = 'SESSION_BLOCKED';
        }
        const prepared = state === 'completed' ? candidates.map(value => {
          object(value, 'extraction candidate');
          if (Object.keys(value).some(field => !['text', 'kind', 'occurredAt', 'source'].includes(field))) throw error('Invalid extraction candidate fields');
          const text = textValue(value.text, 'candidate.text', 2000), kind = value.kind;
          if (!memoryKinds.has(kind)) throw error('Invalid candidate kind');
          const source = normalizeSource(value.source), occurredAt = normalizeDate(value.occurredAt);
          if (!source || source.kind !== 'user' || normalizedSession(source.sessionId) !== job.source_session_id) throw error('Invalid candidate source');
          source.sessionId = job.source_session_id;
          source.excerpt = textValue(source.excerpt, 'candidate.source.excerpt', 2048);
          return { id: randomUUID(), text, kind, source, occurredAt };
        }) : [];
        const now = new Date().toISOString();
        const insert = db.prepare(`INSERT INTO extraction_candidates (id,scope_key,scope_json,job_id,source_json,text,kind,occurred_at,recorded_at,revision,status)
          VALUES (?,?,?,?,?,?,?,?,?,1,'pending')`);
        for (const candidate of prepared) insert.run(candidate.id, key, json, jobId, JSON.stringify(candidate.source), candidate.text, candidate.kind, candidate.occurredAt, now);
        db.prepare('UPDATE extraction_jobs SET state=?,finished_at=?,error_code=?,candidate_count=? WHERE id=? AND scope_key=?')
          .run(state, now, errorCode || null, prepared.length, jobId, key);
        return extractionJob(db.prepare('SELECT * FROM extraction_jobs WHERE id=?').get(jobId));
      });
    },
    listCandidates({ scope, limit, offset, status = 'pending' } = {}) {
      assertOpen(); const { key } = scopeKey(scope), count = bounded(limit, 20, 100), start = bounded(offset, 0, Number.MAX_SAFE_INTEGER);
      if (status !== 'pending') throw error('Only pending candidates can be listed');
      return transaction(() => {
        const from = ` FROM extraction_candidates m WHERE m.scope_key=? AND m.status='pending' AND ${legacySourceVisible('m')}`;
        const total = db.prepare('SELECT COUNT(*) AS count'+from).get(key).count;
        const candidates = db.prepare('SELECT m.*'+from+' ORDER BY recorded_at DESC,id LIMIT ? OFFSET ?').all(key, count, start).map(candidateRecord);
        return { candidates, total, limit: count, offset: start };
      }, 'DEFERRED');
    },
    reviewCandidate({ scope, id, expectedRevision, decision } = {}) {
      assertOpen(); const { key, json, scope: normalized } = scopeKey(scope); id = textValue(id, 'candidate.id');
      expectedRevision = revisionValue(expectedRevision);
      if (!['accept', 'dismiss'].includes(decision)) throw error('Invalid candidate review decision');
      return transaction(() => {
        const candidate = db.prepare('SELECT * FROM extraction_candidates WHERE scope_key=? AND id=?').get(key, id);
        if (!candidate) throw error('Candidate was not found', 'MEMORY_NOT_FOUND');
        if (candidate.status !== 'pending' || candidate.revision !== expectedRevision) throw error('Candidate changed; reload before reviewing', 'MEMORY_CONFLICT');
        const job = db.prepare('SELECT * FROM extraction_jobs WHERE scope_key=? AND id=?').get(key, candidate.job_id);
        if (!job || job.state !== 'completed' || !sessionPermits(normalized, key, job.source_session_id)) throw error('Candidate is no longer available for review', 'MEMORY_CONFLICT');
        let memory;
        if (decision === 'accept') {
          const source = { ...JSON.parse(candidate.source_json), kind: 'reviewed-extraction' };
          memory = saveMemory({ key, json, sourceId: `candidate:${id}`, source, text: candidate.text, kind: candidate.kind, pinned: false, occurredAt: candidate.occurred_at });
        }
        // On accept, evidence moves to the authoritative memory. Keeping only
        // the candidate tombstone prevents a later forget from leaving a second
        // searchable/reviewable copy, and disallows approval replay after delete.
        db.prepare("UPDATE extraction_candidates SET text='',source_json='null',status=?,revision=revision+1,memory_id=? WHERE scope_key=? AND id=?")
          .run(decision === 'accept' ? 'accepted' : 'dismissed', memory?.id || null, key, id);
        const reviewed = candidateRecord(db.prepare('SELECT * FROM extraction_candidates WHERE scope_key=? AND id=?').get(key, id));
        return { candidate: reviewed, ...(memory ? { memory } : {}) };
      });
    },
    rebuildIndex() {
      assertOpen();
      return transaction(() => {
        if (retrievalIndex.reset.phase() !== null) throw error('Memory index is being rebuilt', 'MEMORY_RETRIEVAL_BUILDING');
        retrievalIndex.resetBuild('memory');
        db.exec('DELETE FROM memory_fts');
        const rows = db.prepare("SELECT * FROM memories WHERE status='active'").all();
        for (const row of rows) indexMemory(row);
        retrievalIndex.advanceBuild('memory', { scopeKey: null, id: null, complete: true });
        return { indexed: rows.length, tokenizerVersion: TOKENIZER_VERSION };
      });
    },
    rebuildIndexes({ scope } = {}) {
      assertOpen(); const { key } = scopeKey(scope);
      return transaction(() => {
        if (retrievalIndex.reset.clearing()) throw error('Memory index is being rebuilt', 'MEMORY_RETRIEVAL_BUILDING');
        retrievalIndex.resetScope('memory', key);
        const rows = db.prepare("SELECT * FROM memories WHERE scope_key=?").all(key);
        for (const row of rows) indexMemory(row);
        const removedEmbeddings = db.prepare('DELETE FROM memory_embeddings WHERE scope_key=?').run(key).changes;
        // A model still used in another space keeps its dimension contract.
        // Once no embeddings refer to it, an explicit rebuild may establish a
        // new dimension for a changed local model tag on the next write.
        const removedModels = db.prepare('DELETE FROM embedding_models WHERE NOT EXISTS (SELECT 1 FROM memory_embeddings WHERE model_key=embedding_models.model_key)').run().changes;
        return { records: rows.filter(row => row.status === 'active').length, removedEmbeddings, removedModels, tokenizerVersion: TOKENIZER_VERSION };
      });
    },
    stats() {
      assertOpen(); const counts = db.prepare('SELECT status,COUNT(*) AS count FROM memories GROUP BY status').all();
      return { schemaVersion: SCHEMA_VERSION, tokenizerVersion: TOKENIZER_VERSION,
        active: counts.find(row => row.status === 'active')?.count || 0,
        deleted: counts.find(row => row.status === 'deleted')?.count || 0 };
    },
    close() { if (!closed) { db.close(); closed = true; } },
  };
  for (const name of eventMethods) api[name] = eventStore[name];
  for (const name of jobMethods) api[name] = eventJobs[name];
  api.retrievalBuildStatus = () => {
    assertOpen();
    return transaction(() => {
      const channels = Object.fromEntries(['memory', 'event'].map(channel => [channel, retrievalIndex.progress(channel)]));
      return { complete: Object.values(channels).every(value => value.state === 'ready'), channels };
    }, 'DEFERRED');
  };
  // Only the owning Worker uses this; the client message allowlist excludes it.
  api.pendingPostingsClear = () => transaction(() => retrievalIndex.reset.phase() === RETRIEVAL_POSTINGS_PHASE
    ? db.prepare('PRAGMA schema_version').get().schema_version : null, 'DEFERRED');
  api.beginRetrievalRebuild = () => transaction(() => {
    assertOpen(); retrievalIndex.reset.begin();
    return api.retrievalBuildStatus();
  });
  api.continueRetrievalBuild = ({ limit = 50, maxDurationMs = 8 } = {}, workerBatch) => {
    assertOpen(); if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw error('Invalid retrieval rebuild batch size');
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 100) throw error('Invalid retrieval rebuild time budget');
    const started = performance.now();
    const result = transaction(() => {
      let processed = 0, interrupted = false;
      if (retrievalIndex.reset.clearing()) {
        let batches = 0;
        do {
          retrievalIndex.reset.step(); batches++;
        } while (batches < limit && retrievalIndex.reset.clearing() && performance.now() - started < maxDurationMs);
        return { processed, interrupted: retrievalIndex.reset.clearing(), ...api.retrievalBuildStatus() };
      }
      const local = retrievalIndex.reset.locality.position();
      if (local?.mode === 'keys') {
        processed = retrievalIndex.reset.locality.step(local, { limit, started, maxDurationMs, visit(channel, scopeKey, id) {
          if (channel === 'event') {
            eventStore.reindexEventInTransaction({ scopeKey, id, ignoreMissing: true });
          } else {
            const row = db.prepare('SELECT * FROM memories WHERE scope_key=? AND id=?').get(scopeKey, id);
            if (row) indexMemory(row);
          }
        } });
        if (workerBatch) workerBatch.progressedKeys = processed > 0;
        return { processed, interrupted: true, ...api.retrievalBuildStatus() };
      }
      const fresh = channel => row => row.status === 'active' && retrievalIndex.hasCurrentDocument({ channel,
        scopeKey: row.scope_key, id: row.id, revision: row.revision,
        recallable: channel === 'memory' ? row.kind !== 'task' || (row.task_status ?? 'open') === 'open'
          : row.task_status === null || row.task_status === 'open',
        pinned: channel === 'memory' && row.pinned === 1,
        updatedAt: channel === 'memory' ? row.recorded_at : row.updated_at });
      for (const channel of ['memory', 'event']) {
        const remaining = limit - processed; if (!remaining) break;
        const state = retrievalIndex.progress(channel); if (state.state === 'ready') continue;
        if (processed && performance.now() - started >= maxDurationMs) { interrupted = true; break; }
        const table = channel === 'memory' ? 'memories' : 'events', args = state.scopeKey === null ? [] : [state.scopeKey, state.id];
        const where = args.length ? 'WHERE (scope_key,id)>(?,?)' : '';
        const rows = db.prepare(`SELECT * FROM ${table} INDEXED BY ${channel}_retrieval_build ${where} ORDER BY scope_key,id LIMIT ?`).all(...args, remaining);
        const maySkip = local?.mode === 'sweep' ? fresh(channel) : () => false;
        let done = 0, last;
        for (const row of rows) {
          // At least one indivisible document can progress even when the lock
          // wait or that document exceeds the cooperative time budget.
          if (processed && performance.now() - started >= maxDurationMs) { interrupted = true; break; }
          if (!maySkip(row)) {
            if (channel === 'memory') indexMemory(row);
            else eventStore.reindexEventInTransaction({ scopeKey: row.scope_key, id: row.id });
          }
          done++; processed++; last = row;
        }
        // Fetched-but-unprocessed rows never advance the persisted cursor.
        if (last || !rows.length) retrievalIndex.advanceBuild(channel, { scopeKey: last?.scope_key ?? state.scopeKey,
          id: last?.id ?? state.id, complete: done === rows.length && rows.length < remaining });
        if (interrupted) break;
      }
      const status = api.retrievalBuildStatus();
      if (status.complete) retrievalIndex.reset.finish();
      return { processed, interrupted, ...status };
    });
    return { ...result, elapsedMs: performance.now() - started };
  };
  // Startup performs one cooperative batch. Larger upgrades stay explicitly
  // partial and the Worker resumes between foreground requests.
  try { if (!deferPostingsOnOpen || api.pendingPostingsClear() === null) api.continueRetrievalBuild(); }
  catch (cause) { db.close(); closed = true; throw cause; }
  return api;
}
