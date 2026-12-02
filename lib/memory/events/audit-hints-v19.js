// Both plans have already passed the owning contract. Deltas describe only
// what changed, without carrying over a prior opinion or proposing a fix.
import { EVENT_FACETS } from './contract.js';

const kinds = ['reference', 'qualification', 'correction', 'adoption'];
const tuple = edge => [Number(edge.fromId.slice(1)), Number(edge.toId.slice(1)), kinds.indexOf(edge.kind)];
const key = edge => JSON.stringify(tuple(edge));
const maxContextWitnesses = 16;

function facetIds(events) {
  return Object.fromEntries(EVENT_FACETS.map(facet => [facet, new Set(events.flatMap(event => event.facets[facet]))]));
}

function indexAssertionOwners(events) {
  const byMatter = new Map();
  for (const event of events) for (const matterId of event.assertionIds) {
    const owners = byMatter.get(matterId) ?? [];
    owners.push(event.id);
    byMatter.set(matterId, owners);
  }
  return byMatter;
}

const anchorKey = event => JSON.stringify([event.kind, event.anchorIds]);
function indexUniqueAnchors(events) {
  const byAnchor = new Map();
  for (const event of events) {
    const key = anchorKey(event);
    byAnchor.set(key, byAnchor.has(key) ? null : event);
  }
  return byAnchor;
}

function matterRole(event, matterId) {
  if (event.contextIds.includes(matterId)) return 'context';
  if (event.assertionIds.includes(matterId)) return 'assertion';
  if (event.uncertainIds.includes(matterId)) return 'uncertain';
  return 'absent';
}

function contextMembershipChanges(plan, priorPlan, focus, assertionOwners) {
  const priorAnchors = indexUniqueAnchors(priorPlan.events), currentAnchors = indexUniqueAnchors(plan.events);
  const priorAssertionOwners = indexAssertionOwners(priorPlan.events);
  const items = [];
  for (const event of plan.events) {
    if (!focus.has(event.id)) continue;
    const key = anchorKey(event), prior = priorAnchors.get(key);
    // Event names can be changed or reused during repair. Only an unambiguous
    // exact anchor match lets a local role change be compared across graphs.
    if (!prior || currentAnchors.get(key) !== event) continue;
    for (const matterId of new Set([...prior.contextIds, ...event.contextIds])) {
      const fromRole = matterRole(prior, matterId), toRole = matterRole(event, matterId);
      if (fromRole === toRole) continue;
      const sharedContext = (fromRole === 'context' && priorAssertionOwners.has(matterId))
        || (toRole === 'context' && assertionOwners.has(matterId));
      if (!sharedContext) continue;
      if (items.length === maxContextWitnesses) return { items, truncated: true };
      items.push({ eventId: event.id, matterId, fromRole, toRole });
    }
  }
  return { items, truncated: false };
}

export function buildEventAuditHintsV19({ plan, focusEventIds, priorPlan }) {
  const focus = new Set(focusEventIds);
  const assertionOwners = indexAssertionOwners(plan.events);
  const untaggedDependencySources = [];
  const contextOwnerWitnesses = { items: [], truncated: false };
  for (const event of plan.events) {
    if (!focus.has(event.id)) continue;
    const outgoing = new Set(event.dependencies.map(edge => edge.fromId));
    const labelled = new Set(event.facets.references);
    const matterIds = event.assertionIds.filter(id => outgoing.has(id) && !labelled.has(id));
    if (matterIds.length) untaggedDependencySources.push({ eventId: event.id, matterIds });
    for (const matterId of event.contextIds) {
      const assertionWitnessEventId = assertionOwners.get(matterId)?.find(id => id !== event.id);
      if (assertionWitnessEventId === undefined) continue;
      if (contextOwnerWitnesses.items.length === maxContextWitnesses) { contextOwnerWitnesses.truncated = true; break; }
      contextOwnerWitnesses.items.push({ eventId: event.id, matterId, assertionWitnessEventId,
        presentIncoming: event.dependencies.filter(edge => edge.toId === matterId) });
    }
  }
  const result = { auditChecks: { semanticReview: false, untaggedDependencySources } };
  if (contextOwnerWitnesses.items.length) result.auditChecks.contextOwnerWitnesses = contextOwnerWitnesses;
  if (priorPlan !== undefined) {
    const current = new Set(plan.events.flatMap(event => event.dependencies.map(key)));
    const removed = new Map();
    // Compare the complete graphs, including edges starting at context clauses
    // that no longer belong to any revised event. Event renames, order and
    // duplicate occurrences cannot manufacture a globally removed edge.
    for (const event of priorPlan.events) for (const edge of event.dependencies) {
      const identity = key(edge);
      if (!current.has(identity)) removed.set(identity, tuple(edge));
    }
    const removedDependencies = [...removed.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    result.repairDelta = { semanticReview: false, removedDependencies };
    // An owner rename or move is not a global deletion. Filter to assertions
    // in this audit page so each reported tag has a reviewable current owner.
    const oldFields = facetIds(priorPlan.events), newFields = facetIds(plan.events);
    const assertions = new Set(plan.events.filter(event => focus.has(event.id)).flatMap(event => event.assertionIds));
    const removedFacets = [...assertions].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).flatMap(matterId => {
      const fields = EVENT_FACETS.filter(facet => oldFields[facet].has(matterId) && !newFields[facet].has(matterId));
      return fields.length ? [{ matterId, fields }] : [];
    });
    if (removedFacets.length) result.repairDelta.removedFacets = removedFacets;
    const changes = contextMembershipChanges(plan, priorPlan, focus, assertionOwners);
    if (changes.items.length) result.repairDelta.contextMembershipChanges = changes;
  }
  return result;
}

export function buildContextMembershipConflictsV19(audits) {
  const items = [];
  for (const audit of audits) for (const { eventId, issues } of audit.checks) {
    const assertions = new Set(issues.filter(issue => issue.code === 'missing_assertion_owner').flatMap(issue => issue.matterIds));
    const removed = new Set(issues.filter(issue => issue.code === 'wrong_member').flatMap(issue => issue.matterIds));
    for (const matterId of assertions) if (removed.has(matterId)) {
      if (items.length === 64) return { items, truncated: true };
      items.push({ eventId, matterId });
    }
  }
  return { items, truncated: false };
}
