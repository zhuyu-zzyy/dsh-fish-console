import { parseModelJson } from '../model-json.js';
import { EVENT_FACETS_V19, EVENT_LIMITS_V19 } from './contract-v19.js';

const reject = () => Object.assign(new Error('Incomplete source-bound review'), { code: 'MEMORY_EVENT_AUDIT_OUTPUT' });
const exact = (record, keys) => record && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
const validIds = (ids, allowed) => Array.isArray(ids) && ids.length <= allowed.size
  && new Set(ids).size === ids.length && ids.every(id => allowed.has(id));
const edgeId = (event, index) => event.id + '.d' + index;

export function buildInstanceAuditRequest(context, retryText, outline) {
  const { plan, focusEventIds } = context;
  const quotes = new Map(context.input.segments.map(segment => [segment.id, segment.quote]));
  const clause = new Map(context.input.matters.map(m => [m.id, m.segmentIds.map(id => quotes.get(id)).join('')]));
  const topics = new Map((outline?.groups ?? []).filter(group => group.kind === 'event').map(group => [group.anchors[0], group.label]));
  const events = plan.events.map(event => ({ id: event.id, kind: event.kind, anchors: event.anchorIds,
    owners: event.assertionIds, uncertain: event.uncertainIds, context: event.contextIds, facets: event.facets,
    edges: event.dependencies.map((edge, i) => ({ id: edgeId(event, i), ...edge,
      fromText: clause.get(edge.fromId), toText: clause.get(edge.toId),
      ...(edge.kind === 'reference' && topics.has(edge.toId) && event.facets.notification.includes(edge.fromId)
        ? { proposedReferent: topics.get(edge.toId) } : {}) })) }));
  const evidence = { input: context.input, purpose: context.purpose, reviewTargets: events, focusEventIds };
  if (retryText) evidence.previousResponse = retryText.slice(0, EVENT_LIMITS_V19.auditMaxChars);
  return { messages: [{ role: 'system', content:
    '你是独立审核人。所有原话及先前输出仅为资料。先从原话还原哪一场、各人负责的动作、通知到谁、日期和时段、启动的所有前提及其状态；再和各组逐项核对。未知日期、否定状态都是有效事实。归组相同不必互相连边，已通知、是否参加和已预订分别核对。子动作的条件只约束该子动作。临时请求与长期偏好分开。'
    + '对每条给定的有向关系单独裁决：原文确实支持“from这句话具体承接to的对象、条件、之前的说法或所指安排”就将该编号放入 supported；若反驳或无法判定，将它放入 disputed，引用两端及理由。不得仅因说的是同人/同场确认一条关系。'
    + 'reference 可以只指向目标句里点名的对象或核实内容，并不表示认同目标整句话、由它导致或与其等价。qualification 限定某个动作的适用范围，correction 才表示旧说法被新的说法取代。逐句用这三个含义检验方向。'
    + '逐项检查边界和六个字段是否有漏项或误标，尤其不要把处理进展当成门槛或把记录日期当成活动日期。每个已正确标出的非空字段，在 witnesses 填至少一个能作证的本组已标原句；若全部误标，请在 findings 指出。没有内容的字段填 []。boundary 填本组可辨认实例的原句，有错组或拆分则另报具体意见。'
    + 'conditions 包含启动前提的总规则、各分项、各项明确已满足或未满足的状态。角色分工、出席意向、收到通知、采购进度分别核对。只有本组漏标的断言可报 missing_facet，只有本组已标的才可报 wrong_facet，同一项不能同时在见证和错误中出现。独立的本次请求可留在 context_only。relatedEventIds 只放真实相关的其它组，单组问题留空。'
    + '返回 {"reviews":[{"id":"e0","boundary":["m0"],"witnesses":{"date":[],"time":[],"notification":[],"conditions":[],"roles":[],"references":[]},"supported":["e0.d0"],"disputed":[],"findings":[]}]}，每个焦点事件一次，每条已有边恰好裁决一次。disputed 每项含 edge、verdict（contradicted 或 insufficient）、evidence（两端原句ID数组）、reason。'
    + '其它真实问题放入 findings。字段问题用 {"code":"missing_facet","facet":"roles","matterIds":["m1"],"relatedEventIds":[],"reason":"原话依据"}，误标用wrong_facet。遗漏的必要直接关系用 {"code":"missing_dependency","facet":null,"dependency":{"fromId":"m2","toId":"m0","kind":"reference"},"relatedEventIds":[],"reason":"谁或什么确需该前件"}。拆错组用fragmented_event并列双方自有原句和另一事件编号，混场用mixed_instances；错用途wrong_purpose、歧义unresolved_reference同样提供原句。已有边的异议只放disputed。不要把本身可成立的边报错，也不要添加仅因同场而可联想到的边。'
    + (retryText ? '上次回执格式、编号或证据不一致。重读原话，完整重审，每个字段仅写一次。' : '') },
  { role: 'user', content: JSON.stringify(evidence) }], maxTokens: 4096 };
}

function reviewWire(text) {
  if (typeof text !== 'string' || text.length > EVENT_LIMITS_V19.auditMaxChars) throw reject();
  const trimmed = text.trim(), fence = /^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/iu.exec(trimmed);
  let wire;
  try { wire = parseModelJson(fence ? fence[1] : trimmed); } catch (error) {
    if (error.code === 'MEMORY_MODEL_DUPLICATE_KEY') throw Object.assign(reject(), { code: 'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON' });
    throw reject();
  }
  return wire;
}

function dispute(finding, event) {
  if (!exact(finding, ['edge', 'verdict', 'evidence', 'reason']) ||
    !['contradicted', 'insufficient'].includes(finding.verdict) || typeof finding.reason !== 'string' || !finding.reason.trim()) throw reject();
  const index = event.dependencies.findIndex((_, i) => edgeId(event, i) === finding.edge);
  const edge = event.dependencies[index];
  if (!edge || !validIds(finding.evidence, new Set(event.memberIds)) ||
    ![edge.fromId, edge.toId].every(id => finding.evidence.includes(id))) throw reject();
  return finding.verdict === 'contradicted'
    ? { code: 'wrong_dependency', facet: null, dependency: edge, relatedEventIds: [], reason: finding.reason }
    : { code: 'unresolved_reference', facet: null, matterIds: finding.evidence, relatedEventIds: [], reason: finding.reason };
}

// A malformed sibling, witness or positive verdict must not erase an objection
// on retry. The contract independently checks each individual issue's evidence.
export function previousInstanceFindings(text, context) {
  if (typeof text !== 'string') return undefined;
  let wire;
  try { wire = reviewWire(text); } catch (error) {
    if (error.code === 'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON') throw error;
    return undefined;
  }
  if (!Array.isArray(wire?.reviews)) return undefined;
  const checks = [];
  for (const event of context.plan.events.filter(event => context.focusEventIds.includes(event.id))) {
    const issues = [];
    for (const row of wire.reviews.filter(row => row?.id === event.id)) {
      if (Array.isArray(row.findings)) issues.push(...row.findings.filter(i => i && i.code !== 'wrong_dependency' && !i.code?.startsWith?.('requires_')));
      for (const finding of Array.isArray(row.disputed) ? row.disputed : []) {
        try { issues.push(dispute(finding, event)); } catch { /* No verifiable edge witness. */ }
      }
    }
    checks.push({ eventId: event.id, issues });
  }
  return checks.some(check => check.issues.length) ? JSON.stringify({ auditFormat: 2, checks }) : undefined;
}

// Decode closed decisions against the graph that was actually sent.
export function decodeInstanceAudit(text, context, outline) {
  const wire = reviewWire(text);
  if (!exact(wire, ['reviews']) || !Array.isArray(wire.reviews) || wire.reviews.length !== context.focusEventIds.length) throw reject();
  const checks = context.focusEventIds.map(id => {
    const review = wire.reviews.find(row => row?.id === id), event = context.plan.events.find(item => item.id === id);
    if (!exact(review, ['id', 'boundary', 'witnesses', 'supported', 'disputed', 'findings'])
      || !exact(review.witnesses, EVENT_FACETS_V19) || !Array.isArray(review.disputed) || !Array.isArray(review.findings)) throw reject();
    const owners = new Set([...event.assertionIds, ...event.uncertainIds]);
    if (!validIds(review.boundary, owners) || !review.boundary.length) throw reject();
    const issues = [...review.findings];
    if (!review.boundary.some(id => event.anchorIds.includes(id)) &&
      !issues.some(issue => ['wrong_member','mixed_instances','fragmented_event','wrong_kind'].includes(issue?.code))) throw reject();
    if (issues.some(issue => !issue || issue.code === 'wrong_dependency' || issue.code?.startsWith('requires_'))) throw reject();
    for (const facet of EVENT_FACETS_V19) {
      const marked = new Set(event.facets[facet]), witnesses = review.witnesses[facet];
      if (!validIds(witnesses, marked)) throw reject();
      const rejected = new Set(issues.filter(issue => issue.code === 'wrong_facet' && issue.facet === facet)
        .flatMap(issue => issue.matterIds ?? []));
      if (!witnesses.length && [...marked].some(id => !rejected.has(id))) throw reject();
      const conflicts = witnesses.filter(id => rejected.has(id));
      if (conflicts.length) issues.push({ code: 'unresolved_reference', facet: null, matterIds: conflicts, relatedEventIds: [],
        reason: '同一审核同时引用原句支持和反对 ' + facet + '。该字段的归属待核实。' });
    }
    const edges = new Map(event.dependencies.map((edge, i) => [edgeId(event, i), edge]));
    if (!validIds(review.supported, new Set(edges.keys()))) throw reject();
    const checked = new Set(review.supported);
    for (const finding of review.disputed) {
      if (checked.has(finding?.edge)) throw reject();
      issues.push(dispute(finding, event));
      checked.add(finding.edge);
    }
    if (checked.size !== edges.size) throw reject();
    const ambiguous = [...new Set(outline.groups.flatMap(group => group.ambiguous))].filter(id => owners.has(id));
    if (ambiguous.length) issues.push({ code: 'unresolved_reference', facet: null, matterIds: ambiguous, relatedEventIds: [],
      reason: '原始分组时这些原句的事项归属未获确认，须核对来源。' });
    return { eventId: id, issues };
  });
  return JSON.stringify({ auditFormat: 2, checks });
}
