// A derived reading aid, never an alternative canonical input or a semantic
// verdict. The owning builder must validate its plan before calling this
// helper. Identity/reference checks here prevent a mismatched view, but do not
// replace the contract's complete plan, coverage or dependency validation.
import { EVENT_FACETS, freezeEventData } from './contract.js';
import { validateEventInputV19 } from './input-v19.js';
import { validatePurpose } from './purpose-v19.js';

const kinds = ['reference', 'qualification', 'correction', 'adoption'];
const fail = () => Object.assign(new Error('Invalid v19 original-evidence reading view'), { code: 'MEMORY_EVENT_READING_VIEW_INPUT' });
function refs(value, allowed, nonempty = false) {
  if (!Array.isArray(value) || value.length > 64 || (nonempty && !value.length)
    || new Set(value).size !== value.length || value.some(id => !allowed.has(id))) throw fail();
  return value;
}

export function buildEventReadingViewV19(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Reflect.ownKeys(options).some(key => !['input', 'purpose', 'plan', 'focusEventIds'].includes(key))) throw fail();
  const input = validateEventInputV19(options.input), purpose = validatePurpose(options.purpose, input);
  const { plan } = options, planSupplied = plan !== undefined;
  const matterIds = new Set(input.matters.map(matter => matter.id));
  const dispositions = new Map(purpose.checks.map(check => [check.matterId, check.disposition]));
  const segments = new Map(input.segments.map(segment => [segment.id, segment]));
  const eventIds = new Set(), indexed = []; let edgeCount = 0;
  if (planSupplied) {
    if (!plan || plan.version !== 19 || plan.inputFingerprint !== input.inputFingerprint
      || plan.purposeFingerprint !== purpose.fingerprint || !Array.isArray(plan.events)
      || plan.events.length > Math.min(64, input.matters.length)) throw fail();
    for (const event of plan.events) {
      if (!event || typeof event.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(event.id)
        || eventIds.has(event.id) || !['event', 'standalone'].includes(event.kind)) throw fail();
      eventIds.add(event.id);
      const roles = new Map(), owners = new Set();
      for (const [key, role] of [['assertionIds', 'assertion'], ['contextIds', 'context'], ['uncertainIds', 'uncertain']]) {
        for (const id of refs(event[key], matterIds)) {
          const disposition = dispositions.get(id);
          if (roles.has(id) || (role === 'assertion' && disposition !== 'asserted')
            || (role === 'uncertain' && disposition !== 'uncertain') || (role === 'context' && disposition === 'uncertain')) throw fail();
          roles.set(id, role); if (role !== 'context') owners.add(id);
        }
      }
      refs(event.anchorIds, owners, true);
      refs(event.memberIds, matterIds);
      if (event.memberIds.length !== roles.size || event.memberIds.some(id => !roles.has(id))) throw fail();
      if (!event.facets || typeof event.facets !== 'object' || Array.isArray(event.facets)
        || Reflect.ownKeys(event.facets).length !== EVENT_FACETS.length
        || EVENT_FACETS.some(field => !Object.hasOwn(event.facets, field))) throw fail();
      const assertions = new Set(event.assertionIds);
      for (const field of EVENT_FACETS) refs(event.facets[field], assertions);
      if (!Array.isArray(event.dependencies) || (edgeCount += event.dependencies.length) > 128) throw fail();
      const outgoing = new Map(), edges = new Set();
      for (const edge of event.dependencies) {
        if (!edge || typeof edge !== 'object' || Array.isArray(edge) || Reflect.ownKeys(edge).length !== 3
          || !['fromId', 'toId', 'kind'].every(key => Object.hasOwn(edge, key))
          || !roles.has(edge.fromId) || !roles.has(edge.toId) || edge.fromId === edge.toId || !kinds.includes(edge.kind)) throw fail();
        const identity = JSON.stringify([edge.fromId, edge.toId, edge.kind]);
        if (edges.has(identity)) throw fail(); edges.add(identity);
        const list = outgoing.get(edge.fromId) ?? []; list.push(edge); outgoing.set(edge.fromId, list);
      }
      indexed.push({ event, roles, owners, outgoing });
    }
  }
  const requestedFocus = options.focusEventIds === undefined ? [...eventIds] : refs(options.focusEventIds, eventIds);
  const focus = new Set(requestedFocus), focusEventIds = [...eventIds].filter(id => focus.has(id));
  const rows = input.matters.map(matter => {
    // Canonical v19 input currently gives every matter exactly one segment.
    // Do not invent concatenation or a source identity if that contract changes.
    if (matter.segmentIds.length !== 1) throw fail();
    const segment = segments.get(matter.segmentIds[0]); if (!segment) throw fail();
    return {
      matterId: matter.id, sourceId: segment.sourceId, quote: segment.quote, purpose: dispositions.get(matter.id),
      ownerEventIds: indexed.filter(item => item.owners.has(matter.id)).map(item => item.event.id),
      focusMemberships: indexed.filter(item => focus.has(item.event.id) && item.roles.has(matter.id)).map(({ event, roles, outgoing }) => ({
        eventId: event.id, role: roles.get(matter.id), isAnchor: event.anchorIds.includes(matter.id),
        fields: roles.get(matter.id) === 'assertion' ? EVENT_FACETS.filter(field => event.facets[field].includes(matter.id)) : [],
        outgoing: (outgoing.get(matter.id) ?? []).map(({ fromId, toId, kind }) => ({ fromId, toId, kind })),
      })),
    };
  });
  return freezeEventData({ version: 1, semanticReview: false, inputFingerprint: input.inputFingerprint,
    purposeFingerprint: purpose.fingerprint, planSupplied, focusEventIds, rows });
}
