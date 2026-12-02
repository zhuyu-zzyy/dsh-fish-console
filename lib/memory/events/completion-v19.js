import { isDeepStrictEqual } from 'node:util';
import { isFatalEventModelError } from './model-errors.js';
import { freezeEventData } from './contract.js';
import { validateEventInputV19 } from './input-v19.js';
import { PURPOSE_V19_LIMITS, validatePurpose } from './purpose-v19.js';
import { EVENT_LIMITS_V19, rebuildSourceVerifiedPlanV19, validateEventBatchV19, readInstanceAuditPageV19 } from './contract-v19.js';
import { checkInstanceOutline } from './instance-planning-v19.js';
import { decodeInstanceAudit, previousInstanceFindings } from './instance-audit-v19.js';
import { EVENT_PLAN_RETRY_CODES_V19, EVENT_AUDIT_RETRY_CODES_V19, EVENT_PURPOSE_RETRY_CODES_V19, EVENT_PIPELINE_V19_POLICY_LIMITS } from './pipeline-v19.js';
import { validateRepairPaginationV19 } from './repair-pages-v19.js';
import { verifyStatementReview } from './statement-review-v19.js';

const fail = () => Object.assign(new Error('Invalid v19 event completion'), { code: 'MEMORY_EVENT_COMPLETION_V19' });
const fields = ['version', 'input', 'purpose', 'batch', 'skipped', 'skipReason', 'calls', 'stageTrace', 'error', 'policy', 'elapsedMs'];
const stages = ['eligibility', 'instances', 'plan', 'audit', 'repair', 'repair_audit'];
const retryCodes = {
  eligibility: EVENT_PURPOSE_RETRY_CODES_V19,
  instances: EVENT_PLAN_RETRY_CODES_V19,
  plan: EVENT_PLAN_RETRY_CODES_V19,
  audit: EVENT_AUDIT_RETRY_CODES_V19,
  repair_audit: EVENT_AUDIT_RETRY_CODES_V19,
};
const cannotComplete = code => isFatalEventModelError(code)
  || ['MEMORY_EVENT_CALL_BUDGET',
    'MEMORY_EVENT_TIME_BUDGET', 'MEMORY_EVENT_CANCELLED'].includes(code);
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail();
}
function ledger(output, input, batch, callCount, collectItems) {
  exact(output.policy, Object.keys(EVENT_PIPELINE_V19_POLICY_LIMITS));
  for (const [key, cap] of Object.entries(EVENT_PIPELINE_V19_POLICY_LIMITS)) {
    const value = output.policy[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > cap
      || (['planRetries', 'auditRetries'].includes(key) && value !== cap)) throw fail();
  }
  if (!Number.isSafeInteger(output.elapsedMs) || output.elapsedMs < 0 || output.elapsedMs > output.policy.totalTimeoutMs
    || !Number.isSafeInteger(output.calls) || output.calls < 1 || output.calls > output.policy.maxCalls
    || (callCount !== undefined && callCount !== output.calls)
    || !Array.isArray(output.stageTrace) || output.stageTrace.length !== output.calls) throw fail();
  const physical = output.stageTrace;
  const retries = physical.filter(t => Object.hasOwn(t ?? {}, 'transportRetry'));
  if (retries.length > 1) throw fail();
  if (retries.length) {
    const t = retries[0], next = physical[physical.indexOf(t) + 1];
    exact(t, ['stage', 'attempt', 'batchIndex', 'timeoutMs', 'errorCode', 'transportRetry']);
    if (t.transportRetry !== true || t.errorCode !== 'MEMORY_EVENT_TIMEOUT' || !next ||
        t.stage !== next.stage || t.attempt !== next.attempt || t.batchIndex !== next.batchIndex ||
        !Number.isSafeInteger(t.timeoutMs) || t.timeoutMs < 1 || t.timeoutMs !== next.timeoutMs) throw fail();
    output = { ...output, calls: output.calls - 1, stageTrace: physical.filter(row => row !== t) };
  }
  let prior = -1;
  for (const trace of output.stageTrace) {
    const optional = ['errorCode', 'retryScheduled'].filter(key => Object.hasOwn(trace || {}, key));
    exact(trace, ['stage', 'attempt', 'batchIndex', 'timeoutMs', ...optional]);
    const rank = stages.indexOf(trace.stage);
    const cap = trace.stage === 'eligibility' ? output.policy.eligibilityTimeoutMs
      : ['instances', 'plan'].includes(trace.stage) ? output.policy.planTimeoutMs : trace.stage === 'repair' ? output.policy.repairTimeoutMs : output.policy.auditTimeoutMs;
    if (rank < 0 || rank < prior || !Number.isSafeInteger(trace.timeoutMs) || trace.timeoutMs < 1
      || trace.timeoutMs > Math.min(cap, output.policy.totalTimeoutMs)
      || ![0, 1].includes(trace.attempt)
      || (trace.errorCode !== undefined && (typeof trace.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,95}$/u.test(trace.errorCode)))
      || cannotComplete(trace.errorCode)
      || (trace.retryScheduled !== undefined && (trace.retryScheduled !== true || !trace.errorCode
        || !retryCodes[trace.stage]?.includes(trace.errorCode)))) throw fail();
    prior = rank;
  }
  const eligibility = output.stageTrace.filter(trace => trace.stage === 'eligibility');
  const expected = Math.ceil(input.matters.length / PURPOSE_V19_LIMITS.pageMatterLimit);
  let recoveries = 0, page = 0, retryPurpose = false;
  for (const trace of eligibility) {
    if (trace.batchIndex !== page || page >= expected || trace.attempt !== (retryPurpose ? 1 : 0)) throw fail();
    if (trace.errorCode) {
      if (!trace.retryScheduled || retryPurpose || ++recoveries > output.policy.auditRetries) throw fail();
      retryPurpose = true;
    } else { page++; retryPurpose = false; }
  }
  if (page !== expected || retryPurpose || eligibility.length !== expected + recoveries) throw fail();
  if (output.skipped) { if (output.calls !== eligibility.length || Object.hasOwn(output, 'repairPagination') || Object.hasOwn(output, 'instancePlanning') || Object.hasOwn(output, 'statementReview')) throw fail(); return; }
  if (Object.hasOwn(output, 'statementReview')) return verifyStatementReview(output, input, batch, output.stageTrace.slice(eligibility.length),collectItems);
  const planCalls = output.stageTrace.filter(trace => trace.stage === 'plan');
  if (!planCalls.length || planCalls.length > 2 || planCalls.some((trace, index) => trace.attempt !== index || trace.batchIndex !== null)
    || planCalls.at(-1).errorCode || (planCalls.length === 2 && (!planCalls[0].errorCode || !planCalls[0].retryScheduled))) throw fail();
  const history = batch.repairHistory, basePlan = history?.initialPlan ?? batch.eventPlan;
  const instances = output.stageTrace.filter(trace => trace.stage === 'instances');
  if (Object.hasOwn(output, 'instancePlanning') !== Boolean(instances.length)) throw fail();
  if (instances.length) {
    if (input.sources.length < 2 || instances.length > 2 || instances.some((trace, index) => trace.attempt !== index || trace.batchIndex !== null)
      || instances.at(-1).errorCode || (instances.length === 2 && (!instances[0].errorCode || !instances[0].retryScheduled))) throw fail();
    validateInstanceReviews(output, input, basePlan, batch);
  }
  if (history && ['repaired', 'revalidated'].includes(history.status)
    && history.revisedAudits.length !== Math.ceil(history.revisedPlan.events.length / EVENT_LIMITS_V19.auditBatchSize)) throw fail();
  for (const [stage, plan, completed] of [['audit', basePlan, Math.ceil(basePlan.events.length / EVENT_LIMITS_V19.auditBatchSize)],
    ['repair_audit', history?.revisedPlan, history?.revisedAudits.length ?? 0]]) {
    const calls = output.stageTrace.filter(trace => trace.stage === stage), successes = calls.filter(trace => !trace.errorCode);
    if (successes.length !== completed || successes.some((trace, index) => trace.batchIndex !== index)) throw fail();
    let next = 0, retry = false;
    for (const trace of calls) {
      if (!plan || trace.batchIndex !== next || trace.batchIndex >= Math.ceil(plan.events.length / EVENT_LIMITS_V19.auditBatchSize)
        || trace.attempt !== (retry ? 1 : 0)) throw fail();
      if (trace.errorCode) {
        if (trace.retryScheduled) { if (retry || ++recoveries > output.policy.auditRetries) throw fail(); retry = true; }
        else if (stage !== 'repair_audit' || history?.status !== 'failed' || trace !== calls.at(-1)) throw fail();
      } else { next++; retry = false; }
    }
    if (calls.at(-1)?.retryScheduled) throw fail();
    if (stage === 'repair_audit' && history?.terminalAuditReceipts?.some(receipt => !calls.some(trace => trace.batchIndex === completed
      && trace.attempt === receipt.attempt && retryCodes.repair_audit.includes(trace.errorCode)))) throw fail();
  }
  const repairs = output.stageTrace.filter(trace => trace.stage === 'repair');
  if (Object.hasOwn(output, 'repairPagination')) {
    if (!history || history.status === 'no_change') throw fail();
    let proof;
    try { proof = validateRepairPaginationV19(output.repairPagination, { input, purpose: output.purpose,
      initialPlan: history.initialPlan, initialAudits: history.initialAudits }); } catch { throw fail(); }
    const beforeRepair = output.stageTrace.filter(trace => ['eligibility', 'instances', 'plan', 'audit'].includes(trace.stage)).length;
    if (beforeRepair + output.repairPagination.allocation.pages.length
      + Math.ceil(EVENT_LIMITS_V19.maxEvents / EVENT_LIMITS_V19.auditBatchSize) > output.policy.maxCalls) throw fail();
    if (repairs.length !== proof.calls || repairs.some((trace, index) => trace.attempt !== 0 || trace.batchIndex !== index)
      || !isDeepStrictEqual(history.revisedPlan, proof.plan)) throw fail();
    for (const [index, trace] of repairs.entries()) {
      const expected = output.repairPagination.receipts[index].errorCode
        ?? (index === repairs.length - 1 ? output.repairPagination.mergeErrorCode : null);
      if ((trace.errorCode ?? null) !== expected || trace.retryScheduled !== undefined) throw fail();
    }
    if (proof.failureCode && (history.status !== 'failed' || history.error.code !== proof.failureCode)) throw fail();
  } else if (history && !repairs.length) {
    // A zero-dispatch revision is accepted only if the owning verifier can
    // reconstruct exactly the same plan and still sees the normal re-audit.
    const localRevision = rebuildSourceVerifiedPlanV19({ input, purpose: output.purpose,
      eventPlan: history.initialPlan, audits: history.initialAudits });
    if (!localRevision || !isDeepStrictEqual(localRevision, history.revisedPlan) || history.status === 'no_change') throw fail();
  } else if (repairs.length !== (history ? 1 : 0) || repairs.some(trace => trace.attempt !== 0 || trace.batchIndex !== null)
    || (history && (!!repairs[0].errorCode !== (history.revisedPlan === null)))) throw fail();
  if (history?.status === 'failed' && (output.stageTrace.at(-1).errorCode !== history.error.code
    || output.stageTrace.at(-1).retryScheduled)) throw fail();
}

function validateInstanceReviews(output, input, basePlan, batch) {
  try {
    const proof = output.instancePlanning, context = { input, purpose: output.purpose };
    exact(proof, ['outline', 'reviews']);
    checkInstanceOutline(proof.outline, basePlan, context);
    const successes = output.stageTrace.filter(trace => ['audit', 'repair_audit'].includes(trace.stage) && !trace.errorCode);
    if (!Array.isArray(proof.reviews) || successes.length !== proof.reviews.length) throw fail();
    const history = batch.repairHistory, first = [], last = [];
    for (const [i, receipt] of proof.reviews.entries()) {
      const { stage, batchIndex, attempt } = successes[i];
      exact(receipt, ['stage', 'batchIndex', 'text', ...(Object.hasOwn(receipt, 'previousText') ? ['previousText'] : [])]);
      if (receipt.stage !== stage || receipt.batchIndex !== batchIndex || (receipt.previousText !== undefined
        && (!attempt || typeof receipt.previousText !== 'string' || receipt.previousText.length > EVENT_LIMITS_V19.auditMaxChars))) throw fail();
      const plan = stage === 'audit' ? basePlan : history.revisedPlan;
      const start = batchIndex * EVENT_LIMITS_V19.auditBatchSize;
      const page = { ...context, plan, focusEventIds: plan.events.slice(start, start + EVENT_LIMITS_V19.auditBatchSize).map(event => event.id),
        auditFormat: 2, ...(stage === 'repair_audit' ? { priorPlan: basePlan } : {}) };
      const text = decodeInstanceAudit(receipt.text, page, proof.outline);
      const checked = readInstanceAuditPageV19(text, previousInstanceFindings(receipt.previousText, page), page);
      (stage === 'audit' ? first : last).push(checked);
    }
    if (!isDeepStrictEqual(first, history?.initialAudits ?? batch.audits)
      || !isDeepStrictEqual(last, history?.revisedAudits ?? [])) throw fail();
  } catch { throw fail(); }
}

/** The owning job supplies trustedInput and physical callCount. Direct manual
 * staging still validates the complete host result, but does not invent a job. */
export function validateEventMemoryV19(output, { input: trustedInput, callCount, collectItems } = {}) {
  exact(output, [...fields, ...['repairPagination', 'instancePlanning', 'statementReview'].filter(key => Object.hasOwn(output ?? {}, key))]);
  if (output.version !== 19 || output.error !== null || typeof output.skipped !== 'boolean') throw fail();
  const input = validateEventInputV19(output.input);
  if (trustedInput !== undefined && !isDeepStrictEqual(input, validateEventInputV19(trustedInput))) throw fail();
  const purpose = validatePurpose(output.purpose, input);
  const focus = new Set(input.focusSourceIds);
  const focused = new Set(input.segments.map((segment, index) => focus.has(segment.sourceId) ? input.matters[index].id : null).filter(Boolean));
  const noNewAssertion = purpose.checks.filter(check => focused.has(check.matterId)).every(check => check.disposition === 'context_only');
  let batch = null;
  if (output.skipped) {
    if (output.skipReason !== 'no_new_assertion' || output.batch !== null || !noNewAssertion) throw fail();
  } else {
    if (output.skipReason !== null || noNewAssertion) throw fail();
    batch = validateEventBatchV19(output.batch, { input, purpose });
    if (!batch.candidateEventIds.length) throw fail();
  }
  ledger(output, input, batch, callCount, collectItems);
  return freezeEventData(structuredClone(output));
}

export function validateV19Completion({ input, output, callCount } = {}) {
  const checked = validateEventMemoryV19(output, { input, callCount });
  if (!checked.skipped) return Object.freeze({ skipped: null });
  const focus = new Set(checked.input.focusSourceIds);
  return freezeEventData({ skipped: { version: 2, kind: 'skipped', reason: 'no_new_assertion',
    inputFingerprint: checked.input.inputFingerprint, purposeFingerprint: checked.purpose.fingerprint,
    sourceCount: checked.input.sources.length, clauseCount: checked.input.segments.length,
    focusSourceCount: focus.size, focusClauseCount: checked.input.segments.filter(segment => focus.has(segment.sourceId)).length,
    callCount: checked.calls } });
}
