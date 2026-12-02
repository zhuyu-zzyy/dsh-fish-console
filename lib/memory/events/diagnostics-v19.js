import { createHash } from 'node:crypto';
import { validateEventInputV19 } from './input-v19.js';
import { validatePurpose } from './purpose-v19.js';

export const EVENT_DIAGNOSTIC_V19_LIMITS = Object.freeze({ maxIssues: 16, maxPreviousOutputChars: 40000 });
export const EVENT_AUDIT_DIAGNOSTIC_V19_LIMITS = Object.freeze({ maxIssues: 16, maxPreviousOutputChars: 20000 });
const codes = new Set(['INVALID_JSON', 'INVALID_SCHEMA', 'OUTPUT_LIMIT', 'INVALID_EVENT_ID', 'INVALID_REFERENCE', 'UNKNOWN_MATTER',
  'NO_EVENT_OWNER', 'INVALID_PURPOSE_ASSIGNMENT', 'FACET_NOT_ASSERTION', 'EDGE_ENDPOINT_NOT_MEMBER', 'SELF_DEPENDENCY',
  'INVALID_DEPENDENCY_KIND', 'DEPENDENCY_LIMIT', 'CONTEXT_UNREACHABLE', 'ASSERTION_OWNER_MISSING', 'UNCERTAIN_OWNER_MISSING',
  'OWNED_GROUP_SHAPE', 'OWNED_KIND_INDEX', 'OWNED_OWNER_SHAPE', 'OWNED_FIELDS_SHAPE', 'OWNED_FIELD_INDEX',
  'OWNED_DEPENDENCIES_SHAPE', 'OWNED_EDGE_SHAPE', 'OWNED_DEPENDENCY_INDEX']);
const notes = new WeakMap();
const auditNotes = new WeakMap();
const fail = () => Object.assign(new Error('Invalid host event diagnostics input'), { code: 'MEMORY_EVENT_PLAN_RETRY_INPUT' });
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
const sha = value => createHash('sha256').update(value).digest('hex');

/** Called only at an existing strict parser failure. No exception properties,
 * codes, successful values or acceptance decisions are changed. A WeakMap
 * prevents model JSON keys from masquerading as trusted parser diagnostics. */
export function noteEventPlanDiagnostic(error, descriptors) {
  if (error && typeof error === 'object' && !notes.has(error)) notes.set(error, descriptors);
  return error;
}

/** Audit failures use a separate private side channel. Neither an issue's free
 * reason nor a model-supplied diagnostic key becomes trusted metadata. */
export function noteEventAuditDiagnostic(error, descriptors) {
  if (error && typeof error === 'object' && !auditNotes.has(error)) auditNotes.set(error, descriptors);
  return error;
}

const validPath = value => typeof value === 'string' && /^(?:\$|events(?:\[(?:[0-9]|[1-5][0-9]|6[0-3])\])?(?:\.(?:id|kind|anchorIds|assertionIds|contextIds|uncertainIds|dependencies(?:\[(?:[0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])\])?|facets(?:\.(?:date|time|notification|conditions|roles|references))?))?)$/u.test(value);
function canonicalIssue(value, allowed) {
  if (!value || !codes.has(value.code) || !validPath(value.path)) return { code: 'INVALID_SCHEMA', path: '$' };
  const issue = { code: value.code, path: value.path };
  // eN identifies a host-owned array slot, never the model's arbitrary event id.
  if (Number.isSafeInteger(value.eventIndex) && value.eventIndex >= 0 && value.eventIndex < 64) {
    issue.eventIndex = value.eventIndex; issue.eventId = `e${value.eventIndex}`;
  }
  if (allowed.has(value.matterId)) issue.matterId = value.matterId;
  for (const field of ['allowedAssertionIds', 'missingMemberIds']) if (Array.isArray(value[field])) {
    const selected = new Set(value[field].filter(id => allowed.has(id)));
    issue[field] = [...allowed].filter(id => selected.has(id));
  }
  // Fixed transport vocabulary and bounded counts only. Never reflect an
  // unknown model key, array element, field label or alleged repair instruction.
  if (['compact_owned', 'named_owned'].includes(value.wireFormat)) issue.wireFormat = value.wireFormat;
  if (value.wireFormat === 'compact_owned') {
    if (['array', 'object', 'null', 'number', 'string', 'boolean', 'undefined'].includes(value.actualType)) issue.actualType = value.actualType;
    for (const field of ['actualCount', 'expectedCount']) if (Number.isSafeInteger(value[field]) && value[field] >= 0 && value[field] <= 40000) issue[field] = value[field];
    if (Number.isSafeInteger(value.ownerIndex) && value.ownerIndex >= 0 && value.ownerIndex < 64) issue.ownerIndex = value.ownerIndex;
    const slots = { OWNED_GROUP_SHAPE: ['kindIndex', 'anchorIndices', 'owners', 'dependencies'],
      OWNED_OWNER_SHAPE: ['matterIndex', 'fieldIndices'], OWNED_EDGE_SHAPE: ['fromIndex', 'toIndex', 'kindIndex'] };
    if (slots[value.code]) issue.expectedSlots = slots[value.code];
    const enums = { OWNED_KIND_INDEX: [0, 1], OWNED_FIELD_INDEX: [0, 1, 2, 3, 4, 5], OWNED_DEPENDENCY_INDEX: [0, 1, 2, 3] };
    if (enums[value.code]) issue.allowedIndices = enums[value.code];
  }
  return issue;
}

/** The owning contract injects its exact production parser once. This factory
 * deliberately does not implement a second permissive plan grammar. The
 * returned function accepts source input/purpose and output bytes only, never
 * caller-supplied diagnostics or a model's diagnostic object. */
export function createEventPlanDiagnosticsV19(parsePlan) {
  if (typeof parsePlan !== 'function') throw fail();
  return function diagnose({ input, purpose, previousOutput } = {}) {
    const fixed = validateEventInputV19(input), checked = validatePurpose(purpose, fixed);
    if (typeof previousOutput !== 'string' || previousOutput.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxPreviousOutputChars) throw fail();
    const allowed = new Set(fixed.matters.map(matter => matter.id));
    let captured = [], structureAccepted = false;
    try { parsePlan(previousOutput, { input: fixed, purpose: checked }); structureAccepted = true; }
    catch (error) { captured = notes.get(error) ?? [{ code: 'INVALID_SCHEMA', path: '$' }]; }
    if (!Array.isArray(captured)) captured = [{ code: 'INVALID_SCHEMA', path: '$' }];
    const issues = captured.slice(0, EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues).map(value => canonicalIssue(value, allowed));
    return freeze({ version: 19, inputFingerprint: fixed.inputFingerprint, purposeFingerprint: checked.fingerprint,
      previousOutputHash: sha(previousOutput), analysis: structureAccepted ? 'structure_only' : 'first_failing_rule',
      structureAccepted, semanticReview: false, exhaustive: structureAccepted, eventIdNamespace: 'host_array_slot',
      issues, truncated: captured.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues });
  };
}

const auditCodes = new Set(['INVALID_JSON', 'INVALID_SCHEMA', 'OUTPUT_LIMIT', 'FOCUS_COVERAGE', 'UNKNOWN_EVENT',
  'INVALID_ISSUE_CODE', 'INVALID_REASON', 'INVALID_REFERENCE', 'UNKNOWN_MATTER', 'SELF_RELATED_EVENT', 'INVALID_FACET',
  'MEMBER_ALREADY_PRESENT', 'MEMBER_OWNER_WITNESS_REQUIRED', 'SHARED_MEMBER_OWNER_MISMATCH', 'ASSERTION_OWNER_TARGET_NOT_CONTEXT',
  'TARGET_NOT_MEMBER', 'FACET_NOT_ASSERTION', 'MISSING_FACET_ALREADY_PRESENT',
  'WRONG_FACET_NOT_PRESENT', 'INSUFFICIENT_MATTERS', 'DEPENDENCY_ENDPOINT_COUNT', 'DEPENDENCY_ENDPOINT_NOT_MEMBER',
  'WRONG_DEPENDENCY_NOT_PRESENT', 'INVALID_DEPENDENCY_WITNESS', 'DEPENDENCY_SOURCE_NOT_REACHABLE',
  'MISSING_DEPENDENCY_ALREADY_PRESENT', 'DUPLICATE_ISSUE', 'FRAGMENT_RELATED_REQUIRED', 'FRAGMENT_CURRENT_OWNER_REQUIRED',
  'FRAGMENT_RELATED_OWNER_REQUIRED', 'FRAGMENT_UNOWNED_EVIDENCE', 'KIND_RELATED_NOT_ALLOWED', 'KIND_TARGET_NOT_OWNER']);
const auditFacets = new Set(['date', 'time', 'notification', 'conditions', 'roles', 'references']);
const auditFail = () => Object.assign(new Error('Invalid host audit diagnostics input'), { code: 'MEMORY_EVENT_AUDIT_INPUT' });
function validAuditPath(value) {
  if (typeof value !== 'string' || !/^(?:\$|checks(?:\[[0-3]\])?(?:\.eventId|\.issues(?:\[\d{1,3}\])?(?:\.(?:code|facet|matterIds|dependency|relatedEventIds|reason))?)?)$/u.test(value)) return false;
  const index = /issues\[(\d+)\]/u.exec(value);
  return !index || Number(index[1]) < 768;
}
const MAX_FRAGMENT_WITNESS_ROWS = 4, MAX_FRAGMENT_WITNESS_IDS = 2;
function fragmentOwnerWitnesses(value, events) {
  const current = events[value.eventIndex];
  if (!current || !value.fragment || !['FRAGMENT_CURRENT_OWNER_REQUIRED', 'FRAGMENT_RELATED_OWNER_REQUIRED'].includes(value.code)) return;
  const currentOwners = new Set([...current.assertionIds, ...current.uncertainIds]);
  const previous = new Set(value.fragment.matterIds), rows = [];
  for (const eventIndex of value.fragment.eventIndexes) {
    const event = events[eventIndex];
    if (!event) continue;
    const owners = [...event.assertionIds, ...event.uncertainIds].filter(id => event === current || !currentOwners.has(id));
    if (owners.some(id => previous.has(id))) continue;
    if (rows.length === MAX_FRAGMENT_WITNESS_ROWS) return { rows, truncated: true };
    const anchorIds = event.anchorIds.filter(id => owners.includes(id));
    // Anchors are the first places to check. Non-anchor owner IDs are useful
    // when a related event shares all its anchors with the current event.
    const ownerIds = anchorIds.length === 0 ? owners : [];
    rows.push({ eventIndex, anchorIds: anchorIds.slice(0, MAX_FRAGMENT_WITNESS_IDS), ownerIds: ownerIds.slice(0, MAX_FRAGMENT_WITNESS_IDS),
      truncated: Math.max(anchorIds.length, ownerIds.length) > MAX_FRAGMENT_WITNESS_IDS });
  }
  return rows.length ? { rows, truncated: rows.some(row => row.truncated) } : undefined;
}
function canonicalAuditIssue(value, allowed, events, focus) {
  if (!value || !auditCodes.has(value.code) || !validAuditPath(value.path)) return { code: 'INVALID_SCHEMA', path: '$' };
  const eventCount = events.length;
  const issue = { code: value.code, path: value.path };
  if (Number.isSafeInteger(value.eventIndex) && value.eventIndex >= 0 && value.eventIndex < eventCount) {
    issue.eventIndex = value.eventIndex; issue.eventId = `e${value.eventIndex}`;
  }
  if (allowed.has(value.matterId)) issue.matterId = value.matterId;
  if (value.dependency && allowed.has(value.dependency.fromId) && allowed.has(value.dependency.toId)
    && value.dependency.fromId !== value.dependency.toId
    && ['reference', 'qualification', 'correction', 'adoption'].includes(value.dependency.kind)) {
    issue.dependency = { fromId: value.dependency.fromId, toId: value.dependency.toId, kind: value.dependency.kind };
    if (value.dependencyIssueCode === 'wrong_dependency'
      && ['DEPENDENCY_SOURCE_NOT_REACHABLE', 'DEPENDENCY_ENDPOINT_NOT_MEMBER'].includes(value.code)) {
      const { fromId, toId, kind } = issue.dependency, focusEventIndexes = [];
      let outsideFocusCount = 0;
      for (const [index, event] of events.entries()) {
        if (!event.dependencies.some(edge => edge.fromId === fromId && edge.toId === toId && edge.kind === kind)) continue;
        if (focus.has(event.id)) focusEventIndexes.push(index);
        else outsideFocusCount++;
      }
      // An index witnesses the exact edge in this graph. It cannot transfer
      // the claim, expand the focus page, or establish a semantic defect.
      if (focusEventIndexes.length || outsideFocusCount) issue.existingEdgeOwners = { focusEventIndexes, outsideFocusCount };
    }
  }
  if (auditFacets.has(value.facet)) issue.facet = value.facet;
  for (const field of ['matterIds', 'allowedAssertionIds', 'facetMatterIds']) if (Array.isArray(value[field])) {
    const selected = new Set(value[field].filter(id => allowed.has(id)));
    issue[field] = [...allowed].filter(id => selected.has(id));
  }
  for (const field of ['expectedCount', 'actualCount']) if (Number.isSafeInteger(value[field]) && value[field] >= 0 && value[field] <= 64) issue[field] = value[field];
  // The caller supplies indices looked up in the validated plan; never copy
  // arbitrary event names from malformed checks, even if they are strings.
  for (const field of ['expectedFocusEventIds', 'missingFocusEventIds']) if (Array.isArray(value[field])) {
    issue[field] = [...new Set(value[field])].filter(index => Number.isSafeInteger(index) && index >= 0 && index < eventCount)
      .sort((a, b) => a - b).map(index => `e${index}`);
  }
  if (value.code === 'FOCUS_COVERAGE' && Array.isArray(value.outsideFocusEventIds)) {
    const indexes = new Set(value.outsideFocusEventIds);
    issue.outsideFocusEventIds = events.flatMap(({ id }, index) => indexes.has(index) && !focus.has(id) ? [`e${index}`] : []);
  }
  const ownerWitnesses = fragmentOwnerWitnesses(value, events);
  if (ownerWitnesses) issue.fragmentOwnerWitnesses = ownerWitnesses;
  return issue;
}

/** Both callbacks are injected by the owning contract. Context validation runs
 * before catching output errors, so a forged input/plan/focus cannot be labelled
 * a malformed audit. The exact production parser remains the sole grammar. */
export function createEventAuditDiagnosticsV19(parseAudit, validateContext, collectSiblings) {
  if (collectSiblings !== undefined && typeof collectSiblings !== 'function') throw auditFail();
  if (typeof parseAudit !== 'function' || typeof validateContext !== 'function') throw auditFail();
  return function diagnose({ input, purpose, plan, priorPlan, focusEventIds, previousOutput, auditFormat = 1 } = {}) {
    if (![1, 2].includes(auditFormat)) throw auditFail();
    const fixed = validateContext({ input, purpose, plan, focusEventIds });
    if (typeof previousOutput !== 'string' || previousOutput.length > EVENT_AUDIT_DIAGNOSTIC_V19_LIMITS.maxPreviousOutputChars) throw auditFail();
    const allowed = new Set(fixed.input.matters.map(matter => matter.id));
    const focus = new Set(fixed.focusEventIds);
    let captured = [], structureAccepted = false, independentFailures = 0, nullCommentShadow;
    const reading = { ...fixed, auditFormat, ...(priorPlan === undefined ? {} : { priorPlan }) };
    try { parseAudit(previousOutput, reading); structureAccepted = true; }
    catch (error) {
      const first = auditNotes.get(error);
      if (!first) throw error;
      captured = first;
      if (collectSiblings) {
        const collected = collectSiblings(previousOutput, reading);
        captured = collected.issues; independentFailures = collected.independentFailures;
        nullCommentShadow = collected.nullCommentShadow;
      }
    }
    if (!Array.isArray(captured)) captured = [{ code: 'INVALID_SCHEMA', path: '$' }];
    const limit = EVENT_AUDIT_DIAGNOSTIC_V19_LIMITS.maxIssues;
    const canonicalize = (values, max) => values.slice(0, max).map(value => canonicalAuditIssue(value, allowed, fixed.plan.events, focus));
    const issues = canonicalize(captured, limit), remaining = limit - issues.length;
    return freeze({ version: 19, ...(auditFormat === 2 ? { auditFormat: 2 } : {}), stage: 'audit', inputFingerprint: fixed.input.inputFingerprint, purposeFingerprint: fixed.purpose.fingerprint,
      planFingerprint: sha(JSON.stringify(fixed.plan)), focusFingerprint: sha(JSON.stringify(fixed.focusEventIds)),
      previousOutputHash: sha(previousOutput), analysis: structureAccepted ? 'structure_only' : independentFailures > 1 ? 'independent_sibling_rules' : 'first_failing_rule',
      structureAccepted, semanticReview: false, exhaustive: structureAccepted, eventIdNamespace: 'host_array_slot',
      issues, truncated: captured.length > limit,
      ...(nullCommentShadow ? { nullCommentShadow: { field: 'comment', checkCount: nullCommentShadow.checkCount, diagnosticOnly: true,
        issues: canonicalize(nullCommentShadow.issues, remaining), truncated: nullCommentShadow.issues.length > remaining } } : {}) });
  };
}

/** Mechanically identify when a validated audit's proposed missing dependency
 * mentions evidence outside that event. These remain unverified audit claims:
 * neither a merge, a new edge, purpose promotion nor approval is authorized. */
export function buildEventRepairMembershipHintsV19({ input, purpose, plan, audits } = {}) {
  const fixed = validateEventInputV19(input), checked = validatePurpose(purpose, fixed);
  const allowed = new Set(fixed.matters.map(matter => matter.id)), hints = [];
  // The owning contract passes its already validated canonical plan/audits.
  // Still bound all work and return only fixed vocabulary and canonical IDs.
  if (!Array.isArray(plan?.events) || plan.events.length > 64 || !Array.isArray(audits) || audits.length > 16) throw fail();
  for (const audit of audits) {
    if (!Array.isArray(audit?.checks) || audit.checks.length > 4) throw fail();
    for (const check of audit.checks) {
      const index = plan.events.findIndex(event => event.id === check.eventId);
      if (index < 0 || !Array.isArray(check.issues) || check.issues.length > 768) throw fail();
      const event = plan.events[index];
      if (!Array.isArray(event.memberIds) || event.memberIds.length > 64) throw fail();
      for (const issue of check.issues) {
        if (issue.code !== 'missing_dependency' || !Array.isArray(issue.matterIds) || issue.matterIds.length !== 2
          || issue.matterIds.some(id => !allowed.has(id))) continue;
        const outside = issue.matterIds.filter(id => !event.memberIds.includes(id));
        if (!outside.length) continue;
        hints.push({ code: 'AUDIT_CLAIM_REQUIRES_MEMBERSHIP_REVIEW', eventIndex: index, eventId: `e${index}`,
          path: `events[${index}].dependencies`, matterIds: [...allowed].filter(id => issue.matterIds.includes(id)),
          outsideMemberIds: [...allowed].filter(id => outside.includes(id)), claimVerified: false });
        if (hints.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues) break;
      }
      if (hints.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues) break;
    }
    if (hints.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues) break;
  }
  return freeze({ version: 19, inputFingerprint: fixed.inputFingerprint, purposeFingerprint: checked.fingerprint,
    planFingerprint: sha(JSON.stringify(plan)), auditsFingerprint: sha(JSON.stringify(audits)),
    eventIdNamespace: 'host_array_slot', semanticReview: false, claimVerified: false,
    hints: hints.slice(0, EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues), truncated: hints.length > EVENT_DIAGNOSTIC_V19_LIMITS.maxIssues });
}
