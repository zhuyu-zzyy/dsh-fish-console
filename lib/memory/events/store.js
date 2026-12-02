import { createSourcePassages } from './source-passages.js';
import { createManualEventStore } from './manual-store.js';
import { explicitScopedUpdate, namesUpdateTopic, scopedUpdatePlan } from './scoped-update-v19.js';
import { reviewAllowsManualCorrectionV19 } from './manual-correction-v19.js';
import { createHash } from 'node:crypto';
import { tokenize } from '../tokenizer.js';
import { validateEventSchema } from './schema.js';
import { createEventInputV19 } from './input-v19.js';
import { canonicalEventJobInput } from './job-input.js';
import { normalizeEventPayloadV19, eventPayloadV19IsQuarantined } from './payload-v19.js';
import { validateEventReviewSchema } from './audit-schema.js';
import { createCandidateReviewBatch, validateCandidateReviewBatch, candidateReviewPage, candidateHasFailedReauditProtection,
  EVENT_REVIEW_HOST_REASONS, EVENT_REVIEW_ISOLATING_REASONS } from './audit-review.js';

const FACETS = ['date', 'time', 'notification', 'conditions', 'roles', 'references'];
const STATUSES = ['active', 'superseded', 'invalidated', 'deleted'];
const ISOLATING_REVIEW_REASONS = new Set(EVENT_REVIEW_ISOLATING_REASONS);
const DAY = 24 * 60 * 60 * 1000;
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const fail = (code = 'MEMORY_EVENT_INPUT') => Object.assign(new Error('Event memory operation refused'), { code });
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max = 1024) => { if (typeof value !== 'string' || !value || value.trim() !== value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw fail(); return value; };
const revision = value => { if (!Number.isSafeInteger(value) || value < 1) throw fail(); return value; };
const iso = value => { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw fail(); return value; };
const session = value => { value = text(value); return text(value.startsWith('session-') ? value.slice(8) : value); };
const ids = (value, max = 64, empty = false) => {
  if (!Array.isArray(value) || (!empty && !value.length) || value.length > max || new Set(value).size !== value.length) throw fail();
  return value.map(id => text(id)).sort();
};
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const placeholders = values => values.map(() => '?').join(',');
const paging = (limit = 50, offset = 0) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw fail();
  return { limit, offset };
};

function payload(value) {
  if (value?.version === 19) {
    try { return normalizeEventPayloadV19(value); } catch { throw fail('MEMORY_EVENT_STORE_CORRUPT'); }
  }
  if (!exact(value, ['kind', 'anchorIds', 'memberIds', 'facets']) || !['event', 'standalone'].includes(value.kind)
    || !exact(value.facets, FACETS)) throw fail('MEMORY_EVENT_STORE_CORRUPT');
  const memberIds = ids(value.memberIds), anchorIds = ids(value.anchorIds);
  const facets = Object.fromEntries(FACETS.map(f => [f, ids(value.facets[f], 64, true)]));
  if ([...memberIds, ...anchorIds, ...Object.values(facets).flat()].some(id => !/^ec_[a-f0-9]{64}$/u.test(id))
    || [...anchorIds, ...Object.values(facets).flat()].some(id => !memberIds.includes(id))) throw fail('MEMORY_EVENT_STORE_CORRUPT');
  return { kind: value.kind, anchorIds, memberIds, facets };
}
const quarantinedPayload = value => value?.version === 19 && eventPayloadV19IsQuarantined(value);
function readPayload(json) {
  if (json === null) return null;
  let value; try { value = JSON.parse(json); } catch { throw fail('MEMORY_EVENT_STORE_CORRUPT'); }
  const checked = payload(value); if (!equal(checked, value)) throw fail('MEMORY_EVENT_STORE_CORRUPT'); return checked;
}

/**
 * A child of the existing Worker-owned store. Parent owns SQLite, transactions,
 * schema version, authorization normalization and connection lifetime. Model
 * output can reach this module only through an injected validating contract.
 */
export function createEventStore({ db, transaction, assertOpen, scopeKey, sessionPermits, validateMemory, prepareSources, retrievalIndex,
  retainedShutdownSources, enableSourcePassages=false,
  now = () => new Date().toISOString() } = {}) {
  if (!db || !retrievalIndex || [transaction, assertOpen, scopeKey, sessionPermits, validateMemory, prepareSources, now].some(fn => typeof fn !== 'function')) {
    throw fail('MEMORY_EVENT_CONTRACT_REQUIRED');
  }
  validateEventSchema(db, { legacyEventFts: false });
  validateEventReviewSchema(db);
  const infoFor = value => { assertOpen(); const info = scopeKey(value);
    if (!info || typeof info.key !== 'string' || !info.key || !info.scope) throw fail('MEMORY_EVENT_AUTHORIZATION'); return info; };
  const authorize = (info, sessionId) => { if (sessionPermits(info.scope, info.key, sessionId) !== true) throw fail('MEMORY_EVENT_AUTHORIZATION'); };
  const sourceRow = (info, id) => db.prepare('SELECT * FROM event_sources WHERE scope_key=? AND source_id=?').get(info.key, id);
  function positionRow(info, source) {
    const row = db.prepare('SELECT * FROM event_source_positions WHERE scope_key=? AND source_id=? AND session_id=?')
      .get(info.key, source.source_id, source.session_id);
    if (!row || row.role !== 'user') throw fail('MEMORY_EVENT_SOURCE_METADATA');
    return row;
  }
  const clauseRow = (info, id) => db.prepare('SELECT * FROM event_clauses WHERE scope_key=? AND clause_id=?').get(info.key, id);
  const candidateRow = (info, id) => db.prepare('SELECT * FROM event_candidates WHERE scope_key=? AND id=?').get(info.key, text(id));
  const eventRow = (info, id) => db.prepare('SELECT * FROM events WHERE scope_key=? AND id=?').get(info.key, text(id));
  const requireRow = row => { if (!row) throw fail('MEMORY_NOT_FOUND'); return row; };
  const compare = (row, expected) => { requireRow(row); if (row.revision !== revision(expected)) throw fail('MEMORY_CONFLICT'); return row; };
  const currentRevision = (info, row) => requireRow(db.prepare('SELECT * FROM event_revisions WHERE scope_key=? AND event_id=? AND revision=?').get(info.key, row.id, row.revision));
  function validClause(info, id, checkFence = false) {
    const clause = requireRow(clauseRow(info, id)), source = requireRow(sourceRow(info, clause.source_id));
    if (clause.state !== 'active' || source.state !== 'active') throw fail('MEMORY_EVENT_SOURCE_DELETED');
    if (!clause.text || hash(clause.text) !== clause.text_hash || clause.text.length !== clause.end - clause.start
      || clause.end > source.text_length) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    if (db.prepare('SELECT 1 FROM event_source_tombstones WHERE scope_key=? AND source_id=? AND start<? AND end>? LIMIT 1')
      .get(info.key, source.source_id, clause.end, clause.start)) throw fail('MEMORY_EVENT_SOURCE_DELETED');
    if (checkFence) authorize(info, source.session_id);
    return { clause, source };
  }
  const sourcePassages=enableSourcePassages ? createSourcePassages({db,validClause,sessionPermits}) : null;
  function evidence(info, data, checkFence = true) {
    if (!data) return [];
    return data.memberIds.map(id => {
      const { clause, source } = validClause(info, id, checkFence);
      return { id, sourceId: source.source_id, sourceMessageId: source.message_id, sessionId: source.session_id,
        speaker: source.speaker, recordedAt: source.recorded_at, start: clause.start, end: clause.end,
        quote: clause.text, revision: clause.revision, sourceRevision: source.revision,
        ...(manualStore.manualSource(info, source.source_id) ? { origin: 'manual', entryChannel: 'operator-console',
          enteredAt: manualStore.manualSource(info, source.source_id).entered_at, disposition: manualStore.manualSource(info, source.source_id).disposition } : {}) };
    }).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.sourceId.localeCompare(b.sourceId) || a.start - b.start);
  }
  function candidateRecord(info, row) {
    requireRow(row); const data = readPayload(row.payload_json);
    if (data && (data.kind !== row.kind || hash(data) !== row.fingerprint)) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const itemReview=sourcePassages?.review(info.key,row.id);
    return { id: row.id, revision: row.revision, status: row.status, kind: row.kind, createdAt: row.created_at,
      ...(itemReview?.facts ? {aggregateStatus:itemReview.aggregateStatus,entityStatus:itemReview.entityStatus,itemReview} : {}),
      eventId: row.event_id, fingerprint: row.fingerprint, auditCode: row.audit_code, auditSummary: reviewSummary(info, row),
      payload: data, clauses: evidence(info, data), fullHistory: false };
  }
  function reviewLink(info, candidate) {
    return db.prepare(`SELECT r.*,b.state AS batch_state,b.content_hash,b.version AS batch_version
      FROM event_candidate_reviews r LEFT JOIN event_review_batches b ON b.id=r.batch_id AND b.scope_key=r.scope_key
      WHERE r.scope_key=? AND r.candidate_id=?`).get(info.key, candidate.id);
  }
  function reviewSummary(info, candidate) {
    const link = reviewLink(info, candidate); if (!link) return null;
    let reasons;
    try { reasons = JSON.parse(link.host_reasons_json); } catch { throw fail('MEMORY_EVENT_STORE_CORRUPT'); }
    if (link.batch_version !== 1 || !['active','removed'].includes(link.batch_state) || !Array.isArray(reasons)
      || reasons.length > 16 || new Set(reasons).size !== reasons.length || reasons.some(reason => !EVENT_REVIEW_HOST_REASONS.includes(reason))) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    return { version: 1, available: link.batch_state === 'active', issueCount: link.issue_count, hostReasons: reasons };
  }
  function candidateIsGuarded(info, candidate) {
    // Fixed reasons outlive deletion of the review prose. Neither availability
    // nor historical issueCount determines whether the current event is safe.
    return reviewSummary(info, candidate)?.hostReasons.some(reason => ISOLATING_REVIEW_REASONS.has(reason)) === true;
  }
  function eventGuardReasons(info, row) {
    const origin = db.prepare('SELECT candidate_id,change_kind,status FROM event_revisions WHERE event_id=? AND revision=1 AND scope_key=?').get(row.id, info.key);
    if (!origin || origin.status !== 'active') throw fail('MEMORY_EVENT_STORE_CORRUPT');
    let reasons = [];
    if (origin.change_kind === 'approved' && origin.candidate_id) {
      const candidate = candidateRow(info, origin.candidate_id);
      if (!candidate || candidate.event_id !== row.id) throw fail('MEMORY_EVENT_STORE_CORRUPT');
      reasons = reviewSummary(info, candidate)?.hostReasons || [];
    } else if (origin.change_kind === 'manual-approved' && !origin.candidate_id) {
      if (manualStore.guard(info, row, 1)) reasons = ['audit_uncertain'];
    } else throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const latestManual = db.prepare("SELECT revision FROM event_revisions WHERE scope_key=? AND event_id=? AND change_kind='manual-evidence' ORDER BY revision DESC LIMIT 1").get(info.key, row.id);
    if (latestManual && manualStore.guard(info, row, latestManual.revision)) reasons = [...new Set([...reasons, 'audit_uncertain'])];
    return reasons;
  }
  function eventIsGuarded(info, row) { return eventGuardReasons(info, row).some(reason => ISOLATING_REVIEW_REASONS.has(reason)); }
  function readReview(info, candidate, { auditLimit = 20, auditOffset = 0 } = {}) {
    if (!Number.isSafeInteger(auditLimit) || auditLimit < 1 || auditLimit > 20 || !Number.isSafeInteger(auditOffset) || auditOffset < 0) throw fail();
    const link = reviewLink(info, candidate); if (!link) {
      if (auditOffset) throw fail();
      return null;
    }
    if (auditOffset > link.issue_count) throw fail();
    if (link.batch_state === 'removed') return { version: 1, available: false, totalIssues: link.issue_count,
      offset: auditOffset, limit: auditLimit, issues: [], clauses: [] };
    const saved = db.prepare('SELECT payload_json FROM event_review_batches WHERE scope_key=? AND id=?').get(info.key, link.batch_id);
    let content;
    try {
      content = JSON.parse(saved.payload_json);
      if (hash(content) !== link.content_hash) throw fail();
      content = validateCandidateReviewBatch(content);
      const storedClauses = db.prepare('SELECT clause_id FROM event_review_batch_clauses WHERE scope_key=? AND batch_id=? ORDER BY clause_id')
        .all(info.key, link.batch_id).map(row => row.clause_id);
      if (!equal(storedClauses, [...content.clauses].sort())) throw fail();
    } catch { throw fail('MEMORY_EVENT_STORE_CORRUPT'); }
    const page = candidateReviewPage(content, link.event_slot, { offset: auditOffset, limit: auditLimit });
    if (page.totalIssues !== link.issue_count || !equal(content.hostReasons[link.event_slot], JSON.parse(link.host_reasons_json))) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    // Even a reason without a quote can repeat any part of the input window.
    // Every source must still exist and be authorized before returning prose.
    for (const id of content.clauses) validClause(info, id, true);
    return { version: 1, ...(Object.hasOwn(page, 'auditFormat') ? { auditFormat: page.auditFormat } : {}),
      available: true, totalIssues: page.totalIssues, offset: page.offset, limit: page.limit,
      issues: page.issues, clauses: evidence(info, { memberIds: page.clauseIds }, true) };
  }
  function manualCorrectionReview(info, candidate, data) {
    if (candidate.status !== 'quarantined' || candidate.audit_code !== 'UNCERTAIN'
      || data.version !== 19 || quarantinedPayload(data)) return null;
    const link = reviewLink(info, candidate);
    if (!link || link.batch_state !== 'active') return null;
    // readReview checks the stored hash/slot/host reasons and authorization of
    // EVERY original review clause. Then inspect the complete validated batch,
    // not the first displayed page or a reason-text interpretation.
    const page = readReview(info, candidate, { auditLimit: 1 });
    if (!page?.available || !page.totalIssues) return null;
    const saved = db.prepare('SELECT payload_json FROM event_review_batches WHERE scope_key=? AND id=?').get(info.key, link.batch_id);
    const content = validateCandidateReviewBatch(JSON.parse(saved.payload_json));
    const members = content.phases[content.currentPhase].events[link.event_slot].members.map(index => content.clauses[index]);
    if (!equal([...members].sort(), [...data.memberIds].sort())) return null;
    // The optional ownership matrix is a review witness, not permission to
    // relabel this candidate. Bind its current row to the actual payload.
    if (Object.hasOwn(content, 'assertionOwners')) {
      const assertions = content.assertionOwners[content.currentPhase][link.event_slot].map(index => content.clauses[index]);
      if (!equal([...assertions].sort(), [...data.assertionIds].sort())) return null;
    }
    if (!reviewAllowsManualCorrectionV19(content, link.event_slot)) return null;
    return { candidateId: candidate.id, reviewHash: link.content_hash };
  }
  function eventRecord(info, row, saved) {
    requireRow(row); saved ||= currentRevision(info, row); const data = readPayload(saved.payload_json);
    if (!['event', 'standalone'].includes(saved.kind) || (saved.revision === row.revision && saved.kind !== row.kind)
      || (data && (data.kind !== saved.kind || hash([data, saved.task_status]) !== saved.fingerprint))) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    if ((saved.status === 'active' && quarantinedPayload(data)) || (data && eventIsGuarded(info, row))) throw fail('MEMORY_EVENT_QUARANTINED');
    const replacements = db.prepare('SELECT to_event_id AS eventId,to_revision AS revision FROM event_replacement_links WHERE scope_key=? AND from_event_id=? AND from_revision=? ORDER BY to_event_id,to_revision').all(info.key, row.id, saved.revision);
    return { ...(replacements.length ? { replacements } : {}), id: row.id, revision: saved.revision, kind: saved.kind, status: saved.status, taskStatus: saved.task_status,
      createdAt: row.created_at, recordedAt: saved.recorded_at, changeKind: saved.change_kind, replacedBy: saved.replaced_by,
      fingerprint: saved.fingerprint, payload: data, clauses: evidence(info, data), fullHistory: false };
  }
  function appendSources(info, sources, sourceSessionId, sourceMetadata, allowCreate = false) {
    const sessionId = session(sourceSessionId); authorize(info, sessionId);
    const prepared = prepareSources({ sources });
    if (!prepared || !Array.isArray(prepared.sources) || !prepared.sources.length || prepared.sources.length > 32
      || !Array.isArray(prepared.segments) || !prepared.segments.length || prepared.segments.length > 64) throw fail('MEMORY_EVENT_INPUT');
    const metadata = new Map();
    if (allowCreate) {
      if (!Array.isArray(sourceMetadata) || sourceMetadata.length !== prepared.sources.length) throw fail('MEMORY_EVENT_SOURCE_METADATA');
      for (const entry of sourceMetadata) {
        if (!exact(entry, ['sourceId', 'sequence', 'turnId', 'role']) || entry.role !== 'user'
          || !Number.isSafeInteger(entry.sequence) || entry.sequence < 0 || metadata.has(entry.sourceId)
          || !prepared.sources.some(source => source.id === entry.sourceId)) throw fail('MEMORY_EVENT_SOURCE_METADATA');
        text(entry.turnId, 256); metadata.set(entry.sourceId, entry);
      }
    }
    const sourceMap = new Map(), clauseMap = new Map();
    for (const source of prepared.sources) {
      const sourceId = 'es_' + hash([info.key, sessionId, source.id]);
      const digest = hash({ text: source.text, speaker: source.speaker, recordedAt: source.recordedAt });
      if (typeof source.text !== 'string' || !source.text.length || source.text.length > 16000) throw fail();
      const existing = sourceRow(info, sourceId);
      if (existing?.state === 'deleted' || db.prepare('SELECT 1 FROM event_source_tombstones WHERE scope_key=? AND source_id=? LIMIT 1').get(info.key, sourceId)) {
        throw fail('MEMORY_EVENT_SOURCE_DELETED');
      }
      if (existing && (existing.content_hash !== digest || existing.session_id !== sessionId || existing.message_id !== source.id)) throw fail('MEMORY_SOURCE_CONFLICT');
      if (!existing && !allowCreate) throw fail('MEMORY_EVENT_SOURCE_NOT_BUFFERED');
      if (!existing) {
        const supplied = metadata.get(source.id), at = iso(now()), expires = new Date(Date.parse(at) + DAY).toISOString();
        if (db.prepare('SELECT 1 FROM event_source_positions WHERE scope_key=? AND session_id=? AND sequence=?').get(info.key, sessionId, supplied.sequence)) throw fail('MEMORY_SOURCE_CONFLICT');
        db.prepare('INSERT INTO event_sources VALUES (?,?,?,?,?,?,?,?,1,\'active\')')
          .run(sourceId, info.key, sessionId, text(source.id, 128), text(source.speaker, 128), source.recordedAt, digest, source.text.length);
        db.prepare('INSERT INTO event_source_positions VALUES (?,?,?,?,?,?,?,?)')
          .run(sourceId, info.key, sessionId, supplied.sequence, supplied.turnId, supplied.role, at, expires);
      }
      if (existing) {
        const position = positionRow(info, existing), supplied = metadata.get(source.id);
        if (supplied && (position.sequence !== supplied.sequence || position.turn_id !== supplied.turnId || position.role !== supplied.role)) throw fail('MEMORY_SOURCE_CONFLICT');
        const storedRanges = db.prepare('SELECT start,end FROM event_clauses WHERE scope_key=? AND source_id=? ORDER BY start LIMIT 65').all(info.key, sourceId);
        const suppliedRanges = prepared.segments.filter(segment => segment.sourceId === source.id)
          .map(({ start, end }) => ({ start, end })).sort((a, b) => a.start - b.start);
        if (!equal(storedRanges, suppliedRanges)) throw fail('MEMORY_SOURCE_CONFLICT');
      }
      sourceMap.set(source.id, { sourceId, contentHash: digest, original: source });
    }
    const coverage = new Map(prepared.sources.map(s => [s.id, []]));
    for (const segment of prepared.segments) {
      const source = sourceMap.get(segment.sourceId);
      if (!source || !Number.isSafeInteger(segment.start) || !Number.isSafeInteger(segment.end) || segment.start < 0 || segment.end <= segment.start
        || source.original.text.slice(segment.start, segment.end) !== segment.quote) throw fail();
      coverage.get(segment.sourceId).push(segment);
      const id = 'ec_' + hash([source.sourceId, source.contentHash, segment.start, segment.end]), digest = hash(segment.quote), existing = clauseRow(info, id);
      if (existing && (existing.state !== 'active' || existing.text_hash !== digest || existing.text !== segment.quote)) throw fail('MEMORY_EVENT_SOURCE_DELETED');
      if (!existing) db.prepare('INSERT INTO event_clauses VALUES (?,?,?,?,?,?,?,1,\'active\')')
        .run(id, info.key, source.sourceId, segment.start, segment.end, segment.quote, digest);
      if (clauseMap.has(segment.id)) throw fail(); clauseMap.set(segment.id, id);
    }
    for (const [sourceId, list] of coverage) {
      let cursor = 0;
      for (const segment of list.sort((a, b) => a.start - b.start)) { if (segment.start !== cursor) throw fail(); cursor = segment.end; }
      if (cursor !== sourceMap.get(sourceId).original.text.length) throw fail();
    }
    return { prepared, sourceMap, clauseMap, sourceIds: [...sourceMap.values()].map(s => s.sourceId).sort(), clauseIds: [...clauseMap.values()].sort() };
  }
  function snapshotFor(info, { sourceIds, clauseIds }) {
    let selectedSources = sourceIds === undefined ? null : ids(sourceIds, 32), selectedClauses = clauseIds === undefined ? null : ids(clauseIds);
    if (!selectedSources && !selectedClauses) throw fail();
    if (!selectedClauses) selectedClauses = db.prepare(`SELECT clause_id FROM event_clauses WHERE scope_key=? AND source_id IN (${placeholders(selectedSources)}) AND state='active' ORDER BY clause_id LIMIT 65`)
      .all(info.key, ...selectedSources).map(row => row.clause_id);
    ids(selectedClauses);
    const clauses = selectedClauses.map(id => {
      const { clause, source } = validClause(info, id, true);
      if (selectedSources && !selectedSources.includes(source.source_id)) throw fail('MEMORY_EVENT_AUTHORIZATION');
      return { id, sourceId: clause.source_id, revision: clause.revision, textHash: clause.text_hash, start: clause.start, end: clause.end };
    }).sort((a, b) => a.id.localeCompare(b.id));
    selectedSources ||= [...new Set(clauses.map(c => c.sourceId))].sort();
    const sources = selectedSources.map(id => {
      const source = requireRow(sourceRow(info, id)); if (source.state !== 'active') throw fail('MEMORY_EVENT_SOURCE_DELETED');
      authorize(info, source.session_id);
      const position = positionRow(info, source);
      // Same snapshot shape as jobs; contentHash binds immutable body AND native
      // provenance. A turn/sequence/role change invalidates in-flight work.
      return { id, revision: source.revision, contentHash: hash([source.content_hash, position]), sessionId: source.session_id };
    }).sort((a, b) => a.id.localeCompare(b.id));
    return { version: 1, scopeKey: info.key, sources, clauses };
  }
  function verifySnapshot(info, snapshot) {
    if (!exact(snapshot, ['version', 'scopeKey', 'sources', 'clauses']) || snapshot.version !== 1 || snapshot.scopeKey !== info.key
      || !Array.isArray(snapshot.sources) || !Array.isArray(snapshot.clauses)) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
    const current = snapshotFor(info, { sourceIds: snapshot.sources.map(s => s?.id), clauseIds: snapshot.clauses.map(c => c?.id) });
    if (!equal(snapshot, current)) throw fail('MEMORY_EVENT_SOURCE_CHANGED'); return true;
  }
  // Internal job completion reader. Unlike a rolling window, this reads only
  // the exact immutable source/clause set reserved by the job. It never writes
  // source bodies, repairs gaps, or substitutes newer/nearby messages.
  function readSnapshotSources({ scope, sourceSessionId, snapshot }) {
    const info = infoFor(scope), sessionId = session(sourceSessionId); authorize(info, sessionId);
    verifySnapshot(info, snapshot);
    const rows = snapshot.sources.map(ref => {
      const source = requireRow(sourceRow(info, ref.id)), position = positionRow(info, source);
      if (source.session_id !== sessionId || source.source_id !== 'es_' + hash([info.key, sessionId, source.message_id])
        || !Number.isSafeInteger(source.text_length) || source.text_length < 1 || source.text_length > 6000
        || !Number.isSafeInteger(position.sequence) || position.sequence < 0 || !position.turn_id
        || db.prepare('SELECT 1 FROM event_source_tombstones WHERE scope_key=? AND source_id=? LIMIT 1').get(info.key, source.source_id)) {
        throw fail('MEMORY_EVENT_SOURCE_CHANGED');
      }
      return { source, position };
    }).sort((a, b) => a.position.sequence - b.position.sequence);
    if (rows.reduce((total, row) => total + row.source.text_length, 0) > 6000
      || new Set(rows.map(row => row.position.sequence)).size !== rows.length) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
    const sources = rows.map(({ source }) => {
      const parts = db.prepare('SELECT * FROM event_clauses WHERE scope_key=? AND source_id=? ORDER BY start LIMIT 65').all(info.key, source.source_id);
      const expectedIds = snapshot.clauses.filter(ref => ref.sourceId === source.source_id).map(ref => ref.id).sort();
      if (!equal(parts.map(part => part.clause_id).sort(), expectedIds)) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
      let cursor = 0, body = '';
      for (const part of parts) {
        if (part.state !== 'active' || part.start !== cursor || part.end <= part.start
          || part.text.length !== part.end - part.start || hash(part.text) !== part.text_hash
          || part.clause_id !== 'ec_' + hash([source.source_id, source.content_hash, part.start, part.end])) {
          throw fail('MEMORY_EVENT_SOURCE_CHANGED');
        }
        cursor = part.end; body += part.text;
      }
      if (cursor !== source.text_length || hash({ text: body, speaker: source.speaker, recordedAt: source.recorded_at }) !== source.content_hash) {
        throw fail('MEMORY_EVENT_SOURCE_CHANGED');
      }
      return { id: source.message_id, text: body, recordedAt: source.recorded_at, speaker: source.speaker };
    });
    const prepared = prepareSources({ sources });
    if (!equal(prepared.sources, sources) || prepared.segments.length !== snapshot.clauses.length) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
    const sourceMap = new Map(rows.map(({ source }) => [source.message_id, source]));
    const canonicalClauses = prepared.segments.map(segment => {
      const source = sourceMap.get(segment.sourceId);
      return { id: 'ec_' + hash([source.source_id, source.content_hash, segment.start, segment.end]),
        sourceId: source.source_id, start: segment.start, end: segment.end, textHash: hash(segment.quote) };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const snapshotClauses = snapshot.clauses.map(({ id, sourceId, start, end, textHash }) => ({ id, sourceId, start, end, textHash }));
    if (!equal(canonicalClauses, snapshotClauses)) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
    return prepared.sources;
  }
  function readJobInput({ scope, sourceSessionId, snapshot } = {}) {
    const info = infoFor(scope), sessionId = session(sourceSessionId); authorize(info, sessionId);
    const canonical = canonicalEventJobInput(snapshot, info.key, sessionId);
    if (canonical.version !== 2) throw fail('MEMORY_EVENT_JOB_INVALID');
    const sources = readSnapshotSources({ scope, sourceSessionId: sessionId, snapshot: canonical.evidence });
    // Persistent IDs and native sources have different canonical sort orders.
    // Resolve each focus identity through its own verified SQLite source row.
    const focusSourceIds = canonical.focusSourceIds.map(id => requireRow(sourceRow(info, id)).message_id);
    return createEventInputV19({ sources, focusSourceIds, window: canonical.window });
  }
  function stageInTransaction({ scope, memory, sourceSessionId, snapshot } = {}) {
    const info = infoFor(scope);
    let reviews=[];
    const checked = validateMemory(memory,sourcePassages && snapshot?.statementProtocol===4 ? {collectItems:value=>{reviews=value;}} : undefined);
    if (snapshot?.statementProtocol && checked.statementReview?.version !== snapshot.statementProtocol) throw fail('MEMORY_EVENT_INPUT');
    const v19 = checked?.version === 19, origin = v19 ? checked.input : checked, batch = v19 ? checked.batch : checked;
    if (!checked || ![18, 19].includes(checked.version) || checked.skipped !== false || checked.error !== null || !Array.isArray(batch?.events)
      || !Array.isArray(origin?.matters) || !Array.isArray(batch.readyEventIds) || !Array.isArray(batch.blockedMatterIds)
      || (v19 && !Array.isArray(batch.candidateEventIds))) throw fail('MEMORY_EVENT_INPUT');
    let evidenceSnapshot = snapshot;
    if (snapshot) {
      if (v19) {
        const trustedInput = readJobInput({ scope, sourceSessionId, snapshot });
        if (!equal(trustedInput, origin)) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
        evidenceSnapshot = canonicalEventJobInput(snapshot, info.key, session(sourceSessionId)).evidence;
      } else verifySnapshot(info, snapshot);
    }
    const input = appendSources(info, origin.sources, sourceSessionId);
    if (!equal(input.prepared.segments, origin.segments)) throw fail();
    const sourceSnapshot = snapshotFor(info, input);
    if (evidenceSnapshot && !equal(evidenceSnapshot, sourceSnapshot)) throw fail('MEMORY_EVENT_SOURCE_CHANGED');
    const byMatter = new Map(origin.matters.map(m => [m.id, m.segmentIds.map(id => {
      const clauseId = input.clauseMap.get(id); if (!clauseId) throw fail(); return clauseId;
    })]));
    const mapped = values => ids([...new Set(values.flatMap(id => { const mappedIds = byMatter.get(id); if (!mappedIds) throw fail(); return mappedIds; }))], 64, true);
    let reviewContent, reviewId;
    const currentReview = () => reviewContent ??= createCandidateReviewBatch({ version: checked.version, batch,
      mapMatter: mapped, matterIds: origin.matters.map(m => m.id) });
    const attachReview = (candidateId, eventSlot) => {
      if (!reviewId) {
        currentReview();
        const digest = hash(reviewContent); reviewId = 'er_' + hash([info.key, digest]);
        const prior = db.prepare('SELECT * FROM event_review_batches WHERE scope_key=? AND id=?').get(info.key, reviewId);
        if (prior && (prior.state !== 'active' || prior.payload_json !== JSON.stringify(reviewContent) || prior.content_hash !== digest)) throw fail('MEMORY_EVENT_SOURCE_DELETED');
        if (!prior) {
          db.prepare("INSERT INTO event_review_batches VALUES (?,?,1,?,?,'active',?)").run(reviewId, info.key, digest, JSON.stringify(reviewContent), now());
          for (const clauseId of reviewContent.clauses) {
            validClause(info, clauseId, true);
            db.prepare('INSERT INTO event_review_batch_clauses VALUES (?,?,?)').run(reviewId, info.key, clauseId);
          }
        }
      }
      const page = candidateReviewPage(reviewContent, eventSlot, { limit: 1 });
      db.prepare(`INSERT INTO event_candidate_reviews VALUES (?,?,?,?,?,?) ON CONFLICT(candidate_id) DO UPDATE SET
        batch_id=excluded.batch_id,event_slot=excluded.event_slot,host_reasons_json=excluded.host_reasons_json,issue_count=excluded.issue_count`)
        .run(candidateId, info.key, reviewId, eventSlot, JSON.stringify(reviewContent.hostReasons[eventSlot]), page.totalIssues);
    };
    const candidates = [];
    for (const [eventSlot, event] of batch.events.entries()) {
      // Old context events remain in the full reviewed plan for dependency
      // checks; they are never new quarantined candidates merely for appearing.
      if (v19 && !batch.candidateEventIds.includes(event.id)) continue;
      const base = { kind: event.kind, anchorIds: mapped(event.anchorIds),
        facets: Object.fromEntries(FACETS.map(f => [f, mapped(event.facets[f])])) };
      let data;
      if (v19) {
        const assertionIds = mapped(event.assertionIds), contextIds = mapped(event.contextIds), uncertainIds = mapped(event.uncertainIds);
        const dependencies = event.dependencies.flatMap(edge => mapped([edge.fromId]).flatMap(fromId =>
          mapped([edge.toId]).map(toId => ({ fromId, toId, kind: edge.kind }))));
        data = payload({ version: 19, ...base, assertionIds, contextIds, uncertainIds, dependencies,
          memberIds: [...assertionIds, ...contextIds, ...uncertainIds].sort() });
      } else data = payload({ kind: base.kind, anchorIds: base.anchorIds, memberIds: mapped(event.memberIds), facets: base.facets });
      const fingerprint = hash(data), anchorFingerprint = hash([data.kind, data.anchorIds]), id = 'ca_' + hash([info.key, fingerprint]);
      const safe = batch.readyEventIds.includes(event.id) && !event.memberIds.some(m => batch.blockedMatterIds.includes(m)) && !quarantinedPayload(data);
      const stagePassage=duplicate=>{
        if(sourcePassages && snapshot?.statementProtocol===4) sourcePassages.stage({info,checked,event,id,safe,byMatter,writer:sourceSessionId,
          batch:reviewLink(info,candidateRow(info,id))?.batch_id,duplicate,itemReview:reviews.find(r=>r.event===event.id)});
      };
      let existing = candidateRow(info, id);
      if (existing) {
        if (existing.status === 'pending' && !safe) {
          db.prepare("UPDATE event_candidates SET status='quarantined',audit_code='UNCERTAIN',revision=revision+1 WHERE scope_key=? AND id=?").run(info.key, id);
          attachReview(id, eventSlot);
          existing = candidateRow(info, id);
        } else if (['pending','quarantined'].includes(existing.status) && !reviewLink(info, existing)
          && (existing.status === 'pending' || !safe)) {
          // A legacy quarantine cannot acquire a reassuring new clean review.
          // Adding available evidence changes the operator's reviewed version.
          attachReview(id, eventSlot);
          db.prepare('UPDATE event_candidates SET revision=revision+1 WHERE scope_key=? AND id=?').run(info.key, id);
          existing = candidateRow(info, id);
        } else if (existing.status === 'quarantined' && !safe && Object.hasOwn(batch, 'failedReauditChecks')
          && candidateHasFailedReauditProtection(currentReview(), eventSlot) && manualCorrectionReview(info, existing, data)) {
          // Relink an earlier correctable quarantine to the new hard review.
          // Its former review remains immutable and the revision fences drafts.
          attachReview(id, eventSlot);
          db.prepare('UPDATE event_candidates SET revision=revision+1 WHERE scope_key=? AND id=?').run(info.key, id);
          existing = candidateRow(info, id);
        }
        stagePassage(true);
        candidates.push({ localEventId: event.id, ...candidateRecord(info, existing), duplicate: true }); continue;
      }
      db.prepare('INSERT INTO event_candidates VALUES (?,?,?,?,1,?,?,?,?,?,NULL)').run(id, info.key, fingerprint, anchorFingerprint,
        safe ? 'pending' : 'quarantined', data.kind, JSON.stringify(data), safe ? 'COMPLETE' : 'UNCERTAIN', now());
      for (const clauseId of data.memberIds) db.prepare('INSERT INTO event_candidate_clauses VALUES (?,?,?)').run(id, clauseId, info.key);
      attachReview(id, eventSlot);
      stagePassage(false);
      candidates.push({ localEventId: event.id, ...candidateRecord(info, candidateRow(info, id)), duplicate: false });
    }
    if (v19 && !origin.window.boundaryIncomplete && !origin.window.turnBoundaryIncomplete &&
      !origin.window.omittedCount && !origin.window.sequenceGaps.length) {
      for (const candidate of candidates) {
        if (!candidate.duplicate) suggestScopedUpdate(info, candidate);
      }
    }
    return { candidates, sourceIds: input.sourceIds, clauseIds: input.clauseIds, snapshot: v19 && snapshot ? canonicalEventJobInput(snapshot, info.key, session(sourceSessionId)) : sourceSnapshot,
      pending: candidates.filter(c => c.status === 'pending').length, quarantined: candidates.filter(c => c.status === 'quarantined').length };
  }
  function writeRevision(info, row, data, changeKind, candidateId = null) {
    const json = data ? JSON.stringify(data) : null;
    db.prepare(`INSERT INTO event_revisions(event_id,revision,scope_key,payload_json,change_kind,recorded_at,candidate_id,
      task_status,status,fingerprint,replaced_by,kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.revision, info.key, json, changeKind,
      row.updated_at, candidateId, row.task_status, row.status, row.fingerprint, row.replaced_by, row.kind);
    for (const clauseId of data?.memberIds || []) db.prepare('INSERT INTO event_revision_clauses VALUES (?,?,?,?)').run(row.id, row.revision, clauseId, info.key);
  }
  function wholeRecallAllowed(info,row) {
    if(!sourcePassages) return true;
    const origin=db.prepare('SELECT candidate_id FROM event_revisions WHERE scope_key=? AND event_id=? AND revision=1').get(info.key,row.id);
    return !origin?.candidate_id || sourcePassages.visibleWhole(info,origin.candidate_id);
  }
  function indexEvent(info, row, data) {
    if (retrievalIndex.reset?.clearing()) return;
    const reference = { channel: 'event', scopeKey: info.key, id: row.id };
    if (row.status !== 'active' || !data || quarantinedPayload(data) || eventIsGuarded(info, row) || !wholeRecallAllowed(info,row)) { retrievalIndex.remove(reference); return; }
    const tokens = new Set();
    for (const clause of evidence(info, data)) {
      for (const token of tokenize(clause.quote)) tokens.add(token);
    }
    retrievalIndex.replace({ ...reference, revision: row.revision, recallable: row.task_status === null || row.task_status === 'open',
      updatedAt: row.updated_at, tokens: [...tokens] });
  }
  function deletionPlan(info, target) {
    let selected, sourceTarget = null, eventTarget = null;
    if (target.kind === 'event') {
      eventTarget = compare(eventRow(info, target.id), target.expectedRevision);
      if (eventTarget.status === 'deleted') throw fail('MEMORY_CONFLICT');
      selected = db.prepare(`SELECT DISTINCT c.* FROM event_clauses c
        JOIN event_revision_clauses r ON r.clause_id=c.clause_id AND r.scope_key=c.scope_key
        WHERE c.scope_key=? AND r.event_id=? AND c.state='active' ORDER BY c.clause_id`).all(info.key, eventTarget.id);
    } else {
      sourceTarget = compare(sourceRow(info, text(target.sourceId)), target.expectedRevision);
      if (sourceTarget.state !== 'active') throw fail('MEMORY_CONFLICT');
      const start = target.start ?? 0, end = target.end ?? sourceTarget.text_length;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > sourceTarget.text_length) throw fail();
      target = { kind: 'source', sourceId: sourceTarget.source_id, expectedRevision: sourceTarget.revision, start, end };
      // An intersecting clause is removed whole. Never preserve a fragment that
      // could detach a negation or necessary condition from its event.
      selected = db.prepare(`SELECT * FROM event_clauses WHERE scope_key=? AND source_id=?
        AND state='active' AND start<? AND end>? ORDER BY clause_id`).all(info.key, sourceTarget.source_id, end, start);
      if (!selected.length) throw fail('MEMORY_CONFLICT');
    }
    selected = manualStore.expandDeletion(info, selected, target);
    const clauseIds = selected.map(c => c.clause_id), candidates = new Map(), versions = new Map(), affectedEvents = new Map();
    const reviewBatches = new Map(), reviewCandidates = new Map();
    for (const clauseId of clauseIds) {
      for (const row of db.prepare(`SELECT b.id,b.content_hash FROM event_review_batches b
        JOIN event_review_batch_clauses r ON r.batch_id=b.id AND r.scope_key=b.scope_key
        WHERE b.scope_key=? AND r.clause_id=? AND b.state='active'`).all(info.key, clauseId)) reviewBatches.set(row.id, row);
      for (const row of db.prepare(`SELECT c.id,c.revision,c.status FROM event_candidates c
        JOIN event_candidate_clauses r ON r.candidate_id=c.id AND r.scope_key=c.scope_key
        WHERE c.scope_key=? AND r.clause_id=? AND c.status IN ('pending','quarantined')`).all(info.key, clauseId)) candidates.set(row.id, row);
      for (const row of db.prepare(`SELECT r.event_id,r.revision FROM event_revision_clauses r
        WHERE r.scope_key=? AND r.clause_id=?`).all(info.key, clauseId)) {
        versions.set(`${row.event_id}:${row.revision}`, row);
        if (!affectedEvents.has(row.event_id)) {
          const event = requireRow(eventRow(info, row.event_id));
          affectedEvents.set(row.event_id, { id: event.id, revision: event.revision, status: event.status, removeCurrent: false });
        }
        const event = affectedEvents.get(row.event_id); if (row.revision === event.revision) event.removeCurrent = true;
      }
    }
    for (const batch of reviewBatches.values()) {
      for (const row of db.prepare(`SELECT c.id,c.revision,c.status FROM event_candidates c
        JOIN event_candidate_reviews r ON r.candidate_id=c.id AND r.scope_key=c.scope_key
        WHERE c.scope_key=? AND r.batch_id=?`).all(info.key, batch.id)) {
        reviewCandidates.set(row.id, row);
        if (['pending','quarantined'].includes(row.status)) candidates.set(row.id, row);
      }
    }
    if (eventTarget) {
      affectedEvents.set(eventTarget.id, { id: eventTarget.id, revision: eventTarget.revision, status: eventTarget.status, removeCurrent: true });
      for (const row of db.prepare('SELECT event_id,revision FROM event_revisions WHERE scope_key=? AND event_id=?').all(info.key, eventTarget.id)) {
        versions.set(`${row.event_id}:${row.revision}`, row);
      }
    }
    const sourceIds = [...new Set(selected.map(c => c.source_id))].sort();
    const sources = sourceIds.map(id => { const row = requireRow(sourceRow(info, id)); return { id, revision: row.revision, contentHash: row.content_hash }; });
    const sorted = values => [...values].sort((a, b) => a.id.localeCompare(b.id));
    const plan = { version: 1, scopeKey: info.key, target,
      sources, clauses: selected.map(c => ({ id: c.clause_id, revision: c.revision, sourceId: c.source_id, start: c.start, end: c.end, textHash: c.text_hash })),
      candidates: sorted(candidates.values()), events: sorted(affectedEvents.values()),
      reviewBatches: sorted(reviewBatches.values()), reviewCandidates: sorted(reviewCandidates.values()),
      edits: manualStore.deletionImpact(info, clauseIds, target),
      versions: [...versions.values()].sort((a, b) => a.event_id.localeCompare(b.event_id) || a.revision - b.revision) };
    return { plan, impactHash: hash(plan) };
  }
  function deletionPreview(info, target) {
    const { plan, impactHash } = deletionPlan(info, target);
    return { target: plan.target, impactHash, fullHistory: false, sourceIds: plan.sources.map(s => s.id), clauseIds: plan.clauses.map(c => c.id),
      candidates: plan.candidates, events: plan.events, affectedVersionCount: plan.versions.length,
      removedClauseCount: plan.clauses.length, removedReviewCount: plan.reviewBatches.length,
      affectedReviewCandidateCount: plan.reviewCandidates.length, affectedEdits: plan.edits };
  }
  function deleteEvidence(info, target, impactHash) {
    if (typeof impactHash !== 'string' || !/^[a-f0-9]{64}$/u.test(impactHash)) throw fail('MEMORY_CONFLICT');
    const actual = deletionPlan(info, target); if (actual.impactHash !== impactHash) throw fail('MEMORY_CONFLICT');
    const { plan } = actual, at = now();
    const survivors=target.kind==='source' ? sourcePassages?.beforeRemoval(info,plan)??[] : [];
    const keep=new Set(survivors.map(r=>r.candidate));
    if(target.kind==='event') {
      const origin=db.prepare('SELECT candidate_id FROM event_revisions WHERE scope_key=? AND event_id=? AND revision=1').get(info.key,target.id);
      if(origin?.candidate_id) sourcePassages?.drop(origin.candidate_id);
    }
    manualStore.withdraw(info, plan.edits);
    for (const clause of plan.clauses) {
      const source = requireRow(sourceRow(info, clause.sourceId));
      db.prepare("UPDATE event_clauses SET text='',state='deleted',revision=revision+1 WHERE scope_key=? AND clause_id=?")
        .run(info.key, clause.id);
      db.prepare('INSERT OR IGNORE INTO event_source_tombstones VALUES (?,?,?,?,?,?)')
        .run(clause.sourceId, info.key, clause.start, clause.end, source.content_hash, at);
    }
    for (const source of plan.sources) {
      const remaining = db.prepare("SELECT 1 FROM event_clauses WHERE scope_key=? AND source_id=? AND state='active' LIMIT 1").get(info.key, source.id);
      db.prepare('UPDATE event_sources SET revision=revision+1,state=? WHERE scope_key=? AND source_id=?')
        .run(remaining ? 'active' : 'deleted', info.key, source.id);
    }
    for (const candidate of plan.candidates) {
      if(!keep.has(candidate.id)) sourcePassages?.drop(candidate.id);
      db.prepare("UPDATE event_candidates SET revision=revision+1,status='invalidated',payload_json=NULL,audit_code='REMOVED' WHERE scope_key=? AND id=?")
        .run(info.key, candidate.id);
      db.prepare('DELETE FROM event_candidate_clauses WHERE scope_key=? AND candidate_id=?').run(info.key, candidate.id);
    }
    for (const candidate of plan.reviewCandidates) if (!plan.candidates.some(row => row.id === candidate.id)) {
      if(!keep.has(candidate.id)) sourcePassages?.drop(candidate.id);
      db.prepare('UPDATE event_candidates SET revision=revision+1 WHERE scope_key=? AND id=?').run(info.key, candidate.id);
    }
    for (const batch of plan.reviewBatches) {
      db.prepare("UPDATE event_review_batches SET payload_json=NULL,state='removed' WHERE scope_key=? AND id=?").run(info.key, batch.id);
      db.prepare('DELETE FROM event_review_batch_clauses WHERE scope_key=? AND batch_id=?').run(info.key, batch.id);
    }
    if(survivors.length) sourcePassages.afterRemoval(info,survivors,plan);
    for (const saved of plan.versions) {
      // Keep opaque provenance and the audit timeline, but never a body copy or
      // references capable of hydrating a partly deleted historical event.
      db.prepare('UPDATE event_revisions SET payload_json=NULL WHERE scope_key=? AND event_id=? AND revision=?')
        .run(info.key, saved.event_id, saved.revision);
    }
    for (const affected of plan.events) {
      const isTarget = target.kind === 'event' && affected.id === target.id;
      if (!affected.removeCurrent && !isTarget) continue;
      const row = requireRow(eventRow(info, affected.id)), status = isTarget ? 'deleted' : row.status === 'active' ? 'invalidated' : row.status;
      db.prepare('UPDATE events SET revision=revision+1,status=?,updated_at=? WHERE scope_key=? AND id=?').run(status, at, info.key, row.id);
      const updated = eventRow(info, row.id); writeRevision(info, updated, null, isTarget ? 'deleted' : 'source-removed'); indexEvent(info, updated, null);
    }
    return { deleted: true, impactHash, removedClauseCount: plan.clauses.length, invalidatedCandidateCount: plan.candidates.length,
      removedReviewCount: plan.reviewBatches.length, affectedReviewCandidateCount: plan.reviewCandidates.length,
      affectedEventIds: plan.events.map(e => e.id), affectedEditIds: plan.edits.map(e => e.id) };
  }
  function readSourceWindow({ scope, sourceSessionId, beforeSequence, maxSources = 32, maxChars = 6000, maxClauses = 64, maxAgeMs = DAY }) {
    const info = infoFor(scope), sessionId = session(sourceSessionId); authorize(info, sessionId);
    for (const [value, maximum] of [[maxSources, 32], [maxChars, 6000], [maxClauses, 64], [maxAgeMs, DAY]]) {
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw fail();
    }
    if (beforeSequence !== undefined && (!Number.isSafeInteger(beforeSequence) || beforeSequence < 0)) throw fail();
    const at = iso(now()), since = new Date(Date.parse(at) - maxAgeMs).toISOString();
    const before = beforeSequence === undefined ? '' : 'AND p.sequence<?', beforeArgs = beforeSequence === undefined ? [] : [beforeSequence];
    return transaction(() => {
      const metadataMissing = db.prepare(`SELECT COUNT(*) AS n FROM event_sources s LEFT JOIN event_source_positions p ON p.source_id=s.source_id AND p.scope_key=s.scope_key AND p.session_id=s.session_id
        WHERE s.scope_key=? AND s.session_id=? AND p.source_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM event_manual_sources m WHERE m.scope_key=s.scope_key AND m.source_id=s.source_id)`).get(info.key, sessionId).n;
      const totalKnown = db.prepare(`SELECT COUNT(*) AS n FROM event_source_positions p WHERE p.scope_key=? AND p.session_id=? ${before}`)
        .get(info.key, sessionId, ...beforeArgs).n;
      // Only metadata/counts for 33 messages are loaded before any body. No
      // overflow source is skipped to squeeze older context into the budget.
      const rows = db.prepare(`SELECT s.*,p.sequence,p.turn_id,p.role,
        (SELECT COUNT(*) FROM event_clauses c WHERE c.scope_key=s.scope_key AND c.source_id=s.source_id) AS clause_count,
        EXISTS(SELECT 1 FROM event_source_tombstones t WHERE t.scope_key=s.scope_key AND t.source_id=s.source_id) AS has_hole
        FROM event_source_positions p JOIN event_sources s ON s.source_id=p.source_id AND s.scope_key=p.scope_key AND s.session_id=p.session_id
        WHERE p.scope_key=? AND p.session_id=? ${before} ORDER BY p.sequence DESC LIMIT 33`).all(info.key, sessionId, ...beforeArgs);
      const selected = [], omissions = [], reasons = {}, sequenceGaps = [];
      let characters = 0, clauses = 0, boundaryReason = null, previous = null;
      const omit = (row, reason) => { reasons[reason] = (reasons[reason] || 0) + 1;
        if (omissions.length < 32) omissions.push({ sourceId: row.source_id, sourceMessageId: row.message_id, sequence: row.sequence, turnId: row.turn_id, reason }); };
      for (const row of rows) {
        let reason = boundaryReason ? 'behind_boundary' : row.state !== 'active' ? 'removed'
          : row.has_hole ? 'withdrawn_range' : row.role !== 'user' ? 'invalid_native_metadata'
            : row.recorded_at < since || row.recorded_at > at ? 'outside_time_window'
              : selected.length >= maxSources ? 'source_limit' : characters + row.text_length > maxChars ? 'character_limit'
                : clauses + row.clause_count > maxClauses ? 'clause_limit' : null;
        if (reason) { boundaryReason ||= reason; omit(row, reason); continue; }
        const parts = db.prepare('SELECT * FROM event_clauses WHERE scope_key=? AND source_id=? ORDER BY start LIMIT 65').all(info.key, row.source_id);
        let cursor = 0, body = '';
        for (const part of parts) {
          if (part.state !== 'active' || part.start !== cursor || hash(part.text) !== part.text_hash || part.text.length !== part.end - part.start) { reason = 'incomplete_source'; break; }
          cursor = part.end; body += part.text;
        }
        if (parts.length !== row.clause_count || cursor !== row.text_length
          || hash({ text: body, speaker: row.speaker, recordedAt: row.recorded_at }) !== row.content_hash) reason = 'incomplete_source';
        if (reason) { boundaryReason = reason; omit(row, reason); continue; }
        if (previous !== null && previous - row.sequence !== 1) sequenceGaps.push({ afterSequence: row.sequence, beforeSequence: previous, meaning: 'native_sequence_gap_unknown' });
        previous = row.sequence;
        selected.push({ row, source: { id: row.message_id, speaker: row.speaker, text: body, recordedAt: row.recorded_at } });
        characters += body.length; clauses += parts.length;
      }
      selected.reverse();
      const unscanned = Math.max(0, totalKnown - rows.length), omitted = metadataMissing + totalKnown - selected.length;
      if (metadataMissing) reasons.metadata_missing = metadataMissing;
      if (unscanned) reasons.unscanned_older = unscanned;
      const selectedIds = selected.map(s => s.row.source_id), sourceMetadata = selected.map(({ row }) => ({ sourceId: row.message_id, sequence: row.sequence, turnId: row.turn_id, role: row.role }));
      return { sources: selected.map(s => s.source), sourceMetadata,
        snapshot: selected.length ? snapshotFor(info, { sourceIds: selectedIds }) : null,
        sourceIds: selectedIds, sourceCount: selected.length, characters, clauseCount: clauses,
        beforeSequence: beforeSequence ?? null, oldestSequence: sourceMetadata[0]?.sequence ?? null, newestSequence: sourceMetadata.at(-1)?.sequence ?? null,
        bounds: { maxSources, maxChars, maxClauses, maxAgeMs, since, until: at, scannedSourceLimit: 33 },
        omitted: { total: omitted, byReason: reasons, entries: omissions, entriesTruncated: omitted > omissions.length, unscanned },
        sequenceGaps, boundaryReason,
        turnBoundaryIncomplete: !!selected.length && omissions.some(entry => entry.turnId === selected[0].row.turn_id),
        boundaryIncomplete: omitted > 0 || sequenceGaps.length > 0, fullHistory: false };
    }, 'DEFERRED');
  }
  function sourceHasReferences(info, sourceId) {
    if(sourcePassages?.retains(info,sourceId)) return true;
    return !!db.prepare(`SELECT 1 FROM event_clauses c WHERE c.scope_key=? AND c.source_id=? AND c.state='active' AND (
      EXISTS(SELECT 1 FROM event_candidate_clauses x JOIN event_candidates a ON a.id=x.candidate_id AND a.scope_key=x.scope_key
        WHERE x.scope_key=c.scope_key AND x.clause_id=c.clause_id AND a.status IN ('pending','quarantined') AND a.payload_json IS NOT NULL)
      OR EXISTS(SELECT 1 FROM event_review_batch_clauses x JOIN event_review_batches b ON b.id=x.batch_id AND b.scope_key=x.scope_key
        JOIN event_candidate_reviews v ON v.batch_id=b.id AND v.scope_key=b.scope_key
        JOIN event_candidates a ON a.id=v.candidate_id AND a.scope_key=v.scope_key
        WHERE x.scope_key=c.scope_key AND x.clause_id=c.clause_id AND b.state='active' AND a.status IN ('pending','quarantined'))
      OR EXISTS(SELECT 1 FROM event_revision_clauses x JOIN event_revisions r ON r.event_id=x.event_id AND r.revision=x.revision AND r.scope_key=x.scope_key
        WHERE x.scope_key=c.scope_key AND x.clause_id=c.clause_id AND r.payload_json IS NOT NULL)
      OR EXISTS(SELECT 1 FROM event_edit_clauses x JOIN event_edits e ON e.id=x.edit_id AND e.scope_key=x.scope_key
        WHERE x.scope_key=c.scope_key AND x.clause_id=c.clause_id AND e.status IN ('draft','ready','quarantined','approved'))) LIMIT 1`).get(info.key, sourceId);
  }
  function cleanupSourceBuffer({ scope, sourceSessionId, mode = 'expired', limit = 100, cursor, shutdownSessionIds }) {
    const info = infoFor(scope); paging(limit); if (!['expired', 'close', 'shutdown'].includes(mode)) throw fail();
    let shutdownSessions;
    if (shutdownSessionIds !== undefined) {
      if (mode !== 'shutdown' || !Array.isArray(shutdownSessionIds) || shutdownSessionIds.length > 1000) throw fail();
      shutdownSessions = new Set(shutdownSessionIds.map(session));
    }
    const sessionId = sourceSessionId === undefined ? null : session(sourceSessionId); if (cursor !== undefined) text(cursor);
    const at = iso(now()), where = `s.scope_key=? AND s.state='active'
      AND NOT EXISTS(SELECT 1 FROM event_manual_sources m WHERE m.scope_key=s.scope_key AND m.source_id=s.source_id) ${sessionId ? 'AND s.session_id=?' : ''}
      ${mode === 'expired' ? 'AND p.expires_at<=?' : ''} ${cursor ? 'AND s.source_id>?' : ''}`;
    const args = [info.key, ...(sessionId ? [sessionId] : []), ...(mode === 'expired' ? [at] : []), ...(cursor ? [cursor] : [])];
    return transaction(() => {
      const rows = db.prepare(`SELECT s.*,p.buffered_at,p.expires_at FROM event_sources s LEFT JOIN event_source_positions p ON p.source_id=s.source_id
        AND p.scope_key=s.scope_key AND p.session_id=s.session_id WHERE ${where} ORDER BY s.source_id LIMIT ?`).all(...args, limit + 1);
      const page = rows.slice(0, limit), removed = [], retained = [];
      const shutdownRetained = mode === 'shutdown' ? retainedShutdownSources?.({ scope: info.scope,
        since: new Date(Date.parse(at) - DAY).toISOString(), at, sessionIds: shutdownSessions,
        sourceIds: page.filter(source => source.buffered_at !== null && source.buffered_at <= at && source.expires_at > at)
          .map(source => source.source_id) }) : undefined;
      for (const source of page) {
        if (shutdownRetained?.has(source.source_id) || sourceHasReferences(info, source.source_id)) { retained.push(source.source_id); continue; }
        const target = { kind: 'source', sourceId: source.source_id, expectedRevision: source.revision };
        const { impactHash } = deletionPlan(info, target); deleteEvidence(info, target, impactHash); removed.push(source.source_id);
      }
      return { removed, retained, scanned: page.length, hasMore: rows.length > limit,
        nextCursor: rows.length > limit ? page.at(-1).source_id : null, mode, fullHistory: false };
    });
  }
  const manualStore = createManualEventStore({ db, transaction, infoFor, authorize, prepareSources, now, sourceRow, validClause,
    eventRow, candidateRow, currentRevision, readPayload, reviewSummary, eventRecord, writeRevision, indexEvent, eventGuardReasons, sourceHasReferences,
    manualCorrectionReview });
  function suggestScopedUpdate(info, candidate) {
    const change = explicitScopedUpdate(candidate);
    if (!change) return;
    // A truncated lookup cannot prove uniqueness. Fetch narrow indexed keys
    // first and abstain in a scope larger than this development matcher covers.
    const active = db.prepare("SELECT id,kind FROM events WHERE scope_key=? AND status='active' LIMIT 65").all(info.key);
    const pending = db.prepare("SELECT id,kind FROM event_candidates WHERE scope_key=? AND status IN ('pending','quarantined') AND id<>? LIMIT 65").all(info.key, candidate.id);
    if (active.length + pending.length > 64) return;
    let match;
    for (const [type, refs] of [['event', active], ['candidate', pending]]) {
      for (const { id, kind } of refs) {
        if (kind !== 'event') continue;
        const row = type === 'event' ? eventRow(info, id) : candidateRow(info, id);
        const data = readPayload(type === 'event' ? currentRevision(info, row).payload_json : row.payload_json);
        if (!data) continue;
        let clauses;
        try { clauses = evidence(info, data, true); } catch (error) {
          if (['MEMORY_EVENT_AUTHORIZATION','MEMORY_EVENT_SOURCE_DELETED'].includes(error.code)) continue;
          throw error;
        }
        const record = { id, status: row.status, revision: row.revision, taskStatus: row.task_status, payload: data, clauses };
        if (!namesUpdateTopic(record, change.topic)) continue;
        if (match || data.version !== 19 || row.status === 'quarantined' ||
          (type === 'event' ? eventIsGuarded(info, row) : candidateIsGuarded(info, row))) return;
        match = record;
      }
    }
    if (!match) return;
    const plan = scopedUpdatePlan(match, candidate, change);
    if (!plan) return;
    const requestId = 'update-' + hash(plan.inputs);
    const draft = manualStore.api.startEventEdit({ scope: info.scope, requestId, inputs: plan.inputs });
    if (draft.status === 'draft' && draft.revision === 1) {
      manualStore.api.reviseEventEdit({ scope: info.scope, id: draft.id, expectedRevision: draft.revision, ...plan.choices });
    }
  }
  const api = {
    ...manualStore.api,
    readEventSourcePassages({scope,query,readerSessionId}={}) {
      if(typeof query!=='string' || query.length>4000) return [];
      return transaction(()=>sourcePassages?.read(infoFor(scope),readerSessionId,query)??[],'DEFERRED');
    },
    appendEventSources({ scope, sources, sourceSessionId, sourceMetadata }) {
      const info = infoFor(scope); return transaction(() => {
        const input = appendSources(info, sources, sourceSessionId, sourceMetadata, true);
        return { sourceIds: input.sourceIds, clauseIds: input.clauseIds, snapshot: snapshotFor(info, input) };
      });
    },
    eventSourceSnapshot({ scope, sourceIds, clauseIds }) { const info = infoFor(scope); return transaction(() => snapshotFor(info, { sourceIds, clauseIds }), 'DEFERRED'); },
    eventSourceSnapshotInTransaction({ scope, sourceIds, clauseIds }) { return snapshotFor(infoFor(scope), { sourceIds, clauseIds }); },
    readEventSnapshotSourcesInTransaction: readSnapshotSources,
    readEventJobInputInTransaction: readJobInput,
    readEventJobInput(input) { infoFor(input?.scope); return transaction(() => readJobInput(input), 'DEFERRED'); },
    readEventSourceWindow: readSourceWindow,
    cleanupEventSourceBuffer: cleanupSourceBuffer,
    verifyEventSourceSnapshot({ scope, snapshot }) { return verifySnapshot(infoFor(scope), snapshot); },
    stageEventsInTransaction: stageInTransaction,
    stageEvents(input) { infoFor(input?.scope); return transaction(() => stageInTransaction(input)); },
    getEventCandidate({ scope, id, expectedRevision, auditLimit, auditOffset }) {
      const info = infoFor(scope);
      return transaction(() => {
        const row = requireRow(candidateRow(info, id));
        if (expectedRevision !== undefined) compare(row, expectedRevision);
        return { ...candidateRecord(info, row), auditReview: readReview(info, row, { auditLimit, auditOffset }) };
      }, 'DEFERRED');
    },
    listEventCandidates({ scope, limit = 50, offset = 0, status = 'pending' }) {
      const info = infoFor(scope); paging(limit, offset);
      if (!['pending', 'quarantined', 'partially_approved', 'all'].includes(status)) throw fail();
      if(status==='partially_approved') return transaction(()=>{
        const from="FROM event_candidates c JOIN event_item_reviews i ON i.candidate=c.id AND i.scope_key=c.scope_key WHERE c.scope_key=? AND c.status IN ('pending','quarantined','invalidated') AND json_extract(i.review_json,'$.aggregateStatus')='partially_approved'";
        const total=db.prepare('SELECT COUNT(*) AS n '+from).get(info.key).n;
        const items=db.prepare('SELECT c.* '+from+' ORDER BY c.created_at DESC,c.id LIMIT ? OFFSET ?').all(info.key,limit,offset).map(r=>candidateRecord(info,r));
        return {items,total,limit,offset};
      },'DEFERRED');
      const states = status === 'all' ? ['pending', 'quarantined'] : [status];
      return transaction(() => {
        const where = `scope_key=? AND status IN (${placeholders(states)})`, args = [info.key, ...states];
        const total = db.prepare(`SELECT COUNT(*) AS n FROM event_candidates WHERE ${where}`).get(...args).n;
        const items = db.prepare(`SELECT * FROM event_candidates WHERE ${where} ORDER BY created_at,id LIMIT ? OFFSET ?`).all(...args, limit, offset).map(row => candidateRecord(info, row));
        return { items, total, limit, offset };
      }, 'DEFERRED');
    },
    reviewEventCandidate({ scope, id, expectedRevision, decision, replaces = [] }) {
      const info = infoFor(scope);
      if (!['accept', 'dismiss'].includes(decision) || !Array.isArray(replaces) || replaces.length > 16
        || (decision === 'dismiss' && replaces.length) || new Set(replaces.map(r => r?.id)).size !== replaces.length) throw fail();
      return transaction(() => {
        const candidate = compare(candidateRow(info, id), expectedRevision);
        if(decision==='dismiss' && candidate.status==='invalidated' && sourcePassages?.review(info.key,id)?.aggregateStatus==='partially_approved') {
          sourcePassages.drop(id);
          db.prepare("UPDATE event_candidates SET status='dismissed',revision=revision+1 WHERE id=? AND scope_key=?").run(id,info.key);
          return {candidate:candidateRecord(info,candidateRow(info,id))};
        }
        if (!['pending', 'quarantined'].includes(candidate.status)) throw fail('MEMORY_CONFLICT');
        if (decision === 'accept' && candidate.status !== 'pending') throw fail('MEMORY_EVENT_QUARANTINED');
        if (decision === 'accept' && candidate.audit_code !== 'COMPLETE') throw fail('MEMORY_EVENT_QUARANTINED');
        if (decision === 'accept' && candidateIsGuarded(info, candidate)) throw fail('MEMORY_EVENT_QUARANTINED');
        const data = readPayload(candidate.payload_json); if (!data) throw fail('MEMORY_EVENT_STORE_CORRUPT');
        if (data.kind !== candidate.kind || hash(data) !== candidate.fingerprint) throw fail('MEMORY_EVENT_STORE_CORRUPT');
        if (decision === 'accept' && quarantinedPayload(data)) throw fail('MEMORY_EVENT_QUARANTINED');
        evidence(info, data, true);
        if (decision === 'accept' && reviewLink(info, candidate)) {
          const review = readReview(info, candidate, { auditLimit: 1 });
          if (!review?.available) throw fail('MEMORY_EVENT_QUARANTINED');
        }
        const previous = replaces.map(target => {
          if (!exact(target, ['id', 'expectedRevision'])) throw fail('MEMORY_EVENT_REPLACEMENT_INPUT');
          const row = compare(eventRow(info, target.id), target.expectedRevision);
          if (row.status !== 'active') throw fail('MEMORY_CONFLICT'); return row;
        });
        const at = now(), eventId = decision === 'accept' ? 'ev_' + hash([info.key, candidate.id]) : null;
        if (decision === 'accept') {
          db.prepare('INSERT INTO events VALUES (?,?,1,\'event\',\'active\',NULL,?,?,?,NULL)')
            .run(eventId, info.key, at, at, hash([data, null]));
          db.prepare('UPDATE events SET kind=? WHERE id=? AND scope_key=?').run(data.kind, eventId, info.key);
          const row = eventRow(info, eventId); writeRevision(info, row, data, 'approved', candidate.id);
          for (const old of previous) {
            const oldData = readPayload(currentRevision(info, old).payload_json);
            db.prepare("UPDATE events SET revision=revision+1,status='superseded',updated_at=?,replaced_by=? WHERE scope_key=? AND id=?").run(at, eventId, info.key, old.id);
            const updated = eventRow(info, old.id); writeRevision(info, updated, oldData, 'superseded'); indexEvent(info, updated, oldData);
          }
        }
        db.prepare('UPDATE event_candidates SET revision=revision+1,status=?,payload_json=NULL,event_id=? WHERE scope_key=? AND id=?')
          .run(decision === 'accept' ? 'accepted' : 'dismissed', eventId, info.key, candidate.id);
        if(decision!=='accept') sourcePassages?.drop(candidate.id);
        db.prepare('DELETE FROM event_candidate_clauses WHERE scope_key=? AND candidate_id=?').run(info.key, candidate.id);
        if (eventId) indexEvent(info, eventRow(info, eventId), data);
        return { candidate: candidateRecord(info, candidateRow(info, candidate.id)),
          ...(eventId ? { event: eventRecord(info, eventRow(info, eventId)) } : {}),
          replaced: previous.map(old => ({ id: old.id, revision: old.revision + 1, status: 'superseded' })) };
      });
    },
    getEvent({ scope, id }) { const info = infoFor(scope); return eventRecord(info, eventRow(info, id)); },
    listEvents({ scope, limit = 50, offset = 0, status = 'active', includeCompleted = false }) {
      const info = infoFor(scope); paging(limit, offset);
      if (![...STATUSES, 'all'].includes(status) || typeof includeCompleted !== 'boolean') throw fail();
      const where = `scope_key=? ${status === 'all' ? '' : 'AND status=?'} ${includeCompleted ? '' : "AND (task_status IS NULL OR task_status='open')"}`;
      const args = [info.key, ...(status === 'all' ? [] : [status])];
      return transaction(() => ({ items: db.prepare(`SELECT * FROM events WHERE ${where} ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`).all(...args, limit, offset).map(row => eventRecord(info, row)),
        total: db.prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where}`).get(...args).n, limit, offset }), 'DEFERRED');
    },
    searchEvents({ scope, query, limit = 8, includeCompleted = false }) {
      const info = infoFor(scope); paging(limit);
      if (typeof query !== 'string' || query.length > 4000 || typeof includeCompleted !== 'boolean') throw fail();
      return transaction(() => {
        const found = retrievalIndex.search({ channel: 'event', scopeKey: info.key, query, includeCompleted });
        const retrieval = { ...found.retrieval, outputLimitReached: false }, selected = [], terms = new Set(tokenize(query, { query: true }));
        if (retrieval.reason === 'collection_unmapped' && retrievalIndex.progress('event').state === 'ready'
          && !db.prepare('SELECT 1 FROM events INDEXED BY event_scope WHERE scope_key=? LIMIT 1').get(info.key)) {
          retrieval.indexComplete = true; retrieval.reason = 'empty_scope';
        }
        for (const candidate of found.candidates) {
          const row = eventRow(info, candidate.id);
          if (!row || row.revision !== candidate.revision || row.status !== 'active'
            || (!includeCompleted && row.task_status !== null && row.task_status !== 'open')) { retrieval.indexComplete = false; continue; }
          if (selected.length >= limit) { retrieval.outputLimitReached = true; break; }
          if(!wholeRecallAllowed(info,row)) continue;
          let event;
          try { event = eventRecord(info, row); } catch (error) {
            if (!['MEMORY_EVENT_QUARANTINED','MEMORY_EVENT_AUTHORIZATION'].includes(error?.code)) throw error;
            retrieval.indexComplete = false; continue;
          }
          const matched = event.clauses.find(clause => tokenize(clause.quote).some(token => terms.has(token)));
          if (!matched) { retrieval.indexComplete = false; continue; }
          selected.push({ ...event, matchedClauseId: matched.id });
        }
        return { events: selected, retrieval, candidateLimit: retrieval.candidateLimit, candidateLimitReached: retrieval.candidateLimitReached };
      }, 'DEFERRED');
    },
    getEventHistory({ scope, id, limit = 50, offset = 0 }) {
      const info = infoFor(scope), event = requireRow(eventRow(info, id)); paging(limit, offset);
      return transaction(() => ({ versions: db.prepare('SELECT * FROM event_revisions WHERE scope_key=? AND event_id=? ORDER BY revision DESC LIMIT ? OFFSET ?')
        .all(info.key, event.id, limit, offset).map(row => eventRecord(info, event, row)),
        total: db.prepare('SELECT COUNT(*) AS n FROM event_revisions WHERE scope_key=? AND event_id=?').get(info.key, event.id).n, limit, offset }), 'DEFERRED');
    },
    reviseEvent(args) {
      if (!exact(args, ['scope', 'id', 'expectedRevision', 'payload'])) throw fail('MEMORY_EVENT_REVISION_INPUT');
      const { scope, id, expectedRevision } = args, info = infoFor(scope);
      return transaction(() => {
        const row = compare(eventRow(info, id), expectedRevision);
        if (row.status !== 'active') throw fail('MEMORY_CONFLICT');
        const saved = currentRevision(info, row), previous = readPayload(saved.payload_json);
        if (!previous || previous.kind !== row.kind || saved.kind !== row.kind || saved.status !== row.status
          || saved.task_status !== row.task_status || saved.fingerprint !== row.fingerprint
          || hash([previous, saved.task_status]) !== saved.fingerprint) throw fail('MEMORY_EVENT_STORE_CORRUPT');
        // Check the preimage before the proposed edits: removing an adoption
        // edge or uncertain member cannot turn an unsafe row into an approval.
        if (quarantinedPayload(previous) || eventIsGuarded(info, row)) throw fail('MEMORY_EVENT_QUARANTINED');
        let next;
        try { next = payload(args.payload); } catch { throw fail('MEMORY_EVENT_REVISION_INPUT'); }
        if (previous.version !== next.version) throw fail('MEMORY_EVENT_REVISION_INPUT');
        if (!equal(previous.memberIds, next.memberIds) || (previous.version === 19
          && ['assertionIds', 'contextIds', 'uncertainIds'].some(key => !equal(previous[key], next[key])))) {
          throw fail('MEMORY_EVENT_REVISION_EVIDENCE');
        }
        if (quarantinedPayload(next)) throw fail('MEMORY_EVENT_QUARANTINED');
        evidence(info, previous, true);
        const taskStatus = next.kind === 'standalone' ? null : row.task_status;
        if (equal(previous, next) && taskStatus === row.task_status) return eventRecord(info, row, saved);
        db.prepare('UPDATE events SET revision=revision+1,kind=?,task_status=?,updated_at=?,fingerprint=? WHERE scope_key=? AND id=?')
          .run(next.kind, taskStatus, now(), hash([next, taskStatus]), info.key, row.id);
        const updated = eventRow(info, row.id);
        writeRevision(info, updated, next, 'manual-revision'); indexEvent(info, updated, next);
        return eventRecord(info, updated);
      });
    },
    setEventTaskStatus({ scope, id, expectedRevision, taskStatus }) {
      const info = infoFor(scope); if (taskStatus !== null && !['open', 'done', 'cancelled'].includes(taskStatus)) throw fail();
      return transaction(() => {
        const row = compare(eventRow(info, id), expectedRevision);
        if (row.status !== 'active' || row.kind !== 'event') throw fail('MEMORY_CONFLICT');
        if (eventIsGuarded(info, row)) throw fail('MEMORY_EVENT_QUARANTINED');
        const data = readPayload(currentRevision(info, row).payload_json); evidence(info, data, true);
        db.prepare('UPDATE events SET revision=revision+1,task_status=?,updated_at=?,fingerprint=? WHERE scope_key=? AND id=?')
          .run(taskStatus, now(), hash([data, taskStatus]), info.key, row.id);
        const updated = eventRow(info, row.id); writeRevision(info, updated, data, 'task-status'); indexEvent(info, updated, data);
        return eventRecord(info, updated);
      });
    },
  };
  Object.assign(api, {
    // Parent-only migration/rebuild operation. Never exported over Worker RPC.
    reindexEventInTransaction({ scopeKey: key, id, ignoreMissing = false }) {
      assertOpen(); const info = { key }, row = eventRow(info, id);
      if (!row && ignoreMissing) return;
      requireRow(row);
      const data = readPayload(currentRevision(info, row).payload_json);
      indexEvent(info, row, data);
    },
    previewEventDeletion({ scope, id, expectedRevision }) {
      const info = infoFor(scope); return transaction(() => deletionPreview(info, { kind: 'event', id, expectedRevision }), 'DEFERRED');
    },
    forgetEvent({ scope, id, expectedRevision, impactHash }) {
      const info = infoFor(scope); return transaction(() => deleteEvidence(info, { kind: 'event', id, expectedRevision }, impactHash));
    },
    previewEventSourceDeletion({ scope, sourceId, expectedRevision, start, end }) {
      const info = infoFor(scope); return transaction(() => deletionPreview(info, { kind: 'source', sourceId, expectedRevision, start, end }), 'DEFERRED');
    },
    forgetEventSource({ scope, sourceId, expectedRevision, start, end, impactHash }) {
      const info = infoFor(scope); return transaction(() => deleteEvidence(info, { kind: 'source', sourceId, expectedRevision, start, end }, impactHash));
    },
    rebuildEventIndex({ scope, limit = 50, offset = 0 }) {
      const info = infoFor(scope); paging(limit, offset);
      return transaction(() => {
        if (retrievalIndex.reset?.clearing()) throw fail('MEMORY_RETRIEVAL_BUILDING');
        const rows = db.prepare('SELECT * FROM events WHERE scope_key=? ORDER BY id LIMIT ? OFFSET ?').all(info.key, limit, offset);
        for (const row of rows) indexEvent(info, row, readPayload(currentRevision(info, row).payload_json));
        const total = db.prepare('SELECT COUNT(*) AS n FROM events WHERE scope_key=?').get(info.key).n;
        return { processed: rows.length, total, limit, offset, nextOffset: offset + rows.length < total ? offset + rows.length : null };
      });
    },
    eventStats({ scope }) {
      const info = infoFor(scope); return transaction(() => ({
        candidates: db.prepare('SELECT status,COUNT(*) AS count FROM event_candidates WHERE scope_key=? GROUP BY status').all(info.key),
        events: db.prepare('SELECT status,COUNT(*) AS count FROM events WHERE scope_key=? GROUP BY status').all(info.key),
        activeClauses: db.prepare("SELECT COUNT(*) AS count FROM event_clauses WHERE scope_key=? AND state='active'").get(info.key).count,
        tombstones: db.prepare('SELECT COUNT(*) AS count FROM event_source_tombstones WHERE scope_key=?').get(info.key).count,
      }), 'DEFERRED');
    },
  });
  return api;
}
