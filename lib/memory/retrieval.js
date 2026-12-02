import { TOKENIZER_VERSION, tokenize, matchQuery } from './tokenizer.js';
import { RETRIEVAL_RESET_KEY, createRetrievalClear, validRetrievalResetPhase } from './retrieval-clear.js';
import { LOCAL_CURSOR_KEY, decodeLocalCursor } from './retrieval-locality.js';

// Derived data only. The parent owns authorization, canonical hydration,
// schema version, and the transaction encompassing every operation below.
const CHANNELS = ['memory', 'event'];
const TERM_LIMIT = 128, POSTING_LIMIT = 2048, CANDIDATE_LIMIT = 200;
const PAGE_SIZE = 16, PER_TERM_LIMIT = CANDIDATE_LIMIT + 1;
const MAX_DOCUMENT_TERMS = 32768, MAX_TOKEN_CHARS = 262144, MAX_DOCUMENT_TOKEN_CHARS = 2000000;
const fail = (code = 'MEMORY_RETRIEVAL_INPUT') => Object.assign(new Error(code), { code });
const corrupt = () => fail('MEMORY_RETRIEVAL_CORRUPT');
const MAX_TIME = 8640000000000000;
// Identity maps survive ordinary index rebuilds. No source text is retained in
// them. A posting occupies just its document-ordered primary B-tree and one
// covering search index; large scope/ID strings never enter either B-tree.
const statements = [
  `CREATE TABLE memory_retrieval_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)`,
  `CREATE TABLE memory_retrieval_builds (
    channel TEXT PRIMARY KEY CHECK(channel IN ('memory','event')),
    state TEXT NOT NULL CHECK(state IN ('building','ready')),scope_key TEXT,id TEXT,
    CHECK((scope_key IS NULL AND id IS NULL) OR (scope_key IS NOT NULL AND id IS NOT NULL)))`,
  `CREATE TABLE memory_retrieval_collections (
    collection_id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(collection_id>=1 AND collection_id<=9007199254740991),
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,
    next_doc_num INTEGER NOT NULL CHECK(typeof(next_doc_num)='integer' AND next_doc_num>=1 AND next_doc_num<=9007199254740991),
    UNIQUE(channel,scope_key))`,
  `CREATE TABLE memory_retrieval_keys (
    collection_id INTEGER NOT NULL,doc_num INTEGER NOT NULL CHECK(typeof(doc_num)='integer' AND doc_num>=1 AND doc_num<=9007199254740991),
    id TEXT NOT NULL,PRIMARY KEY(collection_id,doc_num),UNIQUE(collection_id,id),
    FOREIGN KEY(collection_id) REFERENCES memory_retrieval_collections(collection_id)) WITHOUT ROWID`,
  `CREATE TABLE memory_retrieval_documents (
    collection_id INTEGER NOT NULL,doc_num INTEGER NOT NULL,id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1 AND revision<=9007199254740991),
    recallable INTEGER NOT NULL CHECK(recallable IN (0,1)),
    updated_ms INTEGER NOT NULL CHECK(typeof(updated_ms)='integer' AND updated_ms>=-8640000000000000 AND updated_ms<=8640000000000000),
    pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),term_count INTEGER NOT NULL CHECK(term_count>=0 AND term_count<=32768),
    PRIMARY KEY(collection_id,doc_num),UNIQUE(collection_id,id),
    FOREIGN KEY(collection_id,doc_num) REFERENCES memory_retrieval_keys(collection_id,doc_num)) WITHOUT ROWID`,
  `CREATE INDEX memory_retrieval_core ON memory_retrieval_documents
    (collection_id,pinned,recallable,updated_ms,doc_num,revision)`,
  `CREATE TABLE memory_retrieval_postings (
    collection_id INTEGER NOT NULL,doc_num INTEGER NOT NULL,token TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1 AND revision<=9007199254740991),
    recallable INTEGER NOT NULL CHECK(recallable IN (0,1)),
    updated_ms INTEGER NOT NULL CHECK(typeof(updated_ms)='integer' AND updated_ms>=-8640000000000000 AND updated_ms<=8640000000000000),
    PRIMARY KEY(collection_id,doc_num,token),
    FOREIGN KEY(collection_id,doc_num) REFERENCES memory_retrieval_documents(collection_id,doc_num)) WITHOUT ROWID`,
  `CREATE INDEX memory_retrieval_lookup ON memory_retrieval_postings
    (collection_id,token,recallable,updated_ms DESC,doc_num DESC,revision)`,
  `CREATE TABLE memory_retrieval_frequencies (
    collection_id INTEGER NOT NULL,token TEXT NOT NULL,
    documents INTEGER NOT NULL CHECK(documents>0 AND documents<=9007199254740991),
    recallable_documents INTEGER NOT NULL CHECK(recallable_documents>=0 AND recallable_documents<=documents),
    PRIMARY KEY(collection_id,token),
    FOREIGN KEY(collection_id) REFERENCES memory_retrieval_collections(collection_id)) WITHOUT ROWID`,
  `CREATE TABLE memory_retrieval_scopes (
    collection_id INTEGER PRIMARY KEY,
    channel TEXT NOT NULL CHECK(channel IN ('memory','event')),scope_key TEXT NOT NULL,
    documents INTEGER NOT NULL CHECK(documents>0 AND documents<=9007199254740991),
    recallable_documents INTEGER NOT NULL CHECK(recallable_documents>=0 AND recallable_documents<=documents),
    core_documents INTEGER NOT NULL CHECK(core_documents>=0 AND core_documents<=recallable_documents),
    UNIQUE(channel,scope_key),FOREIGN KEY(collection_id) REFERENCES memory_retrieval_collections(collection_id)) WITHOUT ROWID`,
];
export const RETRIEVAL_POSTINGS_DDL = Object.freeze(statements.slice(6, 8));
// Compare SQL structure without normalizing the contents of quoted literals.
const normalizeSQL = value => value.replace(/'(?:''|[^'])*'|[^']+/gu,
  part => part.startsWith("'") ? part : part.replace(/\s+/gu, '').toLowerCase()).replace(/;$/u, '');
const channelOf = value => { if (!CHANNELS.includes(value)) throw fail(); return value; };
function string(value, max = 1024) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw fail();
  return value;
}
function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fail();
  return value;
}
function identity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail();
  return { channel: channelOf(value.channel), scopeKey: string(value.scopeKey), id: string(value.id, 256) };
}
function counts(row) {
  if (!row) return { documents: 0, recallable_documents: 0, core_documents: 0 };
  if (!Number.isSafeInteger(row.documents) || row.documents < 1 || !Number.isSafeInteger(row.recallable_documents)
    || row.recallable_documents < 0 || row.recallable_documents > row.documents
    || (row.core_documents !== undefined && (!Number.isSafeInteger(row.core_documents) || row.core_documents < 0 || row.core_documents > row.recallable_documents))) throw corrupt();
  return row;
}

export function createRetrievalSchema(db, { needsBuild = false } = {}) {
  if (typeof needsBuild !== 'boolean') throw fail();
  for (const statement of statements) db.exec(statement);
  const meta = db.prepare('INSERT INTO memory_retrieval_meta VALUES (?,?)');
  meta.run('format_version', '2'); meta.run('tokenizer_version', String(TOKENIZER_VERSION));
  const build = db.prepare('INSERT INTO memory_retrieval_builds VALUES (?,?,NULL,NULL)');
  for (const channel of CHANNELS) build.run(channel, needsBuild ? 'building' : 'ready');
}

export function validateRetrievalSchema(db, { legacyEventFts = false } = {}) {
  try {
    for (const statement of statements) {
      const name = /^CREATE (?:TABLE|INDEX) (\w+)/u.exec(statement)[1];
      const actual = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql;
      if (!actual || normalizeSQL(actual) !== normalizeSQL(statement)) throw fail('MEMORY_RETRIEVAL_SCHEMA');
    }
    const meta = db.prepare('SELECT key,value FROM memory_retrieval_meta ORDER BY key LIMIT 5').all();
    const marker = meta.find(row => row.key === RETRIEVAL_RESET_KEY);
    const local = meta.find(row => row.key === LOCAL_CURSOR_KEY), cursor = local && decodeLocalCursor(local.value);
    if (JSON.stringify(meta.filter(row => row !== marker && row !== local)) !== JSON.stringify([
      { key: 'format_version', value: '2' }, { key: 'tokenizer_version', value: String(TOKENIZER_VERSION) }])
      || (marker && !validRetrievalResetPhase(marker.value, { legacyEventFts })) || (local && marker?.value !== 'reindex')) throw fail('MEMORY_RETRIEVAL_SCHEMA');
    const builds = db.prepare('SELECT channel,state,scope_key,id FROM memory_retrieval_builds ORDER BY channel LIMIT 3').all();
    if (builds.length !== 2 || builds[0].channel !== 'event' || builds[1].channel !== 'memory') throw fail('MEMORY_RETRIEVAL_SCHEMA');
    for (const build of builds) {
      if (!['building', 'ready'].includes(build.state) || (build.scope_key === null) !== (build.id === null)) throw fail('MEMORY_RETRIEVAL_SCHEMA');
      if (build.scope_key !== null) { string(build.scope_key); string(build.id, 256); }
      if ((marker && marker.value !== 'reindex' || cursor?.mode === 'keys')
        && (build.state !== 'building' || build.scope_key !== null)) throw fail('MEMORY_RETRIEVAL_SCHEMA');
    }
    return true;
  } catch { throw fail('MEMORY_RETRIEVAL_SCHEMA'); }
}

export function createRetrievalIndex(db) {
  validateRetrievalSchema(db);
  const reset = createRetrievalClear(db);
  const collection = db.prepare('SELECT collection_id,channel,scope_key,next_doc_num FROM memory_retrieval_collections WHERE channel=? AND scope_key=?');
  const insertCollection = db.prepare('INSERT INTO memory_retrieval_collections(channel,scope_key,next_doc_num) VALUES (?,?,1)');
  const advanceNumber = db.prepare('UPDATE memory_retrieval_collections SET next_doc_num=? WHERE collection_id=? AND next_doc_num=?');
  const keyById = db.prepare('SELECT doc_num,id FROM memory_retrieval_keys WHERE collection_id=? AND id=?');
  const keyByNumber = db.prepare('SELECT id FROM memory_retrieval_keys WHERE collection_id=? AND doc_num=?');
  const insertKey = db.prepare('INSERT INTO memory_retrieval_keys VALUES (?,?,?)');
  const document = db.prepare('SELECT * FROM memory_retrieval_documents WHERE collection_id=? AND doc_num=?');
  const documentById = db.prepare('SELECT doc_num,id FROM memory_retrieval_documents WHERE collection_id=? AND id=?');
  const currentDocument = db.prepare(`SELECT d.id,d.revision,d.recallable,d.pinned,d.updated_ms FROM memory_retrieval_collections AS c
    CROSS JOIN memory_retrieval_documents AS d ON d.collection_id=c.collection_id AND d.id=?
    WHERE c.channel=? AND c.scope_key=?`);
  const documentTermSentinel = db.prepare('SELECT token FROM memory_retrieval_postings WHERE collection_id=? AND doc_num=? LIMIT 1');
  const documentTerms = db.prepare(`SELECT token,revision,recallable,updated_ms FROM memory_retrieval_postings
    WHERE collection_id=? AND doc_num=? ORDER BY token LIMIT 32769`);
  const scopeCounts = db.prepare('SELECT collection_id,channel,scope_key,documents,recallable_documents,core_documents FROM memory_retrieval_scopes WHERE collection_id=?');
  const scopeByIdentity = db.prepare('SELECT collection_id FROM memory_retrieval_scopes WHERE channel=? AND scope_key=?');
  const frequency = db.prepare('SELECT documents,recallable_documents FROM memory_retrieval_frequencies WHERE collection_id=? AND token=?');
  const writeScope = db.prepare(`INSERT INTO memory_retrieval_scopes VALUES (?,?,?,?,?,?) ON CONFLICT(collection_id)
    DO UPDATE SET documents=excluded.documents,recallable_documents=excluded.recallable_documents,core_documents=excluded.core_documents`);
  const writeFrequency = db.prepare(`INSERT INTO memory_retrieval_frequencies VALUES (?,?,?,?) ON CONFLICT(collection_id,token)
    DO UPDATE SET documents=excluded.documents,recallable_documents=excluded.recallable_documents`);
  const removeFrequency = db.prepare('DELETE FROM memory_retrieval_frequencies WHERE collection_id=? AND token=?');
  const removeScope = db.prepare('DELETE FROM memory_retrieval_scopes WHERE collection_id=?');
  const removePostings = db.prepare('DELETE FROM memory_retrieval_postings WHERE collection_id=? AND doc_num=?');
  const removeDocument = db.prepare('DELETE FROM memory_retrieval_documents WHERE collection_id=? AND doc_num=?');
  const insertDocument = db.prepare('INSERT INTO memory_retrieval_documents VALUES (?,?,?,?,?,?,?,?)');
  const insertPosting = db.prepare('INSERT INTO memory_retrieval_postings VALUES (?,?,?,?,?,?)');
  const getBuild = db.prepare('SELECT state,scope_key,id FROM memory_retrieval_builds WHERE channel=?');
  const firstPage = db.prepare(`SELECT doc_num,revision,updated_ms,recallable FROM memory_retrieval_postings INDEXED BY memory_retrieval_lookup
    WHERE collection_id=? AND token=? AND recallable=? ORDER BY updated_ms DESC,doc_num DESC LIMIT ?`);
  const nextPage = db.prepare(`SELECT doc_num,revision,updated_ms,recallable FROM memory_retrieval_postings INDEXED BY memory_retrieval_lookup
    WHERE collection_id=? AND token=? AND recallable=? AND (updated_ms,doc_num)<(?,?)
    ORDER BY updated_ms DESC,doc_num DESC LIMIT ?`);
  const coreRows = db.prepare(`SELECT doc_num,revision FROM memory_retrieval_documents INDEXED BY memory_retrieval_core
    WHERE collection_id=? AND pinned=1 AND recallable=1 ORDER BY updated_ms,doc_num LIMIT ?`);

  function getCollection(channel, scopeKey, create = false) {
    let row = collection.get(channel, scopeKey);
    const mirror = scopeByIdentity.get(channel, scopeKey);
    if (!row && create) {
      // A second, collection-sized identity prevents silently replacing a lost
      // collection map while its indexed documents still exist. This detects
      // a broken invariant; it is not a promise to diagnose arbitrary edits to
      // multiple independent rows or to repair corrupt data during reads.
      if (mirror) throw corrupt();
      insertCollection.run(channel, scopeKey); row = collection.get(channel, scopeKey);
    }
    if (row) {
      if (row.channel !== channel || row.scope_key !== scopeKey || !Number.isSafeInteger(row.collection_id)
        || row.collection_id < 1 || !Number.isSafeInteger(row.next_doc_num) || row.next_doc_num < 1
        || (mirror && mirror.collection_id !== row.collection_id)) throw corrupt();
      const reverse = scopeCounts.get(row.collection_id);
      if (reverse && (reverse.channel !== channel || reverse.scope_key !== scopeKey)) throw corrupt();
    }
    return row;
  }
  function mappedNumber(group, id, create = false) {
    let key = keyById.get(group.collection_id, id);
    const mirror = documentById.get(group.collection_id, id);
    if (mirror && (!key || key.doc_num !== mirror.doc_num || key.id !== mirror.id)) throw corrupt();
    if (key) {
      const indexed = document.get(group.collection_id, key.doc_num);
      if (indexed && indexed.id !== key.id) throw corrupt();
    }
    if (!key && create) {
      const next = group.next_doc_num;
      if (next >= Number.MAX_SAFE_INTEGER || keyByNumber.get(group.collection_id, next)
        || document.get(group.collection_id, next) || documentTermSentinel.get(group.collection_id, next)) throw corrupt();
      if (advanceNumber.run(next + 1, group.collection_id, next).changes !== 1) throw corrupt();
      insertKey.run(group.collection_id, next, id); key = { doc_num: next, id }; group.next_doc_num++;
    }
    if (key && (key.id !== id || !Number.isSafeInteger(key.doc_num) || key.doc_num < 1 || key.doc_num >= group.next_doc_num)) throw corrupt();
    return key?.doc_num;
  }
  function mappedDocument(collectionId, number) {
    const key = keyByNumber.get(collectionId, number), row = document.get(collectionId, number);
    if (!key || !row || key.id !== row.id) throw corrupt();
    try { string(key.id, 256); } catch { throw corrupt(); }
    return { id: key.id, row };
  }
  function previous(collectionId, number, id) {
    const row = document.get(collectionId, number);
    if (!row) {
      if (documentTermSentinel.get(collectionId, number)) throw corrupt();
      return null;
    }
    if (row.id !== id) throw corrupt();
    const terms = documentTerms.all(collectionId, number);
    if (terms.length !== row.term_count || terms.length > MAX_DOCUMENT_TERMS || terms.some(term => term.revision !== row.revision
      || term.recallable !== row.recallable || term.updated_ms !== row.updated_ms)) throw corrupt();
    return { row, terms };
  }
  function adjust(group, tokens, recallable, pinned, delta) {
    const collectionId = group.collection_id;
    const old = counts(scopeCounts.get(collectionId));
    const next = [old.documents + delta, old.recallable_documents + delta * recallable, (old.core_documents || 0) + delta * recallable * pinned];
    if (next.some(n => !Number.isSafeInteger(n) || n < 0) || next[1] > next[0] || next[2] > next[1]) throw corrupt();
    if (!next[0]) removeScope.run(collectionId);
    else writeScope.run(collectionId, group.channel, group.scope_key, ...next);
    for (const token of tokens) {
      const entry = counts(frequency.get(collectionId, token));
      const total = entry.documents + delta, live = entry.recallable_documents + delta * recallable;
      if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(live) || live < 0 || live > total) throw corrupt();
      if (!total) removeFrequency.run(collectionId, token);
      else writeFrequency.run(collectionId, token, total, live);
    }
  }
  function erase(group, number, old) {
    const collectionId = group.collection_id;
    adjust(group, old.terms.map(term => term.token), old.row.recallable, old.row.pinned, -1);
    removePostings.run(collectionId, number);
    removeDocument.run(collectionId, number);
  }
  function progress(channel) {
    const row = getBuild.get(channelOf(channel)); if (!row) throw corrupt();
    return { state: row.state, scopeKey: row.scope_key, id: row.id };
  }
  return {
    reset,
    // Only valid during the final canonical sweep of a freshly cleared
    // explicit reset. Canonical writes update/delete their own derived rows
    // transactionally as usual during both key and sweep phases.
    hasCurrentDocument({ channel, scopeKey, id, revision, recallable, pinned, updatedAt }) {
      const row = currentDocument.get(id, channel, scopeKey);
      return !!row && row.revision === revision && row.recallable === Number(recallable)
        && row.pinned === Number(pinned) && row.updated_ms === Date.parse(updatedAt);
    },
    replace(input) {
      const value = identity(input), revision = integer(input.revision, 1);
      if (typeof input.recallable !== 'boolean' || (input.pinned !== undefined && typeof input.pinned !== 'boolean')
        || typeof input.updatedAt !== 'string' || !Number.isFinite(Date.parse(input.updatedAt))
        || new Date(input.updatedAt).toISOString() !== input.updatedAt || !Array.isArray(input.tokens)
        || input.tokens.length > MAX_DOCUMENT_TERMS) throw fail();
      let characters = 0;
      const tokens = [...new Set(input.tokens.map(token => {
        string(token, MAX_TOKEN_CHARS); if (/\s/u.test(token)) throw fail();
        characters += token.length; if (characters > MAX_DOCUMENT_TOKEN_CHARS) throw fail(); return token;
      }))].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const updatedMs = Date.parse(input.updatedAt);
      if (!Number.isSafeInteger(updatedMs) || Math.abs(updatedMs) > MAX_TIME) throw fail();
      const group = getCollection(value.channel, value.scopeKey, true), number = mappedNumber(group, value.id, true);
      const collectionId = group.collection_id, recallable = Number(input.recallable), pinned = Number(input.pinned ?? false);
      const old = previous(collectionId, number, value.id);
      if (old && old.row.revision > revision) throw fail('MEMORY_RETRIEVAL_CONFLICT');
      if (old && old.row.revision === revision && old.row.recallable === recallable && old.row.pinned === pinned
        && old.row.updated_ms === updatedMs && JSON.stringify(old.terms.map(term => term.token)) === JSON.stringify(tokens)) return { indexed: false, terms: tokens.length };
      if (old) erase(group, number, old);
      insertDocument.run(collectionId, number, value.id, revision, recallable, updatedMs, pinned, tokens.length);
      for (const token of tokens) insertPosting.run(collectionId, number, token, revision, recallable, updatedMs);
      adjust(group, tokens, recallable, pinned, 1);
      return { indexed: true, terms: tokens.length };
    },
    remove(input) {
      const value = identity(input), group = getCollection(value.channel, value.scopeKey);
      if (!group) return { removed: false };
      const number = mappedNumber(group, value.id);
      if (number === undefined) return { removed: false };
      const old = previous(group.collection_id, number, value.id);
      if (!old) return { removed: false };
      erase(group, number, old); return { removed: true };
    },
    search({ channel, scopeKey, query, includeCompleted = false } = {}) {
      channel = channelOf(channel); scopeKey = string(scopeKey);
      if (typeof query !== 'string' || query.length > 16384 || typeof includeCompleted !== 'boolean') throw fail();
      const terms = matchQuery(query) ? tokenize(query, { query: true }) : [];
      const selected = terms.length > TERM_LIMIT ? [...terms.slice(0, 64), ...terms.slice(-64)] : terms;
      const retrieval = { version: 1, strategy: 'bounded-postings', channel, postingBudget: POSTING_LIMIT,
        scannedPostings: 0, returnedPostings: 0, cursorProbes: 0, exhaustionProbes: 0,
        totalQueryTerms: terms.length, selectedQueryTerms: selected.length, visitedTerms: 0,
        queryTermsTruncated: terms.length > TERM_LIMIT, candidateLimit: CANDIDATE_LIMIT, candidateLimitReached: false,
        scanBudgetReached: false, candidateScanComplete: true, indexComplete: progress(channel).state === 'ready', historyComplete: false };
      if (reset.clearing()) return { candidates: [], retrieval: { ...retrieval, candidateScanComplete: false, indexComplete: false, reason: 'index_clearing' } };
      const group = getCollection(channel, scopeKey);
      // An absent identity map cannot prove a scope has no canonical records.
      // The parent may confirm an actually empty scope with a bounded canonical
      // existence check in this same read transaction. Never allocate on read.
      if (!group) return { candidates: [], retrieval: { ...retrieval, indexComplete: false, reason: 'collection_unmapped' } };
      if (!selected.length) return { candidates: [], retrieval: { ...retrieval, reason: 'no_query_subject' } };
      const collectionId = group.collection_id, scope = counts(scopeCounts.get(collectionId));
      const totalDocuments = includeCompleted ? scope.documents : scope.recallable_documents;
      const plans = selected.map((token, order) => {
        const count = counts(frequency.get(collectionId, token));
        if (count.documents > scope.documents || count.recallable_documents > scope.recallable_documents) throw corrupt();
        const lanes = [{ recallable: 1, expected: count.recallable_documents }, ...(includeCompleted ? [{ recallable: 0, expected: count.documents - count.recallable_documents }] : [])]
          .map(lane => ({ ...lane, read: 0, cursor: null, complete: false }));
        const expected = lanes.reduce((sum, lane) => sum + lane.expected, 0);
        return { token, order, expected, lanes, read: 0, visited: false, weight: Math.log1p((totalDocuments + 1) / (expected + 1)) };
      }).sort((a, b) => a.expected - b.expected || a.order - b.order);
      const found = new Map();
      let overflow = false, budgetStopped = false;
      const complete = plan => plan.lanes.every(lane => lane.complete);
      function visit(plan) {
        if (complete(plan) || plan.read >= PER_TERM_LIMIT) return;
        let allowance = Math.min(PAGE_SIZE, POSTING_LIMIT - retrieval.scannedPostings);
        const lanes = plan.lanes.filter(lane => !lane.complete);
        for (let index = 0; index < lanes.length && allowance > 0 && !overflow; index++) {
          const lane = lanes[index], probe = lane.cursor ? 1 : 0;
          // SQLite seeks the full five-column key, but may inspect the cursor
          // itself before enforcing strict '<'. Charge that bounded probe too;
          // a row returned solely to discover candidate overflow is also paid.
          // Reserve and charge one possible end-of-range probe on every SQL
          // read, including an empty LIMIT 1. Frequency is only a scheduling
          // hint: even expected=0 must be checked against the real postings.
          const count = Math.min(Math.max(0, Math.floor(allowance / (lanes.length - index)) - probe - 1),
            lane.expected - lane.read + 1, PER_TERM_LIMIT - plan.read);
          if (!count) continue;
          const args = [collectionId, plan.token, lane.recallable];
          const rows = lane.cursor ? nextPage.all(...args, lane.cursor.updated_ms, lane.cursor.doc_num, count) : firstPage.all(...args, count);
          plan.visited = true;
          retrieval.scannedPostings += rows.length + probe + 1; retrieval.returnedPostings += rows.length;
          retrieval.cursorProbes += probe; retrieval.exhaustionProbes++;
          plan.read += rows.length; lane.read += rows.length; allowance -= rows.length + probe + 1;
          const exhausted = rows.length < count;
          if (lane.read > lane.expected || (exhausted && lane.read !== lane.expected)) throw corrupt();
          lane.complete = exhausted;
          if (rows.length) lane.cursor = rows.at(-1);
          for (const row of rows) {
            const existing = found.get(row.doc_num);
            if (!existing && found.size === CANDIDATE_LIMIT) { overflow = true; break; }
            if (existing && (existing.revision !== row.revision || existing.updatedMs !== row.updated_ms || existing.recallable !== row.recallable)) throw corrupt();
            if (existing) existing.score += plan.weight;
            else found.set(row.doc_num, { number: row.doc_num, revision: row.revision, score: plan.weight, updatedMs: row.updated_ms, recallable: row.recallable });
          }
        }
      }
      while (!overflow && retrieval.scannedPostings < POSTING_LIMIT) {
        const pending = plans.filter(plan => !complete(plan) && plan.read < PER_TERM_LIMIT);
        if (!pending.length) break;
        const before = retrieval.scannedPostings;
        for (const plan of pending) {
          visit(plan);
          if (overflow || retrieval.scannedPostings === POSTING_LIMIT) break;
        }
        if (before === retrieval.scannedPostings) { budgetStopped = true; break; }
      }
      retrieval.visitedTerms = plans.filter(plan => plan.visited).length;
      retrieval.candidateLimitReached = overflow;
      retrieval.candidateScanComplete = !overflow && plans.every(complete);
      retrieval.scanBudgetReached = (retrieval.scannedPostings === POSTING_LIMIT || budgetStopped) && !retrieval.candidateScanComplete;
      // Equal-score/time ties use stable numeric document identity, not the
      // former canonical string-ID order. Rebuilding cannot change that tie.
      const candidates = [...found.values()].sort((a, b) => b.score - a.score
        || (a.updatedMs === b.updatedMs ? a.number - b.number : a.updatedMs > b.updatedMs ? -1 : 1))
        .map(row => {
          const { id, row: indexed } = mappedDocument(collectionId, row.number);
          if (!indexed || indexed.revision !== row.revision || indexed.updated_ms !== row.updatedMs
            || indexed.recallable !== row.recallable) throw corrupt();
          return { id, revision: row.revision, score: row.score };
        });
      return { candidates, retrieval };
    },
    core({ scopeKey, limit = 20 } = {}) {
      scopeKey = string(scopeKey); limit = integer(limit, 0, 20);
      if (reset.clearing()) return { candidates: [], total: 0, indexComplete: false, reason: 'index_clearing' };
      const group = getCollection('memory', scopeKey);
      if (!group) return { candidates: [], total: 0, indexComplete: false, reason: 'collection_unmapped' };
      const total = counts(scopeCounts.get(group.collection_id)).core_documents;
      const rows = coreRows.all(group.collection_id, limit);
      if (rows.length !== Math.min(total, limit)) throw corrupt();
      const candidates = rows.map(row => {
        const mapped = mappedDocument(group.collection_id, row.doc_num);
        if (mapped.row.revision !== row.revision || !mapped.row.pinned || !mapped.row.recallable) throw corrupt();
        return { id: mapped.id, revision: row.revision };
      });
      return { candidates, total };
    },
    progress,
    resetScope(channel, scopeKey) {
      channel = channelOf(channel); scopeKey = string(scopeKey);
      // The parent must repopulate this scope before committing its explicit
      // repair transaction. Other scopes and the global build cursor survive.
      const group = getCollection(channel, scopeKey);
      if (group) for (const table of ['postings', 'documents', 'frequencies', 'scopes'])
        db.prepare(`DELETE FROM memory_retrieval_${table} WHERE collection_id=?`).run(group.collection_id);
      return { reset: true };
    },
    resetBuild(channel) {
      channel = channelOf(channel);
      // Explicit repair only. Search never invokes this potentially large
      // channel-wide deletion; canonical memories and evidence are untouched.
      // Keep collections/keys (identity only) and their allocation cursors so
      // normal rebuilds preserve numeric tie order and never reuse an identity.
      for (const table of ['postings', 'documents', 'frequencies', 'scopes'])
        db.prepare(`DELETE FROM memory_retrieval_${table} WHERE collection_id IN
          (SELECT collection_id FROM memory_retrieval_collections WHERE channel=?)`).run(channel);
      db.prepare("UPDATE memory_retrieval_builds SET state='building',scope_key=NULL,id=NULL WHERE channel=?").run(channel);
      return progress(channel);
    },
    advanceBuild(channel, { scopeKey, id, complete = false } = {}) {
      channel = channelOf(channel);
      if (typeof complete !== 'boolean') throw fail();
      const prior = progress(channel);
      if (scopeKey == null && id == null && complete) { scopeKey = prior.scopeKey; id = prior.id; }
      else { scopeKey = string(scopeKey); id = string(id, 256); }
      if (prior.state === 'ready') return prior;
      if (prior.scopeKey !== null && db.prepare('SELECT (?,?)<(?,?) AS earlier').get(scopeKey, id, prior.scopeKey, prior.id).earlier) throw fail('MEMORY_RETRIEVAL_BUILD_CURSOR');
      db.prepare('UPDATE memory_retrieval_builds SET state=?,scope_key=?,id=? WHERE channel=?').run(complete ? 'ready' : 'building', scopeKey, id, channel);
      return progress(channel);
    },
  };
}
