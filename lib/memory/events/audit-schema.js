// Parent owns the schema version, migration transaction and SQLite connection.
// Audit bodies are shared by a whole validated batch; candidate rows contain
// only pointers and bounded summaries. Source bodies are not copied; untrusted
// model reasons can quote them and therefore depend on the full input window.
export const EVENT_REVIEW_TABLES = Object.freeze({
  event_review_batches: ['id', 'scope_key', 'version', 'content_hash', 'payload_json', 'state', 'created_at'],
  event_review_batch_clauses: ['batch_id', 'scope_key', 'clause_id'],
  event_candidate_reviews: ['candidate_id', 'scope_key', 'batch_id', 'event_slot', 'host_reasons_json', 'issue_count'],
});

// Two phases * 64 events * (64 clauses * 10 v19 issue codes). This is a
// structural upper bound, not an invitation to truncate an accepted review.
export const EVENT_REVIEW_MAX_ISSUES = 81920;
export const EVENT_REVIEW_DDL = `CREATE TABLE event_review_batches (
  id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,version INTEGER NOT NULL CHECK(version=1),
  content_hash TEXT NOT NULL,payload_json TEXT,state TEXT NOT NULL CHECK(state IN ('active','removed')),
  created_at TEXT NOT NULL,UNIQUE(scope_key,id),UNIQUE(scope_key,content_hash),
  CHECK((state='active' AND payload_json IS NOT NULL) OR (state='removed' AND payload_json IS NULL)));
CREATE TABLE event_review_batch_clauses (
  batch_id TEXT NOT NULL,scope_key TEXT NOT NULL,clause_id TEXT NOT NULL REFERENCES event_clauses(clause_id),
  PRIMARY KEY(batch_id,clause_id),FOREIGN KEY(scope_key,batch_id) REFERENCES event_review_batches(scope_key,id));
CREATE INDEX event_review_evidence ON event_review_batch_clauses(scope_key,clause_id,batch_id);
CREATE TABLE event_candidate_reviews (
  candidate_id TEXT PRIMARY KEY REFERENCES event_candidates(id),scope_key TEXT NOT NULL,batch_id TEXT NOT NULL,
  event_slot INTEGER NOT NULL CHECK(typeof(event_slot)='integer' AND event_slot>=0 AND event_slot<64),host_reasons_json TEXT NOT NULL,
  issue_count INTEGER NOT NULL CHECK(typeof(issue_count)='integer' AND issue_count>=0 AND issue_count<=81920),
  FOREIGN KEY(scope_key,batch_id) REFERENCES event_review_batches(scope_key,id));
CREATE INDEX event_candidate_review_batch ON event_candidate_reviews(scope_key,batch_id,candidate_id);`;

const statements = EVENT_REVIEW_DDL.split(';').map(sql => sql.trim()).filter(Boolean);
export const EVENT_REVIEW_SCHEMA_OBJECTS = Object.freeze(statements.map(sql => /^CREATE (?:TABLE|INDEX) (\w+)/u.exec(sql)[1]));
// Normalize SQL formatting/keywords without changing CHECK string literals.
// Lowercasing the whole DDL would incorrectly accept 'REMOVED' for 'removed'.
const normalize = sql => (sql.trim().replace(/;$/u, '').match(/'(?:''|[^'])*'|"(?:""|[^"])*"|[^\s'"]+/gu) || [])
  .map(token => /^["']/u.test(token) ? token : token.toLowerCase()).join('');
const fail = () => { throw Object.assign(new Error('Unsupported event review schema'), { code: 'MEMORY_SCHEMA_VERSION' }); };

export function validateEventReviewSchema(db) {
  // Exact DDL verifies FK scope binding, CHECK literals, nullability and keys;
  // column equality alone cannot identify a safely compatible schema.
  for (const [index, statement] of statements.entries()) {
    const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(EVENT_REVIEW_SCHEMA_OBJECTS[index])?.sql;
    if (!actual || normalize(actual) !== normalize(statement)) fail();
  }
  for (const [name, columns] of Object.entries(EVENT_REVIEW_TABLES)) {
    if (JSON.stringify(db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name)) !== JSON.stringify(columns)) fail();
  }
  return true;
}

export function createEventReviewSchema(db) {
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name IN (' + EVENT_REVIEW_SCHEMA_OBJECTS.map(() => '?').join(',') + ') LIMIT 1')
    .get(...EVENT_REVIEW_SCHEMA_OBJECTS);
  // Creation is idempotent only for an already complete valid layout. A partial
  // or foreign layout must never be repaired implicitly by IF NOT EXISTS.
  if (exists) return validateEventReviewSchema(db);
  db.exec(EVENT_REVIEW_DDL);
  return validateEventReviewSchema(db);
}
