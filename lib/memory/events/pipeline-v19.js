import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { isFatalEventModelError as fatal } from './model-errors.js';
import { EVENT_PIPELINE_POLICY } from './pipeline.js';
import { freezeEventData } from './contract.js';
import { createEventInputV19 } from './input-v19.js';
import { PURPOSE_V19_LIMITS, buildPurposeRequest, buildPurposeRetryRequest, parsePurposePage, mergePurposePages, scopeStatementInstructions } from './purpose-v19.js';
import { EVENT_LIMITS_V19, buildEventPlanRequestV19, parseEventPlanV19, buildEventAuditRequestV19,
  attachSourceReferencesV19, parseEventModelAuditRetryV19, terminalAuditEvidenceV19, sealEventBatchV19, getEventRepairScopeV19, eventPlanSemanticKeyV19,
  rebuildSourceVerifiedPlanV19, readInitialAuditPageV19, applyInitialAuditTransfersV19, readInstanceAuditPageV19 } from './contract-v19.js';
import { allocateRepairPagesV19, buildRepairPageRequestV19, parseRepairPageV19, mergeRepairPagesV19 } from './repair-pages-v19.js';
import { prepareSingleEventRepairV19 } from './fragment-merge-v19.js';
import { buildInstanceRequest, parseInstanceGroups, buildInstanceDetailsRequest, parseInstanceDetails, bindInstanceActions } from './instance-planning-v19.js';
import { buildInstanceAuditRequest, decodeInstanceAudit, previousInstanceFindings } from './instance-audit-v19.js';
import { runStatementReview } from './statement-review-v19.js';

// Keep the original job's total/call caps. Purpose classification is paged by
// eight canonical clauses. Any purpose protocol recovery shares the one audit
// recovery allowance; the overall 44-call / 400-second caps do not increase.
export const EVENT_PIPELINE_V19_POLICY = EVENT_PIPELINE_POLICY;
// v19 reasoning can use a longer eligibility page only when explicitly
// selected. Defaults and the absolute job/call limits remain unchanged.
export const EVENT_PIPELINE_V19_POLICY_LIMITS = Object.freeze({ ...EVENT_PIPELINE_POLICY, eligibilityTimeoutMs: 30000 });
export const EVENT_PLAN_RETRY_CODES_V19 = Object.freeze(['MEMORY_EVENT_PLAN_OUTPUT', 'MEMORY_EVENT_PLAN_COVERAGE',
  'MEMORY_EVENT_PLAN_INCOMPLETE', 'MEMORY_EVENT_DEPENDENCY_COVERAGE']);
export const EVENT_AUDIT_RETRY_CODES_V19 = Object.freeze(['MEMORY_EVENT_AUDIT_OUTPUT', 'MEMORY_EVENT_AUDIT_INCOMPLETE']);
export const EVENT_PURPOSE_RETRY_CODES_V19 = Object.freeze(['MEMORY_EVENT_PURPOSE_V19_OUTPUT', 'MEMORY_ELIGIBILITY_INCOMPLETE']);
const failure = code => Object.assign(new Error('Event evidence pipeline unavailable'), { code });

export async function buildEventMemoryV19({ sources, focusSourceIds, window, complete, instanceFirst = false, statementReview = false, policy: overrides = {}, signal } = {}) {
  if (![true,false,1,2,3,4].includes(statementReview) || typeof complete !== 'function' || !overrides || typeof overrides !== 'object' || Array.isArray(overrides)
    || (signal !== undefined && !(signal instanceof AbortSignal))) throw failure('MEMORY_EVENT_INPUT');
  const policy = { ...EVENT_PIPELINE_V19_POLICY };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(policy, key) || ['planRetries', 'auditRetries'].includes(key)
      || !Number.isSafeInteger(value) || value < 1 || value > EVENT_PIPELINE_V19_POLICY_LIMITS[key]) throw failure('MEMORY_EVENT_INPUT');
    policy[key] = value;
  }
  const input = createEventInputV19({ sources, focusSourceIds, window });
  const started = performance.now(), deadline = started + policy.totalTimeoutMs;
  const state = { version: 19, input, purpose: null, batch: null, skipped: false, skipReason: null,
    calls: 0, stageTrace: [], error: null, policy };
  const remaining = cap => {
    if (signal?.aborted) throw failure('MEMORY_EVENT_CANCELLED');
    const duration = Math.floor(Math.min(cap, deadline - performance.now()));
    if (duration < 1) throw failure('MEMORY_EVENT_TIME_BUDGET');
    return duration;
  };
  let capturedPurposeOutput, capturedPlanOutput, capturedAuditOutput, recoveries = 0;
  let transportRecoveryUsed = false;
  async function call(stage, request, attempt, batchIndex, cap) {
    try {
      return await dispatch(stage, request, attempt, batchIndex, cap);
    } catch (error) {
      if (!statementReview || error.code !== 'MEMORY_EVENT_TIMEOUT' || transportRecoveryUsed
          || signal?.aborted || state.calls >= policy.maxCalls || deadline - performance.now() < cap) throw error;
      transportRecoveryUsed = true;
      state.stageTrace.at(-1).transportRetry = true;
      return dispatch(stage, request, attempt, batchIndex, cap);
    }
  }
  async function dispatch(stage, request, attempt, batchIndex, cap) {
    const timeoutMs = remaining(cap), controller = new AbortController();
    const trace = { stage, attempt, batchIndex, timeoutMs }; state.stageTrace.push(trace);
    const abort = () => controller.abort(failure('MEMORY_EVENT_CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(controller.signal.reason || failure('MEMORY_EVENT_CANCELLED'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();
    // A timer shortened to the remaining run allowance belongs to the global
    // deadline even if the scheduler fires a fraction of a millisecond early.
    const timer = setTimeout(() => controller.abort(failure(timeoutMs < cap || performance.now() >= deadline
      ? 'MEMORY_EVENT_TIME_BUDGET' : 'MEMORY_EVENT_TIMEOUT')), timeoutMs);
    try {
      const invoke = async () => {
        remaining(policy.totalTimeoutMs); controller.signal.throwIfAborted();
        if (state.calls >= policy.maxCalls) throw failure('MEMORY_EVENT_CALL_BUDGET');
        state.calls++;
        const response = await complete(stage, { ...request, signal: controller.signal }, attempt, batchIndex);
        controller.signal.throwIfAborted(); remaining(policy.totalTimeoutMs);
        return response;
      };
      const response = await Promise.race([Promise.resolve().then(invoke), aborted]);
      controller.signal.throwIfAborted(); remaining(policy.totalTimeoutMs);
      if (stage === 'eligibility') capturedPurposeOutput = typeof response?.text === 'string'
        && response.text.length <= PURPOSE_V19_LIMITS.maxOutputChars ? response.text : undefined;
      if (stage === 'plan') capturedPlanOutput = typeof response?.text === 'string'
        && response.text.length <= EVENT_LIMITS_V19.planMaxChars ? response.text : undefined;
      if (stage === 'audit' || stage === 'repair_audit') capturedAuditOutput = typeof response?.text === 'string'
        && response.text.length <= EVENT_LIMITS_V19.auditMaxChars ? response.text : undefined;
      if (response?.finishReason !== 'stop') throw failure(stage === 'eligibility' ? 'MEMORY_ELIGIBILITY_INCOMPLETE'
        : ['instances', 'plan', 'repair'].includes(stage) ? 'MEMORY_EVENT_PLAN_INCOMPLETE' : 'MEMORY_EVENT_AUDIT_INCOMPLETE');
      return response;
    } catch (error) { trace.errorCode = error.code || 'MEMORY_EVENT_CALL_FAILED'; throw error; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', onAbort); }
  }
  try {
    const pages = [];
    for (let start = 0, index = 0; start < input.matters.length; start += PURPOSE_V19_LIMITS.pageMatterLimit, index++) {
      const pageMatterIds = input.matters.slice(start, start + PURPOSE_V19_LIMITS.pageMatterLimit).map(matter => matter.id);
      let previousOutput;
      for (let attempt = 0; attempt <= 1; attempt++) {
        try {
          capturedPurposeOutput = undefined;
          const request = attempt ? buildPurposeRetryRequest({ input, pageMatterIds, previousOutput }) : buildPurposeRequest({ input, pageMatterIds });
          const response = await call('eligibility', request, attempt, index, policy.eligibilityTimeoutMs);
          pages.push(parsePurposePage(response.text, { input, pageMatterIds })); break;
        } catch (error) {
          const trace = state.stageTrace.at(-1);
          if (trace?.stage === 'eligibility' && trace.attempt === attempt && trace.batchIndex === index) {
            trace.errorCode = error.code || 'MEMORY_EVENT_PURPOSE_V19_OUTPUT';
          }
          if (attempt || recoveries >= policy.auditRetries || !EVENT_PURPOSE_RETRY_CODES_V19.includes(error.code)) throw error;
          recoveries++; trace.retryScheduled = true; previousOutput = capturedPurposeOutput;
        }
      }
    }
    state.purpose = mergePurposePages(pages, input);
    if (statementReview) state.purpose = scopeStatementInstructions(state.purpose, input, statementReview === true ? 2 : statementReview);
    remaining(policy.totalTimeoutMs);
    const focus = new Set(input.focusSourceIds), focused = new Set(input.segments
      .map((segment, index) => focus.has(segment.sourceId) ? input.matters[index].id : null).filter(Boolean));
    if (state.purpose.checks.filter(check => focused.has(check.matterId)).every(check => check.disposition === 'context_only')) {
      state.skipped = true; state.skipReason = 'no_new_assertion';
      return freezeEventData({ ...state, elapsedMs: Math.floor(performance.now() - started) });
    }
    const context = { input, purpose: state.purpose };
    if (statementReview) {
      const result = await runStatementReview(context, call, policy, state.stageTrace, statementReview === true ? 2 : statementReview);
      remaining(policy.totalTimeoutMs);
      return freezeEventData({ ...state, batch: result.batch, statementReview: result.proof, elapsedMs: Math.floor(performance.now() - started) });
    }
    let plan, previousOutput;
    if (instanceFirst && input.sources.length > 1) {
      for (let attempt = 0; attempt <= policy.planRetries; attempt++) {
        try {
          const response = await call('instances', buildInstanceRequest(context, !!attempt), attempt, null, policy.planTimeoutMs);
          state.instancePlanning = { outline: parseInstanceGroups(response.text, context), reviews: [] };
          break;
        } catch (error) {
          state.stageTrace.at(-1).errorCode = error.code || 'MEMORY_EVENT_PLAN_OUTPUT';
          if (attempt || !EVENT_PLAN_RETRY_CODES_V19.includes(error.code)) throw error;
          state.stageTrace.at(-1).retryScheduled = true;
        }
      }
    }
    const outline = state.instancePlanning?.outline;
    for (let attempt = 0; attempt <= policy.planRetries; attempt++) {
      try {
        capturedPlanOutput = undefined;
        const response = await call('plan', outline ? buildInstanceDetailsRequest(context, outline, !!attempt)
          : buildEventPlanRequestV19({ ...context, retry: !!attempt, previousOutput }),
          attempt, null, policy.planTimeoutMs);
        const proposed = outline ? parseInstanceDetails(response.text, context, outline) : parseEventPlanV19(response.text, context);
        plan = attachSourceReferencesV19(proposed, context);
        if (outline) plan = bindInstanceActions(plan, outline, context);
        break;
      } catch (error) {
        state.stageTrace.at(-1).errorCode = error.code || 'MEMORY_EVENT_PLAN_OUTPUT';
        if (attempt || !EVENT_PLAN_RETRY_CODES_V19.includes(error.code)) throw error;
        state.stageTrace.at(-1).retryScheduled = true; previousOutput = capturedPlanOutput;
      }
    }
    async function auditPlan(targetPlan, stage, target, repairHistory) {
      const transfers = [];
      for (let start = 0, index = 0; start < targetPlan.events.length; start += EVENT_LIMITS_V19.auditBatchSize, index++) {
        const focusEventIds = targetPlan.events.slice(start, start + EVENT_LIMITS_V19.auditBatchSize).map(event => event.id);
        const page = { ...context, plan: targetPlan, focusEventIds, auditFormat: 2,
          ...(stage === 'repair_audit' ? { priorPlan: plan } : {}) };
        let previousOutput;
        for (let attempt = 0; attempt <= 1; attempt++) {
          try {
            capturedAuditOutput = undefined;
            const response = await call(stage, outline ? buildInstanceAuditRequest(page, previousOutput, outline) : buildEventAuditRequestV19({ ...context, plan: targetPlan, focusEventIds, retry: !!attempt, previousOutput,
              ...(stage === 'audit' && !attempt && recoveries >= policy.auditRetries ? { recoverySpent: true } : {}),
              ...(stage === 'repair_audit' ? { priorPlan: plan } : {}) }),
              attempt, index, policy.auditTimeoutMs);
            const auditText = outline ? decodeInstanceAudit(response.text, page, outline) : response.text;
            if (outline) {
              target.push(readInstanceAuditPageV19(auditText, previousInstanceFindings(previousOutput, page), page));
            } else if (stage === 'audit') {
              const initialContext = !attempt && recoveries >= policy.auditRetries
                ? { ...page, recoverySpent: true, reviewedEventIds: target.flatMap(audit => audit.checks.map(check => check.eventId)) }
                : page;
              const checked = readInitialAuditPageV19(auditText, previousOutput, initialContext);
              target.push(checked.page);
              transfers.push(...checked.transfers);
            } else target.push(parseEventModelAuditRetryV19(auditText, previousOutput, page));
            if (outline) state.instancePlanning.reviews.push({ stage, batchIndex: index, text: response.text,
              ...(attempt && typeof previousOutput === 'string' ? { previousText: previousOutput } : {}) });
            break;
          } catch (error) {
            state.stageTrace.at(-1).errorCode = error.code || 'MEMORY_EVENT_AUDIT_OUTPUT';
            const noBudgetForPage = state.repairPagination && stage === 'repair_audit'
              && state.calls + Math.ceil(targetPlan.events.length / EVENT_LIMITS_V19.auditBatchSize) - index > policy.maxCalls;
            if (attempt || recoveries >= policy.auditRetries || !EVENT_AUDIT_RETRY_CODES_V19.includes(error.code) || noBudgetForPage) {
              if (repairHistory && !outline) {
                const { receipts } = terminalAuditEvidenceV19([{ attempt:0, text:previousOutput }, { attempt, text:capturedAuditOutput }],page);
                if (receipts.length) repairHistory.terminalAuditReceipts = receipts;
              }
              throw error;
            }
            recoveries++; state.stageTrace.at(-1).retryScheduled = true; previousOutput = capturedAuditOutput;
          }
        }
      }
      if (transfers.length) {
        const completed = applyInitialAuditTransfersV19(target, transfers, { ...context, plan: targetPlan });
        target.splice(0, target.length, ...completed);
      }
    }
    const audits = []; await auditPlan(plan, 'audit', audits);
    remaining(policy.totalTimeoutMs);
    state.batch = sealEventBatchV19({ ...context, eventPlan: plan, audits });
    const repairScope = getEventRepairScopeV19({ ...context, eventPlan: plan, audits });
    if (repairScope.repairable) {
      const history = { status: 'failed', initialPlan: plan, initialAudits: audits, revisedPlan: null, revisedAudits: [],
        error: null, protectedMatterIds: repairScope.protectedMatterIds };
      try {
        const localRevision = rebuildSourceVerifiedPlanV19({ ...context, eventPlan: plan, audits });
        const pageContext = { ...context, initialPlan: plan, initialAudits: audits };
        const allocation = localRevision ? null : allocateRepairPagesV19({ ...pageContext, roundId: randomBytes(16).toString('hex') });
        if (localRevision) {
          history.revisedPlan = localRevision;
        } else if (allocation.mode === 'single') {
          const repair = prepareSingleEventRepairV19({ ...context, plan, audits });
          const response = await call('repair', repair.request, 0, null, policy.repairTimeoutMs);
          history.revisedPlan = attachSourceReferencesV19(repair.parseResponse(response.text), context, repairScope);
          if (outline) history.revisedPlan = bindInstanceActions(history.revisedPlan, outline, context, repairScope);
        } else {
          // Reserve a complete audit of the largest legal revised graph. This
          // is conservative scheduling, never a new job or a second budget.
          const reserveAudits = Math.ceil(EVENT_LIMITS_V19.maxEvents / EVENT_LIMITS_V19.auditBatchSize);
          if (state.calls + allocation.pages.length + reserveAudits > policy.maxCalls) throw failure('MEMORY_EVENT_CALL_BUDGET');
          state.repairPagination = { version: 2, allocation, receipts: [], mergeErrorCode: null };
          for (const page of allocation.pages) {
            remaining(policy.totalTimeoutMs);
            const options = { ...pageContext, allocation, pageIndex: page.index };
            const request = buildRepairPageRequestV19(options);
            const receipt = { pageId: page.pageId, requestHash: page.requestHash, responseText: null, errorCode: null };
            try {
              const response = await call('repair', request, 0, page.index, policy.repairTimeoutMs);
              if (typeof response.text === 'string' && response.text.length <= EVENT_LIMITS_V19.planMaxChars) receipt.responseText = response.text;
              parseRepairPageV19(response.text, options);
            } catch (error) {
              receipt.errorCode = error.code || 'MEMORY_EVENT_REPAIR_PAGE';
              state.stageTrace.at(-1).errorCode ??= receipt.errorCode;
              throw error;
            } finally { state.repairPagination.receipts.push(receipt); }
          }
          try { history.revisedPlan = mergeRepairPagesV19({ ...pageContext, allocation, receipts: state.repairPagination.receipts, version: state.repairPagination.version }); }
          catch (error) { state.repairPagination.mergeErrorCode = error.code || 'MEMORY_EVENT_REPAIR_PAGE'; throw error; }
        }
        // Keeping the original structure may be the correct response to a
        // mistaken audit. It still requires a complete independent re-audit;
        // semantic equality alone neither approves it nor erases the first audit.
        await auditPlan(history.revisedPlan, 'repair_audit', history.revisedAudits, history); remaining(policy.totalTimeoutMs);
        history.status = eventPlanSemanticKeyV19(plan) === eventPlanSemanticKeyV19(history.revisedPlan) ? 'revalidated' : 'repaired';
      } catch (error) {
        history.error = { code: signal?.aborted ? 'MEMORY_EVENT_CANCELLED' : performance.now() >= deadline
          ? 'MEMORY_EVENT_TIME_BUDGET' : error.code || 'MEMORY_EVENT_REPAIR_FAILED' };
        if (state.stageTrace.at(-1)?.stage === 'repair' && !state.stageTrace.at(-1).errorCode) state.stageTrace.at(-1).errorCode = history.error.code;
        if ((outline && state.stageTrace.at(-1)?.stage === 'repair_audit') || signal?.aborted || performance.now() >= deadline || fatal(error.code)
          || ['MEMORY_EVENT_CALL_BUDGET', 'MEMORY_EVENT_CANCELLED', 'MEMORY_EVENT_TIME_BUDGET'].includes(error.code)) throw error;
      }
      remaining(policy.totalTimeoutMs);
      const reviewed = ['repaired', 'revalidated'].includes(history.status);
      state.batch = sealEventBatchV19({ ...context, eventPlan: reviewed ? history.revisedPlan : plan,
        audits: reviewed ? history.revisedAudits : audits, repairHistory: history });
    }
  } catch (error) {
    state.error = { code: signal?.aborted ? 'MEMORY_EVENT_CANCELLED' : performance.now() >= deadline
      ? 'MEMORY_EVENT_TIME_BUDGET' : error.code || 'MEMORY_EVENT_CALL_FAILED' };
    if (fatal(error.code)) throw error;
  }
  return freezeEventData({ ...state, elapsedMs: Math.floor(performance.now() - started) });
}
