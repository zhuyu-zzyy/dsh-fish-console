import { isDeepStrictEqual } from 'node:util';
import { createEventInput } from './contract.js';
import { validateEligibility, ELIGIBILITY_FOCUS_LIMIT } from './eligibility.js';
import { EVENT_PIPELINE_POLICY } from './pipeline.js';

const failure = () => Object.assign(new Error('Invalid skipped event outcome'), { code: 'MEMORY_EVENT_SKIP_INVALID' });
const keys = ['version', 'sources', 'segments', 'matters', 'coverage', 'eligibility', 'eventPlan', 'events', 'groups',
  'audits', 'readyEventIds', 'quarantinedEventIds', 'blockedMatterIds', 'dependencyReview', 'reviewReady',
  'allEventsReady', 'skipped', 'calls', 'stageTrace', 'error', 'policy', 'fingerprint', 'elapsedMs'];
function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) throw failure();
}

/** Validate only the successful all-transient pipeline terminal outcome.
 * sources must be reconstructed by the owning store from the job's exact,
 * revision-fenced input snapshot, never supplied by the completion caller.
 * Return hashes/counts only; neither a second source body nor model prose is
 * suitable for the durable job outcome record.
 */
export function validateSkippedEventOutcome(output, { sources, callCount } = {}) {
  try {
    exact(output, keys);
    const input = createEventInput({ sources });
    if (!input.sources.length || output.version !== 18 || output.skipped !== true || output.error !== null
      || output.eventPlan !== null || output.fingerprint !== null || output.reviewReady !== false || output.allEventsReady !== false
      || !isDeepStrictEqual(output.dependencyReview, { status: 'unavailable' })) throw failure();
    for (const field of ['sources', 'segments', 'matters', 'coverage']) {
      if (!isDeepStrictEqual(output[field], input[field])) throw failure();
    }
    for (const field of ['events', 'groups', 'audits', 'readyEventIds', 'quarantinedEventIds', 'blockedMatterIds']) {
      if (!isDeepStrictEqual(output[field], [])) throw failure();
    }
    const eligibility = validateEligibility(output.eligibility, input.sources);
    if (eligibility.decision !== 'skip' || !eligibility.checks.every(check => check.decision === 'transient')
      || !isDeepStrictEqual(eligibility, output.eligibility)) throw failure();
    exact(output.policy, Object.keys(EVENT_PIPELINE_POLICY));
    for (const [key, cap] of Object.entries(EVENT_PIPELINE_POLICY)) {
      const value = output.policy[key];
      if (!Number.isSafeInteger(value) || value < 1 || value > cap
        || (['planRetries', 'auditRetries'].includes(key) && value !== cap)) throw failure();
    }
    const expectedCalls = Math.ceil(input.sources.length / ELIGIBILITY_FOCUS_LIMIT);
    if (output.calls !== expectedCalls || callCount !== expectedCalls || output.calls > output.policy.maxCalls
      || !Array.isArray(output.stageTrace) || output.stageTrace.length !== expectedCalls
      || !Number.isSafeInteger(output.elapsedMs) || output.elapsedMs < 0 || output.elapsedMs > output.policy.totalTimeoutMs) throw failure();
    for (let i = 0; i < output.stageTrace.length; i++) {
      const trace = output.stageTrace[i];
      exact(trace, ['stage', 'attempt', 'batchIndex', 'timeoutMs']);
      if (trace.stage !== 'eligibility' || trace.attempt !== 0 || trace.batchIndex !== i
        || !Number.isSafeInteger(trace.timeoutMs) || trace.timeoutMs < 1
        || trace.timeoutMs > Math.min(output.policy.eligibilityTimeoutMs, output.policy.totalTimeoutMs)) throw failure();
    }
    return Object.freeze({ version: 1, kind: 'skipped', reason: 'all_transient', eligibilityFingerprint: eligibility.fingerprint,
      sourceCount: input.sources.length, clauseCount: input.segments.length, callCount: expectedCalls });
  } catch { throw failure(); }
}
