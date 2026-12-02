const closeQuote = new Map([['「', '」'], ['“', '”'], ['『', '』'], ['"', '"']]);
const command = /^(?:请)?(?:把(?:长期)?记忆(?:里|中)的|(?:更正|修改|更新)(?:这条|长期)?记忆[：:]\s*(?:把)?)[ \t]*([「“『"])([^「」“”『』"\r\n]+)([」”』"])[ \t]*(?:改成|改为|更正为|更新为)[ \t]*([「“『"])([^「」“”『』"\r\n]+)([」”』"])[。！!.]?$/u;

// Parse the complete native user message before any retrieval truncation.
export function explicitCorrection(text) {
  if (typeof text !== 'string' || text.length > 2048 || /[\u0000-\u0008\u000b-\u001f]/u.test(text)) return null;
  const match = command.exec(text.trim());
  if (!match || closeQuote.get(match[1]) !== match[3] || closeQuote.get(match[4]) !== match[6]) return null;
  const before = match[2].trim(), after = match[5].trim();
  return before && after && before !== after ? { before, after } : null;
}

// A direct save uses the complete text the native user explicitly asked to
// keep. A model may select a type, but it cannot shorten a qualifier or add
// its own inference to the confirmed record.
export function explicitSave(text) {
  if (typeof text !== 'string' || text.length > 8000) return null;
  const match = /^(?:请(?:你)?|请帮我|帮我|麻烦你)?(?:记住|记下|保存到长期记忆|保存到记忆)(?:这样一条|这条记忆)?[：:，, \t]*([\s\S]+)$/u.exec(text.trim());
  if (!match) return null;
  let body = match[1].trim();
  const quote = closeQuote.get(body[0]);
  if (quote) {
    const end = body.indexOf(quote, 1);
    if (end > 0 && /^[。！!.]?$/u.test(body.slice(end + 1))) body = body.slice(1, end).trim();
  }
  return body || null;
}
