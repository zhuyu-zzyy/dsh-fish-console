// Frozen schema5/format1 migration contract. Runtime queries use retrieval.js.
import { TOKENIZER_VERSION } from './tokenizer.js';
const fail = (code = 'MEMORY_RETRIEVAL_INPUT') => Object.assign(new Error(code), { code });
const statements = [
  `CREATE TABLE memory_retrieval_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)`,
  `CREATE TABLE memory_retrieval_builds (
    channel TEXT PRIMARY KEY CHECK(channel IN ('memory','event')),
    state TEXT NOT NULL CHECK(state IN ('building','ready')),scope_key TEXT,id TEXT,
    CHECK((scope_key IS NULL AND id IS NULL) OR (scope_key IS NOT NULL AND id IS NOT NULL)))`,
  `CREATE TABLE memory_retrieval_documents (
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1 AND revision<=9007199254740991),
    recallable INTEGER NOT NULL CHECK(recallable IN (0,1)),updated_at TEXT NOT NULL,
    pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),term_count INTEGER NOT NULL CHECK(term_count>=0 AND term_count<=32768),
    PRIMARY KEY(channel,scope_key,id))`,
  `CREATE INDEX memory_retrieval_core ON memory_retrieval_documents
    (channel,scope_key,pinned,recallable,updated_at,id,revision)`,
  `CREATE TABLE memory_retrieval_postings (
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,token TEXT NOT NULL,id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1 AND revision<=9007199254740991),
    recallable INTEGER NOT NULL CHECK(recallable IN (0,1)),updated_at TEXT NOT NULL,
    PRIMARY KEY(channel,scope_key,token,id),
    FOREIGN KEY(channel,scope_key,id) REFERENCES memory_retrieval_documents(channel,scope_key,id))`,
  `CREATE INDEX memory_retrieval_lookup ON memory_retrieval_postings
    (channel,scope_key,token,recallable,updated_at DESC,id DESC,revision)`,
  `CREATE INDEX memory_retrieval_document_terms ON memory_retrieval_postings
    (channel,scope_key,id,token,revision,recallable,updated_at)`,
  `CREATE TABLE memory_retrieval_frequencies (
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,token TEXT NOT NULL,
    documents INTEGER NOT NULL CHECK(documents>0 AND documents<=9007199254740991),
    recallable_documents INTEGER NOT NULL CHECK(recallable_documents>=0 AND recallable_documents<=documents),
    PRIMARY KEY(channel,scope_key,token))`,
  `CREATE TABLE memory_retrieval_scopes (
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,
    documents INTEGER NOT NULL CHECK(documents>0 AND documents<=9007199254740991),
    recallable_documents INTEGER NOT NULL CHECK(recallable_documents>=0 AND recallable_documents<=documents),
    core_documents INTEGER NOT NULL CHECK(core_documents>=0 AND core_documents<=recallable_documents),
    PRIMARY KEY(channel,scope_key))`,
];
// Formatting outside literals is irrelevant; CHECK literal contents are not.
const normalizeSQL = value => value.replace(/'(?:''|[^'])*'|[^']+/gu,
  part => part.startsWith("'") ? part : part.replace(/\s+/gu, '').toLowerCase()).replace(/;$/u, '');
function string(value, max = 1024) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw fail();
  return value;
}
export function validateSchema5Retrieval(db) {
  try {
    for (const statement of statements) {
      const name = /^CREATE (?:TABLE|INDEX) (\w+)/u.exec(statement)[1];
      const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql;
      if (!actual || normalizeSQL(actual) !== normalizeSQL(statement)) throw fail('MEMORY_RETRIEVAL_SCHEMA');
    }
    const meta = db.prepare('SELECT key,value FROM memory_retrieval_meta ORDER BY key LIMIT 3').all();
    if (JSON.stringify(meta) !== JSON.stringify([{ key: 'format_version', value: '1' }, { key: 'tokenizer_version', value: String(TOKENIZER_VERSION) }])) throw fail('MEMORY_RETRIEVAL_SCHEMA');
    const builds = db.prepare('SELECT channel,state,scope_key,id FROM memory_retrieval_builds ORDER BY channel LIMIT 3').all();
    if (builds.length !== 2 || builds[0].channel !== 'event' || builds[1].channel !== 'memory') throw fail('MEMORY_RETRIEVAL_SCHEMA');
    for (const build of builds) {
      if (!['building', 'ready'].includes(build.state) || (build.scope_key === null) !== (build.id === null)) throw fail('MEMORY_RETRIEVAL_SCHEMA');
      if (build.scope_key !== null) { string(build.scope_key); string(build.id, 256); }
    }
    return true;
  } catch { throw fail('MEMORY_RETRIEVAL_SCHEMA'); }
}

