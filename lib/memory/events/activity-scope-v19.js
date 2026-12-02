import { planningCorrectionRowsV19 } from './cross-event-evidence-v19.js';
import { prepareEventEvidenceRequest } from './request-evidence-v19.js';
import { hasExplicitFragmentBoundaryV19 } from './fragment-separation-v19.js';

const startRule = /^(?:启动|开始|开展|进行)([\p{Script=Han}]{2,12}?)(?:离不开|必须(?:同时)?具备|需要(?:同时)?具备|须同时满足)/u;
const jointRule = /同时具备|同时满足|缺一不可|两项都具备|两项都满足|全部满足/u;
const separateScope = /另一次|另一场|另外一场|另一个项目|另一批|分别属于|属于另一|单独一场|不是同一|各自独立|互不相关|不同(?:项目|批次|场次)|两(?:次|场|轮|批)不同/u;

// Explicit identifiers distinguish different projects or occurrences even if
// a speaker uses the same short activity name when discussing both.
const scopeIdentifier = /(项目|活动|工单|批次|场次)(?:编号|代号|代码)(?:是|为|[：:])?\s*([A-Za-z][A-Za-z0-9-]{1,31}|[0-9]{2,32})(?![A-Za-z0-9-])/gu;
function distinctIds(input, bySegment, schedule, gate) {
  const read = event => input.segments.filter(segment => event.assertionIds.includes(bySegment.get(segment.id)))
    .flatMap(segment => [...segment.quote.matchAll(scopeIdentifier)].map(match => [match[1], match[2]]));
  const scheduled = read(schedule), gated = read(gate);
  return scheduled.some(([type, name]) => gated.some(([other, id]) => type === other && name !== id));
}

// This is a request for an identity judgment, not an inferred join. Require
// three contiguous clauses by one speaker: a date, a notice about that named
// activity, and its start rule. A whole other group owns the rules and roles.
export function noticeGateScopeV19({ input, purpose, plan, focusEventIds }) {
  const window = input.window;
  if (window.boundaryIncomplete || window.turnBoundaryIncomplete || window.omittedCount || window.sequenceGaps.length) return null;
  const events = plan.events.filter(event => event.kind === 'event');
  if (events.length !== 2 || !events.every(event => focusEventIds.includes(event.id))
    || hasExplicitFragmentBoundaryV19(input, plan, events)
    || input.segments.some(segment => separateScope.test(segment.quote))) return null;
  const schedule = events.find(event => event.facets.date.length && event.facets.notification.length
    && !event.facets.conditions.length && !event.facets.roles.length);
  const gate = events.find(event => event.facets.conditions.length >= 2 && event.facets.roles.length
    && !event.facets.date.length && !event.facets.notification.length);
  if (!schedule || !gate) return null;
  const bySegment = new Map(input.matters.filter(m => m.segmentIds.length === 1).map(m => [m.segmentIds[0], m.id]));
  if (distinctIds(input, bySegment, schedule, gate)) return null;
  const asserted = new Set(purpose.checks.filter(check => check.disposition === 'asserted'
    && check.reasonCode === 'REAL_USER_STATEMENT').map(check => check.matterId));
  const owns = (event, id) => asserted.has(id) && event.assertionIds.includes(id)
    && plan.events.every(other => other === event || (!other.assertionIds.includes(id) && !other.uncertainIds.includes(id)));
  if (!input.segments.some(segment => gate.facets.conditions.includes(bySegment.get(segment.id))
    && owns(gate, bySegment.get(segment.id)) && jointRule.test(segment.quote))) return null;
  let found = null;
  for (let index = 2; index < input.segments.length; index++) {
    const [date, notice, rule] = input.segments.slice(index - 2, index + 1);
    if (date.sourceId !== rule.sourceId || notice.sourceId !== rule.sourceId
      || date.end !== notice.start || notice.end !== rule.start) continue;
    const [dateId, noticeId, ruleId] = [date, notice, rule].map(segment => bySegment.get(segment.id));
    if (!schedule.facets.date.includes(dateId) || !schedule.facets.notification.includes(noticeId)
      || !gate.facets.conditions.includes(ruleId) || !owns(schedule, dateId) || !owns(schedule, noticeId) || !owns(gate, ruleId)) continue;
    const action = startRule.exec(rule.quote.trim())?.[1];
    if (!action || !date.quote.includes(action) || !notice.quote.includes(action + '通知')) continue;
    if (found) return null;
    found = { schedule: schedule.id, gate: gate.id, dateId, noticeId, ruleId, action };
  }
  return found;
}


// Before there are any owners, provide the planner with source locations only.
// The three adjacent clauses must name the same activity. A distinct instance,
// alternative gate or generic standing policy needs independent interpretation.
export function planActivityRows(input, purpose) {
  if (input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.omittedCount
    || input.window.sequenceGaps.length || input.segments.some(s => separateScope.test(s.quote))) return null;
  const named = new Map();
  for (const source of input.sources) for (const [,type,id] of source.text.matchAll(scopeIdentifier)) {
    if (named.has(type) && named.get(type) !== id) return null;
    named.set(type,id);
  }
  const assertions = new Set(purpose.checks.filter(item => item.disposition === 'asserted'
    && item.reasonCode === 'REAL_USER_STATEMENT').map(item => item.matterId));
  const bySegment = new Map(input.matters.filter(m => m.segmentIds.length === 1).map(m => [m.segmentIds[0], m.id]));
  const idOf = segment => bySegment.get(segment?.id);
  let match = null;
  for (let i = 2; i < input.segments.length; i++) {
    const [date, notice, rule] = input.segments.slice(i - 2, i + 1);
    const action = startRule.exec(rule.quote.trim())?.[1];
    if (!action || !date.quote.includes(action) || !/日期|哪天|哪一天|几号|何日/u.test(date.quote)
      || !notice.quote.includes(action + '通知') || [date, notice, rule].some(s => !assertions.has(idOf(s)))
      || date.sourceId !== rule.sourceId || notice.sourceId !== rule.sourceId
      || date.end !== notice.start || notice.end !== rule.start) continue;
    const source = input.sources.find(s => s.id === rule.sourceId);
    if (/一贯|长期规定|向来|历来|或者|任选|二选一|任意一项/u.test(source.text)) continue;
    // Keep the conjunction inside the same sentence that introduces the rule.
    let joint;
    for (let j = i; j < input.segments.length; j++) {
      const part = input.segments[j];
      if (part.sourceId !== rule.sourceId) break;
      if (jointRule.test(part.quote) && assertions.has(idOf(part))) { joint = part; break; }
      if (/[。！？!?\n]/u.test(part.quote)) break;
    }
    if (!joint) continue;
    if (match) return null;
    match = { dateRow: idOf(date), noticeRow: idOf(notice), startRow: idOf(rule), jointRuleRow: idOf(joint) };
    const previous = input.segments[i - 3];
    if (previous?.sourceId === date.sourceId && previous.end === date.start && assertions.has(idOf(previous))
      && /^(?:我|我们)?(?:刚刚|刚|又|已|已经|现在|再次|重新|刚才|才)*(?:核实|核对|复核)(?:了|过)?[，,。；;：:\s]*$/u.test(previous.quote.trim())) {
      match.verificationRow = idOf(previous);
    }
  }
  return match;
}

export function withActivitySourceRowsV19(request, {input, purpose}) {
  const rows = planActivityRows(input, purpose);
  const correction = planningCorrectionRowsV19(input,purpose);
  if (!rows && !correction) return request;
  const [system, user] = request.messages;
  const instructions = (rows ? '\nactivitySourceRows列出同一条消息中有原话的日期、通知、启动规则与并列门槛位置。使用这些编号回读完整窗口，先确定各句指向的具体活动，再给同一次事项放入分工、排期和两项门槛各自的状态。若另有场次、对象或长期独立规则，按其原话分开。核实动作若有固定用途也须指定其归属，读原句判断核实的对象。行号本身不证明同一场次或新增依赖。' : '')
    + (correction ? '\ncorrectionSourceRows给出早先和后来两条消息中原文重现的活动及通知线索。先用这些编号读原话，决定是否为对同一次安排的更新。若为同一次，把确实属于这次的日期、通知、分工和准备收进同一事项，逐条区分各人的通知状态、尚待满足的条件与已经完成的动作。独立偏好或另一次活动应保留各自归属。这里没有预设边、场次或最终日期。' : '');
  const candidate = {...request, messages: [{...system, content:system.content + instructions},
    {...user, content:JSON.stringify({...JSON.parse(user.content), ...(rows ? {activitySourceRows:rows} : {}), ...(correction ? {correctionSourceRows:correction} : {})})}]};
  try {
    prepareEventEvidenceRequest(candidate);
    return candidate;
  } catch (error) {
    if (error.code === 'MEMORY_EVENT_INPUT_CAPACITY') return request;
    throw error;
  }
}
