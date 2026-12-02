import { EVENT_ISSUE_CODES, EVENT_FACETS } from './contract.js';
import { EVENT_ISSUE_CODES_V19, EVENT_DEPENDENCY_KINDS_V19, EVENT_AUDIT_MAX_ISSUES_PER_MATTER_V19,
  EVENT_REPAIRABLE_ISSUES_V19, FAILED_REAUDIT_REVIEW_REASON_V19, hasSharedAssertionOwners } from './contract-v19.js';
import { EVENT_REVIEW_MAX_ISSUES } from './audit-schema.js';
import { EVENT_AUDIT_TEXT_LIMITS, eventAuditReasonMaxChars } from './audit-text.js';
import { QUOTED_CONTEXT_REVIEW_REASON } from './quoted-context-v19.js';

export const EVENT_REVIEW_HOST_REASONS = Object.freeze(['audit_uncertain', 'review_issues', 'purpose_uncertain',
  'unsupported_adoption', 'protected_initial_uncertainty', 'purpose_review_failed', 'audit_issue',
  'affected_by_review', 'owns_affected_evidence', 'shares_quarantined_evidence', 'repair_failed', 'repair_no_change',
  QUOTED_CONTEXT_REVIEW_REASON, FAILED_REAUDIT_REVIEW_REASON_V19]);
// Attempt-level status can also describe safe neighbors of a failed repair.
export const EVENT_REVIEW_ISOLATING_REASONS = Object.freeze(EVENT_REVIEW_HOST_REASONS.filter(reason =>
  reason !== 'repair_failed' && reason !== 'repair_no_change'));
const validated = new WeakSet(), issueIndexes = new WeakMap();
const failedReauditCoverage = new WeakMap();
const fail = (code = 'MEMORY_EVENT_REVIEW_INVALID') => Object.assign(new Error('Invalid candidate audit review'), { code });
const exact = (value, keys) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail();
};
const array = (value, max, nonempty = false) => {
  if (!Array.isArray(value) || value.length > max || (nonempty && !value.length)
    || Reflect.ownKeys(value).length !== value.length + 1
    || Object.keys(value).some((key, index) => key !== String(index))) throw fail();
  return value;
};
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const sorted = values => [...new Set(values)].sort((a, b) => a - b);
const indices = (value, size, nonempty = false) => {
  array(value, size, nonempty);
  if (value.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n >= size || (i > 0 && value[i - 1] >= n))) throw fail();
  return [...value];
};
const persistentIds = value => {
  array(value, 64, true);
  if (value.some((id, i) => typeof id !== 'string' || !/^ec_[a-f0-9]{64}$/u.test(id)
    || (i > 0 && value[i - 1] >= id))) throw fail();
  return [...value];
};

/** The caller has already validated the complete memory, including history.
 * This projection stores no source-body field and expands IDs only once.
 * Free-form model reasons are untrusted and depend on the WHOLE input window. */
export function createCandidateReviewBatch({ version, batch, mapMatter, matterIds } = {}) {
  if (![18, 19].includes(version) || typeof mapMatter !== 'function' || !batch) throw fail();
  array(matterIds, 64, true);
  if (new Set(matterIds).size !== matterIds.length || matterIds.some(id => typeof id !== 'string' || !id)) throw fail();
  const allowed = new Set(matterIds), clauses = persistentIds([...mapMatter(matterIds)].sort());
  const positions = new Map(clauses.map((id, index) => [id, index]));
  const mapped = values => {
    array(values, 64);
    if (values.some(id => !allowed.has(id))) throw fail();
    const refs = mapMatter(values);
    array(refs, 64);
    if (refs.some(id => !positions.has(id))) throw fail();
    return sorted(refs.map(id => positions.get(id)));
  };
  const formats = new Set(), phasePlans = [];
  const phase = (name, events, audits) => {
    array(events, 64, true); array(audits, 16); phasePlans.push(events);
    const slots = new Map(events.map((event, slot) => [event.id, slot]));
    if (slots.size !== events.length) throw fail();
    const checks = new Map();
    for (const audit of audits) {
      const format = Object.hasOwn(audit, 'auditFormat') ? audit.auditFormat : 1;
      if ((Object.hasOwn(audit, 'auditFormat') && format !== 2) || (format === 2 && version !== 19)) throw fail();
      formats.add(format);
      if (formats.size !== 1) throw fail();
      for (const check of audit.checks) {
        if (!slots.has(check.eventId) || checks.has(check.eventId)) throw fail();
        checks.set(check.eventId, check);
      }
    }
    if (name !== 'attempted' && checks.size !== events.length) throw fail();
    const precise = formats.has(2);
    return { phase: name, events: events.map(event => ({ members: mapped(event.memberIds),
      issues: (checks.get(event.id)?.issues ?? []).map(issue => {
        if (Object.hasOwn(issue, 'dependency') !== precise) throw fail();
        let dependency = null;
        if (precise && issue.dependency !== null) {
          exact(issue.dependency, ['fromId', 'toId', 'kind']);
          // Map each endpoint independently: mapped([from,to]) sorts and would
          // destroy the direction asserted by the original audit.
          dependency = { from: mapped([issue.dependency.fromId])[0], to: mapped([issue.dependency.toId])[0], kind: issue.dependency.kind };
        }
        return { code: issue.code, facet: issue.facet, reason: issue.reason,
        clauses: mapped(issue.matterIds), related: sorted(issue.relatedEventIds.map(id => {
          if (!slots.has(id)) throw fail(); return slots.get(id);
        })), ...(precise ? { dependency } : {}) };
      }) })) };
  };
  const repairStatus = batch.repairHistory?.status ?? 'none';
  let phases, currentPhase = 0;
  if (['repaired', 'revalidated'].includes(repairStatus)) phases = [phase('initial', batch.repairHistory.initialPlan.events, batch.repairHistory.initialAudits),
    phase('final', batch.events, batch.audits)];
  else phases = [phase('initial', batch.events, batch.audits)];
  if (phases.length === 2) currentPhase = 1;
  if (Object.hasOwn(batch, 'failedReauditChecks')) {
    if (repairStatus !== 'failed' || version !== 19 || !batch.repairHistory.revisedPlan) throw fail();
    array(batch.failedReauditChecks, 64, true);
    for (const check of batch.failedReauditChecks) {
      if (check?.verdict !== 'uncertain') throw fail();
      array(check.issues, 64 * EVENT_AUDIT_MAX_ISSUES_PER_MATTER_V19 * 2, true);
    }
    phases.push(phase('attempted', batch.repairHistory.revisedPlan.events, [{ auditFormat: 2, checks: batch.failedReauditChecks }]));
  }
  const reviews = new Map(batch.eventReview.map(row => [row.eventId, row]));
  const hostReasons = batch.events.map(event => {
    const review = reviews.get(event.id); if (!review) throw fail();
    return [...new Set([...review.reasons, ...(repairStatus === 'failed' ? ['repair_failed'] : repairStatus === 'no_change' ? ['repair_no_change'] : [])])].sort();
  });
  // Legacy reviews keep their exact shape and serialization. Only the new
  // ownership allegation needs A-owner evidence for every historical phase.
  const hasOwnerIssue = phases.some(phase => phase.events.some(event => event.issues.some(issue => issue.code === 'missing_assertion_owner')));
  const assertionOwners = hasOwnerIssue ? phasePlans.map(events => events.map(event => mapped(event.assertionIds))) : undefined;
  return validateCandidateReviewBatch({ version: 1, memoryVersion: version, ...(formats.has(2) ? { auditFormat: 2 } : {}), clauses, phases,
    currentPhase, hostReasons, repairStatus, ...(hasOwnerIssue ? { assertionOwners } : {}) });
}

export function validateCandidateReviewBatch(value) {
  // Only instances constructed and deeply frozen by this validator qualify.
  // An externally frozen object is still untrusted and must be fully checked.
  if (validated.has(value)) return value;
  const precise = !!value && Object.hasOwn(value, 'auditFormat');
  const hasOwners = !!value && Object.hasOwn(value, 'assertionOwners');
  exact(value, ['version', 'memoryVersion', 'clauses', 'phases', 'currentPhase', 'hostReasons', 'repairStatus',
    ...(precise ? ['auditFormat'] : []), ...(hasOwners ? ['assertionOwners'] : [])]);
  if (value.version !== 1 || ![18, 19].includes(value.memoryVersion)
    || (precise && (value.auditFormat !== 2 || value.memoryVersion !== 19))
    || !['none', 'repaired', 'revalidated', 'no_change', 'failed'].includes(value.repairStatus)
    || (value.repairStatus === 'revalidated' && value.memoryVersion !== 19)) throw fail();
  const clauses = persistentIds(value.clauses), codes = value.memoryVersion === 19 ? EVENT_ISSUE_CODES_V19 : EVENT_ISSUE_CODES;
  array(value.phases, 2, true);
  const attempted = value.repairStatus === 'failed' && value.phases[1]?.phase === 'attempted';
  if (attempted && !precise) throw fail();
  const hasFinal = ['repaired', 'revalidated'].includes(value.repairStatus);
  if (value.phases.length !== (attempted || hasFinal ? 2 : 1) || value.currentPhase !== (hasFinal ? 1 : 0)) throw fail();
  let total = 0;
  const phases = value.phases.map((phase, phaseIndex) => {
    exact(phase, ['phase', 'events']);
    const isAttempted = attempted && phaseIndex === 1;
    if (phase.phase !== (phaseIndex === 0 ? 'initial' : isAttempted ? 'attempted' : 'final')) throw fail();
    array(phase.events, 64, true);
    return { phase: phase.phase, events: phase.events.map((event, eventSlot) => {
      exact(event, ['members', 'issues']);
      const members = indices(event.members, clauses.length, true);
      const perMatter = value.memoryVersion === 19 ? EVENT_AUDIT_MAX_ISSUES_PER_MATTER_V19 : codes.length;
      // Initial/final phases still come from one page per event. A failed
      // attempt may retain independent findings from two replies to that page.
      array(event.issues, clauses.length * perMatter * (isAttempted ? 2 : 1)); total += event.issues.length;
      if (total > EVENT_REVIEW_MAX_ISSUES) throw fail();
      const seen = new Set();
      const issues = event.issues.map(issue => {
        exact(issue, ['code', 'facet', 'reason', 'clauses', 'related', ...(precise ? ['dependency'] : [])]);
        if (!codes.includes(issue.code) || (isAttempted && EVENT_REPAIRABLE_ISSUES_V19.includes(issue.code))
          || typeof issue.reason !== 'string' || !issue.reason
          || issue.reason.trim() !== issue.reason || issue.reason.length > eventAuditReasonMaxChars(value.memoryVersion)
          || /[\u0000-\u001f\u007f]/u.test(issue.reason)) throw fail();
        const facet = ['missing_facet', 'wrong_facet'].includes(issue.code);
        if (facet ? !EVENT_FACETS.includes(issue.facet) : issue.facet !== null) throw fail();
        const refs = indices(issue.clauses, clauses.length, true), related = indices(issue.related, phase.events.length);
        if (isAttempted && related.includes(eventSlot)) throw fail();
        if (['mixed_instances', 'ambiguous_update'].includes(issue.code) && refs.length < 2) throw fail();
        // Legacy projections store member IDs without A/U ownership. Their
        // original cross-owner proof belongs to the validated v19 contract.
        // The new ownership allegation additionally requires the matrix below.
        if (issue.code === 'fragmented_event' && (refs.length < 2 || !related.length)) throw fail();
        if (issue.code === 'wrong_kind' && (related.length || refs.some(id => !members.includes(id)))) throw fail();
        if (['missing_dependency', 'wrong_dependency'].includes(issue.code) && refs.length !== 2) throw fail();
        let dependency = null;
        if (precise) {
          if (['missing_dependency', 'wrong_dependency'].includes(issue.code)) {
            exact(issue.dependency, ['from', 'to', 'kind']);
            const { from, to, kind } = issue.dependency;
            if (![from, to].every(id => Number.isSafeInteger(id) && refs.includes(id)) || from === to
              || !EVENT_DEPENDENCY_KINDS_V19.includes(kind)) throw fail();
            dependency = { from, to, kind };
          } else if (issue.dependency !== null) throw fail();
        }
        if (issue.code === 'missing_member' && refs.some(id => members.includes(id))) throw fail();
        if (['wrong_member', 'missing_facet', 'wrong_facet', 'mixed_instances', 'ambiguous_update', 'wrong_dependency'].includes(issue.code)
          && refs.some(id => !members.includes(id))) throw fail();
        const key = JSON.stringify(precise && dependency ? [issue.code, dependency] : [issue.code, issue.facet, refs, related]);
        if (seen.has(key)) throw fail(); seen.add(key);
        return { code: issue.code, facet: issue.facet, reason: issue.reason, clauses: refs, related, ...(precise ? { dependency } : {}) };
      });
      return { members, issues };
    }) };
  });
  const hasOwnerIssue = phases.some(phase => phase.events.some(event => event.issues.some(issue => issue.code === 'missing_assertion_owner')));
  if (hasOwners !== hasOwnerIssue) throw fail();
  let assertionOwners;
  if (hasOwners) {
    if (!precise || value.memoryVersion !== 19) throw fail();
    array(value.assertionOwners, 2, true);
    if (value.assertionOwners.length !== phases.length) throw fail();
    assertionOwners = value.assertionOwners.map((rows, phaseIndex) => {
      array(rows, 64, true);
      if (rows.length !== phases[phaseIndex].events.length) throw fail();
      return rows.map((owners, slot) => {
        const checked = indices(owners, clauses.length);
        if (checked.some(id => !phases[phaseIndex].events[slot].members.includes(id))) throw fail();
        return checked;
      });
    });
    for (const [phaseIndex, phase] of phases.entries()) for (const [slot, event] of phase.events.entries()) {
      for (const issue of event.issues) if (issue.code === 'missing_assertion_owner') {
        if (issue.clauses.some(id => !event.members.includes(id) || assertionOwners[phaseIndex][slot].includes(id))
          || issue.related.includes(slot)
          || !hasSharedAssertionOwners(issue.clauses, issue.related.map(other => assertionOwners[phaseIndex][other]))) throw fail();
      }
    }
  }
  array(value.hostReasons, 64);
  if (value.hostReasons.length !== phases[value.currentPhase].events.length) throw fail();
  const terminal = attempted ? attemptedProtection(phases, clauses.length) : null;
  const hostReasons = value.hostReasons.map((reasons, slot) => {
    array(reasons, EVENT_REVIEW_HOST_REASONS.length);
    if (reasons.some((reason, i) => !EVENT_REVIEW_HOST_REASONS.includes(reason) || (i > 0 && reasons[i - 1] >= reason))) throw fail();
    if (['repair_failed', 'repair_no_change'].some(reason => reasons.includes(reason)
      !== (value.repairStatus === (reason === 'repair_failed' ? 'failed' : 'no_change')))) throw fail();
    if (reasons.includes(FAILED_REAUDIT_REVIEW_REASON_V19) !== (terminal?.direct[slot] ?? false)
      || (terminal?.connected[slot] && !reasons.some(reason => EVENT_REVIEW_ISOLATING_REASONS.includes(reason)))) throw fail();
    return [...reasons];
  });
  const checked = { version: 1, memoryVersion: value.memoryVersion, ...(precise ? { auditFormat: 2 } : {}), clauses, phases, currentPhase: value.currentPhase,
    hostReasons, repairStatus: value.repairStatus, ...(hasOwners ? { assertionOwners } : {}) };
  // Original canonical audits have at most two phases * sixteen 20k-character
  // pages. Compact indices plus bounded member/reason metadata fit below 1M.
  if (JSON.stringify(checked).length > EVENT_AUDIT_TEXT_LIMITS.reviewMaxChars) throw fail();
  freeze(checked); validated.add(checked);
  if (terminal) failedReauditCoverage.set(checked, terminal);
  return checked;
}

const mask = ids => ids.reduce((bits, id) => bits | (1n << BigInt(id)), 0n);
function phaseEvidence(phase, clauseCount) {
  const parents = phase.events.map((_, i) => i), find = id => {
    while (parents[id] !== id) { parents[id] = parents[parents[id]]; id = parents[id]; } return id;
  };
  const owners = Array.from({ length: clauseCount }, () => []);
  phase.events.forEach((event, slot) => event.members.forEach(id => owners[id].push(slot)));
  for (const list of owners) for (const slot of list.slice(1)) parents[find(slot)] = find(list[0]);
  const components = new Map();
  phase.events.forEach((event, slot) => { const root = find(slot); components.set(root, (components.get(root) || 0n) | mask(event.members)); });
  const byEvent = phase.events.map((_, slot) => components.get(find(slot)));
  return { byEvent, byClause: owners.map(list => list.reduce((bits, slot) => bits | byEvent[slot], 0n)) };
}

function issueEvidence(issue, slot, evidence) {
  let affected = evidence.byEvent[slot] | mask(issue.clauses);
  for (const related of issue.related) affected |= evidence.byEvent[related];
  for (const clause of issue.clauses) affected |= evidence.byClause[clause];
  return affected;
}

function attemptedProtection(phases, clauseCount) {
  const phase = phases[1], attempted = phaseEvidence(phase, clauseCount), initial = phaseEvidence(phases[0], clauseCount);
  let affected = 0n;
  for (const [slot, event] of phase.events.entries()) for (const issue of event.issues) affected |= issueEvidence(issue, slot, attempted);
  if (!affected) throw fail();
  return { direct: phases[0].events.map(event => !!(mask(event.members) & affected)),
    connected: initial.byEvent.map(component => !!(component & affected)), initialComponents: initial.byEvent };
}

export function candidateHasFailedReauditProtection(value, eventSlot) {
  const checked = validateCandidateReviewBatch(value);
  if (!Number.isSafeInteger(eventSlot) || !checked.phases[checked.currentPhase].events[eventSlot]) throw fail();
  return failedReauditCoverage.get(checked)?.connected[eventSlot] === true;
}

function issueIndex(checked) {
  if (issueIndexes.has(checked)) return issueIndexes.get(checked);
  const rows = [];
  for (const phase of checked.phases) {
    const evidence = phaseEvidence(phase, checked.clauses.length);
    for (const [slot, event] of phase.events.entries()) for (const issue of event.issues) {
      const affected = issueEvidence(issue, slot, evidence);
      rows.push({ phase, event, issue, affected });
    }
  }
  // No persistent IDs or quotations are duplicated per candidate. The index is
  // local to this immutable validated instance and disappears with that object.
  issueIndexes.set(checked, rows); return rows;
}

/** Labels initial and final issues separately. Impact is a source relationship,
 * not a claim that a model issue was correct or still applies after repair. */
export function candidateReviewPage(value, eventSlot, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
    || Reflect.ownKeys(options).some(key => !['offset', 'limit'].includes(key))) throw fail('MEMORY_EVENT_REVIEW_PAGE');
  const { offset = 0, limit = 20 } = options;
  const checked = validateCandidateReviewBatch(value), current = checked.phases[checked.currentPhase];
  if (!Number.isSafeInteger(eventSlot) || eventSlot < 0 || eventSlot >= current.events.length
    || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw fail('MEMORY_EVENT_REVIEW_PAGE');
  const candidateMask = mask(current.events[eventSlot].members), selected = []; let totalIssues = 0;
  const initialComponent = failedReauditCoverage.get(checked)?.initialComponents[eventSlot];
  for (const row of issueIndex(checked)) {
    if (!(row.affected & (row.phase.phase === 'attempted' ? initialComponent : candidateMask))) continue;
    const index = totalIssues++;
    if (index >= offset && selected.length < limit) selected.push(row);
  }
  if (offset > totalIssues) throw fail('MEMORY_EVENT_REVIEW_PAGE');
  const convert = refs => refs.map(index => checked.clauses[index]);
  const issues = selected.map(({ phase, event, issue }) => ({ phase: phase.phase, code: issue.code, facet: issue.facet, reason: issue.reason,
    clauseIds: convert(issue.clauses), ownerClauseIds: convert(event.members),
    relatedClauseIds: convert(sorted(issue.related.flatMap(slot => phase.events[slot].members))),
    ...(checked.auditFormat === 2 ? { dependency: issue.dependency === null ? null : {
      fromClauseId: checked.clauses[issue.dependency.from], toClauseId: checked.clauses[issue.dependency.to], kind: issue.dependency.kind } } : {}) }));
  const clauseIds = [...new Set(issues.flatMap(issue => [...issue.clauseIds, ...issue.ownerClauseIds, ...issue.relatedClauseIds]))].sort();
  return freeze({ ...(checked.auditFormat === 2 ? { auditFormat: 2 } : {}), totalIssues, offset, limit, issues, clauseIds });
}
