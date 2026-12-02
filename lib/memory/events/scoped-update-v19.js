import { normalizeEventPayloadV19 } from './payload-v19.js';

// An explicit current observation can propose a revision of exactly one
// previously observed condition. All other utterances stay on ordinary review.
const literal = text => text.trim().replace(/[。，；,.!！;]$/u, '');
const unsafe = /[“”「」『』"'？?]|转述|据说|举例|假设|如果|除非|可能|应该|是否|能否|听说|预计|计划|但愿|希望|不代表|上周|昨天|此前|当时/u;
const state = /^([\p{Script=Han}A-Za-z0-9]{2,24}?)(?:目前|现在|现今)?(已经|已|仍然不|仍不|尚未|仍未|还没有|还没)(连通|开放|到场|到位|到齐|就绪|送达|签收|到账|获批|启用|完成)$/u;
function observation(text) {
  const match = state.exec(text);
  if (!match || unsafe.test(text)) return null;
  return { subject: match[1], positive: match[2] === '已' || match[2] === '已经', predicate: match[3] };
}
export function explicitScopedUpdate(candidate) {
  if (candidate.status !== 'pending' || candidate.payload?.version !== 19 ||
    candidate.payload.assertionIds.length !== 1 || candidate.clauses.length !== 1) return null;
  const clause = candidate.clauses[0], raw = literal(clause.quote);
  if (unsafe.test(raw) || clause.origin === 'manual') return null;
  const named = /^(?:刚(?:刚)?核实(?:了)?|刚确认(?:了)?|更新一下|上次(?:提到|说)的|关于)?([\p{Script=Han}A-Za-z0-9-]{2,32})的([^的]+)$/u.exec(raw);
  const fact = named && observation(named[2]);
  return fact ? { ...fact, topic: named[1], clause } : null;
}
export function namesUpdateTopic(record, topic) {
  return record.clauses.some(c => record.payload.anchorIds.includes(c.id) &&
    literal(c.quote).startsWith(topic) && /^(?:的|启动|开始|须|需要|必须|将|已|尚|仍|还|定在|原定|改到|[，。,:：]|$)/u.test(literal(c.quote).slice(topic.length)));
}
export function scopedUpdatePlan(record, candidate, change) {
  const p = record.payload;
  if (p.kind !== 'event' || p.version !== 19 || p.memberIds.length >= 64 || p.uncertainIds.length ||
    p.dependencies.some(edge => edge.kind === 'adoption') || record.status === 'quarantined' ||
    record.clauses.some(c => c.sessionId === change.clause.sessionId || c.recordedAt >= change.clause.recordedAt)) return null;
  const observations = record.clauses.filter(c => p.assertionIds.includes(c.id)).filter(c => {
    const text = literal(c.quote);
    const previous = observation(text.startsWith(change.topic + '的') ? text.slice(change.topic.length + 1) : text);
    return previous?.subject === change.subject && previous.predicate === change.predicate;
  });
  if (observations.length !== 1) return null;
  const old = observations[0], raw = literal(old.quote);
  const previous = observation(raw.startsWith(change.topic + '的') ? raw.slice(change.topic.length + 1) : raw);
  if (previous.positive === change.positive || !p.facets.conditions.includes(old.id) || p.anchorIds.includes(old.id)) return null;
  // Another claim can depend on the old state specifically. Such a history
  // needs individual review, since rebinding it could invert causality.
  if (p.dependencies.some(edge => edge.toId === old.id || (edge.fromId === old.id &&
    (!['qualification', 'reference'].includes(edge.kind) || !p.facets.conditions.includes(edge.toId))))) return null;
  const replace = ids => ids.map(id => id === old.id ? change.clause.id : id);
  const next = normalizeEventPayloadV19({ ...p, memberIds: replace(p.memberIds), assertionIds: replace(p.assertionIds),
    dependencies: p.dependencies.map(edge => edge.fromId === old.id ? { ...edge, fromId: change.clause.id } : edge),
    facets: Object.fromEntries(Object.entries(p.facets).map(([key, ids]) => [key, replace(ids)])) });
  const active = record.status === 'active';
  const ref = (type, row) => ({ type, id: row.id, expectedRevision: row.revision });
  const inputs = [ref(active ? 'event' : 'candidate', record), ref('candidate', candidate)];
  return { inputs, choices: {
    outputs: [{ key: 'update', targetEventId: active ? record.id : null, taskStatus: record.taskStatus ?? null, payload: next }],
    exclusions: [{ clauseId: old.id, reason: 'superseded' }],
    eventActions: active ? [{ id: record.id, expectedRevision: record.revision, mode: 'revise', outputKeys: ['update'] }] : [],
    candidateActions: inputs.filter(row => row.type === 'candidate').map(({ id, expectedRevision }) => ({ id, expectedRevision, mode: 'dismiss' })),
  } };
}
