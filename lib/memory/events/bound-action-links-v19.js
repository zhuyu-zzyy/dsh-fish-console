import { planActivityRows } from './activity-scope-v19.js';
import { linkedConditionListsV19 } from './source-clause-links-v19.js';
import { bookingConfirmation } from './booking-clauses-v19.js';

const literalException = /[“”「」『』"'？?]|如果|假若|假设|除非|转述|举例|比如|例如|虚构|翻译|另一(?:次|场|个|项|批)|各自|分别属于/u;
const consentOrGate = /前提|条件|必须|只有|须先|才能|方可|才准|之后才|先.+再/u;
const ref = (fromId,toId) => ({fromId,toId,kind:'reference'});
const sameEdge = (a,b) => a.fromId === b.fromId && a.toId === b.toId && a.kind === b.kind;

function sourceIndex(input,purpose,plan) {
  const owner = new Map(), clauses = new Map(), idFor = new Map();
  for (const event of plan.events) {
    for (const id of [...event.assertionIds,...event.uncertainIds]) {
      owner.set(id, owner.has(id) || !event.assertionIds.includes(id) ? null : event);
    }
  }
  const segments = new Map(input.segments.map(s => [s.id,s]));
  const checks = new Map(purpose.checks.map(c => [c.matterId,c]));
  for (const matter of input.matters) {
    const check = checks.get(matter.id);
    if (matter.segmentIds.length !== 1 || check?.disposition !== 'asserted' || check.reasonCode !== 'REAL_USER_STATEMENT') continue;
    const segment = segments.get(matter.segmentIds[0]);
    clauses.set(matter.id,segment);
    idFor.set(segment.id,matter.id);
  }
  const sources = new Map(input.sources.map(s => [s.id,s]));
  return {owner,clauses,idFor,checks,sources};
}

function namedNotice(input,purpose,index) {
  const rows = planActivityRows(input,purpose);
  if (!rows) return null;
  const {dateRow,noticeRow,startRow,jointRuleRow} = rows;
  const event = index.owner.get(noticeRow);
  if (!event || event.kind !== 'event' || ![dateRow,startRow,jointRuleRow].every(id => index.owner.get(id) === event)
    || !event.facets.notification.includes(noticeRow) || !event.facets.date.includes(dateRow)
    || !event.facets.conditions.includes(startRow)) return null;
  const date = index.clauses.get(dateRow), notice = index.clauses.get(noticeRow), rule = index.clauses.get(startRow);
  if (!date || !notice || !rule || literalException.test(index.sources.get(date.sourceId).text)) return null;
  const activity = /^([\p{Script=Han}]{2,24}?)(?:的)?(?:具体|实际|正式)?日期.{1,10}[，,]$/u.exec(date.quote.trim())?.[1];
  const object = /^(?:而且|并且|同时)[\p{Script=Han}·]{1,8}?(?:尚未|仍未|还没(?:有)?|已(?:经)?)收到([\p{Script=Han}]{2,12})通知[。.!！]$/u.exec(notice.quote.trim())?.[1];
  if (!activity || !object || !activity.endsWith(object) || !rule.quote.trim().match(/^(?:启动|开始|开展|进行)/u)
    || !rule.quote.includes(object)) return null;
  // Differently named instances can share a generic action such as 巡检.
  // Two incompatible explicit titles in the window make that short form ambiguous.
  const titles = [activity];
  for (const segment of input.segments) {
    const at = segment.quote.indexOf(object);
    if (at < 0) continue;
    const prefix = segment.quote.slice(0,at), rest = segment.quote.slice(at+object.length);
    if (/^[\p{Script=Han}A-Za-z0-9-]{1,24}$/u.test(prefix)
      && /^(?:的?(?:具体|实际|正式)?日期|还没(?:有)?确定哪|定在|改期|排在)/u.test(rest)) titles.push(prefix+object);
  }
  if (titles.some((one,i)=>titles.slice(i+1).some(two=>!one.endsWith(two) && !two.endsWith(one)))) return null;
  // This links a notice to its named activity. A pre-existing different
  // reference may identify an equally valid anchor. Leave it to review.
  const edge = ref(noticeRow,dateRow);
  if (event.dependencies.some(d => d.fromId === noticeRow && !sameEdge(d,edge))) return null;
  return {eventId:event.id,required:[edge],forbidden:[],unmarkedConditions:[],
    reason:'通知句在同一来源中承接已点名的活动，后句也用该活动名称说明启动规则。此引用只标识通知对象，不推断日期或未通知的原因。'};
}

function bookingRelations(input,index,withWitness) {
  const out = [];
  for (const [i,progress] of input.segments.entries()) {
    const wait = input.segments[i+1];
    if (!wait || progress.sourceId !== wait.sourceId || progress.end !== wait.start) continue;
    const confirmation=bookingConfirmation(progress.quote,wait.quote);
    if (!confirmation || literalException.test(index.sources.get(wait.sourceId).text)) continue;
    const {object:item,person:actor}=confirmation;
    const progressId = index.idFor.get(progress.id), waitId = index.idFor.get(wait.id);
    const event = index.owner.get(waitId);
    if (!event || event.kind !== 'event' || index.owner.get(progressId) !== event) continue;
    const corroborated = index.checks.get(waitId).supportIds.includes(progressId)
      && index.checks.get(progressId).supportIds.includes(waitId);
    const forbidden = [ref(progressId,waitId)];
    const plainNotice = new RegExp('^(?:通知'+actor+'(?:这件事|的事)(?:仍没做|还没做|尚未完成)|(?:我|我们)?(?:尚未|还没(?:有)?|仍未|已(?:经)?)(?:通知|告知)(?:了)?'+actor+')[，。；,.！!;]?$','u');
    // A booking or receipt of an invitation can itself be a separate,
    // explicit condition elsewhere. In that situation a simple status clause
    // cannot establish all roles of the two items.
    const itemType = /票$/u.test(item) ? '票' : item;
    const conflicting = input.sources.some(s => s.text.split(/[。！!？?\n]/u).some(sentence =>
      consentOrGate.test(sentence) && (sentence.includes(itemType) || /买好|买到|订好|订到|购妥|订妥|这也?是|此为/u.test(sentence)
        || (sentence.includes('通知') && sentence.includes(actor)))));
    if (conflicting) continue;
    for (const [id,clause] of index.clauses) {
      if (index.owner.get(id) !== event || clause.speaker !== wait.speaker
        || literalException.test(index.sources.get(clause.sourceId).text) || !plainNotice.test(clause.quote.trim())) continue;
      forbidden.push(ref(waitId,id),ref(progressId,id));
    }
    // Purpose support can vary between runs. A verbatim booking restriction
    // still contradicts replacing confirmation with notification. Keep this
    // objection for independent review even without enough support to edit.
    out.push({eventId:event.id,reviewOnly:!corroborated,...(withWitness ? {object:item,person:actor} : {}),required:[ref(waitId,progressId)],forbidden,unmarkedConditions:[progressId],
      reason:'同一句先陈述具体物件尚未订购，后句明示等具名人确认是否参加后再订。省略的订购物件由前句提供，购置进度、参加意向及已否通知各有原话。'});
  }
  return out;
}

export function boundActionRelationsV19(input,purpose,plan, {withWitness = false} = {}) {
  const w=input.window;
  if (w.boundaryIncomplete || w.turnBoundaryIncomplete || w.omittedCount || w.sequenceGaps.length) return [];
  const index=sourceIndex(input,purpose,plan);
  const groups=linkedConditionListsV19(input,purpose,plan,{allowSourceSupport:true}).flatMap(list=>{
    const clause=index.clauses.get(list.ruleId);
    if (!clause || literalException.test(index.sources.get(clause.sourceId).text)) return [];
    const event=index.owner.get(list.ruleId);
    if (!event || event.kind!=='event' || ![...list.memberIds,list.jointId].every(id=>index.owner.get(id)===event)) return [];
    return [{eventId:event.id,required:list.memberIds.map(id=>ref(id,list.ruleId)),forbidden:[],unmarkedConditions:[],
      reason:'原文在同一句明确列出两项，并以两项都须具备收束。两项均指回总规则，具体满足情况由各自的状态句提供。'}];
  });
  const notice=namedNotice(input,purpose,index);
  if (notice) groups.push(notice);
  return groups.concat(bookingRelations(input,index,withWitness));
}

export function applyBoundRelationsV19(event,groups,available) {
  let changed=false;
  for (const rule of groups) {
    if (rule.reviewOnly) continue;
    const allowed=event.dependencies.filter(edge=>!rule.forbidden.some(bad=>sameEdge(bad,edge)));
    const missing=rule.required.filter(edge=>!allowed.some(existing=>sameEdge(existing,edge)));
    // Apply the corroborated unit together or expose the dispute to audit.
    if (missing.some(edge=>allowed.some(other=>other.fromId===edge.fromId))
      || missing.length>available+event.dependencies.length-allowed.length) continue;
    const tags=rule.required.map(edge=>edge.fromId).filter(id=>!event.facets.references.includes(id));
    const conditions=event.facets.conditions.filter(id=>!rule.unmarkedConditions.includes(id));
    if (!missing.length && !tags.length && allowed.length===event.dependencies.length && conditions.length===event.facets.conditions.length) continue;
    const dependencies=[...allowed,...missing];
    available+=event.dependencies.length-dependencies.length;
    event={...event,dependencies,facets:{...event.facets,conditions,references:[...event.facets.references,...tags]}};
    changed=true;
  }
  return {event,changed,available};
}

export function boundRelationAuditIssuesV19(event,groups,issues) {
  const extra=[];
  for (const {required,forbidden,unmarkedConditions,reason} of groups) {
    for (const [edges,code] of [[required,'missing_dependency'],[forbidden,'wrong_dependency']]) {
      for (const edge of edges) {
        const exists=event.dependencies.some(d=>sameEdge(d,edge));
        if (exists !== (code==='wrong_dependency')
          || [...issues,...extra].some(i=>i.code===code && i.dependency && sameEdge(i.dependency,edge))) continue;
        extra.push({code,facet:null,dependency:edge,relatedEventIds:[],reason});
      }
    }
    for (const [ids,code,facet] of [[required.map(e=>e.fromId),'missing_facet','references'],[unmarkedConditions,'wrong_facet','conditions']]) {
      const affected=ids.filter(id=>event.facets[facet].includes(id)===(code==='wrong_facet')
        && ![...issues,...extra].some(i=>i.code===code && i.facet===facet && i.matterIds?.includes(id)));
      if (affected.length) extra.push({code,facet,matterIds:affected,relatedEventIds:[],reason});
    }
  }
  return extra;
}
