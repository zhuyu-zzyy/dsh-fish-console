import { createLocalBuildCursor } from './retrieval-locality.js';

// Destructive work here affects only derived indexes. The caller owns the
// transaction, so a process exit rolls back a batch and its phase together.
export const RETRIEVAL_RESET_KEY = 'reset_phase';
export const RETRIEVAL_POSTINGS_PHASE = 'memory_retrieval_postings';
const batches = [
  [RETRIEVAL_POSTINGS_PHASE, ['collection_id', 'doc_num', 'token'], 256],
  ['memory_retrieval_documents', ['collection_id', 'doc_num'], 128],
  ['memory_retrieval_frequencies', ['collection_id', 'token'], 256],
  ['memory_retrieval_scopes', ['collection_id'], 128],
  ['memory_fts', ['rowid'], 16],
];
const REINDEX = 'reindex';
const removedPhases = new Set(['event_fts', 'event_fts_links']);
export function validRetrievalResetPhase(value, { legacyEventFts = false } = {}) {
  return value === REINDEX || batches.some(([table]) => table === value) || legacyEventFts && removedPhases.has(value);
}
// Parent owns the migration transaction and validated the legacy marker first.
// In the old sequence both event-FTS phases followed the last bounded-cache
// clear, so the old canonical rebuild can resume directly.
export function migrateRetrievalClearPhase(db) {
  const get = db.prepare('SELECT value FROM memory_retrieval_meta WHERE key=?');
  if (removedPhases.has(get.get(RETRIEVAL_RESET_KEY)?.value)) {
    db.prepare('UPDATE memory_retrieval_meta SET value=? WHERE key=?').run(REINDEX, RETRIEVAL_RESET_KEY);
  }
}

export function createRetrievalClear(db) {
  const locality = createLocalBuildCursor(db);
  const get = db.prepare('SELECT value FROM memory_retrieval_meta WHERE key=?');
  const set = db.prepare('INSERT INTO memory_retrieval_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const finish = db.prepare('DELETE FROM memory_retrieval_meta WHERE key=?');
  const markBuilding = db.prepare("UPDATE memory_retrieval_builds SET state='building',scope_key=NULL,id=NULL");
  const statements = new Map(batches.map(([table, keys, limit], i) => {
    const columns = keys.join(',');
    const target = keys.length === 1 ? columns : `(${columns})`;
    // LIMIT bounds the primary key prefix. The IN lookup uses exact keys;
    // a tuple range DELETE alone can scan a whole collection's search index.
    const sql = `DELETE FROM ${table} WHERE ${target} IN
      (SELECT ${columns} FROM ${table} ORDER BY ${columns} LIMIT ?)`;
    return [table, { sql, limit, next: batches[i + 1]?.[0] ?? REINDEX }];
  }));
  const phase = () => get.get(RETRIEVAL_RESET_KEY)?.value ?? null;
  return {
    locality,
    phase,
    clearing() { const value = phase(); return value !== null && value !== REINDEX; },
    begin() {
      if (phase() !== null) return;
      markBuilding.run();
      set.run(RETRIEVAL_RESET_KEY, batches[0][0]);
    },
    step() {
      const state = statements.get(phase());
      if (!state) throw new Error('No retrieval clear batch pending');
      state.statement ??= db.prepare(state.sql);
      const { changes } = state.statement.run(state.limit);
      if (changes < state.limit) {
        set.run(RETRIEVAL_RESET_KEY, state.next);
        if (state.next === REINDEX) locality.start();
      }
      return changes;
    },
    finish() {
      if (phase() === REINDEX) {
        locality.finish();
        finish.run(RETRIEVAL_RESET_KEY);
      }
    },
  };
}

