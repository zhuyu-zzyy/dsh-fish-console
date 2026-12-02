const OWN_CODES = new Set(['MEMORY_EVENT_MODEL_INPUT', 'MEMORY_EVENT_INPUT_CAPACITY', 'MEMORY_EVENT_MODEL_UNAVAILABLE', 'MEMORY_EVENT_MODEL_PROTOCOL',
  'MEMORY_EVENT_MODEL_EMPTY', 'MEMORY_EVENT_OUTPUT_LIMIT', 'MEMORY_EVENT_CREDENTIAL', 'MEMORY_EVENT_CANCELLED',
  'MEMORY_EVENT_TIMEOUT', 'MEMORY_EVENT_TIME_BUDGET', 'MODEL_CALL_BUDGET', 'MODEL_NETWORK',
  'MEMORY_ELIGIBILITY_INCOMPLETE', 'MEMORY_EVENT_PLAN_INCOMPLETE', 'MEMORY_EVENT_AUDIT_INCOMPLETE',
  'MEMORY_EVENT_MODEL_REASONING_UNSUPPORTED', 'MEMORY_EVENT_MODEL_CONTROL_UNAVAILABLE',
  'MODEL_RATE_LIMIT', 'MODEL_SERVER_ERROR', 'MODEL_AUTHORIZATION']);
const HTTP_STATUSES = new Set([400, 401, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504]);
const HTTP_CODES = new Set([...HTTP_STATUSES].map(status => `MODEL_HTTP_${status}`));
const SDK_CODES = new Map([
  ['EMPTY_RESPONSE', 'MEMORY_EVENT_MODEL_EMPTY'], ['NO_ADAPTER', 'MEMORY_EVENT_MODEL_UNAVAILABLE'],
  ['AUTH', 'MODEL_AUTHORIZATION'], ['RATE_LIMIT', 'MODEL_RATE_LIMIT'],
  ['SERVER', 'MODEL_SERVER_ERROR'], ['TRANSPORT', 'MODEL_NETWORK'],
]);

/** Complete fixed output vocabulary; safe to share with persistence and UI gates. */
export const EVENT_MODEL_ERROR_CODES = Object.freeze([...OWN_CODES, ...HTTP_CODES]);
const ALLOWED_CODES = new Set(EVENT_MODEL_ERROR_CODES);
const failure = code => Object.assign(new Error(code), { code });
const FATAL_CODES = new Set(['MODEL_NETWORK', 'MODEL_THINKING_NOT_DISABLED', 'MODEL_CALL_BUDGET',
  'MEMORY_EVENT_INPUT_CAPACITY',
  'MODEL_AUTHORIZATION', 'MODEL_RATE_LIMIT', 'MODEL_SERVER_ERROR',
  'MEMORY_EVENT_MODEL_REASONING_UNSUPPORTED', 'MEMORY_EVENT_MODEL_CONTROL_UNAVAILABLE']);
// Keep the former fatal transport behavior when SDK categories become more
// precise. Capability/route failures cannot be treated as a repairable plan.
export const isFatalEventModelError = code => /^MODEL_HTTP_(401|403|404|429)$/u.test(code || '') || FATAL_CODES.has(code);
const read = (value, key) => {
  try { return value?.[key]; } catch { return undefined; }
};

/**
 * DSH rc.2/rc.3 finish(error).failure may retain only code/message, without an
 * HTTP status. Keep its fixed category; SERVER does not prove 503 and AUTH does
 * not distinguish 401 from 403. Never parse/copy message, body, or cause chains.
 * Explicit legacy status/code precedence is preserved. Unknown values and even
 * an unsafe fallback cannot introduce arbitrary text into the returned error.
 */
export function cleanEventModelError(cause, fallback = 'MODEL_NETWORK') {
  const code = read(cause, 'code');
  if (OWN_CODES.has(code)) return failure(code);
  // These two legacy SDK aliases precede HTTP status in the original adapter.
  if (code === 'EMPTY_RESPONSE' || code === 'NO_ADAPTER') return failure(SDK_CODES.get(code));
  const status = read(cause, 'status') ?? read(cause, 'statusCode') ?? read(read(cause, 'response'), 'status');
  if (HTTP_STATUSES.has(status)) return failure(`MODEL_HTTP_${status}`);
  if (HTTP_CODES.has(code)) return failure(code);
  if (SDK_CODES.has(code)) return failure(SDK_CODES.get(code));
  return failure(ALLOWED_CODES.has(fallback) ? fallback : 'MODEL_NETWORK');
}
