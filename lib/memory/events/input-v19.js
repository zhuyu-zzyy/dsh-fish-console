// Pure v19 host input. Canonical clauses are shared with v18; focus and window
// metadata are host-owned and are never taken from a model response.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createEventInput, freezeEventData } from './contract.js';

export const EVENT_INPUT_V19_LIMITS = Object.freeze({ maxSequenceGaps: 31 });
const fail = code => Object.assign(new Error('Invalid v19 original-evidence input'), { code });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function exact(value, keys, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail(code);
}
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function canonicalSourceWindow(value) {
  const code = 'MEMORY_EVENT_WINDOW_V19_INPUT';
  exact(value, ['fullHistory', 'boundaryIncomplete', 'turnBoundaryIncomplete', 'omittedCount', 'sequenceGaps'], code);
  if (value.fullHistory !== false || typeof value.boundaryIncomplete !== 'boolean'
    || typeof value.turnBoundaryIncomplete !== 'boolean' || !nonnegative(value.omittedCount)
    || !Array.isArray(value.sequenceGaps) || value.sequenceGaps.length > EVENT_INPUT_V19_LIMITS.maxSequenceGaps) throw fail(code);
  const seen = new Set();
  const sequenceGaps = value.sequenceGaps.map(gap => {
    exact(gap, ['afterSequence', 'beforeSequence', 'meaning'], code);
    if (!nonnegative(gap.afterSequence) || !nonnegative(gap.beforeSequence)
      || gap.beforeSequence - gap.afterSequence <= 1 || gap.meaning !== 'native_sequence_gap_unknown') throw fail(code);
    const key = JSON.stringify([gap.afterSequence, gap.beforeSequence]);
    if (seen.has(key)) throw fail(code);
    seen.add(key);
    return { afterSequence: gap.afterSequence, beforeSequence: gap.beforeSequence, meaning: 'native_sequence_gap_unknown' };
  }).sort((a, b) => a.afterSequence - b.afterSequence || a.beforeSequence - b.beforeSequence);
  const boundaryIncomplete = value.omittedCount > 0 || sequenceGaps.length > 0;
  if (value.boundaryIncomplete !== boundaryIncomplete || (value.turnBoundaryIncomplete && !boundaryIncomplete)) throw fail(code);
  return freezeEventData({ fullHistory: false, boundaryIncomplete, turnBoundaryIncomplete: value.turnBoundaryIncomplete,
    omittedCount: value.omittedCount, sequenceGaps });
}

export function createEventInputV19(value) {
  const code = 'MEMORY_EVENT_INPUT_V19';
  exact(value, ['sources', 'focusSourceIds', 'window'], code);
  const fixed = createEventInput({ sources: value.sources }), window = canonicalSourceWindow(value.window);
  const known = new Set(fixed.sources.map(source => source.id));
  if (!Array.isArray(value.focusSourceIds) || !value.focusSourceIds.length || value.focusSourceIds.length > fixed.sources.length
    || new Set(value.focusSourceIds).size !== value.focusSourceIds.length || value.focusSourceIds.some(id => !known.has(id))) throw fail(code);
  // Membership is in sources[].id's native namespace, never es_/ec_/mN inferred
  // from a string prefix. The host validates and maps persistence identities.
  const focus = new Set(value.focusSourceIds), focusSourceIds = fixed.sources.filter(source => focus.has(source.id)).map(source => source.id);
  const input = { version: 19, sources: fixed.sources, segments: fixed.segments, matters: fixed.matters,
    coverage: fixed.coverage, focusSourceIds, window };
  return freezeEventData({ ...input, inputFingerprint: hash(input) });
}

export function validateEventInputV19(value) {
  const code = 'MEMORY_EVENT_INPUT_V19';
  exact(value, ['version', 'sources', 'segments', 'matters', 'coverage', 'focusSourceIds', 'window', 'inputFingerprint'], code);
  const canonical = createEventInputV19({ sources: value.sources, focusSourceIds: value.focusSourceIds, window: value.window });
  if (!isDeepStrictEqual(canonical, value)) throw fail(code);
  return canonical;
}
