import { createHash } from 'node:crypto';
import { planManualEventEdit } from './manual-plan.js';
import { validateManualSchema } from './manual-schema.js';
import { MANUAL_CORRECTION_SOFT_REASONS } from './manual-correction-v19.js';

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const fail = (code = 'MEMORY_EVENT_EDIT_INPUT') => Object.assign(new Error(code), { code });
const active = new Set(['draft', 'ready', 'quarantined']);
const nonIsolating = new Set(['repair_failed', 'repair_no_change']);
const purposes = { statement: 'asserted', reference: 'context_only', uncertain: 'uncertain' };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = values => [...values].sort();
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail();
}
function identifier(value) {
  if (typeof value !== 'string' || !value || value.length > 256 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw fail();
  return value;
}
function list(value, max) {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) throw fail();
  return value;
}
function revision(value) { if (!Number.isSafeInteger(value) || value < 1) throw fail(); return value; }
function json(value) { try { return JSON.parse(value); } catch { throw fail('MEMORY_EVENT_STORE_CORRUPT'); } }

// This child owns no connection or transaction boundary outside the parent.
// Read/write callbacks share the parent's scope, evidence and index invariants.
export function createManualEventStore({ db, transaction, infoFor, authorize, prepareSources, now,
  sourceRow, validClause, eventRow, candidateRow, currentRevision, readPayload, reviewSummary,
  eventRecord, writeRevision, indexEvent, eventGuardReasons, sourceHasReferences, manualCorrectionReview = () => null }) {
  validateManualSchema(db);
  const rowFor = (info, id) => db.prepare('SELECT * FROM event_edits WHERE scope_key=? AND id=?').get(info.key, identifier(id));
  const requireRow = row => { if (!row) throw fail('MEMORY_NOT_FOUND'); return row; };
  const compare = (row, expected) => { requireRow(row); if (row.revision !== revision(expected)) throw fail('MEMORY_CONFLICT'); return row; };
  const manualSource = (info, id) => db.prepare('SELECT * FROM event_manual_sources WHERE scope_key=? AND source_id=?').get(info.key, id);
  const inputRefs = (info, id) => db.prepare('SELECT * FROM event_edit_inputs WHERE scope_key=? AND edit_id=? ORDER BY input_id').all(info.key, id);
  const clauseRefs = (info, id) => db.prepare('SELECT * FROM event_edit_clauses WHERE scope_key=? AND edit_id=? ORDER BY clause_id').all(info.key, id);
  const outputRefs = (info, id) => db.prepare('SELECT output_key AS key,event_id AS eventId,event_revision AS revision FROM event_edit_outputs WHERE scope_key=? AND edit_id=? ORDER BY output_key').all(info.key, id);
  const fixedGuards = row => { const guards = json(row.initial_guards_json); if (!Array.isArray(guards) || guards.some(x => typeof x !== 'string')) throw fail('MEMORY_EVENT_STORE_CORRUPT'); return guards; };

  function readInput(info, ref) {
    const row = compare(ref.type === 'event' ? eventRow(info, ref.id) : candidateRow(info, ref.id), ref.expectedRevision);
    if (ref.type === 'event' ? row.status !== 'active' : !['pending', 'quarantined'].includes(row.status)) throw fail('MEMORY_CONFLICT');
    const data = readPayload(ref.type === 'event' ? currentRevision(info, row).payload_json : row.payload_json);
    if (!data || data.kind !== row.kind || hash(ref.type === 'event' ? [data, row.task_status] : data) !== row.fingerprint) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    if (ref.type === 'candidate' && data.version !== 19) throw fail('MEMORY_EVENT_EDIT_LEGACY_CANDIDATE');
    for (const id of data.memberIds) validClause(info, id, true);
    const guardReasons = ref.type === 'candidate' ? [...new Set([...(reviewSummary(info, row)?.hostReasons || []), ...(row.audit_code === 'COMPLETE' ? [] : ['audit_uncertain'])])] : eventGuardReasons(info, row);
    return { type: ref.type, id: row.id, revision: row.revision, status: row.status, fingerprint: row.fingerprint,
      taskStatus: ref.type === 'event' ? row.task_status : null, guardReasons: sorted(guardReasons), payload: data };
  }
  function guardsFor(inputs, evidence, correctable = new Set()) {
    const guards = new Set();
    for (const row of inputs) {
      const correction = correctable.has(row.id);
      for (const code of row.guardReasons) if (!nonIsolating.has(code)
        && !(correction && MANUAL_CORRECTION_SOFT_REASONS.includes(code))) guards.add(`input:${row.id}:${code}`);
      if (row.status === 'quarantined' && !correction) guards.add(`input:${row.id}:initial_quarantine`);
      if (row.payload.dependencies?.some(edge => edge.kind === 'adoption')) guards.add(`input:${row.id}:initial_adoption`);
    }
    for (const clause of evidence) if (clause.purpose === 'uncertain') guards.add(`clause:${clause.id}:initial_uncertainty`);
    return sorted(guards);
  }
  function snapshot(info, refs, extraClauseIds, allowedCorrections = null) {
    const inputs = refs.map(ref => readInput(info, ref)).sort((a, b) => a.id.localeCompare(b.id)), roles = new Map();
    const allIds = new Set(extraClauseIds);
    for (const row of inputs) {
      for (const id of row.payload.memberIds) allIds.add(id);
      if (row.payload.version !== 19) continue; // Legacy evidence is only a replacement target.
      for (const [field, purpose] of [['assertionIds', 'asserted'], ['contextIds', 'context_only'], ['uncertainIds', 'uncertain']]) {
        for (const id of row.payload[field]) { if (!roles.has(id)) roles.set(id, new Set()); roles.get(id).add(purpose); }
      }
    }
    if (!allIds.size || allIds.size > 64) throw fail('MEMORY_EVENT_EDIT_LIMIT');
    const evidence = [], bindings = [];
    for (const id of sorted(allIds)) {
      const { clause, source } = validClause(info, id, true), manual = manualSource(info, source.source_id), known = roles.get(id);
      if (!manual && !db.prepare('SELECT 1 FROM event_source_positions WHERE scope_key=? AND source_id=? AND session_id=? AND role=\'user\'').get(info.key, source.source_id, source.session_id)) throw fail('MEMORY_EVENT_SOURCE_METADATA');
      const binding = { id, sourceId: source.source_id, sourceRevision: source.revision, revision: clause.revision, textHash: clause.text_hash };
      const purpose = known?.has('uncertain') ? 'uncertain' : known?.has('asserted') ? 'asserted' : known ? 'context_only' : manual ? purposes[manual.disposition] : null;
      if (manual && (manual.disposition === 'uncertain' && purpose !== 'uncertain' || manual.disposition === 'reference' && purpose === 'asserted')) throw fail('MEMORY_EVENT_STORE_CORRUPT');
      bindings.push({ ...binding, origin: manual ? 'manual' : 'native', purpose: purpose || 'legacy_unclassified' });
      if (purpose) evidence.push({ ...binding, scopeKey: info.key, origin: manual ? 'manual' : 'native', purpose });
    }
    const corrections = inputs.filter(input => input.type === 'candidate' && input.status === 'quarantined'
      && (allowedCorrections === null || allowedCorrections.has(input.id)))
      .map(input => manualCorrectionReview(info, candidateRow(info, input.id), input.payload)).filter(Boolean);
    const guards = guardsFor(inputs, evidence, new Set(corrections.map(row => row.candidateId)));
    // No receipt means the exact original basis bytes, including all old
    // drafts. Eligible NEW drafts bind the complete review, never only its
    // first displayed page. The receipt is internal, not a public override.
    return { inputs, evidence, bindings, guards, corrections,
      basisHash: hash({ version: 1, scopeKey: info.key, inputs, evidence, bindings, guards,
        ...(corrections.length ? { manualCorrections: corrections } : {}) }) };
  }
  function readBasis(info, row) {
    const refs = inputRefs(info, row.id), clauses = clauseRefs(info, row.id), originalGuards = fixedGuards(row);
    // A previously protected draft remains protected. Only inputs admitted
    // without initial_quarantine at draft creation may recheck the new route.
    const allowedCorrections = new Set(refs.filter(ref => ref.input_type === 'candidate'
      && !originalGuards.includes(`input:${ref.input_id}:initial_quarantine`)).map(ref => ref.input_id));
    const basis = snapshot(info, refs.map(r => ({ type: r.input_type, id: r.input_id, expectedRevision: r.input_revision })),
      clauses.map(r => r.clause_id), allowedCorrections);
    if (basis.basisHash !== row.basis_hash || !equal(basis.guards, originalGuards)
      || refs.some(r => basis.inputs.find(i => i.id === r.input_id)?.fingerprint !== r.fingerprint)
      || clauses.some(r => { const b = basis.bindings.find(c => c.id === r.clause_id); return !b || b.sourceRevision !== r.source_revision || b.revision !== r.clause_revision || b.textHash !== r.text_hash || b.origin !== r.origin || b.purpose !== r.purpose; })) throw fail('MEMORY_CONFLICT');
    return basis;
  }
  function grouping(info, row, choices) {
    const basis = readBasis(info, row), legacy = basis.inputs.filter(r => r.payload.version !== 19), legacyIds = new Set(legacy.map(r => r.id));
    exact(choices, ['outputs', 'exclusions', 'eventActions', 'candidateActions']);
    list(choices.eventActions, 8); list(choices.outputs, 8);
    const legacyActions = choices.eventActions.filter(a => legacyIds.has(a?.id));
    if (legacyActions.length !== legacy.length || new Set(legacyActions.map(a => a.id)).size !== legacy.length) throw fail('MEMORY_EVENT_EDIT_LEGACY_TARGET');
    for (const action of legacyActions) {
      exact(action, ['id', 'expectedRevision', 'mode', 'outputKeys']);
      if (action.mode !== 'replace' || action.expectedRevision !== legacy.find(r => r.id === action.id).revision
        || !list(action.outputKeys, 8).length || new Set(action.outputKeys).size !== action.outputKeys.length
        || action.outputKeys.some(key => !choices.outputs.some(o => o.key === key))) throw fail('MEMORY_EVENT_EDIT_LEGACY_TARGET');
    }
    const plan = planManualEventEdit({ version: 1, scopeKey: info.key,
      inputs: basis.inputs.filter(r => !legacyIds.has(r.id)), evidence: basis.evidence,
      outputs: choices.outputs, exclusions: choices.exclusions,
      eventActions: choices.eventActions.filter(a => !legacyIds.has(a?.id)), candidateActions: choices.candidateActions },
    { correctableCandidateIds: basis.corrections.map(receipt => receipt.candidateId) });
    const canonical = { outputs: plan.outputs, exclusions: plan.exclusions,
      eventActions: [...plan.eventActions, ...legacyActions].sort((a, b) => a.id.localeCompare(b.id)), candidateActions: plan.candidateActions };
    const guards = sorted(new Set([...basis.guards, ...plan.guards]));
    return { choices: canonical, guards, hash: hash({ basisHash: row.basis_hash, choices: canonical, guards }), status: guards.length ? 'quarantined' : 'ready' };
  }
  function evidenceRecord(info, ref, roles) {
    const { clause, source } = validClause(info, ref.clause_id, true), manual = manualSource(info, source.source_id);
    return { id: clause.clause_id, sourceId: source.source_id, sourceMessageId: source.message_id, sessionId: source.session_id,
      speaker: source.speaker, recordedAt: source.recorded_at, start: clause.start, end: clause.end, quote: clause.text,
      revision: clause.revision, sourceRevision: source.revision, origin: manual ? 'manual' : 'native',
      purpose: ref.purpose,
      ...(manual ? { entryChannel: manual.entry_channel, enteredAt: manual.entered_at, disposition: manual.disposition } : {}) };
  }
  function record(info, row) {
    requireRow(row);
    const refs = inputRefs(info, row.id), clauses = clauseRefs(info, row.id), roles = new Map();
    const initialGuards = fixedGuards(row);
    const inputs = refs.map(ref => {
      const current = ref.input_type === 'event' ? eventRow(info, ref.input_id) : candidateRow(info, ref.input_id);
      let payload = null;
      if (active.has(row.status) && current?.revision === ref.input_revision) {
        payload = readPayload(ref.input_type === 'event' ? currentRevision(info, current).payload_json : current.payload_json);
        if (payload?.version === 19) for (const [field, purpose] of [['contextIds', 'context_only'], ['assertionIds', 'asserted'], ['uncertainIds', 'uncertain']]) {
          for (const id of payload[field]) if (roles.get(id) !== 'uncertain' && !(roles.get(id) === 'asserted' && purpose === 'context_only')) roles.set(id, purpose);
        }
      }
      const retainOriginalCandidate = payload && ref.input_type === 'candidate' && current.status === 'quarantined'
        && !initialGuards.includes(`input:${ref.input_id}:initial_quarantine`);
      return { type: ref.input_type, id: ref.input_id, revision: ref.input_revision, fingerprint: ref.fingerprint,
        ...(retainOriginalCandidate ? { retainOriginalCandidate: true } : {}),
        stale: current?.revision !== ref.input_revision, payload };
    });
    return { id: row.id, revision: row.revision, status: row.status, requestId: row.request_id,
      createdAt: row.created_at, updatedAt: row.updated_at, inputs, evidence: clauses.map(c => evidenceRecord(info, c, roles)),
      plan: row.plan_json ? json(row.plan_json) : null, initialGuards, outputs: outputRefs(info, row.id), fullHistory: false };
  }
  function effects(info, row, plan) {
    return { outputs: plan.choices.outputs.map(o => ({ key: o.key, eventId: o.targetEventId || `ev_${hash([info.key, row.id, o.key])}`,
      revision: o.targetEventId ? requireRow(eventRow(info, o.targetEventId)).revision + 1 : 1, kind: o.payload.kind, taskStatus: o.taskStatus })),
    events: plan.choices.eventActions, candidates: plan.choices.candidateActions };
  }
  function preview(info, row, authorizationRevision) {
    identifier(authorizationRevision);
    if (!active.has(row.status) || !row.plan_json) throw fail('MEMORY_CONFLICT');
    const plan = grouping(info, row, json(row.plan_json));
    if (row.plan_hash !== plan.hash || row.status !== plan.status) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const changes = effects(info, row, plan);
    return { id: row.id, revision: row.revision, status: row.status,
      impactHash: hash({ scopeKey: info.key, authorizationRevision, id: row.id, revision: row.revision, basisHash: row.basis_hash, planHash: row.plan_hash, effects: changes }),
      effects: changes, guards: plan.guards };
  }
  function clearOrphans(info, editId) {
    for (const row of db.prepare('SELECT source_id FROM event_manual_sources WHERE scope_key=? AND edit_id=?').all(info.key, editId)) {
      if (sourceHasReferences(info, row.source_id)) continue;
      const source = requireRow(sourceRow(info, row.source_id)); if (source.state !== 'active') continue;
      const clauses = db.prepare("SELECT * FROM event_clauses WHERE scope_key=? AND source_id=? AND state='active'").all(info.key, row.source_id);
      for (const clause of clauses) {
        db.prepare("UPDATE event_clauses SET text='',state='deleted',revision=revision+1 WHERE scope_key=? AND clause_id=?").run(info.key, clause.clause_id);
        db.prepare('INSERT OR IGNORE INTO event_source_tombstones VALUES (?,?,?,?,?,?)').run(source.source_id, info.key, clause.start, clause.end, source.content_hash, now());
      }
      db.prepare("UPDATE event_sources SET state='deleted',revision=revision+1 WHERE scope_key=? AND source_id=?").run(info.key, source.source_id);
    }
  }
  function approvedResult(info, row) {
    // Approval effects refer to immutable identities and revisions. Rehydrate
    // bodies only from their original history/evidence, never from a response
    // cache or the current event/candidate state. Withdrawn provenance closes
    // replay rather than reconstructing a removed plan or deleted body.
    if (!row.plan_json || !row.plan_hash) throw fail('MEMORY_EVENT_SOURCE_DELETED');
    if (fixedGuards(row).length) throw fail('MEMORY_EVENT_QUARANTINED');
    const choices = json(row.plan_json);
    if (hash({ basisHash: row.basis_hash, choices, guards: [] }) !== row.plan_hash) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const inputs = inputRefs(info, row.id), outputs = outputRefs(info, row.id);
    const input = (type, id, expectedRevision) => {
      const found = inputs.find(ref => ref.input_type === type && ref.input_id === id && ref.input_revision === expectedRevision);
      if (!found) throw fail('MEMORY_EVENT_STORE_CORRUPT'); return found;
    };
    const version = (eventId, savedRevision) => {
      const event = requireRow(eventRow(info, eventId));
      const saved = requireRow(db.prepare('SELECT * FROM event_revisions WHERE scope_key=? AND event_id=? AND revision=?').get(info.key, eventId, savedRevision));
      const payload = readPayload(saved.payload_json); if (!payload) throw fail('MEMORY_EVENT_SOURCE_DELETED');
      for (const clauseId of payload.memberIds) validClause(info, clauseId, true);
      return eventRecord(info, event, saved);
    };
    if (outputs.length !== choices.outputs.length) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const events = choices.outputs.map(output => {
      const saved = outputs.find(ref => ref.key === output.key), expectedId = output.targetEventId || `ev_${hash([info.key, row.id, output.key])}`;
      const action = output.targetEventId && choices.eventActions.find(ref => ref.id === output.targetEventId && ref.mode === 'revise');
      const expectedRevision = action ? input('event', action.id, action.expectedRevision).input_revision + 1 : 1;
      const origin = saved && db.prepare('SELECT edit_id,output_key FROM event_revision_edits WHERE scope_key=? AND event_id=? AND revision=?').get(info.key, saved.eventId, saved.revision);
      if (!saved || saved.eventId !== expectedId || saved.revision !== expectedRevision || origin?.edit_id !== row.id || origin?.output_key !== output.key) throw fail('MEMORY_EVENT_STORE_CORRUPT');
      return version(saved.eventId, saved.revision);
    });
    const expectedLinks = [], replaced = [];
    for (const action of choices.eventActions) if (action.mode === 'replace') {
      const fromRevision = input('event', action.id, action.expectedRevision).input_revision + 1;
      for (const key of action.outputKeys) {
        const to = outputs.find(output => output.key === key); if (!to) throw fail('MEMORY_EVENT_STORE_CORRUPT');
        expectedLinks.push([action.id, fromRevision, to.eventId, to.revision]);
      }
      replaced.push(version(action.id, fromRevision));
    }
    const actualLinks = db.prepare('SELECT from_event_id,from_revision,to_event_id,to_revision FROM event_replacement_links WHERE scope_key=? AND edit_id=?').all(info.key, row.id)
      .map(link => [link.from_event_id, link.from_revision, link.to_event_id, link.to_revision]);
    if (!equal(actualLinks.map(link => JSON.stringify(link)).sort(), expectedLinks.map(link => JSON.stringify(link)).sort())) throw fail('MEMORY_EVENT_STORE_CORRUPT');
    const candidates = choices.candidateActions.filter(action => action.mode === 'dismiss').map(action => ({ id: action.id,
      revision: input('candidate', action.id, action.expectedRevision).input_revision + 1, status: 'dismissed' }));
    return { draft: record(info, row), events, replaced, candidates, replayed: true };
  }
  function approve(info, row, choices, checked) {
    const at = now(), saved = [];
    // Create all output revisions before N:M links. The edit state and every
    // write roll back together if a later callback/index write fails.
    for (const output of choices.outputs) {
      const planned = checked.effects.outputs.find(o => o.key === output.key), fingerprint = hash([output.payload, output.taskStatus]);
      if (output.targetEventId) db.prepare("UPDATE events SET revision=revision+1,kind=?,status='active',task_status=?,updated_at=?,fingerprint=?,replaced_by=NULL WHERE scope_key=? AND id=?")
        .run(output.payload.kind, output.taskStatus, at, fingerprint, info.key, planned.eventId);
      else db.prepare("INSERT INTO events VALUES (?,?,1,?,'active',?,?,?,?,NULL)").run(planned.eventId, info.key, output.payload.kind, output.taskStatus, at, at, fingerprint);
      const event = requireRow(eventRow(info, planned.eventId));
      writeRevision(info, event, output.payload, output.targetEventId ? 'manual-evidence' : 'manual-approved');
      db.prepare('INSERT INTO event_edit_outputs VALUES (?,?,?,?,?)').run(row.id, info.key, output.key, event.id, event.revision);
      db.prepare('INSERT INTO event_revision_edits VALUES (?,?,?,?,?)').run(event.id, event.revision, info.key, row.id, output.key);
      saved.push({ event, payload: output.payload });
    }
    const replaced = [], candidates = [];
    for (const action of choices.eventActions) if (action.mode === 'replace') {
      const old = requireRow(eventRow(info, action.id)), data = readPayload(currentRevision(info, old).payload_json);
      const targets = action.outputKeys.map(key => checked.effects.outputs.find(o => o.key === key));
      db.prepare("UPDATE events SET revision=revision+1,status='superseded',updated_at=?,replaced_by=? WHERE scope_key=? AND id=?")
        .run(at, targets.length === 1 ? targets[0].eventId : null, info.key, old.id);
      const updated = eventRow(info, old.id); writeRevision(info, updated, data, 'superseded');
      for (const target of targets) db.prepare('INSERT INTO event_replacement_links VALUES (?,?,?,?,?,?)')
        .run(info.key, old.id, updated.revision, target.eventId, target.revision, row.id);
      replaced.push(updated); saved.push({ event: updated, payload: data });
    }
    for (const action of choices.candidateActions) if (action.mode === 'dismiss') {
      db.prepare("UPDATE event_candidates SET revision=revision+1,status='dismissed',payload_json=NULL WHERE scope_key=? AND id=?").run(info.key, action.id);
      db.prepare('DELETE FROM event_candidate_clauses WHERE scope_key=? AND candidate_id=?').run(info.key, action.id);
      const candidate = candidateRow(info, action.id); candidates.push({ id: candidate.id, revision: candidate.revision, status: candidate.status });
    }
    db.prepare("UPDATE event_edits SET status='approved',revision=revision+1,approval_hash=?,updated_at=? WHERE scope_key=? AND id=?").run(checked.impactHash, at, info.key, row.id);
    for (const item of saved) indexEvent(info, item.event, item.payload);
    return { draft: record(info, rowFor(info, row.id)), events: saved.filter(s => s.event.status === 'active').map(s => eventRecord(info, s.event)),
      replaced: replaced.map(e => eventRecord(info, e)), candidates };
  }
  const api = {
    startEventEdit({ scope, requestId, inputs = [], newSources = [] }) {
      const info = infoFor(scope); identifier(requestId); list(inputs, 8); list(newSources, 8);
      if (!inputs.length && !newSources.length) throw fail();
      const seen = new Set();
      for (const ref of inputs) { exact(ref, ['type', 'id', 'expectedRevision']); identifier(ref.id); revision(ref.expectedRevision);
        if (!['event', 'candidate'].includes(ref.type) || seen.has(ref.id)) throw fail(); seen.add(ref.id); }
      const keys = new Set();
      for (const source of newSources) { exact(source, ['clientKey', 'sessionId', 'text', 'disposition']); identifier(source.clientKey); identifier(source.sessionId);
        if (!Object.hasOwn(purposes, source.disposition) || keys.has(source.clientKey)) throw fail(); keys.add(source.clientKey); }
      const requestHash = hash({ inputs, newSources }), id = `ed_${hash([info.key, requestId])}`;
      return transaction(() => {
        const existing = rowFor(info, id);
        if (existing) { if (existing.request_hash !== requestHash) throw fail('MEMORY_CONFLICT'); return record(info, existing); }
        // Verify input and session fences before creating any durable draft.
        inputs.forEach(ref => readInput(info, ref)); newSources.forEach(s => authorize(info, s.sessionId));
        const at = now(), prepared = newSources.length ? prepareSources({ sources: newSources.map(s => ({ id: s.clientKey, text: s.text, speaker: 'operator', recordedAt: at })) }) : { sources: [], segments: [] };
        if (prepared.segments.length > 64) throw fail('MEMORY_EVENT_EDIT_LIMIT');
        db.prepare("INSERT INTO event_edits VALUES (?,?,1,'draft',?,?,?,NULL,NULL,'[]',NULL,?,?)").run(id, info.key, requestId, requestHash, '', at, at);
        const extra = [];
        for (const source of prepared.sources) {
          const original = newSources.find(s => s.clientKey === source.id), sourceId = `es_${hash([info.key, 'operator-console', id, source.id])}`;
          const contentHash = hash({ text: source.text, speaker: source.speaker, recordedAt: source.recordedAt });
          db.prepare("INSERT INTO event_sources VALUES (?,?,?,?,?,?,?,?,1,'active')").run(sourceId, info.key, original.sessionId, `manual:${id}:${source.id}`, source.speaker, source.recordedAt, contentHash, source.text.length);
          db.prepare('INSERT INTO event_manual_sources VALUES (?,?,?,?,?,?)').run(sourceId, info.key, id, 'operator-console', at, original.disposition);
          for (const segment of prepared.segments.filter(s => s.sourceId === source.id)) {
            const clauseId = `ec_${hash([sourceId, contentHash, segment.start, segment.end])}`;
            db.prepare("INSERT INTO event_clauses VALUES (?,?,?,?,?,?,?,1,'active')").run(clauseId, info.key, sourceId, segment.start, segment.end, segment.quote, hash(segment.quote)); extra.push(clauseId);
          }
        }
        const basis = snapshot(info, inputs, extra);
        for (const input of basis.inputs) db.prepare('INSERT INTO event_edit_inputs VALUES (?,?,?,?,?,?)').run(id, info.key, input.type, input.id, input.revision, input.fingerprint);
        for (const clause of basis.bindings) db.prepare('INSERT INTO event_edit_clauses VALUES (?,?,?,?,?,?,?,?)').run(id, info.key, clause.id, clause.sourceRevision, clause.revision, clause.textHash, clause.origin, clause.purpose);
        db.prepare('UPDATE event_edits SET basis_hash=?,initial_guards_json=?,status=? WHERE scope_key=? AND id=?')
          .run(basis.basisHash, JSON.stringify(basis.guards), basis.guards.length ? 'quarantined' : 'draft', info.key, id);
        return record(info, rowFor(info, id));
      });
    },
    getEventEdit({ scope, id }) { const info = infoFor(scope); return transaction(() => record(info, rowFor(info, id)), 'DEFERRED'); },
    listEventEdits({ scope, status = 'all', limit = 50, offset = 0 }) {
      const info = infoFor(scope);
      if (!['all', 'draft', 'ready', 'quarantined', 'approved', 'dismissed', 'invalidated'].includes(status)
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw fail();
      return transaction(() => { const condition = status === 'all' ? 'scope_key=?' : 'scope_key=? AND status=?', args = status === 'all' ? [info.key] : [info.key, status];
        return { drafts: db.prepare(`SELECT * FROM event_edits WHERE ${condition} ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`).all(...args, limit, offset).map(row => record(info, row)),
          total: db.prepare(`SELECT COUNT(*) AS n FROM event_edits WHERE ${condition}`).get(...args).n, limit, offset }; }, 'DEFERRED');
    },
    reviseEventEdit({ scope, id, expectedRevision, outputs, exclusions, eventActions, candidateActions }) {
      const info = infoFor(scope); return transaction(() => {
        const row = compare(rowFor(info, id), expectedRevision); if (!active.has(row.status)) throw fail('MEMORY_CONFLICT');
        const plan = grouping(info, row, { outputs, exclusions, eventActions, candidateActions });
        if (row.plan_hash === plan.hash) return record(info, row);
        db.prepare('UPDATE event_edits SET revision=revision+1,status=?,plan_hash=?,plan_json=?,updated_at=? WHERE scope_key=? AND id=?')
          .run(plan.status, plan.hash, JSON.stringify(plan.choices), now(), info.key, id);
        return record(info, rowFor(info, id));
      });
    },
    previewEventEdit({ scope, id, expectedRevision, authorizationRevision }) {
      const info = infoFor(scope); return transaction(() => preview(info, compare(rowFor(info, id), expectedRevision), authorizationRevision), 'DEFERRED');
    },
    reviewEventEdit({ scope, id, expectedRevision, decision, impactHash, authorizationRevision }) {
      const info = infoFor(scope); if (!['approve', 'dismiss'].includes(decision)) throw fail();
      return transaction(() => {
        const row = requireRow(rowFor(info, id));
        if (decision === 'approve' && row.status === 'approved' && [row.revision, row.revision - 1].includes(revision(expectedRevision))) {
          // A committed request never creates duplicate outputs, even after a lost response.
          identifier(authorizationRevision); if (row.approval_hash !== impactHash) throw fail('MEMORY_CONFLICT');
          return approvedResult(info, row);
        }
        compare(row, expectedRevision); if (!active.has(row.status)) throw fail('MEMORY_CONFLICT');
        if (decision === 'dismiss') {
          // Authorize all surviving evidence, but stale input revisions may be discarded.
          clauseRefs(info, id).forEach(ref => validClause(info, ref.clause_id, true));
          db.prepare("UPDATE event_edits SET status='dismissed',revision=revision+1,plan_json=NULL,plan_hash=NULL,updated_at=? WHERE scope_key=? AND id=?").run(now(), info.key, id);
          db.prepare('DELETE FROM event_edit_clauses WHERE scope_key=? AND edit_id=?').run(info.key, id); clearOrphans(info, id);
          return { draft: record(info, rowFor(info, id)), events: [], replaced: [], candidates: [] };
        }
        const checked = preview(info, row, authorizationRevision);
        if (checked.impactHash !== impactHash) throw fail('MEMORY_CONFLICT');
        if (checked.status !== 'ready' || checked.guards.length) throw fail('MEMORY_EVENT_QUARANTINED');
        return approve(info, row, json(row.plan_json), checked);
      });
    },
  };
  function deletionImpact(info, clauseIds, target) {
    const found = new Map();
    for (const clauseId of clauseIds) for (const row of db.prepare(`SELECT e.id,e.revision,e.status FROM event_edits e JOIN event_edit_clauses c ON c.edit_id=e.id AND c.scope_key=e.scope_key
      WHERE e.scope_key=? AND c.clause_id=? AND e.status IN ('draft','ready','quarantined','approved')`).all(info.key, clauseId)) found.set(row.id, row);
    if (target.kind === 'event') for (const row of db.prepare(`SELECT e.id,e.revision,e.status FROM event_edits e JOIN event_edit_inputs i ON i.edit_id=e.id AND i.scope_key=e.scope_key
      WHERE e.scope_key=? AND i.input_type='event' AND i.input_id=? AND e.status IN ('draft','ready','quarantined','approved')`).all(info.key, target.id)) found.set(row.id, row);
    return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  function expandDeletion(info, selected, target) {
    const clauses = new Map(selected.map(row => [row.clause_id, row]));
    // Abandoning a draft must not strand its otherwise-unreferenced manual
    // text. Include that text in the *preview*, before computing its hash.
    // A formal version, pending candidate or another surviving draft protects
    // a source from this orphan cleanup; its own evidence withdrawal is separate.
    let previous = -1;
    while (previous !== clauses.size) {
      previous = clauses.size;
      const edits = deletionImpact(info, [...clauses.keys()], target), removedIds = new Set(edits.map(e => e.id));
      for (const edit of edits) {
        for (const { source_id: sourceId } of db.prepare('SELECT source_id FROM event_manual_sources WHERE scope_key=? AND edit_id=?').all(info.key, edit.id)) {
          const retainedDraft = db.prepare(`SELECT DISTINCT e.id FROM event_edit_clauses x JOIN event_edits e ON e.id=x.edit_id AND e.scope_key=x.scope_key
            JOIN event_clauses c ON c.clause_id=x.clause_id AND c.scope_key=x.scope_key
            WHERE x.scope_key=? AND c.source_id=? AND e.status IN ('draft','ready','quarantined','approved')`).all(info.key, sourceId).some(e => !removedIds.has(e.id));
          if (retainedDraft) continue;
          const retainedBody = db.prepare(`SELECT 1 FROM event_clauses c WHERE c.scope_key=? AND c.source_id=? AND (
            EXISTS(SELECT 1 FROM event_revision_clauses x JOIN event_revisions r ON r.event_id=x.event_id AND r.revision=x.revision AND r.scope_key=x.scope_key
              WHERE x.clause_id=c.clause_id AND x.scope_key=c.scope_key AND r.payload_json IS NOT NULL)
            OR EXISTS(SELECT 1 FROM event_candidate_clauses x JOIN event_candidates a ON a.id=x.candidate_id AND a.scope_key=x.scope_key
              WHERE x.clause_id=c.clause_id AND x.scope_key=c.scope_key AND a.payload_json IS NOT NULL AND a.status IN ('pending','quarantined'))) LIMIT 1`).get(info.key, sourceId);
          if (retainedBody) continue;
          for (const clause of db.prepare("SELECT * FROM event_clauses WHERE scope_key=? AND source_id=? AND state='active'").all(info.key, sourceId)) clauses.set(clause.clause_id, clause);
        }
      }
    }
    return [...clauses.values()].sort((a, b) => a.clause_id.localeCompare(b.clause_id));
  }
  function withdraw(info, edits) {
    for (const edit of edits) {
      compare(rowFor(info, edit.id), edit.revision);
      db.prepare('UPDATE event_edits SET status=?,revision=revision+1,plan_json=NULL,plan_hash=NULL,updated_at=? WHERE scope_key=? AND id=?')
        .run(edit.status === 'approved' ? 'approved' : 'invalidated', now(), info.key, edit.id);
      db.prepare('DELETE FROM event_edit_clauses WHERE scope_key=? AND edit_id=?').run(info.key, edit.id);
    }
  }
  function guard(info, event, savedRevision) {
    const link = db.prepare(`SELECT e.*,o.event_id,o.event_revision FROM event_revision_edits r
      JOIN event_edit_outputs o ON o.edit_id=r.edit_id AND o.output_key=r.output_key AND o.scope_key=r.scope_key
      JOIN event_edits e ON e.id=r.edit_id AND e.scope_key=r.scope_key
      WHERE r.scope_key=? AND r.event_id=? AND r.revision=?`).get(info.key, event.id, savedRevision);
    if (!link || link.event_id !== event.id || link.event_revision !== savedRevision || link.status !== 'approved') throw fail('MEMORY_EVENT_STORE_CORRUPT');
    return fixedGuards(link).length > 0;
  }
  const fields = {
    startEventEdit: ['scope', 'requestId', 'inputs', 'newSources'], getEventEdit: ['scope', 'id'], listEventEdits: ['scope', 'status', 'limit', 'offset'],
    reviseEventEdit: ['scope', 'id', 'expectedRevision', 'outputs', 'exclusions', 'eventActions', 'candidateActions'],
    previewEventEdit: ['scope', 'id', 'expectedRevision', 'authorizationRevision'],
    reviewEventEdit: ['scope', 'id', 'expectedRevision', 'decision', 'impactHash', 'authorizationRevision'],
  };
  const checked = Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.ownKeys(value).some(key => !fields[name].includes(key))) throw fail();
    try { return fn(value); } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('EDIT_')) throw fail(error.code === 'EDIT_LIMIT' ? 'MEMORY_EVENT_EDIT_LIMIT' : 'MEMORY_EVENT_EDIT_GROUPING_INPUT');
      throw error;
    }
  }]));
  return { api: checked, manualSource, deletionImpact, expandDeletion, withdraw, guard };
}
