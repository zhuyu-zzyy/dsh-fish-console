// Schema12: opaque draft provenance lives separately from original clause text.
export const MANUAL_DDL = `CREATE TABLE event_edits (
  id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
  status TEXT NOT NULL CHECK(status IN ('draft','ready','quarantined','approved','dismissed','invalidated')),
  request_id TEXT NOT NULL,request_hash TEXT NOT NULL,basis_hash TEXT NOT NULL,plan_hash TEXT,plan_json TEXT,
  initial_guards_json TEXT NOT NULL,approval_hash TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
  UNIQUE(scope_key,request_id));
CREATE INDEX event_edits_scope ON event_edits(scope_key,status,updated_at,id);
CREATE TABLE event_manual_sources (
  source_id TEXT PRIMARY KEY REFERENCES event_sources(source_id),scope_key TEXT NOT NULL,
  edit_id TEXT NOT NULL REFERENCES event_edits(id),entry_channel TEXT NOT NULL CHECK(entry_channel='operator-console'),
  entered_at TEXT NOT NULL,disposition TEXT NOT NULL CHECK(disposition IN ('statement','reference','uncertain')));
CREATE INDEX event_manual_sources_edit ON event_manual_sources(scope_key,edit_id,source_id);
CREATE TABLE event_edit_inputs (
  edit_id TEXT NOT NULL REFERENCES event_edits(id),scope_key TEXT NOT NULL,
  input_type TEXT NOT NULL CHECK(input_type IN ('event','candidate')),input_id TEXT NOT NULL,
  input_revision INTEGER NOT NULL CHECK(input_revision>0),fingerprint TEXT NOT NULL,
  PRIMARY KEY(edit_id,input_type,input_id));
CREATE INDEX event_edit_input_reverse ON event_edit_inputs(scope_key,input_type,input_id,edit_id);
CREATE TABLE event_edit_clauses (
  edit_id TEXT NOT NULL REFERENCES event_edits(id),scope_key TEXT NOT NULL,clause_id TEXT NOT NULL REFERENCES event_clauses(clause_id),
  source_revision INTEGER NOT NULL CHECK(source_revision>0),clause_revision INTEGER NOT NULL CHECK(clause_revision>0),text_hash TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('native','manual')),purpose TEXT NOT NULL CHECK(purpose IN ('asserted','context_only','uncertain','legacy_unclassified')),
  PRIMARY KEY(edit_id,clause_id));
CREATE INDEX event_edit_clause_reverse ON event_edit_clauses(scope_key,clause_id,edit_id);
CREATE TABLE event_edit_outputs (
  edit_id TEXT NOT NULL REFERENCES event_edits(id),scope_key TEXT NOT NULL,output_key TEXT NOT NULL,
  event_id TEXT NOT NULL,event_revision INTEGER NOT NULL CHECK(event_revision>0),
  PRIMARY KEY(edit_id,output_key),FOREIGN KEY(event_id,event_revision) REFERENCES event_revisions(event_id,revision));
CREATE TABLE event_revision_edits (
  event_id TEXT NOT NULL,revision INTEGER NOT NULL,scope_key TEXT NOT NULL,edit_id TEXT NOT NULL,output_key TEXT NOT NULL,
  PRIMARY KEY(event_id,revision),FOREIGN KEY(event_id,revision) REFERENCES event_revisions(event_id,revision),
  FOREIGN KEY(edit_id,output_key) REFERENCES event_edit_outputs(edit_id,output_key));
CREATE TABLE event_replacement_links (
  scope_key TEXT NOT NULL,from_event_id TEXT NOT NULL,from_revision INTEGER NOT NULL,
  to_event_id TEXT NOT NULL,to_revision INTEGER NOT NULL,edit_id TEXT NOT NULL REFERENCES event_edits(id),
  CHECK(from_event_id!=to_event_id OR from_revision!=to_revision),
  PRIMARY KEY(from_event_id,from_revision,to_event_id,to_revision),
  FOREIGN KEY(from_event_id,from_revision) REFERENCES event_revisions(event_id,revision),
  FOREIGN KEY(to_event_id,to_revision) REFERENCES event_revisions(event_id,revision));
CREATE INDEX event_replacement_scope ON event_replacement_links(scope_key,from_event_id,from_revision);`;
const statements = MANUAL_DDL.split(';').map(s => s.trim()).filter(Boolean);
export const MANUAL_SCHEMA_OBJECTS = Object.freeze(statements.map(s => /^CREATE (?:TABLE|INDEX) (\w+)/u.exec(s)[1]));
export const MANUAL_TABLES = Object.freeze(statements.filter(s => s.startsWith('CREATE TABLE')).map(s => /^CREATE TABLE (\w+)/u.exec(s)[1]));
const normalize = s => s.replace(/'(?:''|[^'])*'|[^']+/gu, p => p.startsWith("'") ? p : p.replace(/\s+/gu, '').toLowerCase()).replace(/;$/u, '');
const fail = () => Object.assign(new Error('Unsupported manual evidence schema'), { code: 'MEMORY_SCHEMA_VERSION' });
export function validateManualSchema(db) {
  for (let i = 0; i < statements.length; i++) {
    const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(MANUAL_SCHEMA_OBJECTS[i])?.sql;
    if (!actual || normalize(actual) !== normalize(statements[i])) throw fail();
  }
  return true;
}
export function createManualSchema(db) {
  if (db.prepare('SELECT 1 FROM sqlite_master WHERE name IN (' + MANUAL_SCHEMA_OBJECTS.map(() => '?').join(',') + ') LIMIT 1').get(...MANUAL_SCHEMA_OBJECTS)) throw fail();
  db.exec(MANUAL_DDL); return validateManualSchema(db);
}
