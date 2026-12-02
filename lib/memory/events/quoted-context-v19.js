// Called only after input/purpose/plan have passed the owning v19 contract.
// This is a conservative provenance gate, not an adoption classifier. In
// particular, rejecting or discussing a quotation may also require review.
export const QUOTED_CONTEXT_REVIEW_REASON = 'quoted_context_requires_review';
const REVIEW_REASONS = new Set(['FICTION_OR_HYPOTHESIS', 'QUOTED_MATERIAL']);

export function quotedContextProtectionV19({ purpose, eventPlan }) {
  const order = new Map(purpose.checks.map((check, index) => [check.matterId, index]));
  const quoted = new Set(purpose.checks.filter(check => check.disposition === 'context_only'
    && REVIEW_REASONS.has(check.reasonCode)).map(check => check.matterId));
  const sorted = values => Object.freeze([...values].sort((a, b) => order.get(a) - order.get(b)));
  const protections = [];
  for (const event of eventPlan.events) {
    const quotedContexts = new Set(event.contextIds.filter(id => quoted.has(id)));
    if (!quotedContexts.size) continue;
    const outgoing = new Map();
    for (const edge of event.dependencies) {
      if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
      outgoing.get(edge.fromId).push(edge.toId);
    }
    const quoteMatterIds = new Set(), dependentRootIds = new Set();
    for (const root of [...event.assertionIds, ...event.uncertainIds]) {
      const reachable = new Set([root]), queue = [root];
      for (let index = 0; index < queue.length; index++) for (const target of outgoing.get(queue[index]) || []) {
        if (reachable.has(target)) continue;
        reachable.add(target); queue.push(target);
      }
      for (const id of quotedContexts) if (reachable.has(id)) {
        quoteMatterIds.add(id); dependentRootIds.add(root);
      }
    }
    if (quoteMatterIds.size) protections.push(Object.freeze({ eventId: event.id,
      quoteMatterIds: sorted(quoteMatterIds), dependentRootIds: sorted(dependentRootIds) }));
  }
  return Object.freeze(protections);
}
