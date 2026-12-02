// Native parsing validates JSON syntax but retains only the last occurrence of
// an object member. Audit objections and source claims must survive decoding.
export function modelJsonBody(text) {
  let body = text.trim();
  if (body.endsWith('</answer>')) {
    body = body.slice(0, -9).trim();
    if (body.startsWith('<answer>')) body = body.slice(8).trim();
  }
  return body.replace(/^```(?:jsonl?|ndjson)?\s*\n([\s\S]*?)\n```$/iu, '$1');
}

export function parseModelJson(text) {
  const value = JSON.parse(text);
  const objects = [];
  const tokens = /"(?:\\[\s\S]|[^"\\])*"(\s*:)?|[{}]/gu;
  for (const [token, separator] of text.matchAll(tokens)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (separator) {
      const key = JSON.parse(token.slice(0, -separator.length));
      const names = objects.at(-1);
      if (names.has(key)) throw Object.assign(new SyntaxError('Duplicate JSON object member'), { code: 'MEMORY_MODEL_DUPLICATE_KEY' });
      names.add(key);
    }
  }
  return value;
}
