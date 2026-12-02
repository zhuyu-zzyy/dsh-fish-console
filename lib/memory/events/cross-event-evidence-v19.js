const MAX_PAIRS = 6;

function literalTerms(quote) {
  const terms = { long: new Set(), short: new Set() };
  for (const run of quote.matchAll(/\p{Script=Han}+/gu)) {
    const characters = [...run[0]];
    for (let index = 0; index + 1 < characters.length; index++) {
      terms.short.add(characters.slice(index, index + 2).join(''));
      if (index + 2 < characters.length) terms.long.add(characters.slice(index, index + 3).join(''));
    }
  }
  return terms;
}

function commonTerm(left, right, exclude = '') {
  const [shorter, longer] = left.size <= right.size ? [left, right] : [right, left];
  for (const term of shorter) {
    if (longer.has(term) && (!exclude || (!term.includes(exclude) && !exclude.includes(term)))) return term;
  }
  return null;
}

function matchQuotes(left, right, otherLeft, otherRight) {
  const text = commonTerm(left.terms.long, right.terms.long);
  if (!text) return null;
  const otherText = commonTerm(otherLeft.terms.long, otherRight.terms.long, text)
    ?? commonTerm(otherLeft.terms.short, otherRight.terms.short, text);
  return otherText ? [
    { matterIds: [left.matterId, right.matterId], text },
    { matterIds: [otherLeft.matterId, otherRight.matterId], text: otherText },
  ] : null;
}

// Two existing within-event references and two distinct literal repetitions
// provide navigable evidence. They do not establish a cross-event dependency
// or resolve whether the two passages describe the same instance.
export function buildCrossEventSourceMatchesV19({ input, plan, readingView, focusEventIds }) {
  const focus = new Set(focusEventIds), speakers = new Map(input.sources.map(source => [source.id, source.speaker]));
  const rows = new Map(readingView.rows.filter(row => row.purpose === 'asserted' && row.ownerEventIds.length === 1)
    .map(row => [row.matterId, { ...row, speaker: speakers.get(row.sourceId), terms: literalTerms(row.quote) }]));
  const references = plan.events.filter(event => event.kind === 'event').flatMap(event => event.dependencies.flatMap(edge => {
    if (edge.kind !== 'reference') return [];
    const from = rows.get(edge.fromId), to = rows.get(edge.toId);
    if (from?.ownerEventIds[0] !== event.id || to?.ownerEventIds[0] !== event.id || from.speaker !== to.speaker) return [];
    return [{ eventId: event.id, edge, from, to }];
  }));
  const emitted = new Set(), items = [];
  for (let index = 0; index < references.length; index++) {
    const first = references[index];
    for (let next = index + 1; next < references.length; next++) {
      const second = references[next];
      if (first.eventId === second.eventId || first.from.speaker !== second.from.speaker
        || (!focus.has(first.eventId) && !focus.has(second.eventId))) continue;
      const pair = [first.eventId, second.eventId], key = JSON.stringify(pair);
      if (emitted.has(key)) continue;
      const matches = matchQuotes(first.from, second.from, first.to, second.to)
        ?? matchQuotes(first.to, second.to, first.from, second.from)
        ?? matchQuotes(first.from, second.to, first.to, second.from)
        ?? matchQuotes(first.to, second.from, first.from, second.to);
      if (!matches) continue;
      if (items.length === MAX_PAIRS) return { semanticReview: false, items, truncated: true };
      emitted.add(key);
      items.push({ eventIds: pair, withinEventEdges: [first.edge, second.edge], matches });
    }
  }
  return { semanticReview: false, items, truncated: false };
}

export const CROSS_EVENT_SOURCE_MATCH_INSTRUCTIONS_V19 = '\ncrossEventSourceMatches若存在，先读匹配原话的matterIds及两组各自已有的有向边。两个不同原话片段的文字重合是核对线索，不能据此认定同一物件、地点或实例，也不能自动添加依赖、合并或改用途。对照完整原文，看交付、使用、集合、执行等环节是否明确承接同一次活动，或原文说明另一次活动、不同日期、不同对象或仅复用同样词语。具体指出实际漏挂或错误；证据只说明字面重复时保留独立边界。未被旧审意见提及的事项仍须核对。truncated为真时继续读全图。';

const pendingDate = /^(?<subject>[\p{Script=Han}\p{Nd}A-Za-z -]{2,40})日期(?:尚|仍)?待(?:核实|确认|确定)[。.]$/u;
const confirmedDate = /^(?<subject>[\p{Script=Han}\p{Nd}A-Za-z -]{2,40})日期(?:已|已经)(?:核实|确认|确定)(?:为|是)?(?:\d{4}年)?(?:1[0-2]|[1-9])月(?:3[01]|[12]\d|[1-9])日[。.]$/u;
const pendingNotice = /^(?:但|不过)?(?:仍然?|依然|依旧)?(?:尚未|未|还没(?:有)?|没(?:有)?)通知(?<recipient>\p{Script=Han}{2,12})[。.]$/u;
const continuingNotice = /^(?:仍然?|依然|依旧)(?:尚未|未|没(?:有)?)通知(?<recipient>\p{Script=Han}{2,4})[。.]$/u;
const recipientTitles = ['客户代表', '客户联系人', '项目联系人', '甲方代表', '对接人', '联系人', '负责人'];
const ambiguousRecipient = /和|与|及|或|对方|本人|双方|客户|代表|联系人|负责人|大家|他们|她们|同事|团队|那位|那名|前述|上述/u;
const separateOrChanged = /另(?:一次|一场|一批|一轮|一个(?:场次|批次|项目|对象))|(?:上|下|前|后|新)一(?:场|批|轮|个场次|个批次)|不同(?:场次|批次)|(?:场次|批次|收件人|通知对象)(?:已|有)?(?:变更|调整|改|换)|(?:改为|改由|改成|换为|换成)[^，,；;。！？!?\n]{0,8}通知|不再通知|另行通知/u;

function singleOccurrence(text, literal) {
  const start = text.indexOf(literal);
  return start >= 0 && start === text.lastIndexOf(literal);
}

const rescheduledDate = /^(?:(?:现在|刚刚?|已经|再次)(?:核实|确认)(?:了)?[：:,，])?(?<activity>[\p{Script=Han}A-Za-z0-9 -]{2,24}?)(?:改到|改至|改在|改为)(?:\d{4}年)?(?:1[0-2]|[1-9])月(?:3[01]|[12]\d|[1-9])日[。.]$/u;
const unresolvedDate = /日期(?:还没(?:有)?|尚未|仍未|没有)(?:核实|确定|确认)[。；;，,]$/u;
const repeatedPendingNotice = /^通知(?<recipient>\p{Script=Han}{2,4})这件事(?:仍然?|依然|依旧)(?:没(?:有)?做|未办)[，,。.]$/u;

// Select a witness for a new review, never a date, recipient or relationship
// for storage. Both corrections are already owned in the graph. The later
// notice must literally follow the new date in one message. At the earlier
// date, the same event must own a clause explicitly naming the activity.
export function pairedCorrectionEvidenceV19({ input, current, related, matterIds, owners }) {
  if (input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.sequenceGaps.length
    || current?.kind !== 'event' || related?.kind !== 'event') return null;
  const segments = new Map(input.segments.map(segment => [segment.id, segment]));
  const quotes = new Map(input.matters.filter(matter => matter.segmentIds.length === 1)
    .map(matter => [matter.id, segments.get(matter.segmentIds[0])]));
  const sources = new Map(input.sources.map((source, index) => [source.id, { ...source, index }]));
  function corrections(event, facet) {
    return event.dependencies.filter(edge => edge.kind === 'correction' && [edge.fromId, edge.toId].every(id =>
      owners.get(id) === event.id && event.assertionIds.includes(id) && event.facets[facet].includes(id) && quotes.has(id)));
  }
  const result = new Map();
  for (const [dateEvent, noticeEvent] of [[related,current],[current,related]]) {
    for (const date of corrections(dateEvent, 'date')) {
      const newerDate = quotes.get(date.fromId), olderDate = quotes.get(date.toId);
      const newerSource = sources.get(newerDate.sourceId), olderSource = sources.get(olderDate.sourceId);
      const activity = rescheduledDate.exec(newerDate.quote.trim())?.groups.activity;
      if (!activity || !unresolvedDate.test(olderDate.quote.trim()) || newerSource.index !== olderSource.index + 1
        || newerSource.speaker !== olderSource.speaker || [olderSource,newerSource].some(src => separateOrChanged.test(src.text))
        || !singleOccurrence(olderSource.text, activity) || !singleOccurrence(newerSource.text, activity)
        || !dateEvent.assertionIds.some(id => {
          const q = quotes.get(id);
          return owners.get(id) === dateEvent.id && q?.sourceId === olderDate.sourceId
            && q.start <= olderDate.start && q.quote.includes(activity);
        })) continue;
      for (const notice of corrections(noticeEvent, 'notification')) {
        const newerNotice = quotes.get(notice.fromId), olderNotice = quotes.get(notice.toId);
        const recipient = repeatedPendingNotice.exec(newerNotice.quote.trim())?.groups.recipient;
        if (!recipient || ambiguousRecipient.test(recipient) || pendingNotice.exec(olderNotice.quote.trim())?.groups.recipient !== recipient
          || newerNotice.sourceId !== newerDate.sourceId || olderNotice.sourceId !== olderDate.sourceId
          || newerNotice.start !== newerDate.end || olderDate.end > olderNotice.start) continue;
        const [local, other] = dateEvent.id === current.id ? [date,notice] : [notice,date];
        if (matterIds.includes(local.fromId) && matterIds.includes(local.toId) && related.anchorIds.includes(other.fromId)) {
          const evidence = { relatedAnchorId: other.fromId, dateEventId: dateEvent.id, noticeEventId: noticeEvent.id,
            existingDateEdge: date, existingNoticeEdge: notice, recipient };
          result.set(JSON.stringify(evidence), evidence);
        }
      }
    }
  }
  return result.size === 1 ? result.values().next().value : null;
}

// Both links must already exist. The new quotes must be contiguous original
// segments and must explicitly repeat the pending notice for a single recipient.
export function buildDateNoticeContinuitiesV19({ input, plan, readingView, focusEventIds }) {
  const items = [];
  const result = truncated => ({ semanticReview: false, items, truncated });
  if (input.window.boundaryIncomplete) return result(false);
  const focus = new Set(focusEventIds);
  const uniqueOwners = new Map(readingView.rows.filter(row => row.purpose === 'asserted' && row.ownerEventIds.length === 1)
    .map(row => [row.matterId, row.ownerEventIds[0]]));
  const segments = new Map(input.segments.map(segment => [segment.id, segment]));
  const clauses = new Map(input.matters.map(matter => [matter.id, segments.get(matter.segmentIds[0])]));
  const sources = new Map(input.sources.map((source, index) => [source.id, { ...source, index }]));
  const dates = [], notices = [];
  for (const event of plan.events) {
    if (event.kind !== 'event') continue;
    for (const edge of event.dependencies) {
      const field = edge.kind === 'correction' ? 'date' : edge.kind === 'reference' ? 'notification' : null;
      if (!field || [edge.fromId, edge.toId].some(id => uniqueOwners.get(id) !== event.id || !event.facets[field].includes(id))) continue;
      const newer = clauses.get(edge.fromId), older = clauses.get(edge.toId);
      const newerSource = sources.get(newer.sourceId), olderSource = sources.get(older.sourceId);
      if (newerSource.index !== olderSource.index + 1 || newerSource.speaker !== olderSource.speaker) continue;
      const current = newer.quote.trim(), prior = older.quote.trim();
      const evidence = { eventId: event.id, edge, newer, older };
      if (field === 'date') {
        const previousSubject = pendingDate.exec(prior)?.groups.subject;
        const currentSubject = confirmedDate.exec(current)?.groups.subject;
        if (previousSubject && currentSubject && previousSubject.replace('的', '') === currentSubject.replace('的', '')) dates.push(evidence);
      } else {
        const recipient = continuingNotice.exec(current)?.groups.recipient;
        const previousRecipient = pendingNotice.exec(prior)?.groups.recipient;
        if (!recipient || ambiguousRecipient.test(recipient)
          || (previousRecipient !== recipient && !recipientTitles.some(title => previousRecipient === title + recipient))) continue;
        if ([olderSource, newerSource].some(({ text }) => !singleOccurrence(text, '通知') || !singleOccurrence(text, recipient)
          || separateOrChanged.test(text))) continue;
        notices.push({ ...evidence, recipient });
      }
    }
  }
  for (const date of dates) for (const notice of notices) {
    if (date.eventId === notice.eventId || (!focus.has(date.eventId) && !focus.has(notice.eventId))
      || date.newer.sourceId !== notice.newer.sourceId || date.older.sourceId !== notice.older.sourceId
      || date.newer.end !== notice.newer.start || date.older.end > notice.older.start) continue;
    if (items.length === MAX_PAIRS) return result(true);
    items.push({ dateEventId: date.eventId, noticeEventId: notice.eventId, existingDateEdge: date.edge,
      existingNoticeEdge: notice.edge, recipient: notice.recipient });
  }
  return result(false);
}

export const DATE_NOTICE_CONTINUITY_INSTRUCTIONS_V19 = '\ndateNoticeContinuities只定位两条已有的边和原句中的同一收件人。用existingDateEdge和existingNoticeEdge的fromId/toId查看原句，核对新日期紧接的未通知状态是否确实属于同一实例，或原话说明另一个批次、事项或通知内容。当前页若审核日期事项，要核对通知是否被拆开；审核通知事项同样核对日期。只有原话支持时才提出具体问题，并引用双方证据。紧邻原句和收件人相同仍只是核对线索，不能自动并组、补边、改用途或扩展本页目标。truncated为真时继续读全图。';

// Before the plan exists, point out a date correction and repeated notice in
// two original messages. This gives the planner evidence, not a proposed owner.
export function planningCorrectionRowsV19(input, purpose) {
  if (input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.sequenceGaps.length
    || input.window.omittedCount || input.sources.length < 2 || input.sources.some(source => separateOrChanged.test(source.text))) return null;
  const matters = new Map(input.matters.filter(m => m.segmentIds.length === 1).map(m => [m.segmentIds[0],m.id]));
  const asserted = new Set(purpose.checks.filter(c => c.reasonCode === 'REAL_USER_STATEMENT').map(c => c.matterId));
  let match = null;
  for (const [index,row] of input.segments.entries()) {
    const activity = rescheduledDate.exec(row.quote.trim())?.groups.activity;
    const notice = input.segments[index+1];
    const recipient = notice && repeatedPendingNotice.exec(notice.quote.trim())?.groups.recipient;
    if (!activity || !recipient || notice.sourceId !== row.sourceId || row.end !== notice.start || ambiguousRecipient.test(recipient)) continue;
    const mentions = input.sources.filter(source => source.text.includes(activity));
    if (mentions.length !== 2 || mentions[1].id !== row.sourceId || !mentions.every(source => singleOccurrence(source.text,activity))) continue;
    const oldRows = input.segments.filter(part => part.sourceId === mentions[0].id);
    const named = oldRows.find(part => part.quote.includes(activity));
    const dates = oldRows.filter(part => unresolvedDate.test(part.quote.trim()));
    const notices = oldRows.filter(part => pendingNotice.exec(part.quote.trim())?.groups.recipient === recipient);
    if (!named || dates.length !== 1 || notices.length !== 1 || named.start > dates[0].start || dates[0].end > notices[0].start) continue;
    const selected = [named,dates[0],notices[0],row,notice].map(part => matters.get(part.id));
    if (!selected.every(id => asserted.has(id))) continue;
    if (match) return null;
    const [activityRow,priorDateRow,priorNoticeRow,revisedDateRow,updatedNoticeRow] = selected;
    match = {activityRow,priorDateRow,priorNoticeRow,revisedDateRow,updatedNoticeRow};
  }
  return match;
}
