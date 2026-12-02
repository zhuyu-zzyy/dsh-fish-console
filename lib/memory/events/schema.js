import { createManualSchema, validateManualSchema } from './manual-schema.js';
// Called inside the parent memory migration transaction. This module owns no
// connection, BEGIN/COMMIT, journal pragma, application_id or user_version.
export const EVENT_TABLES = Object.freeze({
  event_sources: ['source_id', 'scope_key', 'session_id', 'message_id', 'speaker', 'recorded_at', 'content_hash', 'text_length', 'revision', 'state'],
  event_source_positions: ['source_id', 'scope_key', 'session_id', 'sequence', 'turn_id', 'role', 'buffered_at', 'expires_at'],
  event_clauses: ['clause_id', 'scope_key', 'source_id', 'start', 'end', 'text', 'text_hash', 'revision', 'state'],
  event_source_tombstones: ['source_id', 'scope_key', 'start', 'end', 'content_hash', 'deleted_at'],
  event_candidates: ['id', 'scope_key', 'fingerprint', 'anchor_fingerprint', 'revision', 'status', 'kind', 'payload_json', 'audit_code', 'created_at', 'event_id'],
  event_candidate_clauses: ['candidate_id', 'clause_id', 'scope_key'],
  events: ['id', 'scope_key', 'revision', 'kind', 'status', 'task_status', 'created_at', 'updated_at', 'fingerprint', 'replaced_by'],
  event_revisions: ['event_id', 'revision', 'scope_key', 'payload_json', 'change_kind', 'recorded_at', 'candidate_id', 'task_status', 'status', 'fingerprint', 'replaced_by', 'kind'],
  event_revision_clauses: ['event_id', 'revision', 'clause_id', 'scope_key'],
  event_fts: ['event_id', 'revision', 'clause_id', 'scope_key', 'tokens'],
});
const error = () => Object.assign(new Error('Unsupported event memory schema'), { code: 'MEMORY_EVENT_SCHEMA' });
const indexes = Object.freeze({
  event_sources_scope: ['scope_key', 'state', 'session_id'],
  event_positions_sequence: ['scope_key', 'session_id', 'sequence'],
  event_positions_expiry: ['scope_key', 'expires_at', 'source_id'],
  event_clauses_source: ['scope_key', 'source_id', 'state', 'start'],
  event_tombstone_scope: ['scope_key', 'source_id', 'start', 'end'],
  event_candidates_scope: ['scope_key', 'status', 'created_at', 'id'],
  event_candidate_evidence: ['scope_key', 'clause_id', 'candidate_id'],
  event_scope: ['scope_key', 'status', 'updated_at', 'id'],
  event_revision_evidence: ['scope_key', 'clause_id', 'event_id', 'revision'],
});
const unique = [
  ['event_sources', ['source_id']], ['event_sources', ['scope_key', 'session_id', 'message_id']],
  ['event_source_positions', ['source_id']], ['event_source_positions', ['scope_key', 'session_id', 'sequence']],
  ['event_clauses', ['clause_id']], ['event_clauses', ['source_id', 'start', 'end']],
  ['event_source_tombstones', ['source_id', 'start', 'end']],
  ['event_candidates', ['id']], ['event_candidates', ['scope_key', 'fingerprint']],
  ['event_candidate_clauses', ['candidate_id', 'clause_id']], ['events', ['id']],
  ['event_revisions', ['event_id', 'revision']], ['event_revision_clauses', ['event_id', 'revision', 'clause_id']],
];

const REVISION_DDL = `CREATE TABLE event_revisions (
      event_id TEXT NOT NULL REFERENCES events(id),revision INTEGER NOT NULL CHECK(revision>0),scope_key TEXT NOT NULL,
      payload_json TEXT,change_kind TEXT NOT NULL CHECK(change_kind IN ('approved','superseded','task-status','deleted','source-removed','manual-revision','manual-approved','manual-evidence')),
      recorded_at TEXT NOT NULL,candidate_id TEXT,task_status TEXT CHECK(task_status IS NULL OR task_status IN ('open','done','cancelled')),
      status TEXT NOT NULL CHECK(status IN ('active','superseded','invalidated','deleted')),fingerprint TEXT NOT NULL,replaced_by TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('event','standalone')),
      PRIMARY KEY(event_id,revision));`;
const PRE_MANUAL_REVISION_DDL = REVISION_DDL.replace(",'manual-approved','manual-evidence'", '');
const LEGACY_REVISION_DDL = PRE_MANUAL_REVISION_DDL.replace(",'manual-revision'", '')
  .replace("      kind TEXT NOT NULL CHECK(kind IN ('event','standalone')),\n", '');
const REVISION_CLAUSES_DDL = `CREATE TABLE event_revision_clauses (
      event_id TEXT NOT NULL,revision INTEGER NOT NULL,clause_id TEXT NOT NULL REFERENCES event_clauses(clause_id),scope_key TEXT NOT NULL,
      PRIMARY KEY(event_id,revision,clause_id),FOREIGN KEY(event_id,revision) REFERENCES event_revisions(event_id,revision));
    CREATE INDEX event_revision_evidence ON event_revision_clauses(scope_key,clause_id,event_id,revision);`;
const BASE_DDL = `CREATE TABLE event_sources (
      source_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,session_id TEXT NOT NULL,message_id TEXT NOT NULL,
      speaker TEXT NOT NULL,recorded_at TEXT NOT NULL,content_hash TEXT NOT NULL,text_length INTEGER NOT NULL CHECK(text_length>0),
      revision INTEGER NOT NULL CHECK(revision>0),state TEXT NOT NULL CHECK(state IN ('active','deleted')),
      UNIQUE(scope_key,session_id,message_id));
    CREATE INDEX event_sources_scope ON event_sources(scope_key,state,session_id);
    CREATE TABLE event_clauses (
      clause_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,source_id TEXT NOT NULL REFERENCES event_sources(source_id),
      start INTEGER NOT NULL CHECK(start>=0),end INTEGER NOT NULL CHECK(end>start),text TEXT NOT NULL,text_hash TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0),state TEXT NOT NULL CHECK(state IN ('active','deleted')),
      UNIQUE(source_id,start,end));
    CREATE INDEX event_clauses_source ON event_clauses(scope_key,source_id,state,start);
    CREATE TABLE event_source_tombstones (
      source_id TEXT NOT NULL REFERENCES event_sources(source_id),scope_key TEXT NOT NULL,start INTEGER NOT NULL CHECK(start>=0),
      end INTEGER NOT NULL CHECK(end>start),content_hash TEXT NOT NULL,deleted_at TEXT NOT NULL,PRIMARY KEY(source_id,start,end));
    CREATE INDEX event_tombstone_scope ON event_source_tombstones(scope_key,source_id,start,end);
    CREATE TABLE event_candidates (
      id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,fingerprint TEXT NOT NULL,anchor_fingerprint TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0),status TEXT NOT NULL CHECK(status IN ('pending','quarantined','accepted','dismissed','invalidated')),
      kind TEXT NOT NULL CHECK(kind IN ('event','standalone')),payload_json TEXT,audit_code TEXT NOT NULL CHECK(audit_code IN ('COMPLETE','UNCERTAIN','REMOVED')),
      created_at TEXT NOT NULL,event_id TEXT,UNIQUE(scope_key,fingerprint));
    CREATE INDEX event_candidates_scope ON event_candidates(scope_key,status,created_at,id);
    CREATE TABLE event_candidate_clauses (
      candidate_id TEXT NOT NULL REFERENCES event_candidates(id),clause_id TEXT NOT NULL REFERENCES event_clauses(clause_id),
      scope_key TEXT NOT NULL,PRIMARY KEY(candidate_id,clause_id));
    CREATE INDEX event_candidate_evidence ON event_candidate_clauses(scope_key,clause_id,candidate_id);
    CREATE TABLE events (
      id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),kind TEXT NOT NULL CHECK(kind IN ('event','standalone')),
      status TEXT NOT NULL CHECK(status IN ('active','superseded','invalidated','deleted')),
      task_status TEXT CHECK(task_status IS NULL OR task_status IN ('open','done','cancelled')),
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,fingerprint TEXT NOT NULL,replaced_by TEXT);
    CREATE INDEX event_scope ON events(scope_key,status,updated_at,id);
    ${REVISION_DDL}
    ${REVISION_CLAUSES_DDL}
    CREATE VIRTUAL TABLE event_fts USING fts5(event_id UNINDEXED,revision UNINDEXED,clause_id UNINDEXED,scope_key UNINDEXED,tokens,tokenize='unicode61');`;
const WINDOW_DDL = `CREATE TABLE event_source_positions (
    source_id TEXT PRIMARY KEY REFERENCES event_sources(source_id),scope_key TEXT NOT NULL,session_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence>=0 AND sequence<=9007199254740991),turn_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role='user'),buffered_at TEXT NOT NULL,expires_at TEXT NOT NULL,
    UNIQUE(scope_key,session_id,sequence));
    CREATE INDEX event_positions_sequence ON event_source_positions(scope_key,session_id,sequence);
    CREATE INDEX event_positions_expiry ON event_source_positions(scope_key,expires_at,source_id);`;
const EVENT_DDL = BASE_DDL + WINDOW_DDL;
const normalizeDDL = sql => sql.replace(/'(?:''|[^'])*'|[^']+/gu,
  part => part.startsWith("'") ? part : part.replace(/\s+/gu, '').toLowerCase()).replace(/;$/u, '');

function validateLayout(db, includeWindow = true, legacyRevisions = false, legacyManual = false, legacyEventFts = true) {
  // Verify types, nullability, composite keys, checks and virtual table options,
  // not only matching column names. Unknown same-shape layouts are rejected.
  const ddl = (includeWindow ? EVENT_DDL : BASE_DDL);
  for (const statement of (legacyRevisions ? ddl.replace(REVISION_DDL, LEGACY_REVISION_DDL) : legacyManual ? ddl.replace(REVISION_DDL, PRE_MANUAL_REVISION_DDL) : ddl).split(';').map(value => value.trim()).filter(Boolean)) {
    const name = /^CREATE (?:VIRTUAL )?(?:TABLE|INDEX) (\w+)/u.exec(statement)?.[1];
    if (!legacyEventFts && name === 'event_fts') continue;
    const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql;
    if (!actual || normalizeDDL(actual) !== normalizeDDL(statement)) throw error();
  }
  for (const [table, columns] of Object.entries(EVENT_TABLES)) {
    if (!includeWindow && table === 'event_source_positions' || !legacyEventFts && table === 'event_fts') continue;
    const expected = legacyRevisions && table === 'event_revisions' ? columns.slice(0, -1) : columns;
    if (JSON.stringify(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)) !== JSON.stringify(expected)) throw error();
  }
  for (const [name, columns] of Object.entries(indexes)) {
    if (!includeWindow && name.startsWith('event_positions_')) continue;
    if (JSON.stringify(db.prepare(`PRAGMA index_info(${name})`).all().map(row => row.name)) !== JSON.stringify(columns)) throw error();
  }
  for (const [table, columns] of unique) {
    if (!includeWindow && table === 'event_source_positions') continue;
    if (!db.prepare(`PRAGMA index_list(${table})`).all().some(index => index.unique
      && JSON.stringify(db.prepare(`PRAGMA index_info('${index.name.replaceAll("'", "''")}')`).all().map(row => row.name)) === JSON.stringify(columns))) throw error();
  }
  if (legacyEventFts) {
    const fts = db.prepare("SELECT sql FROM sqlite_master WHERE name='event_fts'").get()?.sql || '';
    if (!/CREATE\s+VIRTUAL\s+TABLE\s+.*\bUSING\s+fts5\b/iu.test(fts)) throw error();
    for (const suffix of ['data', 'idx', 'content', 'docsize', 'config']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`event_fts_${suffix}`)) throw error();
    }
  } else if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='event_fts' OR name GLOB 'event_fts_*' LIMIT 1").get()) {
    throw error();
  }
  const expectedForeign = {
    ...(includeWindow ? { event_source_positions: [['source_id', 'event_sources', 'source_id']] } : {}),
    event_clauses: [['source_id', 'event_sources', 'source_id']],
    event_source_tombstones: [['source_id', 'event_sources', 'source_id']],
    event_candidate_clauses: [['candidate_id', 'event_candidates', 'id'], ['clause_id', 'event_clauses', 'clause_id']],
    event_revisions: [['event_id', 'events', 'id']],
    event_revision_clauses: [['clause_id', 'event_clauses', 'clause_id'], ['event_id', 'event_revisions', 'event_id'], ['revision', 'event_revisions', 'revision']],
  };
  for (const [table, expected] of Object.entries(expectedForeign)) {
    const actual = db.prepare(`PRAGMA foreign_key_list(${table})`).all().map(row => [row.from, row.table, row.to]);
    if (JSON.stringify(actual.sort()) !== JSON.stringify([...expected].sort())) throw error();
  }
  return true;
}

export function validateEventSchema(db, { legacyRevisions = false, legacyManual = false, legacyEventFts = true } = {}) {
  return validateLayout(db, true, legacyRevisions, legacyManual, legacyEventFts);
}

// Parent owns one migration transaction. Only the two revision tables change;
// raw evidence and all search indexes retain their existing rows/pages.
export function migrateEventRevisionSchema(db) {
  validateLayout(db, true, true);
  const previous = db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get().n;
  db.exec(`CREATE TEMP TABLE event_revisions_v8_backup AS SELECT r.*,e.kind FROM event_revisions r
    JOIN events e ON e.id=r.event_id AND e.scope_key=r.scope_key;
    CREATE TEMP TABLE event_revision_clauses_v8_backup AS SELECT * FROM event_revision_clauses;`);
  if (db.prepare('SELECT COUNT(*) AS n FROM event_revisions_v8_backup').get().n !== previous) throw error();
  db.exec('DROP TABLE event_revision_clauses; DROP TABLE event_revisions;');
  db.exec(PRE_MANUAL_REVISION_DDL + REVISION_CLAUSES_DDL);
  const columns = EVENT_TABLES.event_revisions.join(',');
  db.exec(`INSERT INTO event_revisions(${columns}) SELECT ${columns} FROM event_revisions_v8_backup;
    INSERT INTO event_revision_clauses SELECT * FROM event_revision_clauses_v8_backup;
    DROP TABLE event_revision_clauses_v8_backup; DROP TABLE event_revisions_v8_backup;`);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw error();
  return validateEventSchema(db, { legacyManual: true });
}

export function migrateManualRevisionSchema(db) {
  validateEventSchema(db, { legacyManual: true });
  db.exec(`CREATE TEMP TABLE event_manual_revisions_backup AS SELECT * FROM event_revisions;
    CREATE TEMP TABLE event_manual_clauses_backup AS SELECT * FROM event_revision_clauses;
    DROP TABLE event_revision_clauses; DROP TABLE event_revisions;`);
  db.exec(REVISION_DDL + REVISION_CLAUSES_DDL);
  db.exec(`INSERT INTO event_revisions SELECT * FROM event_manual_revisions_backup;
    INSERT INTO event_revision_clauses SELECT * FROM event_manual_clauses_backup;
    DROP TABLE event_manual_revisions_backup; DROP TABLE event_manual_clauses_backup;`);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw error();
  return validateEventSchema(db);
}

// Explicit development migration only. Parent decides its schema version and
// transaction; missing native positions remain unknown, never fabricated.
export function migrateEventSourceWindowSchema(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='event_source_positions' OR name LIKE 'event_positions_%' LIMIT 1").get()) return validateEventSchema(db);
  validateLayout(db, false);
  db.exec(WINDOW_DDL);
  return validateEventSchema(db);
}

export function createEventSchema(db, { legacyRevisions = false, legacyManual = false } = {}) {
  // Any preexisting event layout must be complete and valid; do not repair a
  // half-migrated or foreign table set with CREATE IF NOT EXISTS.
  const found = db.prepare("SELECT name FROM sqlite_master WHERE name IN (" + Object.keys(EVENT_TABLES).map(() => '?').join(',') + ')')
    .all(...Object.keys(EVENT_TABLES));
  if (found.length) return validateEventSchema(db, { legacyRevisions, legacyManual });
  db.exec(legacyRevisions ? EVENT_DDL.replace(REVISION_DDL, LEGACY_REVISION_DDL) : legacyManual ? EVENT_DDL.replace(REVISION_DDL, PRE_MANUAL_REVISION_DDL) : EVENT_DDL);
  if (!legacyRevisions && !legacyManual) { createManualSchema(db); validateManualSchema(db); }
  return validateEventSchema(db, { legacyRevisions, legacyManual });
}
