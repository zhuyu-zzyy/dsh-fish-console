// Durable v19 payload uses canonical clause identities only. Original text,
// scope authorization, purpose/audit provenance and clause revisions belong to
// the owning store; this pure module validates the persisted structural graph.
export const EVENT_PAYLOAD_V19_FACETS = Object.freeze(['date', 'time', 'notification', 'conditions', 'roles', 'references']);
export const EVENT_PAYLOAD_V19_DEPENDENCY_KINDS = Object.freeze(['reference', 'qualification', 'correction', 'adoption']);
export const EVENT_PAYLOAD_V19_LIMITS = Object.freeze({ maxMembers: 64, maxDependencies: 128 });
const fail = () => Object.assign(new Error('Invalid persisted v19 event payload'), { code: 'MEMORY_EVENT_PAYLOAD_V19' });
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail();
}
function ids(value, { nonempty = false } = {}) {
  if (!Array.isArray(value) || value.length > EVENT_PAYLOAD_V19_LIMITS.maxMembers || (nonempty && !value.length)
    || new Set(value).size !== value.length) throw fail();
  for (const id of value) if (typeof id !== 'string' || !/^ec_[a-f0-9]{64}$/u.test(id)) throw fail();
  return [...value].sort();
}

export function normalizeEventPayloadV19(value) {
  exact(value, ['version', 'kind', 'anchorIds', 'memberIds', 'assertionIds', 'contextIds', 'uncertainIds', 'dependencies', 'facets']);
  if (value.version !== 19 || !['event', 'standalone'].includes(value.kind)) throw fail();
  const assertionIds = ids(value.assertionIds), contextIds = ids(value.contextIds), uncertainIds = ids(value.uncertainIds);
  const union = [...assertionIds, ...contextIds, ...uncertainIds], members = new Set(union);
  const memberIds = ids(value.memberIds, { nonempty: true }), anchorIds = ids(value.anchorIds, { nonempty: true });
  if (!assertionIds.length && !uncertainIds.length) throw fail();
  if (members.size !== union.length || memberIds.length !== members.size || memberIds.some(id => !members.has(id))) throw fail();
  const roots = new Set([...assertionIds, ...uncertainIds]), assertions = new Set(assertionIds);
  if (anchorIds.some(id => !roots.has(id))) throw fail();
  exact(value.facets, EVENT_PAYLOAD_V19_FACETS);
  const facets = Object.fromEntries(EVENT_PAYLOAD_V19_FACETS.map(facet => {
    const refs = ids(value.facets[facet]);
    if (refs.some(id => !assertions.has(id))) throw fail();
    return [facet, refs];
  }));
  if (!Array.isArray(value.dependencies) || value.dependencies.length > EVENT_PAYLOAD_V19_LIMITS.maxDependencies) throw fail();
  const dependencies = [], seen = new Set(), outgoing = new Map();
  for (const edge of value.dependencies) {
    exact(edge, ['fromId', 'toId', 'kind']);
    if (!members.has(edge.fromId) || !members.has(edge.toId) || edge.fromId === edge.toId
      || !EVENT_PAYLOAD_V19_DEPENDENCY_KINDS.includes(edge.kind)) throw fail();
    const key = JSON.stringify([edge.fromId, edge.toId, edge.kind]);
    if (seen.has(key)) throw fail();
    seen.add(key); dependencies.push({ fromId: edge.fromId, toId: edge.toId, kind: edge.kind });
    if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
    outgoing.get(edge.fromId).push(edge.toId);
  }
  dependencies.sort((a, b) => a.fromId < b.fromId ? -1 : a.fromId > b.fromId ? 1
    : a.toId < b.toId ? -1 : a.toId > b.toId ? 1
      : EVENT_PAYLOAD_V19_DEPENDENCY_KINDS.indexOf(a.kind) - EVENT_PAYLOAD_V19_DEPENDENCY_KINDS.indexOf(b.kind));
  // Reachability, including cycles, visits each of at most 64 members and 128
  // edges once. A disconnected context cycle cannot authorize itself.
  const reachable = new Set(roots), queue = [...roots];
  for (let index = 0; index < queue.length; index++) for (const target of outgoing.get(queue[index]) || []) {
    if (!reachable.has(target)) { reachable.add(target); queue.push(target); }
  }
  if (contextIds.some(id => !reachable.has(id))) throw fail();
  return freeze({ version: 19, kind: value.kind, anchorIds, memberIds, assertionIds, contextIds, uncertainIds, dependencies, facets });
}

export function eventPayloadV19IsQuarantined(value) {
  const payload = normalizeEventPayloadV19(value);
  return payload.uncertainIds.length > 0 || payload.dependencies.some(edge => edge.kind === 'adoption');
}
