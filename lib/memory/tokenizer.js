// Persist this version alongside the derived index. Writes, queries and rebuilds
// use the same normalization; no dictionary download or model call is required.
export const TOKENIZER_VERSION = 1;
const isHan = value => /^\p{Script=Han}+$/u.test(value);
const latinToken = value => 'l' + [...value].map(char => char.codePointAt(0).toString(16)).join('z');

export function tokenize(text, { query = false } = {}) {
  if (typeof text !== 'string') throw new TypeError('Memory text must be a string');
  const result = new Set();
  // Split scripts first: Python开发 and SQLite数据库 must remain searchable.
  for (const run of text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[^\p{Script=Han}\s]+/gu) || []) {
    if (isHan(run)) {
      const chars = [...run];
      if (!query || chars.length === 1) for (const char of chars) result.add(char);
      for (let i = 0; i < chars.length - 1; i++) result.add(chars[i] + chars[i + 1]);
    } else {
      for (const word of run.match(/[\p{L}\p{N}_]+(?:[+#./:-][\p{L}\p{N}_+#./:-]*)?/gu) || []) {
        // Encode punctuation into one unicode61 token. A C++ query must not
        // become the shared "c" token and return a C# memory.
        result.add(latinToken(word));
        if (!query) for (const part of word.split(/[_+#./:-]+/).filter(Boolean)) result.add(latinToken(part));
      }
    }
  }
  return [...result];
}

export function indexText(text) { return tokenize(text).join(' '); }
export function matchQuery(text) {
  // Whole-query greetings/acknowledgements carry no retrieval subject. This is
  // deliberately a small lexical rule, not a claim to understand user intent.
  const compact = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
  if (!compact || /^(?:你好|您好|好的|谢谢|嗯)+$/u.test(compact)) return '';
  return tokenize(text, { query: true }).slice(0, 128)
    .map(token => '"' + token.replaceAll('"', '""') + '"').join(' OR ');
}
