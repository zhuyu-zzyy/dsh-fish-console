const digits = '零一二三四五六七八九';
function number(s) {
  if (/^\d+$/u.test(s)) return Number(s);
  s = s.replace(/两/gu, '二').replace(/〇/gu, '零');
  if (s === '十') return 10;
  const i = s.indexOf('十');
  if (i >= 0)
    return (i === 0 ? 1 : digits.indexOf(s[0])) * 10 + (s.length === i + 1 ? 0 : digits.indexOf(s[i + 1]));
  return s.length === 1 ? digits.indexOf(s) : NaN;
}
export function parseWhen(value, now = Date.now()) {
  const s = value
    .trim()
    .replace(/\s+/gu, '')
    .replace(/：/gu, ':')
    .replace(/[，,。！!]+$/u, '');
  let m = /^(\d+|[零一二两三四五六七八九十]+)(秒钟?|分钟|小时|天)(?:以|之)?后$/u.exec(s);
  if (m) return now + number(m[1]) * { 秒: 1000, 秒钟: 1000, 分钟: 60000, 小时: 3600000, 天: 86400000 }[m[2]];
  if (/^半(?:个)?小时后$/u.test(s)) return now + 1800000;
  const date = new Date(now);
  let rest = s,
    explicitDay = false,
    weekday = false;
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(rest);
  if (m) {
    date.setFullYear(+m[1], +m[2] - 1, +m[3]);
    if (date.getMonth() + 1 !== +m[2] || date.getDate() !== +m[3]) return NaN;
    rest = rest.slice(m[0].length);
    explicitDay = true;
  } else if ((m = /^(今天|明天|后天|今晚|明晚|今早|明早)/u.exec(rest))) {
    const token = m[1];
    date.setDate(date.getDate() + (token === '后天' ? 2 : token.startsWith('明') ? 1 : 0));
    rest = (token.endsWith('晚') ? '晚上' : token.endsWith('早') ? '早上' : '') + rest.slice(token.length);
    explicitDay = true;
  } else if ((m = /^(下周|下星期|本周|这周|周|星期)([一二三四五六日天])/u.exec(rest))) {
    const target = '一二三四五六日'.indexOf(m[2].replace('天', '日'));
    let offset = target - ((date.getDay() + 6) % 7);
    if (m[1].startsWith('下')) offset += 7;
    else if (offset < 0 && (m[1] === '周' || m[1] === '星期')) offset += 7;
    date.setDate(date.getDate() + offset);
    weekday = m[1] === '周' || m[1] === '星期';
    rest = rest.slice(m[0].length);
    explicitDay = true;
  }
  let hour,
    minute = 0;
  const approx = { 晚饭后: 19, 晚餐后: 19, 晚上: 20, 下午: 15, 早上: 9, 上午: 9, 中午: 12, 午饭后: 13 };
  if (Object.hasOwn(approx, rest)) hour = approx[rest];
  else {
    m =
      /^(早上|上午|凌晨|中午|下午|晚上|傍晚)?(\d{1,2}|[零一二两三四五六七八九十]+)(?::(\d{2})|[点时](半|\d{1,2}分?|[一二三四五六七八九十]+分)?)$/u.exec(
        rest,
      );
    if (!m) return NaN;
    hour = number(m[2]);
    minute = m[3] ? Number(m[3]) : m[4] === '半' ? 30 : m[4] ? number(m[4].replace('分', '')) : 0;
    if (hour < 12 && (['下午', '晚上', '傍晚'].includes(m[1]) || (m[1] === '中午' && hour < 6))) hour += 12;
    if (hour === 12 && ['凌晨', '早上', '上午'].includes(m[1])) hour = 0;
  }
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute < 60)) return NaN;
  date.setHours(hour, minute, 0, 0);
  if (date <= now && weekday) date.setDate(date.getDate() + 7);
  else if (date <= now && !explicitDay) date.setDate(date.getDate() + 1);
  return date.getTime();
}
export function reminderCommand(raw, now = Date.now()) {
  const text = raw.trim().replace(/^(?:小肥鱼[，,、 ]*)?(?:请|记得|麻烦你)?/u, '');
  const match = /^(.*?)\s*(?:再来|再|来)?(?:问问我|问我一下|问我|提醒我|回访问我)[，,：:\s]*(.+)$/u.exec(
    text,
  );
  if (!match) return null;
  const before = match[1].replace(/[，,、 ]+$/u, '');
  if (!before || !/^(?:在)?(?:\d|[零一二两三四五六七八九十半今明后下本这周星早晚上中午凌傍])/u.test(before))
    return null;
  const when = before.replace(/^在/u, '');
  // Reported speech and negative requests are ordinary conversation.
  if (/别|不要|不用|不会|会问|老师|朋友|同事|如果|假如|可能|为什么|说过|他|她/u.test(when)) return null;
  if (!/(后|天|周|星期|早|晚|上午|下午|中午|凌晨|点|时|[:：-])/u.test(when)) return null;
  const due = parseWhen(when, now);
  const question = match[2].trim().replace(/[。！!？?]+$/u, '') + '？';
  if (!Number.isFinite(due) || due <= now || due - now > 366 * 86400000 || question.length > 240)
    return { error: '请再告诉我完整的时间和问题，例如“明天晚上八点问我，画完水彩了吗？”' };
  return { due, question };
}
