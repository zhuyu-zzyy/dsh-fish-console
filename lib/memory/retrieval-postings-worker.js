import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToQueue } from 'node:timers/promises';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { RETRIEVAL_POSTINGS_DDL } from './retrieval.js';
import { RETRIEVAL_POSTINGS_PHASE, RETRIEVAL_RESET_KEY } from './retrieval-clear.js';
import { LOCAL_CURSOR_KEY } from './retrieval-locality.js';
import { MEMORY_APPLICATION_ID, MEMORY_SCHEMA_VERSION } from './schema-version.js';

const POSTINGS_LOOKUP = 'memory_retrieval_lookup';
const NEXT_PHASE = 'memory_retrieval_documents';
const FOOTPRINT_LIMIT = 41940 * 4096;
const PAGE_BATCH = 256;
const SLICE_MS = 8;
const PROBE_MS = 5000;

export function fileIdentity(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}` : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function exactPostingsSchema(db) {
  const objects = db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? COLLATE NOCASE ORDER BY name').all(RETRIEVAL_POSTINGS_PHASE);
  return objects.length === 2
    && objects[0].type === 'index' && objects[0].name === POSTINGS_LOOKUP && objects[0].sql === RETRIEVAL_POSTINGS_DDL[1]
    && objects[1].type === 'table' && objects[1].name === RETRIEVAL_POSTINGS_PHASE && objects[1].sql === RETRIEVAL_POSTINGS_DDL[0]
    && !db.prepare('SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE OR (type=? AND tbl_name=? COLLATE NOCASE)').get('dbstat', 'trigger', 'memory_retrieval_meta')
    && !db.prepare(`SELECT 1 FROM sqlite_schema obj JOIN pragma_foreign_key_list(obj.name) fk
      WHERE obj.type='table' AND fk."table"=? COLLATE NOCASE LIMIT 1`).get(RETRIEVAL_POSTINGS_PHASE);
}

async function countPages(statement, name, limit, shouldStop, onSlice) {
  const rows = statement.iterate(name, limit + 1);
  let pages = 0, done = false;
  try {
    while (!done && pages <= limit && !shouldStop()) {
      const started = performance.now(), before = pages;
      do {
        done = rows.next().done;
        if (!done) pages++;
      } while (!done && pages <= limit && pages - before < PAGE_BATCH && performance.now() - started < SLICE_MS);
      onSlice?.({ pages: pages - before, elapsedMs: performance.now() - started });
      if (!done && pages <= limit) await yieldToQueue();
    }
    return done || pages > limit ? pages : null;
  } finally { rows.return(); }
}

export async function runPostingsClear({ file, identity, schemaCookie, cancellation, onSlice, onWrite }) {
  const started = performance.now();
  const cancelled = () => cancellation && Atomics.load(cancellation, 0) !== 0;
  const shouldStop = () => cancelled() || performance.now() - started >= PROBE_MS;
  if (!identity || fileIdentity(file) !== identity || shouldStop()) return 'unavailable';
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    if (fileIdentity(file) !== identity || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') return 'unavailable';
    db.exec('BEGIN DEFERRED');
    try {
      if (db.prepare('PRAGMA application_id').get().application_id !== MEMORY_APPLICATION_ID
        || db.prepare('PRAGMA user_version').get().user_version !== MEMORY_SCHEMA_VERSION
        || db.prepare('PRAGMA schema_version').get().schema_version !== schemaCookie) return 'stale';
      const get = db.prepare('SELECT value FROM memory_retrieval_meta WHERE key=?');
      const builds = db.prepare('SELECT channel,state,scope_key,id FROM memory_retrieval_builds ORDER BY channel LIMIT 3').all();
      if (get.get(RETRIEVAL_RESET_KEY)?.value !== RETRIEVAL_POSTINGS_PHASE || get.get(LOCAL_CURSOR_KEY)
        || builds.length !== 2 || builds[0].channel !== 'event' || builds[1].channel !== 'memory'
        || builds.some(row => row.state !== 'building' || row.scope_key !== null || row.id !== null)) return 'stale';
      if (!exactPostingsSchema(db)) return 'unavailable';
      let scan;
      try { scan = db.prepare('SELECT 1 FROM dbstat WHERE name=? LIMIT ?'); }
      catch (cause) { if (cause.message === 'no such table: dbstat') return 'unavailable'; throw cause; }
      const maxPages = Math.floor(FOOTPRINT_LIMIT / db.prepare('PRAGMA page_size').get().page_size);
      const tablePages = await countPages(scan, RETRIEVAL_POSTINGS_PHASE, maxPages, shouldStop, onSlice);
      if (tablePages === null || tablePages > maxPages || shouldStop()) return 'unavailable';
      const indexPages = await countPages(scan, POSTINGS_LOOKUP, maxPages - tablePages, shouldStop, onSlice);
      if (indexPages === null || tablePages + indexPages > maxPages || shouldStop() || fileIdentity(file) !== identity) return 'unavailable';
      onWrite?.();
      // Keep the same SQLite read snapshot through its first write. A newer
      // database commit invalidates the upgrade, including a new reset epoch,
      // a posting change, or even a concurrent canonical-only write.
      db.exec(`DROP TABLE ${RETRIEVAL_POSTINGS_PHASE}`);
      for (const statement of RETRIEVAL_POSTINGS_DDL) db.exec(statement);
      const result = db.prepare('UPDATE memory_retrieval_meta SET value=? WHERE key=? AND value=?')
        .run(NEXT_PHASE, RETRIEVAL_RESET_KEY, RETRIEVAL_POSTINGS_PHASE);
      if (result.changes !== 1) throw new Error('Posting reset marker changed inside its writer transaction');
      db.exec('COMMIT');
      return 'cleared';
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  } catch (cause) {
    if (Number.isInteger(cause.errcode) && (cause.errcode & 255) === 5) return 'busy';
    throw cause;
  } finally { db.close(); }
}

if (!isMainThread && workerData?.owner === 'posting-reset') {
  try {
    const result = await runPostingsClear({ ...workerData, onWrite: () => parentPort.postMessage({ write: true }) });
    parentPort.postMessage({ result });
  } catch (cause) {
    parentPort.postMessage({ error: { message: cause.message, code: cause.code } });
  } finally { parentPort.close(); }
}
