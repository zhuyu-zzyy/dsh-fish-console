// These correspondences use original clause offsets, never model-generated
// reasons. They cannot create a participant, a date or an event.
const finalPunctuation = /[。！？!?\n]/u;
const lastingRule = /长期|一律|一贯|固定流程|常规流程|今后都|以后都|每次(?:都|必须|均)/u;
const artifactAction = /^(?:本次|这次|此次|测试时|调试时|演示时|本轮)?(?:请你?|麻烦你?)(?:帮我)?(?:把|将).{0,32}(?:截图|文件|文档|图片|日志|表格|附件).{0,16}(?:放|存|归|传|导出|整理|移|发)/u;
const formatting = /文件名|命名|格式|字段顺序|列名|目录结构/u;
const verification = /^(?:我|我们)?(?:刚刚|刚|又|已|已经|现在|再次|重新|刚才|才)*(?:核实|核对|复核)(?:了|过)?[，,:：]$/u;
const dateStatus = /(?:日期|哪一天|哪天)(?:仍然|依然|仍|还|继续|现已|已经|目前|尚)?(?:未知|待定|未定|未确认|未确定|没有确定|不确定)/u;

const contiguous = (left, right) => left && right && left.sourceId === right.sourceId && left.end === right.start;
const closed = window => !window.boundaryIncomplete && !window.turnBoundaryIncomplete && !window.omittedCount && !window.sequenceGaps.length;
const bySegment = input => new Map(input.matters.filter(m => m.segmentIds.length === 1).map(m => [m.segmentIds[0],m.id]));

export function fileInstructionSpansV19(input) {
  if (!closed(input.window)) return [];
  const ids=bySegment(input), spans=[];
  for (const [i,head] of input.segments.entries()) {
    if (!artifactAction.test(head.quote.trim()) || finalPunctuation.test(head.quote)) continue;
    const previous=input.segments[i-1];
    if (previous?.sourceId === head.sourceId && lastingRule.test(previous.quote)) continue;
    const formattingIds=[], span=[ids.get(head.id)];
    let hasPurpose=false, text=head.quote;
    for (let j=i+1; j<input.segments.length && contiguous(input.segments[j-1],input.segments[j]); j++) {
      const row=input.segments[j], id=ids.get(row.id);
      text+=row.quote; span.push(id);
      if (formatting.test(row.quote)) formattingIds.push(id);
      if (/^(?:方便|便于|以便|用于)/u.test(row.quote.trim())) hasPurpose=true;
      if (finalPunctuation.test(row.quote)) break;
    }
    if (formattingIds.length && hasPurpose && span.every(Boolean) && !lastingRule.test(text)) {
      spans.push({headId:span[0], formattingIds, ids:span});
    }
  }
  return spans;
}

export function disputedFileRequestsV19(input, purpose) {
  const checks=new Map(purpose.checks.map(c=>[c.matterId,c]));
  return fileInstructionSpansV19(input).filter(span=>{
    const head=checks.get(span.headId);
    return head?.disposition==='asserted' && head.reasonCode==='REAL_USER_STATEMENT' && span.formattingIds.some(id=>{
      const other=checks.get(id);
      return other?.reasonCode==='CURRENT_REQUEST' && head.supportIds.includes(id) && other.supportIds.includes(span.headId);
    });
  });
}

export function verifiedDatePairsV19(input, purpose) {
  if (!closed(input.window)) return [];
  const ids=bySegment(input), checks=new Map(purpose.checks.map(c=>[c.matterId,c])), pairs=[];
  for (const [i,row] of input.segments.entries()) {
    const next=input.segments[i+1];
    if (!verification.test(row.quote.trim()) || !contiguous(row,next) || !dateStatus.test(next.quote)
      || /[“”「」『』"'？?]|^(?:如果|假设|据说|听说|是否|假如)/u.test(next.quote.trim())) continue;
    const fromId=ids.get(row.id), toId=ids.get(next.id), anchor=checks.get(fromId), status=checks.get(toId);
    if (anchor?.reasonCode==='REAL_USER_STATEMENT' && status?.reasonCode==='REAL_USER_STATEMENT' && anchor.supportIds.includes(toId)) {
      pairs.push({fromId,toId,kind:'reference'});
    }
  }
  return pairs;
}

// A numbered pair explicitly introduced by a single rule and closed by an
// AND clause refers to that rule when its owner already declares both edges.
export function linkedConditionListsV19(input,purpose,plan, { allowSourceSupport = false, proposeLiteralList = false } = {}) {
  if (!closed(input.window)) return [];
  const ids=bySegment(input), asserted=new Set(purpose.checks.filter(c=>c.reasonCode==='REAL_USER_STATEMENT').map(c=>c.matterId));
  const result=[];
  for (let i=0; i+3<input.segments.length; i++) {
    const [rule,one,two,both]=input.segments.slice(i,i+4);
    if (!/(?:离不开|需要|须|必须)(?:同时)?(?:具备|满足)?(?:以下|这)?(?:两件事|两项(?:条件|前提)?)[，,:：]$/u.test(rule.quote.trim())
      || !/^一是/u.test(one.quote.trim()) || !/^二是/u.test(two.quote.trim())
      || !/^(?:必须|务必|需要|须)?(?:这|以上)?(?:两项|两者)(?:都|均)(?:具备|满足|完成)[。.]$/u.test(both.quote.trim())
      || !contiguous(rule,one) || !contiguous(one,two) || !contiguous(two,both)
      || [rule,one,two].some(row=>finalPunctuation.test(row.quote) || /(?:或者|任选|任一|二选一|不必|不需要)/u.test(row.quote))) continue;
    const [ruleId,firstId,secondId,jointId]=[rule,one,two,both].map(row=>ids.get(row.id));
    const all=[ruleId,firstId,secondId,jointId];
    if (!all.every(id=>asserted.has(id))) continue;
    const owners=plan.events.filter(event=>all.some(id=>event.assertionIds.includes(id)||event.uncertainIds.includes(id)));
    if (owners.length!==1 || !all.every(id=>owners[0].assertionIds.includes(id)) ||
      (!proposeLiteralList && !all.every(id=>owners[0].facets.conditions.includes(id)))) continue;
    const owner=owners[0], members=[firstId,secondId];
    const linked = members.every(fromId => owner.dependencies.some(edge =>
      edge.fromId === fromId && edge.toId === ruleId && edge.kind === 'reference'));
    // The upstream purpose pass can independently corroborate the literal
    // list in both directions before the planner has emitted either edge.
    const mutual = allowSourceSupport && members.every(id =>
      purpose.checks.find(c => c.matterId === id)?.supportIds.includes(ruleId)
      && purpose.checks.find(c => c.matterId === ruleId)?.supportIds.includes(id));
    if (linked || mutual || proposeLiteralList) result.push({eventId:owner.id,ruleId,memberIds:members,jointId});
  }
  return result;
}
