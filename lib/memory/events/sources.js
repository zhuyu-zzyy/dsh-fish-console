// Pure original-source validation and exact UTF-16 evidence segmentation.
// No persistence, model SDK or experiment dependencies.
const failure = (message, code = 'MEMORY_EVENT_INVALID_INPUT') => Object.assign(new Error(message), { code });

function exactObject(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw failure(`${label} requires exactly: ${keys.join(', ')}`);
  }
}

function text(value, label, max, { trim = true } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw failure(`Invalid ${label}`);
  return trim ? value.trim() : value;
}

function identifier(value, label, max = 128) {
  const result = text(value, label, max);
  if (/[\r\n\t]/u.test(result)) throw failure(`Invalid ${label}`);
  return result;
}

function credential(value) {
  return /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/iu.test(value)
    || /\b(?:Bearer\s+[A-Za-z0-9._~+\/-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/iu.test(value)
    || /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|client[_ -]?secret)\s*(?:[:=]|is\b)\s*\S+/iu.test(value)
    || /(?:密码|口令|密钥|令牌)\s*(?:[:：=]|是|为)\s*\S+/u.test(value);
}

function safeText(value) {
  if (credential(value)) throw failure('Possible credentials are excluded from event memory', 'MEMORY_EVENT_CREDENTIAL');
  return value;
}

function utcTimestamp(value) {
  if (typeof value !== 'string') throw failure('recordedAt requires a UTC ISO timestamp');
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/u.exec(value);
  const date = new Date(value);
  if (!parts || !Number.isFinite(date.getTime())
    || date.toISOString() !== `${parts[1]}.${(parts[2] || '').padEnd(3, '0')}Z`) {
    throw failure('Invalid recordedAt UTC ISO timestamp');
  }
  return date.toISOString();
}

export function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length > 32) throw failure('At most 32 source messages are allowed');
  let chars = 0;
  const seen = new Set();
  return Object.freeze(sources.map(source => {
    exactObject(source, ['id', 'text', 'recordedAt', 'speaker'], 'source');
    const id = identifier(source.id, 'source.id');
    if (seen.has(id)) throw failure('Source message ids must be unique');
    seen.add(id);
    if (typeof source.text === 'string' && source.text.length > 6000) throw failure('Source input exceeds 6000 characters', 'MEMORY_EVENT_INPUT_LIMIT');
    const body = safeText(text(source.text, 'source.text', 6000, { trim: false }));
    chars += body.length;
    if (chars > 6000) throw failure('Source input exceeds 6000 characters', 'MEMORY_EVENT_INPUT_LIMIT');
    return Object.freeze({ id, text: body, recordedAt: utcTimestamp(source.recordedAt), speaker: identifier(source.speaker, 'source.speaker') });
  }));
}

export const freezeMatterData = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeMatterData); Object.freeze(value); }
  return value;
};
// Clauses are literal evidence units, not declarations of standalone events.
// Commas and semicolons no longer force different actors/actions into a single
// primary matter. Every original code unit remains in exactly one clause;
// dependency groups and source context preserve the surrounding qualifiers.
export function segmentSources(sources) {
  const checked = validateSources(sources), result = [];
  for (const source of checked) {
    let start = 0;
    const ranges = [];
    for (let i = 0; i < source.text.length; i++) {
      if (!/[，,；;。！？!?\n]/u.test(source.text[i])) continue;
      while (i + 1 < source.text.length && /[，,；;。！？!?\n]/u.test(source.text[i + 1])) i++;
      ranges.push([start, i + 1]); start = i + 1;
    }
    if (start < source.text.length) ranges.push([start, source.text.length]);
    const compact = []; let pending = 0;
    for (const [, end] of ranges) {
      if (!source.text.slice(pending, end).trim()) continue;
      compact.push([pending, end]); pending = end;
    }
    if (pending < source.text.length && compact.length) compact.at(-1)[1] = source.text.length;
    for (const [from, end] of compact) {
      result.push({ id: `seg-${result.length}`, sourceId: source.id, start: from, end,
        quote: source.text.slice(from, end), speaker: source.speaker, recordedAt: source.recordedAt });
    }
  }
  if (result.length > 64) throw failure('Original clause input exceeds 64 segments', 'MEMORY_MATTER_INPUT_LIMIT');
  return freezeMatterData(result);
}
function eligibilitySegments(sources) {
  const segments = [];
  for (const source of sources) {
    let start = 0;
    const push = end => {
      let from = start, to = end;
      while (from < to && /\s/u.test(source.text[from])) from++;
      while (to > from && /\s/u.test(source.text[to - 1])) to--;
      if (from < to) {
        segments.push({ index: segments.length, sourceId: source.id, start: from, end: to, text: source.text.slice(from, to) });
        // Eligibility uses the frozen sentence-level view (including CR).
        // Primary event clauses still enforce their independent 64-unit cap.
        if (segments.length > 96) throw failure('Source segment budget exceeded', 'MEMORY_FRAME_INPUT');
      }
      start = end;
    };
    for (let i = 0; i < source.text.length; i++) {
      if (/[。！？；\r\n]/u.test(source.text[i])) {
        while (i + 1 < source.text.length && /[。！？；\r\n]/u.test(source.text[i + 1])) i++;
        push(i + 1);
      }
    }
    push(source.text.length);
  }
  return segments;
}
export function buildSourceSegments(sources) {
  return freezeMatterData(eligibilitySegments(validateSources(sources)));
}
