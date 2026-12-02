import { ELIGIBILITY_FOCUS_LIMIT, buildFocusedEligibilityRequest, parseFocusedEligibility, mergeFocusedEligibility } from './eligibility.js';
import { isFatalEventModelError as fatal } from './model-errors.js';
import { EVENT_LIMITS, createEventInput, buildEventPlanRequest, parseEventPlan,
  buildEventAuditRequest, parseEventAudit, sealEventBatch, getEventRepairScope,
  eventPlanSemanticKey, buildEventRepairRequest } from './contract.js';

// Background work has explicit limits. No clause/event is removed to satisfy
// the limits and an incomplete job cannot be mistaken for reviewed memory.
export const EVENT_PIPELINE_POLICY = Object.freeze({ eligibilityTimeoutMs: 15000, planTimeoutMs: 30000,
  repairTimeoutMs: 30000, auditTimeoutMs: 20000, totalTimeoutMs: 400000, maxCalls: 44, planRetries: 1, auditRetries: 1 });
const failure = code => Object.assign(new Error('Event evidence pipeline unavailable'), { code });
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};

export async function buildEventMemory({ sources, complete, policy: overrides = {}, signal } = {}) {
  if (typeof complete !== 'function' || !overrides || typeof overrides !== 'object' || Array.isArray(overrides)
    || (signal !== undefined && !(signal instanceof AbortSignal))) throw failure('MEMORY_EVENT_INPUT');
  const policy = { ...EVENT_PIPELINE_POLICY };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(policy, key) || ['planRetries', 'auditRetries'].includes(key) || !Number.isSafeInteger(value)
      || value < 1 || value > policy[key]) throw failure('MEMORY_EVENT_INPUT');
    policy[key] = value;
  }
  const input = createEventInput({ sources }), started = Date.now(), deadline = started + policy.totalTimeoutMs;
  const state = { version: 18, ...input, eligibility: null, eventPlan: null, events: [], groups: [],
    audits: [], readyEventIds: [], quarantinedEventIds: [], blockedMatterIds: [],
    dependencyReview: { status: 'unavailable' }, reviewReady: false, allEventsReady: false,
    skipped: false, calls: 0, stageTrace: [], error: null, policy, fingerprint: null };
  let capturedPlanOutput;
  const time = cap => {
    if (signal?.aborted) throw failure('MEMORY_EVENT_CANCELLED');
    const remaining = Math.min(cap, deadline - Date.now());
    if (remaining < 1) throw failure('MEMORY_EVENT_TIME_BUDGET');
    return remaining;
  };
  const invoke = async (stage, request, attempt, batchIndex) => {
    time(policy.totalTimeoutMs);
    if (state.calls >= policy.maxCalls) throw failure('MEMORY_EVENT_CALL_BUDGET');
    state.calls++;
    const response = await complete(stage, request, attempt, batchIndex);
    request.signal.throwIfAborted(); time(policy.totalTimeoutMs);
    return response;
  };
  async function call(stage, request, attempt, batchIndex, cap) {
    const timeoutMs = time(cap), controller = new AbortController(); let timer;
    const trace = { stage, attempt, batchIndex, timeoutMs }; state.stageTrace.push(trace);
    const abort = () => controller.abort(failure('MEMORY_EVENT_CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(controller.signal.reason || failure('MEMORY_EVENT_CANCELLED'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();
    timer = setTimeout(() => controller.abort(failure(Date.now() >= deadline
      ? 'MEMORY_EVENT_TIME_BUDGET' : 'MEMORY_EVENT_TIMEOUT')), timeoutMs);
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => invoke(stage, { ...request, signal: controller.signal }, attempt, batchIndex)), aborted,
      ]);
      controller.signal.throwIfAborted(); time(policy.totalTimeoutMs);
      if (stage === 'plan') capturedPlanOutput = typeof response?.text === 'string' && response.text.length <= EVENT_LIMITS.planMaxChars
        ? response.text : undefined;
      if (response?.finishReason !== 'stop') throw failure(stage === 'eligibility' ? 'MEMORY_ELIGIBILITY_INCOMPLETE'
        : ['plan', 'repair'].includes(stage) ? 'MEMORY_EVENT_PLAN_INCOMPLETE' : 'MEMORY_EVENT_AUDIT_INCOMPLETE');
      return response;
    } catch (error) { trace.errorCode = error.code || 'MEMORY_EVENT_CALL_FAILED'; throw error; }
    finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }
  try {
    time(policy.totalTimeoutMs);
    if (!input.sources.length) { state.skipped = true; return freeze({ ...state, elapsedMs: Date.now() - started }); }
    // Reuse the evidence protocol, with the same cancellation/timer owner as
    // every other stage. No orphan inner timer remains after host cancellation.
    const eligibilityPages = [];
    for (let start = 0, batchIndex = 0; start < input.sources.length; start += ELIGIBILITY_FOCUS_LIMIT, batchIndex++) {
      const focusSourceIds = input.sources.slice(start, start + ELIGIBILITY_FOCUS_LIMIT).map(source => source.id);
      const eligibilityResponse = await call('eligibility', buildFocusedEligibilityRequest({ sources: input.sources, focusSourceIds }),
        0, batchIndex, policy.eligibilityTimeoutMs);
      eligibilityPages.push(parseFocusedEligibility(eligibilityResponse.text, { sources: input.sources, focusSourceIds }));
    }
    state.eligibility = mergeFocusedEligibility(eligibilityPages, input.sources);
    time(policy.totalTimeoutMs);
    if (state.eligibility.decision === 'skip') { state.skipped = true; return freeze({ ...state, elapsedMs: Date.now() - started }); }
    if (state.eligibility.checks.some(check => check.decision !== 'retain')) throw failure('MEMORY_EVENT_ELIGIBILITY_REVIEW');
    let protocolFeedback, previousOutput;
    for (let attempt = 0; attempt <= policy.planRetries; attempt++) {
      try {
        capturedPlanOutput = undefined;
        const response = await call('plan', buildEventPlanRequest(input, { retry: !!attempt, protocolFeedback, previousOutput }), attempt, null, policy.planTimeoutMs);
        state.eventPlan = parseEventPlan(response.text, input); break;
      } catch (error) {
        state.stageTrace.at(-1).errorCode = error.code || 'MEMORY_EVENT_PLAN_OUTPUT';
        if (attempt || !['MEMORY_EVENT_PLAN_OUTPUT', 'MEMORY_EVENT_PLAN_COVERAGE', 'MEMORY_EVENT_PLAN_INCOMPLETE'].includes(error.code)) throw error;
        state.stageTrace.at(-1).retryScheduled = true;
        protocolFeedback = error.protocolFeedback ?? { code: 'invalid_schema', eventIndex: null, field: null, indices: [] };
        previousOutput = capturedPlanOutput;
      }
    }
    let recoveries = 0;
    async function auditPlan(plan, stage, target) {
      for (let start = 0, batchIndex = 0; start < plan.events.length; start += EVENT_LIMITS.auditBatchSize, batchIndex++) {
        const focusEventIds = plan.events.slice(start, start + EVENT_LIMITS.auditBatchSize).map(event => event.id);
        for (let attempt = 0; attempt <= 1; attempt++) {
          try {
            const response = await call(stage, buildEventAuditRequest({ ...input, plan, focusEventIds, retry: !!attempt }),
              attempt, batchIndex, policy.auditTimeoutMs);
            target.push(parseEventAudit(response.text, { plan, matters: input.matters, focusEventIds })); break;
          } catch (error) {
            state.stageTrace.at(-1).errorCode = error.code || 'MEMORY_EVENT_AUDIT_OUTPUT';
            if (attempt || recoveries >= policy.auditRetries || !['MEMORY_EVENT_AUDIT_OUTPUT', 'MEMORY_EVENT_AUDIT_INCOMPLETE'].includes(error.code)) throw error;
            recoveries++; state.stageTrace.at(-1).retryScheduled = true;
          }
        }
      }
    }
    await auditPlan(state.eventPlan, 'audit', state.audits);
    time(policy.totalTimeoutMs);
    Object.assign(state, sealEventBatch({ ...input, eventPlan: state.eventPlan, audits: state.audits }));
    const repairScope = getEventRepairScope({ ...input, eventPlan: state.eventPlan, audits: state.audits });
    if (repairScope.repairable) {
      const initialPlan = state.eventPlan, initialAudits = [...state.audits];
      const history = { status: 'failed', initialPlan, initialAudits, revisedPlan: null, revisedAudits: [],
        error: null, protectedMatterIds: repairScope.protectedMatterIds };
      try {
        const response = await call('repair', buildEventRepairRequest({ ...input, plan: initialPlan, audits: initialAudits }), 0, null, policy.repairTimeoutMs);
        history.revisedPlan = parseEventPlan(response.text, input);
        if (eventPlanSemanticKey(initialPlan) === eventPlanSemanticKey(history.revisedPlan)) history.status = 'no_change';
        else {
          await auditPlan(history.revisedPlan, 'repair_audit', history.revisedAudits);
          time(policy.totalTimeoutMs); history.status = 'repaired';
        }
      } catch (error) {
        history.error = { code: signal?.aborted ? 'MEMORY_EVENT_CANCELLED' : Date.now() >= deadline
          ? 'MEMORY_EVENT_TIME_BUDGET' : error.code || 'MEMORY_EVENT_REPAIR_FAILED' };
        if (state.stageTrace.at(-1)?.stage === 'repair' && !state.stageTrace.at(-1).errorCode) state.stageTrace.at(-1).errorCode = history.error.code;
        if (signal?.aborted || Date.now() >= deadline || fatal(error.code)
          || ['MEMORY_EVENT_CALL_BUDGET', 'MEMORY_EVENT_CANCELLED', 'MEMORY_EVENT_TIME_BUDGET'].includes(error.code)) throw error;
      }
      time(policy.totalTimeoutMs);
      const eventPlan = history.status === 'repaired' ? history.revisedPlan : initialPlan;
      const audits = history.status === 'repaired' ? history.revisedAudits : initialAudits;
      Object.assign(state, { eventPlan, audits }, sealEventBatch({ ...input, eventPlan, audits, repairHistory: history }));
    }
  } catch (error) {
    state.error = { code: signal?.aborted ? 'MEMORY_EVENT_CANCELLED' : Date.now() >= deadline
      ? 'MEMORY_EVENT_TIME_BUDGET' : error.code || 'MEMORY_EVENT_CALL_FAILED' };
    if (fatal(error.code)) throw error;
  }
  return freeze({ ...state, elapsedMs: Date.now() - started });
}
