import { createHash } from 'node:crypto';
import { hasFragmentSeparationBoundaryV19 } from './fragment-separation-v19.js';
import { pairedCorrectionEvidenceV19 } from './cross-event-evidence-v19.js';

const MAX_REVIEWS = 6;
const MAX_REASON = 320;
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const eventPair = (first, second) => JSON.stringify([first, second].sort());

// A response names a review, never a replacement owner or evidence ID. All
// evidence is located in the validated graph and left unchanged until review.
export function buildFragmentReviewsV19({ input, plan, priorPlan, focusEventIds, diagnostics, previous, sourceMatches, onPreviousReview }) {
  if (!diagnostics || diagnostics.structureAccepted || input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete
    || diagnostics.issues.some(row => row.code === 'FOCUS_COVERAGE')
    || !exact(previous, ['auditFormat', 'checks']) || previous.auditFormat !== 2
    || !Array.isArray(previous.checks) || previous.checks.length !== focusEventIds.length) return null;
  const focus = new Set(focusEventIds);
  const possibleComment = diagnostics.nullCommentShadow !== undefined;
  for (const row of previous.checks) {
    const fields = possibleComment && row?.comment === null ? ['eventId', 'issues', 'comment'] : ['eventId', 'issues'];
    if (!exact(row, fields) || !focus.delete(row.eventId) || !Array.isArray(row.issues)) return null;
  }
  const eventById = new Map(plan.events.map(event => [event.id, event]));
  const owners = new Map();
  for (const event of plan.events) for (const id of [...event.assertionIds, ...event.uncertainIds]) {
    owners.set(id, owners.has(id) ? null : event.id);
  }
  const asserted = (event, ids) => event?.kind === 'event' && ids.length > 0 && ids.every(id => owners.get(id) === event.id
    && event.assertionIds.includes(id));
  const order = new Map(input.matters.map((matter, index) => [matter.id, index]));
  const items = [], pairs = new Set();
  const scope = createHash('sha256').update(JSON.stringify([
    input.inputFingerprint, diagnostics.purposeFingerprint, diagnostics.planFingerprint,
    diagnostics.focusFingerprint, diagnostics.previousOutputHash, priorPlan?.events ?? null,
  ])).digest('hex');
  function add(current, related, currentMatterIds, relatedMatterIds, source, correctionEvidence, witnessOptions) {
    if (!current || !related || current.id === related.id || !focusEventIds.includes(current.id)
      || !asserted(current, currentMatterIds) || !asserted(related, witnessOptions ?? relatedMatterIds)) return;
    const pair = eventPair(current.id, related.id);
    if (pairs.has(pair) || items.length >= MAX_REVIEWS) return;
    pairs.add(pair);
    const item = { eventId: current.id, relatedEventId: related.id, currentMatterIds, relatedMatterIds, source,
      ...(correctionEvidence ? { correctionEvidence } : {}), ...(witnessOptions ? { witnessOptions } : {}) };
    const reviewId = createHash('sha256').update(JSON.stringify([scope, item])).digest('hex').slice(0, 16);
    items.push({ reviewId, ...item });
    return reviewId;
  }
  const diagnosticsRows = [...diagnostics.issues, ...(diagnostics.nullCommentShadow?.issues ?? [])];
  for (const row of diagnosticsRows) {
    if (row.code !== 'FRAGMENT_RELATED_OWNER_REQUIRED') continue;
    const position = /^checks\[(\d+)\]\.issues\[(\d+)\]\.relatedEventIds$/u.exec(row.path);
    if (!position) continue;
    const checkIndex = Number(position[1]), issueIndex = Number(position[2]);
    const check = previous.checks[checkIndex], suggestion = check?.issues[issueIndex];
    const current = eventById.get(check?.eventId);
    if (current !== plan.events[row.eventIndex] || suggestion?.code !== 'fragmented_event'
      || !asserted(current, suggestion.matterIds) || suggestion.matterIds.length > 16) continue;
    const peers = suggestion.relatedEventIds;
    // A multi-peer comparison shares this page only when every owner can give
    // its own verdict here. Cross-page claims retain the existing transfer review.
    if (!peers.length || peers.length > MAX_REVIEWS - items.length || new Set(peers).size !== peers.length
      || (peers.length > 1 && peers.some(id => !focusEventIds.includes(id)))
      || peers.some(id => id === current.id || pairs.has(eventPair(current.id, id)))) continue;
    const comparisons = [];
    for (const id of peers) {
      const related = eventById.get(id);
      if (related?.kind !== 'event') break;
      const paired = related.anchorIds.length === 1 ? null
        : pairedCorrectionEvidenceV19({ input, current, related, matterIds: suggestion.matterIds, owners });
      const anchor = paired?.relatedAnchorId ?? (related.anchorIds.length === 1 ? related.anchorIds[0] : undefined);
      const choices = !anchor && related.anchorIds.length <= 16
        ? related.anchorIds.filter(id => owners.get(id) === related.id && related.assertionIds.includes(id)) : undefined;
      if (!asserted(related, anchor ? [anchor] : (choices ?? []))) break;
      comparisons.push({ related, paired, anchor, choices });
    }
    // One multi-owner allegation must be reviewed in full. Keep its original
    // wording visible alongside the pairwise questions and do not pick an
    // example peer, infer a witness, or discard an unresolved comparison.
    if (comparisons.length !== peers.length) continue;
    for (const { related, paired, anchor, choices } of comparisons) {
      const reviewId = add(current, related, suggestion.matterIds, anchor ? [anchor] : [], 'previous_review', paired, choices);
      if (peers.length === 1 && reviewId !== undefined) onPreviousReview?.({ checkIndex, issueIndex, reviewId });
    }
  }
  // Overlapping words alone do not change a purely formal retry. Check these
  // additional source pairs only on a page already reviewing an exact claim.
  if (!items.length) return null;
  for (const pair of sourceMatches.items) {
    const ends = pair.eventIds.map((id, index) => ({ event: eventById.get(id),
      matterIds: [pair.withinEventEdges[index].fromId, pair.withinEventEdges[index].toId].sort((a, b) => order.get(a) - order.get(b)) }));
    ends.sort((a, b) => order.get(b.matterIds.at(-1)) - order.get(a.matterIds.at(-1)));
    const [current, related] = ends;
    add(current.event, related.event, current.matterIds, related.matterIds, 'source_continuation');
  }
  return { semanticReview: false, items };
}

function validReason(result) {
  return typeof result.reason === 'string' && result.reason.trim() && result.reason.length <= MAX_REASON
    && !/[\u0000-\u001f\u007f]/u.test(result.reason);
}

function relationIssue(evidence, result, relatedMatterIds = evidence.relatedMatterIds) {
  return { code: result.decision === 'insufficient' ? 'unresolved_reference' : 'fragmented_event',
    facet: null, matterIds: [...evidence.currentMatterIds, ...relatedMatterIds],
    relatedEventIds: [evidence.relatedEventId], reason: result.reason };
}

// Individually verifiable objections from a failed page. Only the terminal
// protection path consumes these. Unreported checks are never synthesized.
export function unresolvedFragmentChecksV19(value, review) {
  if (!review || !exact(value, ['auditFormat', 'checks']) || value.auditFormat !== 2 || !Array.isArray(value.checks)) return [];
  const tickets = new Map(review.items.map(item => [item.reviewId, item]));
  const held = [];
  for (const check of value.checks) {
    if (!exact(check, ['eventId', 'issues']) || !Array.isArray(check.issues)) continue;
    for (const result of check.issues) {
      if (!exact(result, ['reviewId', 'decision', 'reason']) || result.decision !== 'insufficient' || !validReason(result)) continue;
      const ticket = tickets.get(result.reviewId);
      if (!ticket || ticket.eventId !== check.eventId) continue;
      tickets.delete(result.reviewId);
      held.push({ eventId: check.eventId, issues: [relationIssue(ticket, result)] });
    }
  }
  return held;
}

// A mirror allegation can reuse an anchor explicitly selected on every reverse
// comparison in this same reply. Only its blocking opinion changes. The plan
// and the independent comparison decisions are never modified.
function witnessedMirror(issue, eventId, selections) {
  if (!exact(issue, ['code', 'facet', 'matterIds', 'relatedEventIds', 'reason']) || issue.code !== 'fragmented_event'
    || !Array.isArray(issue.matterIds) || !issue.matterIds.length
    || !Array.isArray(issue.relatedEventIds) || !issue.relatedEventIds.length
    || !issue.relatedEventIds.every(id => typeof id === 'string') || typeof eventId !== 'string') return issue;
  const reverse = issue.relatedEventIds.map(id => selections.get(eventPair(id, eventId)));
  if (!reverse.every(item => item?.target === eventId && item.sourceIds.some(id => issue.matterIds.includes(id)))
    || !issue.matterIds.every(id => reverse.some(item => item.sourceIds.includes(id)))) return issue;
  const common = reverse[0].selected.filter(id => reverse.every(item => item.selected.includes(id)));
  if (common.length !== 1) return issue;
  return { ...issue, matterIds: [...issue.matterIds, common[0]] };
}

// A review ID fixes its owner and peer. On a complete page, preserve a
// misplaced and unsupported separation as uncertainty about *those* two
// events. The claimed boundary and rationale stay visible. Never convert it
// into a confirmed separation or a same-instance decision.
function holdMisplacedSeparation(checks, items, maxIssues, input, plan) {
  if (!checks.every(check => exact(check, ['eventId', 'issues']) && Array.isArray(check.issues) && check.issues.length <= maxIssues)
    || new Set(checks.map(check => check.eventId)).size !== checks.length) return checks;
  const locations = new Map(checks.map(check => [check.eventId, check]));
  const bound = new Map(items.map(item => [item.reviewId, item]));
  const transfers = [];
  for (const check of checks) for (const result of check.issues) {
    const ticket = bound.get(result?.reviewId);
    if (ticket?.source !== 'previous_review' || ticket.relatedEventId !== check.eventId
      || !locations.has(ticket.eventId) || result.decision !== 'separate_instances' || !validReason(result)
      || !exact(result, ['reviewId','decision','reason','boundaryMatterIds'])
      || !Array.isArray(result.boundaryMatterIds) || result.boundaryMatterIds.length !== 2) continue;
    const [peerId, ownId] = result.boundaryMatterIds;
    const exclusive = (matterId, eventId) => plan.events.some(event => event.id === eventId && event.assertionIds.includes(matterId))
      && plan.events.every(event => event.id === eventId || (!event.assertionIds.includes(matterId) && !event.uncertainIds.includes(matterId)));
    if (!exclusive(peerId,ticket.relatedEventId) || !exclusive(ownId,ticket.eventId)
      || hasFragmentSeparationBoundaryV19({input,plan,evidence:ticket,boundaryMatterIds:[ownId,peerId]})) continue;
    const reason = '复核编号归属已核对。' + peerId + '与' + ownId + '不足以证明不同场次，双方待核实。原意见为「' + result.reason + '」。';
    if (reason.length > MAX_REASON) continue;
    transfers.push({ original:result, target:ticket.eventId, held:{reviewId:ticket.reviewId,decision:'insufficient',reason} });
  }
  if (!transfers.length) return checks;
  const moved = new Set(transfers.map(t => t.original));
  return checks.map(check => ({ eventId:check.eventId,
    issues:[...check.issues.filter(issue => !moved.has(issue)), ...transfers.filter(t => t.target === check.eventId).map(t => t.held)] }));
}

export function decodeFragmentReviewsV19(value, review, maxIssues, { input, plan }) {
  if (!exact(value, ['auditFormat', 'checks']) || value.auditFormat !== 2 || !Array.isArray(value.checks)) return null;
  const pending = new Map(review.items.map(row => [row.reviewId, row]));
  const notConfirmed = new Set();
  const selections = new Map();
  const checks = [];
  for (const check of holdMisplacedSeparation(value.checks, review.items, maxIssues, input, plan)) {
    if (!exact(check, ['eventId', 'issues']) || !Array.isArray(check.issues) || check.issues.length > maxIssues) return null;
    const issues = [];
    for (const result of check.issues) {
      if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'reviewId')) {
        issues.push(result);
        continue;
      }
      const evidence = pending.get(result.reviewId);
      const needsBoundary = evidence?.source === 'previous_review' && result.decision === 'separate_instances';
      const needsWitness = !!evidence?.witnessOptions && result.decision === 'same_instance';
      const fields = ['reviewId', 'decision', 'reason'];
      if (needsBoundary) fields.push('boundaryMatterIds');
      if (needsWitness) fields.push('selectedRelatedMatterIds');
      if (!exact(result, fields) || evidence?.eventId !== check.eventId
        || !['same_instance', 'separate_instances', 'insufficient'].includes(result.decision) || !validReason(result)
        || (needsBoundary && !hasFragmentSeparationBoundaryV19({ input, plan, evidence, boundaryMatterIds: result.boundaryMatterIds }))) return null;
      if (needsWitness) {
        const chosen = result.selectedRelatedMatterIds;
        if (!Array.isArray(chosen) || !chosen.length || chosen.length > evidence.witnessOptions.length
          || new Set(chosen).size !== chosen.length || chosen.some(id => !evidence.witnessOptions.includes(id))) return null;
        selections.set(eventPair(evidence.eventId, evidence.relatedEventId), {
          target: evidence.relatedEventId, sourceIds: evidence.currentMatterIds, selected: chosen,
        });
      }
      pending.delete(result.reviewId);
      if (result.decision !== 'separate_instances') issues.push(relationIssue(evidence,result,
        needsWitness ? result.selectedRelatedMatterIds : evidence.relatedMatterIds));
      if (result.decision !== 'same_instance') notConfirmed.add(eventPair(evidence.eventId, evidence.relatedEventId));
    }
    checks.push({ eventId: check.eventId, issues });
  }
  const conflicted = notConfirmed.size && checks.some(({ eventId, issues }) => typeof eventId === 'string' && issues.some(issue =>
    issue?.code === 'fragmented_event' && Array.isArray(issue.relatedEventIds)
      && issue.relatedEventIds.some(related => typeof related === 'string' && notConfirmed.has(eventPair(eventId, related)))));
  if (pending.size || conflicted) return null;
  if (!selections.size) return { auditFormat: 2, checks };
  return { auditFormat: 2, checks: checks.map(({ eventId, issues }) => ({
    eventId, issues: issues.map(issue => witnessedMirror(issue, eventId, selections)),
  })) };
}

export function fragmentReviewInstructionsV19(review) {
  const witnesses = review.items.some(item => item.witnessOptions)
    ? '条目提供witnessOptions时，同一次判断还须填写selectedRelatedMatterIds，从这些由对方独占的原句中选出真正支持承接的一条或多条。其余候选不自动成为见证。证据不足不强选原句，只填复核编号、insufficient及理由。没有witnessOptions的同一次判断仍只写三个字段。' : '同一次和普通线索比对只写这三个字段。';
  return '\n本次还须独立核对fragmentReview.items。每项给出两组原句ID，原文在完整window中。same_instance表示两组原文能确定同一次事项且确被拆开；separate_instances表示仍应分开，并须说明原文的具体边界；insufficient表示不能确认，此页将处于待核状态。不得因原句相邻、同名、引用或词语重合推断同一次。保留原句的否定、可能性、时间和人物，不能将计划说成已发生。每个reviewId在其eventId的issues中恰有一条 {"reviewId":…, "decision":…, "reason":…}，reason说明双方直接证据，最多320字。' + witnesses
    + 'source为previous_review且判断separate_instances时，还须填boundaryMatterIds，依次列当前和另一事项各自单独拥有的两条原句ID。两句必须明写同类活动的不同批次或场次编号。日期变化、不同字段、没有重述全名及理由中的编号都不能证明分开。找不到明确依据时按原话判断，该不确定就写insufficient。宿主根据已校验的ID构建待修订的拆分意见。同一条归属比较只填上述结果一次。checks仍完整审核每项所有其他问题，包括必要条件、人员与依赖。仅提供核对线索时，不能凭程序提示改用途、加边或批准。';
}

export const FRAGMENT_REVIEW_INSTRUCTIONS_V19 = fragmentReviewInstructionsV19({ items: [] });
