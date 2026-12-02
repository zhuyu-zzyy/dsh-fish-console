const columns = ['scope_key', 'job_id', 'outcome', 'input_hash', 'input_fingerprint', 'purpose_fingerprint',
  'source_count', 'clause_count', 'focus_source_count', 'focus_clause_count', 'call_count', 'recorded_at'];
const legacyDDL = `CREATE TABLE event_job_outcomes_v2 (
  scope_key TEXT NOT NULL, job_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome='no_new_assertion'),
  input_hash TEXT NOT NULL CHECK(length(input_hash)=64 AND input_hash NOT GLOB '*[^a-f0-9]*'),
  input_fingerprint TEXT NOT NULL CHECK(length(input_fingerprint)=64 AND input_fingerprint NOT GLOB '*[^a-f0-9]*'),
  purpose_fingerprint TEXT NOT NULL CHECK(length(purpose_fingerprint)=64 AND purpose_fingerprint NOT GLOB '*[^a-f0-9]*'),
  source_count INTEGER NOT NULL CHECK(typeof(source_count)='integer' AND source_count>=1 AND source_count<=32),
  clause_count INTEGER NOT NULL CHECK(typeof(clause_count)='integer' AND clause_count>=1 AND clause_count<=64),
  focus_source_count INTEGER NOT NULL CHECK(typeof(focus_source_count)='integer' AND focus_source_count>=1 AND focus_source_count<=source_count),
  focus_clause_count INTEGER NOT NULL CHECK(typeof(focus_clause_count)='integer' AND focus_clause_count>=1 AND focus_clause_count<=clause_count),
  call_count INTEGER NOT NULL CHECK(typeof(call_count)='integer' AND call_count>=1 AND call_count<=8),
  recorded_at TEXT NOT NULL, PRIMARY KEY(scope_key,job_id),
  FOREIGN KEY(scope_key,job_id) REFERENCES event_jobs(scope_key,id))`;
// One shared purpose-page recovery spends one additional physical model call.
// Keep the v2 row shape and every v1 table unchanged.
const ddl = legacyDDL.replace('call_count<=8',
  'call_count<=9 AND call_count>=(clause_count+7)/8 AND call_count<=(clause_count+7)/8+1');
const normalize = value => value.replace(/'(?:''|[^'])*'|[^']+/gu,
  part => part.startsWith("'") ? part : part.replace(/\s+/gu, '').toLowerCase()).replace(/;$/u, '');
const fail = () => { throw Object.assign(new Error('MEMORY_SCHEMA_VERSION'), { code: 'MEMORY_SCHEMA_VERSION' }); };

// The parent owns the transaction and schema version. Never alter v1 outcomes.
export function createEventJobV19Schema(db) { db.exec(ddl); }
export function validateEventJobV19Schema(db, { legacyCallCount = false } = {}) {
  if (typeof legacyCallCount !== 'boolean') fail();
  const actual = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='event_job_outcomes_v2'").get();
  if (!actual || normalize(actual.sql) !== normalize(legacyCallCount ? legacyDDL : ddl)) fail();
  if (JSON.stringify(db.prepare('PRAGMA table_info(event_job_outcomes_v2)').all().map(row => row.name)) !== JSON.stringify(columns)) fail();
  const unique = db.prepare('PRAGMA index_list(event_job_outcomes_v2)').all().some(index => index.unique
    && JSON.stringify(db.prepare(`PRAGMA index_info('${index.name.replaceAll("'", "''")}')`).all().map(row => row.name)) === JSON.stringify(['scope_key', 'job_id']));
  if (!unique) fail();
  const foreign = db.prepare('PRAGMA foreign_key_list(event_job_outcomes_v2)').all();
  if (foreign.length !== 2 || foreign.some(row => row.table !== 'event_jobs')
    || !foreign.some(row => row.from === 'scope_key' && row.to === 'scope_key')
    || !foreign.some(row => row.from === 'job_id' && row.to === 'id')) fail();
  return true;
}

// The owning store holds BEGIN IMMEDIATE. Validate the genuine old layout
// before rebuilding, and let any copy/constraint failure roll back all DDL.
export function migrateEventJobV19Schema(db) {
  validateEventJobV19Schema(db, { legacyCallCount: true });
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='event_job_outcomes_v2_schema10'").get()) fail();
  // A legacy writer could only complete one call per page. Do not launder an
  // already-corrupt old row merely because schema11 permits a recovery call.
  if (db.prepare('SELECT 1 FROM event_job_outcomes_v2 WHERE call_count<>(clause_count+7)/8 LIMIT 1').get()) fail();
  try {
    db.exec('ALTER TABLE event_job_outcomes_v2 RENAME TO event_job_outcomes_v2_schema10');
    createEventJobV19Schema(db);
    db.exec(`INSERT INTO event_job_outcomes_v2 (${columns.join(',')}) SELECT ${columns.join(',')} FROM event_job_outcomes_v2_schema10`);
    db.exec('DROP TABLE event_job_outcomes_v2_schema10');
    validateEventJobV19Schema(db);
  } catch { fail(); }
}
