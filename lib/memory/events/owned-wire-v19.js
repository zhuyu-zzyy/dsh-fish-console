// Alternate transport only. The owning contract supplies fixed purpose and
// runs the existing complete v19 validator after decoding. No owner, field,
// anchor or dependency is inferred from source text or audit opinions.
export function decodeOwnedEventPlanV19(value, fixed, { facets, kinds, reject }) {
  const bad = (diagnostic, path, eventIndex, extra, code = 'MEMORY_EVENT_PLAN_OUTPUT') => {
    throw reject(code, diagnostic, path, eventIndex, { ...extra, wireFormat: compact ? 'compact_owned' : 'named_owned' });
  };
  const type = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const tupleDetails = (value, expectedCount, extra = {}) => ({ expectedCount,
    ...(Array.isArray(value) ? { actualCount: value.length } : {}), actualType: type(value), ...extra });
  const shape = (item, keys, path, eventIndex) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Reflect.ownKeys(item).length !== keys.length || keys.some(key => !Object.hasOwn(item, key))) {
      bad('INVALID_SCHEMA', path, eventIndex);
    }
  };
  const array = (item, max, path, eventIndex) => {
    if (!Array.isArray(item) || item.length > max) bad('INVALID_SCHEMA', path, eventIndex);
    return item;
  };
  const compact = Object.hasOwn(value, 'o');
  shape(value, ['v', compact ? 'o' : 'owned'], '$');
  if (value.v !== 19) bad('INVALID_SCHEMA', '$');
  const events = array(value[compact ? 'o' : 'owned'], Math.min(64, fixed.order.size), 'events');
  const ref = (id, path, eventIndex) => {
    if (compact) {
      if (!Number.isSafeInteger(id) || id < 0 || id >= fixed.order.size) bad('INVALID_REFERENCE', path, eventIndex);
      return fixed.input.matters[id].id;
    }
    if (!fixed.order.has(id)) bad('UNKNOWN_MATTER', path, eventIndex);
    return id;
  };
  let dependencyCount = 0;
  return { events: events.map((raw, eventIndex) => {
    const path = `events[${eventIndex}]`;
    let id, kind, anchors, owners, edges;
    if (compact) {
      if (!Array.isArray(raw) || raw.length !== 4) bad('OWNED_GROUP_SHAPE', path, eventIndex, tupleDetails(raw, 4));
      if (![0, 1].includes(raw[0])) bad('OWNED_KIND_INDEX', `${path}.kind`, eventIndex);
      [kind, anchors, owners, edges] = raw;
      kind = kind ? 'standalone' : 'event'; id = `e${eventIndex}`;
      anchors = array(anchors, fixed.order.size, `${path}.anchorIds`, eventIndex).map(index => ref(index, `${path}.anchorIds`, eventIndex));
    } else {
      shape(raw, ['id', 'kind', 'anchorIds', 'owners', 'dependencies'], path, eventIndex);
      ({ id, kind, anchorIds: anchors, owners, dependencies: edges } = raw);
    }
    // Anchors are a set of explicitly selected evidence IDs. Repeating an
    // identical ID in this model-only wire contributes no new claim. Check the
    // raw bound and every reference before collapsing this presentation detail;
    // canonical/legacy plans and owner/field/dependency duplicates stay strict.
    anchors = [...new Set(array(anchors, 64, `${path}.anchorIds`, eventIndex)
      .map(anchor => compact ? anchor : ref(anchor, `${path}.anchorIds`, eventIndex)))];
    const assertionIds = [], uncertainIds = [], roots = new Set();
    const fields = Object.fromEntries(facets.map(facet => [facet, []]));
    // Per-event uniqueness is unchanged. The same source can remain an owner
    // of other events; v19 does not impose a global unique-owner restriction.
    for (const [ownerIndex, owner] of array(owners, fixed.order.size, `${path}.assertionIds`, eventIndex).entries()) {
      let matterId, tags;
      if (compact) {
        if (Number.isSafeInteger(owner)) { matterId = ref(owner, `${path}.assertionIds`, eventIndex); tags = []; }
        else if (Array.isArray(owner) && owner.length === 1) {
          // An explicit no-field owner alias, equivalent to N and [N,[]].
          // ref remains strict; neither purpose nor missing fields are inferred.
          matterId = ref(owner[0], `${path}.assertionIds`, eventIndex); tags = [];
        } else {
          if (!Array.isArray(owner) || owner.length !== 2) bad('OWNED_OWNER_SHAPE', `${path}.assertionIds`, eventIndex,
            tupleDetails(owner, 2, { ownerIndex }));
          matterId = ref(owner[0], `${path}.assertionIds`, eventIndex);
          if (!Array.isArray(owner[1]) || owner[1].length > facets.length) bad('OWNED_FIELDS_SHAPE', `${path}.facets`, eventIndex,
            { actualType: type(owner[1]), ...(Array.isArray(owner[1]) ? { actualCount: owner[1].length } : {}), ownerIndex });
          tags = owner[1].map(index => {
            if (!Number.isSafeInteger(index) || index < 0 || index >= facets.length) bad('OWNED_FIELD_INDEX', `${path}.facets`, eventIndex, { ownerIndex });
            return facets[index];
          });
        }
      } else {
        shape(owner, ['id', 'fields'], path, eventIndex);
        matterId = ref(owner.id, `${path}.assertionIds`, eventIndex);
        tags = array(owner.fields, facets.length, `${path}.facets`, eventIndex);
      }
      if (roots.has(matterId)) bad('INVALID_REFERENCE', `${path}.assertionIds`, eventIndex);
      if (new Set(tags).size !== tags.length || tags.some(tag => !facets.includes(tag))) bad('INVALID_REFERENCE', `${path}.facets`, eventIndex);
      roots.add(matterId);
      const purpose = fixed.dispositions.get(matterId);
      if (purpose === 'asserted') assertionIds.push(matterId);
      else if (purpose === 'uncertain') {
        // Fixed uncertainty takes precedence over model display tags. Validate
        // those tags above, but withhold them from fact facets. Keep the owner,
        // anchors and dependencies so ordinary quarantine propagation remains
        // mandatory. This narrow model-wire normalization does not promote U,
        // infer a fact, or relax canonical/legacy validation.
        uncertainIds.push(matterId);
        continue;
      }
      else bad('INVALID_PURPOSE_ASSIGNMENT', path, eventIndex, { matterId });
      for (const facet of tags) fields[facet].push(matterId);
    }
    if (!Array.isArray(edges)) bad(compact ? 'OWNED_DEPENDENCIES_SHAPE' : 'INVALID_SCHEMA', `${path}.dependencies`, eventIndex,
      { actualType: type(edges) });
    dependencyCount += edges.length;
    if (dependencyCount > 128) bad('DEPENDENCY_LIMIT', `${path}.dependencies`, eventIndex, undefined, 'MEMORY_EVENT_DEPENDENCY_LIMIT');
    const contexts = new Set();
    const dependencies = edges.map((edge, edgeIndex) => {
      const edgePath = `${path}.dependencies[${edgeIndex}]`;
      let fromId, toId, dependencyKind;
      if (compact) {
        if (!Array.isArray(edge) || edge.length !== 3) bad('OWNED_EDGE_SHAPE', edgePath, eventIndex, tupleDetails(edge, 3));
        if (!Number.isSafeInteger(edge[2]) || edge[2] < 0 || edge[2] >= kinds.length) bad('OWNED_DEPENDENCY_INDEX', edgePath, eventIndex);
        fromId = ref(edge[0], edgePath, eventIndex); toId = ref(edge[1], edgePath, eventIndex); dependencyKind = kinds[edge[2]];
      } else {
        shape(edge, ['fromId', 'toId', 'kind'], edgePath, eventIndex);
        fromId = ref(edge.fromId, edgePath, eventIndex); toId = ref(edge.toId, edgePath, eventIndex); dependencyKind = edge.kind;
        if (!kinds.includes(dependencyKind)) bad('INVALID_DEPENDENCY_KIND', edgePath, eventIndex);
      }
      for (const endpoint of [fromId, toId]) if (!roots.has(endpoint)) contexts.add(endpoint);
      return { fromId, toId, kind: dependencyKind };
    });
    // Context is a structural consequence of declared endpoints, not a fact
    // promotion. The existing validator still rejects U-as-context, disconnected
    // chains, missing owners, self edges and duplicates, and applies quarantine.
    return { id, kind, anchorIds: anchors, assertionIds, contextIds: [...contexts].sort((a, b) => fixed.order.get(a) - fixed.order.get(b)),
      uncertainIds, dependencies, facets: fields };
  }) };
}

/** Lossless serializer for already valid canonical plans, also used by local
 * capacity/differential checks. It never repairs malformed legacy payloads. */
export function encodeOwnedEventPlanV19(events, { compact, facets, kinds }) {
  const fail = () => { throw Object.assign(new Error('Invalid canonical owned-wire source'), { code: 'MEMORY_EVENT_PLAN_OUTPUT' }); };
  const index = id => {
    if (typeof id !== 'string' || !/^m(?:0|[1-9]\d*)$/u.test(id) || Number(id.slice(1)) >= 64) fail();
    return Number(id.slice(1));
  };
  const groups = events.map(event => {
    const roots = [...event.assertionIds, ...event.uncertainIds].sort((a, b) => index(a) - index(b));
    const rootSet = new Set(roots), contextSet = new Set(event.contextIds);
    const endpoints = new Set(event.dependencies.flatMap(edge => [edge.fromId, edge.toId]).filter(id => !rootSet.has(id)));
    if (rootSet.size !== roots.length || contextSet.size !== event.contextIds.length
      || endpoints.size !== contextSet.size || [...endpoints].some(id => !contextSet.has(id))) fail();
    const owners = roots.map(id => ({ id, fields: facets.filter(facet => event.facets[facet].includes(id)) }));
    if (!compact) return { id: event.id, kind: event.kind, anchorIds: [...event.anchorIds], owners,
      dependencies: event.dependencies.map(edge => ({ ...edge })) };
    return [event.kind === 'standalone' ? 1 : 0, event.anchorIds.map(index),
      owners.map(owner => owner.fields.length ? [index(owner.id), owner.fields.map(facet => facets.indexOf(facet))] : index(owner.id)),
      event.dependencies.map(edge => [index(edge.fromId), index(edge.toId), kinds.indexOf(edge.kind)])];
  });
  return compact ? { v: 19, o: groups } : { v: 19, owned: groups };
}
