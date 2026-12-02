import { createHash } from 'node:crypto';

// Only an already validated plan and focus can name these slots. The key
// lets the host check that an ordered reply belongs to this exact page.
export function auditRetrySlotsV19({ input, purpose, plan, focusEventIds }) {
  const pageKey = createHash('sha256').update(JSON.stringify([
    input.inputFingerprint, purpose.fingerprint, plan.events, focusEventIds,
  ])).digest('hex').slice(0, 16);
  return { pageKey, focusEventIds };
}

export function useAuditRetrySlotsV19(diagnostics) {
  return diagnostics?.issues.some(issue => issue.outsideFocusEventIds?.length
    || ['FRAGMENT_CURRENT_OWNER_REQUIRED', 'FRAGMENT_RELATED_OWNER_REQUIRED'].includes(issue.code)) ?? false;
}

// Compact fragment opinions name the same explicit evidence IDs as the
// canonical format. Only the event labels can be derived by the host.
function deriveFragmentOwners(issue, currentId, owners) {
  if (issue?.code !== 'fragmented_event' || Object.hasOwn(issue, 'relatedEventIds')
    || Object.keys(issue).length !== 4 || !Object.hasOwn(issue, 'facet')
    || !Object.hasOwn(issue, 'reason') || !Array.isArray(issue.matterIds) || issue.matterIds.length > owners.size) return issue;
  const selected = new Set(issue.matterIds.map(id => owners.get(id)));
  if (selected.has(undefined) || !selected.has(currentId) || selected.size < 2) return issue;
  return { ...issue, relatedEventIds: [...selected].filter(id => id !== currentId) };
}

/** Translate only exact page coverage. Invalid child opinions travel intact
 * to the canonical parser so it can reject or retain their valid siblings. */
export function decodeAuditRetrySlotsV19(value, context, maxIssuesPerSlot, responseToRetry) {
  const { pageKey, focusEventIds } = auditRetrySlotsV19(context);
  if (value?.auditFormat !== 2 || (Object.hasOwn(value, 'pageKey')
    ? Object.keys(value).length !== 3 || value.pageKey !== pageKey
    : !responseToRetry || Object.keys(value).length !== 2)
    || !Array.isArray(value.issueLists) || value.issueLists.length !== focusEventIds.length) return null;
  const owners = new Map(), shared = new Set();
  for (const event of context.plan.events) for (const id of [...event.assertionIds, ...event.uncertainIds]) {
    if (owners.has(id)) shared.add(id);
    else owners.set(id, event.id);
  }
  for (const id of shared) owners.delete(id);
  const checks = focusEventIds.map((eventId, index) => {
    let issues = value.issueLists[index];
    // Some providers wrap the entire nonempty list in one extra array. Its
    // page position is unambiguous. Never turn nested empties into clean checks
    // or flatten several groups that might belong to different events.
    if (responseToRetry && Array.isArray(issues) && issues.length === 1
      && Array.isArray(issues[0]) && issues[0].length > 0 && issues[0].length <= maxIssuesPerSlot
      && issues[0].every(item => item && typeof item === 'object' && !Array.isArray(item))) {
      issues = issues[0];
    }
    return { eventId, issues: Array.isArray(issues) && issues.length <= maxIssuesPerSlot
      ? issues.map(issue => deriveFragmentOwners(issue, eventId, owners)) : issues };
  });
  return { auditFormat: 2, checks };
}
