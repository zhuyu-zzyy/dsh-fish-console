// Only closed, declarative status clauses qualify. An unmatched construction
// stays with the ordinary semantic review. The original source is never edited.
const assignmentOrQualification = /负责|职责|责任|分工|受命|任务|义务|值班|轮值|经办|主责|牵头|接手|担任|岗位|分管|承办|指定|指派|安排|委托|交给|交由|轮到|承诺|需由|专门|必须|务必|应当|如果|倘若|假如|除非|是否|能否|希望|打算|请(?!求)|[“”「」『』"'？?：:]/u;
const notificationStatus = [
  /^(?:我|我们|他|她|他们|她们)?(?:还没(?:有)?|仍未|尚未|未曾|已(?:经)?)(?:通知|告知)(?:了)?[\p{Script=Han}·]{1,8}$/u,
  /^(?:我|我们|他|她)(?:只|仅)?把[\p{Script=Han}]{1,12}(?:告诉|转告|告知)了[\p{Script=Han}·]{1,8}$/u,
  /^通知[\p{Script=Han}·]{1,8}(?:这件事|的事)(?:仍没做|还没做|还没完成|尚未完成)$/u,
  /^[\p{Script=Han}·]{1,8}(?:尚未|仍未|还没(?:有)?|已(?:经)?)收到[\p{Script=Han}]{0,10}通知$/u,
];
const progressStatus = /^(?:我|我们|他|她|他们|她们|(?:对方|我方|本方)?[\p{Script=Han}]{1,6}(?:组|团队|部门))正在(?:处理|跟进)(?:此事|该问题|这个问题)?$/u;

export function roleStatusFindingsV19(page, { input, purpose, plan }) {
  if (page.auditFormat !== 2 || !page.checks.length) return new Map();
  const byEvent = new Map(plan.events.map(event => [event.id, event]));
  const asserted = new Set(purpose.checks.filter(check => check.disposition === 'asserted'
    && check.reasonCode === 'REAL_USER_STATEMENT').map(check => check.matterId));
  const segments = new Map(input.segments.map(segment => [segment.id, segment]));
  const matters = new Map(input.matters.map(matter => [matter.id, matter]));
  const findings = new Map();
  for (const check of page.checks) {
    const event = byEvent.get(check.eventId);
    const reported = new Set(check.issues.filter(issue => issue.code === 'wrong_facet' && issue.facet === 'roles')
      .flatMap(issue => issue.matterIds));
    const unsupported = event.facets.roles.filter(id => {
      const matter = matters.get(id);
      if (!asserted.has(id) || reported.has(id) || matter?.segmentIds.length !== 1) return false;
      const quote = segments.get(matter.segmentIds[0]).quote.trim();
      if (assignmentOrQualification.test(quote)) return false;
      const clause = quote.replace(/[。；，.,;！!]+$/u, '').trim();
      return progressStatus.test(clause) || (event.facets.notification.includes(id)
        && notificationStatus.some(pattern => pattern.test(clause)));
    });
    if (unsupported.length) findings.set(event.id, { code: 'wrong_facet', facet: 'roles', matterIds: unsupported,
      relatedEventIds: [], reason: '原句核对：这些断言只陈述通知状态或工作进展，句内没有分派职责。保留原话、通知对象和已有的分工原句，单独复核职责字段。' });
  }
  return findings;
}

// A positive source requirement cannot turn a bare team's progress update
// into an assignment. An assignment elsewhere, an implicit actor or a shared
// clause keeps the reviewer's request open for ordinary source review.
export function confirmedProgressOnlyV19(event,id,{input,purpose,plan}) {
  if (input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.omittedCount || input.window.sequenceGaps.length
    || !event.assertionIds.includes(id) || plan.events.some(other=>other.id!==event.id && (other.assertionIds.includes(id)||other.uncertainIds.includes(id)))
    || purpose.checks.some(c=>c.disposition==='uncertain') || !purpose.checks.some(c=>c.matterId===id && c.reasonCode==='REAL_USER_STATEMENT')) return false;
  const matter=input.matters.find(m=>m.id===id);
  if (matter?.segmentIds.length!==1) return false;
  const row=input.segments.find(s=>s.id===matter.segmentIds[0]), clause=row.quote.trim().replace(/[。；，.,;！!]+$/u,'').trim();
  if (!progressStatus.test(clause) || assignmentOrQualification.test(row.quote)) return false;
  const actor=/^(?:对方|我方|本方)?([\p{Script=Han}]{1,6}(?:组|团队|部门))正在/u.exec(clause)?.[1];
  if (!actor) return false;
  const previous=input.segments[input.segments.indexOf(row)-1];
  if (previous?.sourceId===row.sourceId && assignmentOrQualification.test(previous.quote)) return false;
  return !input.segments.some(other=>other!==row && assignmentOrQualification.test(other.quote)
    && (other.quote.includes(actor) || /(?:该组|这组|他们|她们|该团队|该部门|对方负责|对方接手)/u.test(other.quote)));
}
