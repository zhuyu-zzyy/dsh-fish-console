import { isDeepStrictEqual } from 'node:util';

// A closed, affirmative assignment with both instance names repeated. Scope,
// action and the source actor stay together in the original clause.
const assignment = /^(?<actor>\p{Script=Han}{2,4}?)(?:同时)?负责(?<first>\p{Script=Han}{2,12}?场)(?:和|与|及)(?<second>\p{Script=Han}{2,12}?场)两场(?:的)?(?<role>签到|检票|接待|登记|引导|主持|场务|摄影|布置|联络)。$/u;
const uncertainText = /不|未|无|待|只|仅|若|如|假|疑|可能|据说|打算|能否|或者|但/u;

/** Inspect only the canonical plan and complete audit. The caller still
 * validates the revised plan and requires independent review. */
export function explicitSharedRolePromotionV19({ input, purpose, plan, audits, scope }) {
  if (scope.protectedMatterIds.length || input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete
    || input.window.omittedCount || input.window.sequenceGaps.length) return null;

  const findings = audits.flatMap(audit => audit.checks.flatMap(({ eventId, issues }) => issues.map(issue => ({ eventId, issue }))));
  const promotions = findings.filter(({ issue }) => issue.code === 'missing_assertion_owner');
  if (promotions.length !== 1) return null;
  const { eventId, issue } = promotions[0];
  if (issue.matterIds.length !== 1 || issue.relatedEventIds.length !== 1) return null;
  const [matterId] = issue.matterIds;
  const target = plan.events.find(event => event.id === eventId);
  const witness = plan.events.find(event => event.id === issue.relatedEventIds[0]);
  if (!target?.contextIds.includes(matterId) || !witness?.facets.roles.includes(matterId)
    || plan.events.filter(event => event.memberIds.includes(matterId)).length !== 2
    || [target, witness].some(event => event.kind !== 'event' || event.anchorIds.length !== 1 || event.anchorIds[0] === matterId)) return null;

  const [targetAnchor] = target.anchorIds, [witnessAnchor] = witness.anchorIds;
  if (targetAnchor === witnessAnchor || !target.facets.roles.includes(targetAnchor)) return null;
  const reference = target.dependencies.find(edge => edge.fromId === targetAnchor && edge.toId === matterId && edge.kind === 'reference');
  if (!reference || findings.some(row => row !== promotions[0] && (row.eventId !== eventId
    || row.issue.code !== 'missing_dependency' || !isDeepStrictEqual(row.issue.dependency, reference)))) return null;

  const segments = new Map(input.segments.map(segment => [segment.id, segment]));
  const matters = new Map(input.matters.map(matter => [matter.id, matter]));
  const exactSegment = id => {
    const ids = matters.get(id)?.segmentIds;
    return ids?.length === 1 ? segments.get(ids[0]) : undefined;
  };
  const evidence = [targetAnchor, witnessAnchor, matterId].map(exactSegment);
  const [targetText, witnessText, roleText] = evidence;
  if (!roleText || evidence.some(segment => segment?.sourceId !== roleText.sourceId)
    || targetText.start >= roleText.start || witnessText.start >= roleText.start
    || !input.focusSourceIds.includes(roleText.sourceId)) return null;
  const [earlier, later, assignmentText] = [...evidence].sort((a, b) => a.start - b.start);
  if (earlier.start !== 0 || earlier.end !== later.start || later.end !== assignmentText.start) return null;

  const assertedByUser = new Set(purpose.checks.filter(check => check.disposition === 'asserted'
    && check.reasonCode === 'REAL_USER_STATEMENT').map(check => check.matterId));
  if (![targetAnchor, witnessAnchor, matterId].every(id => assertedByUser.has(id))) return null;

  const match = assignment.exec(roleText.quote);
  if (!match) return null;
  const { actor, first, second, role } = match.groups;
  if (first === second || [actor, first, second].some(value => uncertainText.test(value))) return null;
  // The two distinct titles must bind the exact existing anchors. A title
  // appearing as an anchor in more than one event leaves the normal repair.
  for (const [own, other] of [[first, second], [second, first]]) {
    if (!targetText.quote.startsWith(`${own}的${role}`)
      || !['交给下文安排的负责人。', '交给后文指定的负责人。', '由下文安排的负责人负责。']
        .includes(targetText.quote.slice(own.length + role.length + 1))
      || witnessText.quote !== `${other}是另一次独立活动。`) continue;
    const titleOwners = title => plan.events.filter(event => event.anchorIds.some(id => {
      const quote = exactSegment(id)?.quote;
      return quote?.startsWith(title);
    }));
    if (titleOwners(own).length === 1 && titleOwners(other).length === 1) return { eventId, matterId };
  }
  return null;
}
