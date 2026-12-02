// Scratch experiment. This cursor applies only to explicit same-format resets
// after their complete destructive clear. Authority migrations retain the
// existing canonical scan. The caller commits each cursor with its writes.
export const LOCAL_CURSOR_KEY = 'reset_cursor';
const fail = () => Object.assign(new Error('Invalid retrieval locality cursor'), { code: 'MEMORY_RETRIEVAL_SCHEMA' });
const natural = n => Number.isSafeInteger(n) && n >= 0;

export function decodeLocalCursor(text) {
  if (typeof text !== 'string' || text.length > 256) throw fail();
  let v;
  try { v = JSON.parse(text); } catch { throw fail(); }
  if (!v || Array.isArray(v) || v.version !== 1) throw fail();
  if (v.mode === 'sweep' && Object.keys(v).length === 2) return v;
  if (v.mode !== 'keys' || Object.keys(v).length !== 6
    || ![v.upperCollectionId, v.collectionId, v.endDocNum, v.docNum].every(natural)
    || v.collectionId > v.upperCollectionId || v.docNum > v.endDocNum
    || (v.collectionId === 0 && (v.docNum || v.endDocNum))) throw fail();
  return v;
}

export function createLocalBuildCursor(db) {
  const max = db.prepare('SELECT max(collection_id) AS upper FROM memory_retrieval_collections');
  const next = db.prepare(`SELECT collection_id,channel,scope_key,next_doc_num FROM memory_retrieval_collections
    WHERE collection_id>? AND collection_id<=? ORDER BY collection_id LIMIT 1`);
  const current = db.prepare('SELECT collection_id,channel,scope_key,next_doc_num FROM memory_retrieval_collections WHERE collection_id=?');
  const keys = db.prepare(`SELECT doc_num,id FROM memory_retrieval_keys
    WHERE collection_id=? AND doc_num>? AND doc_num<=? ORDER BY doc_num LIMIT ?`);
  const get = db.prepare('SELECT value FROM memory_retrieval_meta WHERE key=?');
  const set = db.prepare('INSERT INTO memory_retrieval_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const erase = db.prepare('DELETE FROM memory_retrieval_meta WHERE key=?');
  const save = value => set.run(LOCAL_CURSOR_KEY, JSON.stringify(value));
  const position = () => {
    const row = get.get(LOCAL_CURSOR_KEY);
    return row ? decodeLocalCursor(row.value) : null;
  };
  return {
    position,
    start() {
      save({ version: 1, mode: 'keys', upperCollectionId: max.get().upper ?? 0, collectionId: 0, endDocNum: 0, docNum: 0 });
    },
    step(v, { limit, started, maxDurationMs, visit }) {
      let group;
      if (v.docNum === v.endDocNum) {
        group = next.get(v.collectionId, v.upperCollectionId);
        if (!group) { save({ version: 1, mode: 'sweep' }); return 0; }
        v = { ...v, collectionId: group.collection_id, endDocNum: group.next_doc_num - 1, docNum: 0 };
      } else {
        group = current.get(v.collectionId);
        if (!group || group.next_doc_num <= v.endDocNum) throw fail();
      }
      if (!natural(v.endDocNum) || !['memory', 'event'].includes(group.channel)
        || !/^[a-f0-9]{64}$/u.test(group.scope_key)) throw fail();
      const rows = keys.all(group.collection_id, v.docNum, v.endDocNum, limit);
      let processed = 0;
      for (const row of rows) {
        if (processed && performance.now() - started >= maxDurationMs) break;
        visit(group.channel, group.scope_key, row.id);
        v.docNum = row.doc_num;
        processed++;
      }
      if (processed === rows.length && rows.length < limit) v.docNum = v.endDocNum;
      save(v);
      return processed;
    },
    finish() { erase.run(LOCAL_CURSOR_KEY); },
  };
}
