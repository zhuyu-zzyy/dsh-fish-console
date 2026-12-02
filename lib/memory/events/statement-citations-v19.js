import { draftPage, evidenceIds, evidenceRows, matterId } from './statement-draft-v19.js';
import { boundActionRelationsV19 } from './bound-action-links-v19.js';
import { linkedConditionListsV19, verifiedDatePairsV19 } from './source-clause-links-v19.js';
import { applyScopeAssignments, expandRuleClusters, sharedPreferenceSources } from './statement-bindings-v3.js';
import { modelJsonBody, parseModelJson } from '../model-json.js';

const planFailure = () => Object.assign(new Error('Invalid cited proposal'),{code:'MEMORY_EVENT_PLAN_OUTPUT'});
export function mergeCitedFacts(base, proposed, allowed = () => true) {
  const rows=new Map();
  const routeLinks=base.filter(f=>f.relationCode==='ROUTE').flatMap(f=>f[4]);
  const periodLinks=base.filter(f=>f[1].includes('所说的“这个时段”指向')).flatMap(f=>f[4]);
  for (const row of [...base,...proposed.filter(allowed)]) {
    const [owner,,,fields,links,type]=row;
    if (type==='label' && row.relationCode!=='ROUTE' && links.some(([a,b])=>routeLinks.some(([f,t])=>a===f && b===t || a===t && b===f))) continue;
    if (type==='label' && links.some(([a,b,kind])=>periodLinks.some(([from,to])=>
      (a===from && b===to && kind!=='reference') || (a===to && b===from)))) continue;
    const key=JSON.stringify(type==='label' ? [owner,fields,links] : row);
    if (!rows.has(key)) rows.set(key,row);
  }
  return [...rows.values()];
}

export function linkAdmission(context, plan, quotes) {
  const rules=boundActionRelationsV19(context.input,context.purpose,plan);
  const lists=linkedConditionListsV19(context.input,context.purpose,plan,{proposeLiteralList:true});
  return ([owner,statement,,facets,links]) => {
    const event=plan.events.find(e=>e.id===owner);
    if (facets.time?.some(id=>/\d{4}年\d{1,2}月\d{1,2}日/u.test(quotes.get(id))
      && !/时|点|分|秒|早|晚|午|晨|夜间|凌晨|\d[:：]\d/u.test(quotes.get(id)))) return false;
    if (facets.conditions?.length && event) {
      const words=event.assertionIds.map(id=>quotes.get(id));
      const hasGate=words.some(q=>/启动|开工|开始前|前提|必要条件|只有|必须|须先|缺一不可|才能|方可/u.test(q));
      if (!hasGate && facets.conditions.some(id=>/知情|通知|告诉了/u.test(quotes.get(id)))) return false;
    }
    for (const rule of rules.filter(r=>r.eventId===owner && r.unmarkedConditions.length)) {
      if (rule.forbidden.some(e=>links.some(([a,b])=>a===e.fromId && b===e.toId))) return false;
      // The original names the waiting condition of a subordinate action.
      // A separate explicit condition on the whole occasion disables this rule
      // in boundActionRelationsV19.
      if (facets.conditions?.some(id=>rule.required.some(e=>e.fromId===id || e.toId===id))) return false;
    }
    if (lists.some(l=>l.eventId===owner)) {
      const isUpdate = id => /(?:情况|状态)我(?:查完|核实后|查清后)再(?:补上|补充|回复)[。.]$/u.test(quotes.get(id));
      if (facets.conditions?.some(isUpdate) || links.some(([from,to])=>isUpdate(from) && /说明以下子动作何时才能执行/u.test(statement)
        && /(?:目前仍不|组正在处理)[\p{Script=Han}]*[。；，,.]$/u.test(quotes.get(to)))) return false;
    }
    return true;
  };
}
const markedStatus = /目前仍不|仍然不|仍不|尚未|目前已|已经|已获|还没|仍未/u;
const cleanClause = quote => quote.trim().replace(/[，。；,.;！!]$/u,'');
const timeSpan=/(?:占用|时段为|时间为|定于|安排在).*(?:点|时|\d[:：]\d).*?(?:到|至|[-—]).*(?:点|时|\d[:：]\d)/u;
function periodReferences(input,groups,quotes) {
  const result=[];
  const bySegment=new Map(input.matters.filter(m=>m.segmentIds.length===1).map(m=>[m.segmentIds[0],m.id]));
  for (const group of groups) for (const id of group.asserted) {
    if (!/^(?:这个|该|此)时段不是[^？?“”「」]{1,20}窗口[。.]$/u.test(quotes.get(id))) continue;
    const end=input.segments.findIndex(s=>bySegment.get(s.id)===id);
    if (end<1) continue;
    let prior=end-1;
    // Allow one attached clause explicitly leaving the calendar date open.
    if (/^(?:具体)?日期(?:仍然?|继续|依然)?(?:待定|未知|未定)[；，;,]$/u.test(input.segments[prior].quote)) prior--;
    if (prior<0 || input.segments[prior].sourceId!==input.segments[end].sourceId) continue;
    const target=bySegment.get(input.segments[prior].id);
    if (group.asserted.includes(target) && timeSpan.test(quotes.get(target))) result.push([group.id,'SLOT',id,target]);
  }
  return result;
}
function prerequisiteKey(text) {
  return cleanClause(text).replace(/^(?:一是|二是)/u,'').replace(/(?:目前|现在)?(?:已经|仍然|仍|尚|还)?(?:已|未|不|没)?(?=连通|开放|到场|到位|就绪|通过|完成)/gu,'')
    .replace(/(?:已经|已)?(?:拿到|取得|获得)$/u,'').replace(/(?:获得|取得|已获)(?=授权|许可|批准)/u,'');
}

// Supplement model proposals from literal source patterns. Every added label
// and both ends of each added link go through the same independent review.
export function proposeSourceLabels(context, plan, groups, quotes, needsReview = new Set(), version = 2) {
  const {input, purpose} = context;
  const rows = periodReferences(input,groups,quotes);
  const bySegment=new Map(input.matters.filter(m=>m.segmentIds.length===1).map(m=>[m.segmentIds[0],m.id]));
  const w=input.window;
  if (!w.boundaryIncomplete && !w.turnBoundaryIncomplete && !w.omittedCount && !w.sequenceGaps.length) for (const [i,route] of input.segments.entries()) {
    const prior=input.segments[i-1];
    if (!prior || prior.sourceId!==route.sourceId || prior.end!==route.start || !/^(?:我|我们)(?:坐车容易晕|容易晕车|坐车会晕)[，,]$/u.test(prior.quote)
      || !/^(?:路线|行程)(?:上)?(?:要|尽量|需要)避开[^“”「」？?]{1,24}[。.]$/u.test(route.quote)) continue;
    const from=bySegment.get(route.id),to=bySegment.get(prior.id),owner=groups.filter(g=>g.kind==='event' && g.asserted.includes(from));
    if (owner.length===1 && groups.some(g=>g.asserted.includes(to))) rows.push([owner[0].id,'ROUTE',from,to]);
  }
  for (const g of groups) {
    if (g.ambiguous.length) continue;
    for (const id of g.asserted) {
      const quote = quotes.get(id);
      if (/[“”「」『』"?？]|^(?:假设|例如|假如|如果|若是|听说)/u.test(quote)) continue;
      if (/负责.{1,30}/u.test(quote)) rows.push([g.id,'ROLE',id]);
      if (/(?:告诉|转告|告知)了|未收到.{0,10}通知|(?:还没|尚未|仍未)通知|通知.{1,12}(?:仍没做|未完成)/u.test(quote)) rows.push([g.id,'NOTICE',id]);
      else if (/已知情[。，；,.]$/u.test(quote)) rows.push([g.id,'AWARE',id]);
      if (/(?:日期|哪天).*(?:没|未|待定|未知)|(?:改到|定在|定于)\d{4}年/u.test(quote)) rows.push([g.id,'DATE',id]);
      if (timeSpan.test(quote)) rows.push([g.id,'TIME',id]);
    }
    const owned = id => g.asserted.includes(id);
    const lists = linkedConditionListsV19(input,purpose,plan,{proposeLiteralList:true}).filter(l => l.eventId === g.id);
    for (const l of lists) {
      rows.push([g.id,'RULE_HEAD',l.ruleId],[g.id,'GATE',l.jointId]);
      for (const id of l.memberIds) rows.push([g.id,'ITEM',id,l.ruleId]);
      for (const id of g.asserted) {
        const status = quotes.get(id);
        if (!markedStatus.test(status) || /如果|假设|待查|查完|[“”「」?？]/u.test(status)) continue;
        const matches=l.memberIds.filter(member=>member!==id && prerequisiteKey(quotes.get(member))===prerequisiteKey(status));
        if (matches.length===1) rows.push([g.id,'STATE',id,matches[0]]);
      }
    }
    if (g.kind === 'event') for (const id of g.asserted) {
      const activity = /(?:尚未|还没|仍未|已)收到([\p{Script=Han}]{2,10})通知[。；，,.]$/u.exec(quotes.get(id))?.[1];
      if (activity && g.label.endsWith(activity) && plan.events.filter(e => e.kind==='event').length === 1 && !g.anchors.includes(id)) rows.push([g.id,'EVENT',id,g.anchors[0]]);
    }
    for (const link of verifiedDatePairsV19(input,purpose)) {
      if (owned(link.fromId) && owned(link.toId)) rows.push([g.id,'VERIFY',link.fromId,link.toId]);
    }
    for (const rule of boundActionRelationsV19(input,purpose,plan).filter(rule => rule.eventId === g.id)) {
      for (const link of rule.required) {
        if (owned(link.fromId) && owned(link.toId) && !rows.some(row=>row.length===4 && row[0]===g.id && row[2]===link.fromId && row[3]===link.toId)) {
          rows.push([g.id,rule.unmarkedConditions.length ? 'OBJECT' : 'REF',link.fromId,link.toId]);
          if (rule.reviewOnly) needsReview.add(JSON.stringify([g.id,link.fromId,link.toId]));
        }
      }
    }
  }
  return draftPage(JSON.stringify(rows),groups,quotes,'label',version).facts;
}

export function* confirmBookingObjects(context,plan,quotes,needsReview,request,parse,planStep) {
  const rules=boundActionRelationsV19(context.input,context.purpose,plan,{withWitness:true}).filter(r=>r.reviewOnly && r.object && r.person);
  const unresolved=[];
  for (const [i,rule] of rules.entries()) {
    const [{fromId,toId}]=rule.required, key=JSON.stringify([rule.eventId,fromId,toId]);
    if (!needsReview.has(key)) continue;
    const prompt='独立核对 rest.action 和 rest.objectStatus 的原话。从完整对话判断，action 中准备订购什么物件？正等哪位具名人确认？'
      + '返回 {"object":"原话中的物件名称","person":"原话中的人名"}。如果引文不能唯一确定，相关值填 null。只答人物和物件，不写句子编号。';
    const data={...context,action:quotes.get(fromId),objectStatus:quotes.get(toId)};
    const confirmed=yield* planStep('plan',500+i,request(prompt,data),text=>{
      const result=parse(text,'plan');
      if (!result || typeof result!=='object' || Object.keys(result).length!==2 || !Object.hasOwn(result,'object') || !Object.hasOwn(result,'person')) throw planFailure();
      return result.object===rule.object && result.person===rule.person;
    });
    if (confirmed) needsReview.delete(key);
    else unresolved.push({group:rule.eventId,ids:[fromId,toId],reason:'独立核对未能确认子动作所指的物件及等待的人物。'});
  }
  return unresolved;
}

// Some SDK replies repeat a verbatim quote next to its ID. Accept the pair
// only when the quoted bytes identify precisely the canonical ID it follows.
function scopeCitations(values,quotes) {
  if (!Array.isArray(values) || !values.length) throw planFailure();
  const ids=[];
  for (let i=0;i<values.length;i++) {
    const v=values[i];
    if (Array.isArray(v)) {
      const id=matterId(v[0]);
      if (v.length!==2 || !quotes.has(id) || v[1]!==quotes.get(id)) throw planFailure();
      ids.push(id); continue;
    }
    const id=matterId(v);
    if (!quotes.has(id)) throw planFailure();
    ids.push(id);
    if (values[i+1]===quotes.get(id)) i++;
  }
  if (new Set(ids).size!==ids.length) throw planFailure();
  return ids;
}

const attributes = {date:'DATE',time:'TIME',notification:'NOTICE',roles:'ROLE',startRule:'GATE'};
const edges = {itemOf:'ITEM',statusOf:'STATE',waitForAction:'WAIT',refersTo:'REF',limits:'LIMIT',updates:'UPDATE',adopts:'ADOPT'};
export const supplementPrompt = '审核待建记忆还缺哪些标注。rest.known（或 known）是程序已经提出的逐字标注，不需要再报。读 groups 的 asserted 与 evidence。只新增有明确出处的字段和有向关系，切勿把同场、通知、承诺、进度都解释成启动条件。'
  + '返回一个 JSON 对象。字段 date、time、notification、roles、startRule 的值为原句编号数组。startRule 只用于整个命名事项的启动门槛。'
  + '关系 itemOf、statusOf（启动前提的具体状态指向相应前提）、waitForAction（需等待的句子指向办理对象）、refersTo、limits、updates、adopts 的值是编号对数组，每对均为 [依赖句,被指向句]。'
  + '省略空字段。例如 {"roles":["m1"],"refersTo":[["m4","m3"]]}。没有缺项时返回 {}。本协议不接受事件编号、摘要或解释文字。';
export function decodeSupplement(text,groups,quotes,bindings) {
  let obj;
  try { obj=parseModelJson(modelJsonBody(text)); }
  catch (error) { if (error.code==='MEMORY_MODEL_DUPLICATE_KEY') throw Object.assign(new Error('Ambiguous proposal'),{code:'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON'}); throw planFailure(); }
  if (!obj || typeof obj!=='object' || Array.isArray(obj)) throw planFailure();
  const rows=[], partial=[], fieldGroups=[], eligibilityConflicts=[];
  for (const [key,values] of Object.entries(obj)) {
    if (!Array.isArray(values) || (!Object.hasOwn(attributes,key) && !Object.hasOwn(edges,key))) throw planFailure();
    for (const v of (key === 'startRule' ? expandRuleClusters(values,bindings,matterId) : values)) {
      if (bindings && key!=='startRule' && Object.hasOwn(attributes,key) && Array.isArray(v)) {
        const ids=v.map(matterId);
        if (!ids.length || ids.length>8 || new Set(ids).size!==ids.length || !ids.every(id=>quotes.has(id) && groups.some(g=>g.members.includes(id)))) throw planFailure();
        if (!ids.every(id=>bindings.verifiedFields?.get(attributes[key])?.has(id))) fieldGroups.push({field:key,ids});
      } else if (Object.hasOwn(attributes,key)) rows.push([attributes[key],v]);
      else if (bindings && Array.isArray(v) && v.length>2 && v.length<=8) {
        const [head,...tail]=v.map(matterId);
        const owners=groups.filter(g=>g.asserted.includes(head));
        if (owners.length!==1 || !tail.every(id=>id!==head && quotes.has(id)) || new Set(tail).size!==tail.length) throw planFailure();
        partial.push({owner:owners[0].id,id:head,relation:key,targets:tail});
      }
      else if (Array.isArray(v) && v.length===2) {
        const [from,to]=v, id=matterId(from);
        if (bindings?.contextOnly?.has(id) && quotes.has(matterId(to))) {
          if (bindings.optedOut.has(id) || bindings.optedOut.has(matterId(to))) continue;
          const target=matterId(to),owners=groups.filter(g=>g.members.includes(target)).map(g=>g.id);
          if (!owners.length) throw planFailure();
          eligibilityConflicts.push({id,target,relation:key,owners});
          continue;
        }
        const owner=groups.find(g=>g.id===to && g.asserted.includes(id));
        // An item ID is not a source citation. A proposal pointing at its
        // own item still needs the same independent check as a missing end.
        if (owner) partial.push({owner:owner.id,id,relation:key,itemTarget:to});
        else if (bindings && groups.some(g=>g.id===to) && groups.filter(g=>g.asserted.includes(id)).length===1) {
          partial.push({owner:groups.find(g=>g.asserted.includes(id)).id,id,relation:key,itemTarget:to});
        } else rows.push([edges[key],from,to]);
      }
      else {
        const id=matterId(Array.isArray(v) && v.length===1 ? v[0] : v);
        const owners=groups.filter(g=>g.asserted.includes(id));
        if (owners.length!==1) throw planFailure();
        partial.push({owner:owners[0].id,id,relation:key});
      }
    }
  }
  const held=[];
  const grounded=bindings ? rows.filter(row=>{
    const id=matterId(row[1]);
    const owners=groups.filter(g=>g.members.includes(id));
    if(bindings.localFieldHolds && owners.length && !owners.some(g=>g.asserted.includes(id)) && !owners.some(g=>g.ambiguous.includes(id))) {
      for(const owner of owners) held.push({group:owner.id,kind:'遗漏',type:'label',ids:[id],reason:'该标注引用仅有上下文资格的原句，不能用作已确认事实。'});
      return false;
    }
    const shared=owners.length>1 && owners.every(g=>g.asserted.includes(id));
    if (!shared && (owners.length!==1 || !owners[0].ambiguous.includes(id))) return true;
    for (const owner of owners) held.push({group:owner.id,kind:'归属',type:'label',ids:[id],
      reason:shared ? '共享原句本身不能确定这条新标注属于哪一项。' : '这条标注的来源原句归属仍待确认。'});
    return false;
  }) : rows;
  const result=draftPage(JSON.stringify(grounded),groups,quotes,'label',bindings ? 3 : 2);
  return {...result,excluded:[...result.excluded,...held],partial,...(fieldGroups.length ? {fieldGroups} : {}),
    ...(eligibilityConflicts.length ? {eligibilityConflicts} : {})};
}

export function* resolvePartialLabels(result,groups,quotes,context,stage,index,request,bindings) {
  if (result.eligibilityConflicts?.length) {
    const conflicts=result.eligibilityConflicts.map(({id,target,relation},i)=>({i,relation,from:[id,quotes.get(id)],to:[target,quotes.get(target)]}));
    const prompt='from 原先判为只作上下文，但补充提取认为它约束 to。依据整段原话核对每个冲突。仅交每项 [i,"仅为对话指令"或"属于事项或待核",["from编号","to编号"]]。'
      + '只有明确仅要求助手在当前轮做事且不约束现实事项时可选第一项。对外发布的约定、未知或证据不足均选第二项。本次不能把上下文直接提升为真实记忆。';
    const response=yield {stage,index:index+6000,request:request(prompt,{...context,conflicts})};
    let decisions=[];
    try {decisions=evidenceRows(response,'MEMORY_EVENT_PLAN_OUTPUT');}
    catch (error) {if (error.code!=='MEMORY_EVENT_PLAN_OUTPUT') throw error;}
    const complete=decisions.length===conflicts.length && new Set(decisions.map(d=>d[0])).size===conflicts.length;
    for (const [i,{id,target,owners}] of result.eligibilityConflicts.entries()) {
      const row=complete && decisions.find(d=>d[0]===i);
      if (row && row.length===3 && row[1]==='仅为对话指令' && Array.isArray(row[2])
        && row[2].length===2 && row[2].includes(id) && row[2].includes(target)) continue;
      for (const group of owners) result.excluded.push({group,kind:'归属',type:'label',ids:[target,id],
        reason:'原句被判为只作上下文，补充提取却认为它约束这个事项；资格与引用须共同核实。'});
    }
  }
  if (bindings && result.fieldGroups?.length) {
    const choices=result.fieldGroups.flatMap(({field,ids})=>ids.map(id=>({field,id,quote:quotes.get(id)})));
    const prompt='逐条核对 choices 原句本身是否表达 field。只返回 JSON 行 [整数序号,"符合"或"无关"或"待核"]，每项恰一次。编号同 choices 顺序，从 0 开始。'
      + '这一步只确定单句字段；日期特指活动日，通知是某人通知或收到了什么。不要从放在同一个数组推出两句之间的关系。真正缺少的依赖仍由整项审核检查。';
    const raw=yield {stage,index:index+5000,request:request(prompt,{...context,choices})};
    let rows;
    try {rows=evidenceRows(raw,'MEMORY_EVENT_PLAN_OUTPUT');}
    catch(error) {if (error.code!=='MEMORY_EVENT_PLAN_OUTPUT') throw error;rows=[];}
    const valid=rows.length===choices.length && new Set(rows.map(r=>r[0])).size===choices.length
      && rows.every(r=>r.length===2 && Number.isSafeInteger(r[0]) && choices[r[0]] && ['符合','无关','待核'].includes(r[1]));
    for (const [i,choice] of choices.entries()) {
      const status=valid ? rows.find(r=>r[0]===i)[1] : '待核';
      if (status==='符合') {
        const patch=decodeSupplement(JSON.stringify({[choice.field]:[choice.id]}),groups,quotes,bindings);
        result.facts.push(...patch.facts);result.excluded.push(...patch.excluded);
      } else if (status==='待核') {
        for (const group of groups.filter(g=>g.members.includes(choice.id))) result.excluded.push({group:group.id,kind:'遗漏',type:'label',ids:[choice.id],reason:'独立字段核对未能确认该标注。'});
      }
    }
  }
  if (!result.partial?.length) return result;
  const unresolved=result.partial.map(({owner,id,relation,itemTarget,targets},i)=>({i,id,relation,quote:quotes.get(id),...(targets ? {choices:targets.map(id=>[id,quotes.get(id)])} : {}),
    owned:groups.find(g=>g.id===owner).asserted,...(itemTarget ? {itemTarget} : {})}));
  const prompt='逐条核对 rest.unresolved 中缺少另一端的关系提议。对每个 i 回一行 [i,"独立"] 表示原句单独成立且没有原文支持该有向关系，或 [i,"待核"] 表示存在实际未决关系。'
    + '确有指向时写 [i,"指向","mN"]，目标必须来自原话。一次餐食、用品等具体安排本身可独立陈述；若原话明确要求另一动作完成才办理，则必须找出对应动作。不要猜测。';
  const itemHint=unresolved.some(row=>row.itemTarget) ? ' itemTarget 是模型原本给出的事项编号，不能充当原句。若原句已完整表达该事项的属性，选独立；若确实约束另一句，给出能在原话中找到的具体目标。' : '';
  const text=yield {stage,index,request:request(prompt+itemHint+(unresolved.some(u=>u.choices) ? ' 多个编号只是候选，尚无任一关系成立。若确有多项，可写 [i,"指向",["mN",...]]，逐一选自该行 choices。来源和目标都必须有原文依据。' : ''),{...context,unresolved})};
  const decisions=evidenceRows(text,'MEMORY_EVENT_PLAN_OUTPUT');
  if (decisions.length!==unresolved.length || new Set(decisions.map(r=>r[0])).size!==unresolved.length) throw planFailure();
  for (const [i,status,target,...extra] of decisions) {
    if (!Number.isSafeInteger(i) || !unresolved[i] || extra.length) throw planFailure();
    const {owner,id,relation}=result.partial[i];
    if (status==='指向') {
      const options=result.partial[i].targets;
      const selected=options && Array.isArray(target) ? target : [target];
      if (options && (!selected.length || new Set(selected).size!==selected.length || selected.some(k=>!options.includes(matterId(k))))) throw planFailure();
      const patch=decodeSupplement(JSON.stringify({[relation]:selected.map(k=>[id,k])}),groups,quotes,bindings);
      result.facts.push(...patch.facts); result.excluded.push(...patch.excluded);
    } else {
      if (target!==undefined || !['独立','待核'].includes(status)) throw planFailure();
      if (status==='待核') result.excluded.push({group:owner,kind:'遗漏',type:'label',ids:[id],reason:'原句的限定或依赖对象仍待核实。'});
    }
  }
  return result;
}

// A malformed bulk response confers no ownership. Ask about one clause and
// require evidence on both sides before attaching it to an existing item.
export function* decideClauseOwner(context, quotes, request, source, choices, index, version = 2) {
  const instruction = '只判定 focus 这一句的适用范围；其余原话只作证据。只返回一个 JSON 对象，字段为 target 和 evidence。'
    + 'target 填 choices 中的一个 id，或“独立”“待核”。属于某组时，evidence 必须引用 focus 的编号以及该组中另一句能确认所指对象的编号。'
    + '一句若概括多个独立事项，不能把它挂给任意单项。自身可单独保存的事实或共同说明选“独立”；证据不足选“待核”。不要替其他句子回答。';
  const focus = { id:source, quote:quotes.get(source) };
  const options = choices.map(({id,members}) => ({ id, evidence:members.filter(m => m !== source).map(m => [m,quotes.get(m)]) }));
  if (version >= 3) {
    // A number selects an offered passage, never a free-text explanation.
    const passages=[...new Set([source,...choices.flatMap(c=>c.members)])];
    const prompt='核对 focus 的归属。各候选事项与可引用的原话见 choices 和 passages。只交 {"target":"目标","citations":[整数序号],"reason":"简短说明"}。'
      + 'target 从 targets 中选一个。citations 填 passages 数组的序号，须包含 focus。归到某一事项还须引用该事项的另一条证据。'
      + '一句若共同说明几条偏好，不能归到单项；选择独立并逐条引用被说明的原话。当前手册、一次活动的具体安排不能从“习惯”一词推成长期偏好。无法确定选待核。';
    const data={...context,focus,choices:options,targets:[...choices.map(c=>c.id),'独立','待核'],passages:passages.map((id,i)=>[i,id,quotes.get(id)])};
    const response=yield {stage:'instances',index,request:request(prompt,data)};
    let result;
    try { result=parseModelJson(response); }
    catch (error) {
      if (error.code==='MEMORY_MODEL_DUPLICATE_KEY') throw Object.assign(new Error('Ambiguous ownership receipt'),{code:'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON'});
      throw planFailure();
    }
    if (!result || Object.keys(result).sort().join(',')!=='citations,reason,target' || !data.targets.includes(result.target)
      || typeof result.reason!=='string' || !result.reason.trim() || result.reason.length>1024 || !Array.isArray(result.citations)) throw planFailure();
    if (result.target==='待核') return [source,'待核',[source],result.reason];
    if (result.citations.some(i=>!Number.isSafeInteger(i) || i<0 || i>=passages.length) || new Set(result.citations).size!==result.citations.length) throw planFailure();
    const ids=result.citations.map(i=>passages[i]);
    const assigned=choices.find(c=>c.id===result.target);
    if (!ids.includes(source) || assigned && !ids.some(id=>id!==source && assigned.members.includes(id))) {
      return [source,'待核',[source],'归属回执缺少可验证的引文。'];
    }
    return [source,result.target,ids,result.reason];
  }
  const text = yield { stage:'instances',index,request:request(instruction,{...context,focus,choices:options}) };
  let decision;
  try { decision = parseModelJson(text); }
  catch (error) {
    if (error.code === 'MEMORY_MODEL_DUPLICATE_KEY') throw Object.assign(new Error('Ambiguous ownership receipt'),{code:'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON'});
    throw planFailure();
  }
  if (!decision || Object.keys(decision).sort().join(',') !== 'evidence,target') throw planFailure();
  const ids = evidenceIds(decision.evidence,quotes,'MEMORY_EVENT_PLAN_OUTPUT');
  if (!ids.includes(source)) throw planFailure();
  const choice = choices.find(c => c.id === decision.target);
  if (choice) {
    if (!ids.some(id => id !== source && choice.members.includes(id))) throw planFailure();
  } else if (!['独立','待核'].includes(decision.target)) throw planFailure();
  return [source,decision.target,ids,'逐句核对适用范围与引文。'];
}

export function* verifyStandaloneScope(outline,context,quotes,request,decode,planStep, version = 2) {
  const events=outline.groups.filter(g=>g.kind==='event');
  const durable = group => {
    const words=group.members.map(id=>quotes.get(id)).join('');
    if (version>=3 && /^我(?:坐车容易晕|容易晕车|坐车会晕)[，。,.]?$/u.test(words)) return true;
    return !/[。！？!?].+|这次|本次|这回|这场|仅限|此次|这趟|如果|只有/u.test(words) && !events.some(e=>words.includes(e.label))
      && /(?:一直|向来|一向)(?:喜欢|习惯|偏好)|(?:还是|一直|照旧)按.{1,8}(?:放|存|归档|整理)/u.test(words);
  };
  const shared=new Set(version>=3 ? sharedPreferenceSources(context).flat() : []);
  const separate=outline.groups.filter(g=>g.kind==='standalone' && !g.ambiguous.length && !durable(g) && !g.members.every(id=>shared.has(id)));
  if (!events.length || !separate.length) return outline;
  if (version>=3) {
    const passages = separate.flatMap(g=>g.members.map(id=>({id,quote:quotes.get(id),siblings:g.members})));
    const owners = events.map(e=>({name:e.label,anchor:e.anchors[0],quote:quotes.get(e.anchors[0]),members:e.members.map(id=>[id,quotes.get(id)])}));
    const instruction='给 passages 中的每句选归属；阅读相邻消息和 owners 的原句后作答。不要重答 owners 里的句子。'
      + '当次安排、同一活动的分工/必要条件/各项进度都随该命名事项。语句可以单读，不代表它是独立事项；独立组须有自己的适用范围。申明自己的长期偏好、有明确独立对象的事实才单列。'
      + '返回 {"assignments":[[原句编号,目标,证据编号数组],...]}。'
      + '目标只能填 owners 的 anchor、“独立”或“待核”。每行证据都含本行原句；归到命名事项还要引用该事项内证实身份的一句（可直接引用 anchor），两个编号均从所列原句选。'
      + '每个 passage 交一行。无法确认就选待核。';
    const raw=yield {stage:'instances',index:1900,request:request(instruction,{...context,owners,passages})};
    let response;
    try { response=parseModelJson(raw); }
    catch (error) { if (error.code==='MEMORY_MODEL_DUPLICATE_KEY') throw Object.assign(new Error('Ambiguous assignments'),{code:'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON'}); }
    const reassigned=applyScopeAssignments(response,passages,outline,quotes);
    if (reassigned) return decode(reassigned);
  }
  const evidence = g => ({anchor:g.anchors[0],name:g.label,quotes:g.members.map(id=>[id,quotes.get(id)])});
  const prompt='独立判定 rest.separate 内各组的适用范围。对每组输出有效 JSON 一行，如 ["m4","独立",["m4"],"理由"]。若实际只适用于某个已命名事项，目标写 eventsForScope 中该事项的 anchor；证据须含原组 anchor 及能识别目标事项的原文。'
    + '跨场次的个人习惯、身体情况、长期规则单独保存，目标写 "独立"。同次行程的餐食、路线上要避开什么、地图存放、每次办理这一特定事项的时段属于该事项。若证据无法确定写 "待核"。对每个 separate 都给一个判断。';
  const slots=separate.flatMap(g=>g.members.map(id=>({anchor:id,quote:quotes.get(id),siblings:g.members.map(m=>[m,quotes.get(m)])})));
  const input={...context,eventsForScope:events.map(evidence),separate:slots};
  function applyRows(text) {
  const rows=evidenceRows(text,'MEMORY_EVENT_PLAN_OUTPUT');
  if (rows.length!==slots.length || new Set(rows.map(r=>r[0])).size!==rows.length) throw planFailure();
  const groups=structuredClone(outline.groups);
  const assigned = new Set();
  for (const [source,target,citations,reason,...rest] of rows) {
    const from=matterId(source),ids=scopeCitations(citations,quotes);
    let to=matterId(target);
    const group=groups.find(g=>g.kind==='standalone' && g.members.includes(from) && slots.some(s=>s.anchor===from));
    if (!group || assigned.has(from) || rest.length || typeof reason!=='string' || !reason.trim()) throw planFailure();
    if (to==='事项内约束' && context.input) {
      // The explicit phrase "this time slot" has a unique time expression
      // in the same sentence. Its cited owner supplies the exact event ID.
      const timeline=periodReferences(context.input,[{id:'window',asserted:[...quotes.keys()]}],quotes);
      const match=timeline.find(([, ,a,b])=>a===from && ids.includes(b));
      const owners=match && groups.filter(g=>g.kind==='event' && g.members.includes(match[3]) && !g.ambiguous.length);
      if (owners?.length===1) {to=owners[0].anchors[0]; if (!ids.includes(from)) ids.push(from);}
    }
    if (!ids.includes(from)) throw planFailure();
    assigned.add(from);
    if (to==='独立') continue;
    if (to==='待核') { group.ambiguous.push(from); continue; }
    const matches=groups.filter(g=>g.kind==='event' && (g.anchors.includes(to) || g.label===to));
    const event=matches[0];
    if (matches.length!==1) throw planFailure();
    if (!ids.some(id=>event.members.includes(id))) {
      const {input}=context;
      const sourceOf=id=>input.segments.find(s=>input.matters.find(m=>m.id===id)?.segmentIds.includes(s.id))?.sourceId;
      const source=sourceOf(from);
      const sourceText=input.sources.find(s=>s.id===source)?.text;
      const sameSourceName=to===event.label && events.length===1 && !input.window.boundaryIncomplete && !input.window.turnBoundaryIncomplete
        && !input.window.omittedCount && !input.window.sequenceGaps.length && sourceText?.includes(event.label)
        && !/另一(?:次|场|项)|不同(?:场次|批次)|分别属于|举例|假设/u.test(sourceText);
      if (!sameSourceName) throw planFailure();
    }
    event.members=[...new Set([...event.members,from])].sort((a,b)=>Number(a.slice(1))-Number(b.slice(1)));
    group.members=group.members.filter(id=>id!==from);
    if (group.members.length) group.anchors=[group.members[0]];
    else groups.splice(groups.indexOf(group),1);
  }
  return decode({groups});
  }
  function* reviewIds() {
    const options=events.map(e=>e.anchors[0]);
    const instruction='逐一核对 separate 每一句的归属。每句只交 [原句ID,目标,证据ID数组]，不要抄引文。目标只能为 targets 里的一个 m 编号、“独立”或“待核”。如果归到事项，证据须含该原句及证实具体事项的一句。若没有依据选择“待核”。其他事项中长期适用的偏好与当前明确的安排要分别判断。';
    const reply=yield {stage:'instances',index:2001,request:request(instruction,{...input,targets:options})};
    try {
      const rows=evidenceRows(reply,'MEMORY_EVENT_PLAN_OUTPUT');
      for (const row of rows) {
        if (row.length!==3 || ![...options,'待核','独立'].includes(row[1]) || !Array.isArray(row[2])
          || !row[2].every(id=>quotes.has(matterId(id)))) throw planFailure();
        row.push('按原句编号复核事项归属。');
      }
      return applyRows(JSON.stringify(rows));
    } catch (error) {
      if (error.code !== 'MEMORY_EVENT_PLAN_OUTPUT') throw error;
    }
    const choices=events.map(g=>({id:g.anchors[0],members:g.members}));
    const decisions=[];
    for (const [i,slot] of slots.entries()) decisions.push(yield* decideClauseOwner(context,quotes,request,slot.anchor,choices,2100+i,version));
    return applyRows(JSON.stringify(decisions));
  }
  return yield* planStep('instances',1,request(prompt+' separate 中每个 anchor 单独一行。同一组中的个人情况和当次行动可分别归属；siblings 仅提供上下文。',input),applyRows,reviewIds);
}

const badAudit = () => Object.assign(new Error('Invalid cited review'), {code:'MEMORY_EVENT_AUDIT_OUTPUT'});
const verdictPrompt = '你是独立审核人。逐一读 rest.checks（或 checks）每个 i 的 statement 及 evidence 原话。核对事实、人物、状态、字段含义和引用的两端与方向。'
  + '每个 i 仅交一行 [i,"支持",["mN",...]] 或 [i,"质疑",["mN",...],"具体错处"]。支持必须逐一列出自己核对过的全部 evidence 编号（含两端），有不符必须质疑。只评本页，勿报漏项或组号。';
const coveragePrompt = '独立核对 rest.item 这个事项（或 item）。sourceFacts 按编号逐字入库；annotations 列出实际要保存的字段与有向关系。把它们与完整来源比较，判断日期、时段、否定、通知、分工、前提及各自状态、等待对象有无漏掉或归错。原句已经逐字保留就不必再要求生成摘要或重复拆句。'
  + '状态证据须指向相应前提，子动作等待指向实际办理的对象。只要求原话明说且当前结果确实缺少的内容。单纯同场、通知或知道某事不意味着同意或必须先通知才能办理。'
  + '返回一个 JSON 对象 {"findings":[]}。每个实际问题写 ["遗漏事实"或"遗漏关系"或"归属",["mN",...],"缺了哪个原文事实或哪一个指向"]。'
  + 'rest.ownership 给出各事项已有的原句编号。当前操作请求不入库。只核 item 的事项，属于其他事项的原句由程序另行审核。';

function routeFinding(row,group,groups,context,quotes) {
  const [kind,raw,reason]=row;
  const ids=scopeCitations(raw,quotes);
  const inContext=new Set(context.purpose.contextMatterIds);
  if (kind!=='归属' && ids.every(id=>inContext.has(id))) return [];
  const owners=groups.filter(g=>ids.some(id=>g.asserted.includes(id)));
  if (ids.some(id=>group.members.includes(id))) return [[group.id,kind,ids,reason]];
  if (owners.length===1) {
    const target=owners[0];
    // The model can echo a different group's verbatim sentence as "absent".
    // Resolve only that exact presence check; semantic objections still travel
    // to the owner and the separate review of that group remains mandatory.
    const plain = s=>s.trim().replace(/[。，；！？,.;!?]+$/u,'');
    if (kind==='遗漏事实' && ids.length===1 && plain(reason)===plain(quotes.get(ids[0]))) return [];
    return [[target.id,kind,ids,reason]];
  }
  if (owners.length) return owners.map(owner=>[owner.id,kind,ids,reason]);
  // Ask for grounded citations again when no participant in this page owns
  // any of them. An item ID identifies the reviewer; it is not evidence.
  throw badAudit();
}

function* reviewForeignOwnership(finding, reporting, recorded, evidence) {
  const {stage, quotes, facts, context, request, parseObject, nextIndex}=evidence;
  const [owner,kind,ids,reason]=finding;
  const passages=group=>group.asserted.map(id=>[id,quotes.get(id)]);
  const links=facts.flatMap(([event,meaning,,,edges])=>edges.filter(([from,to])=>ids.includes(from) || ids.includes(to))
    .map(([from,to])=>({event,meaning,from:[from,quotes.get(from)],to:[to,quotes.get(to)]})));
  const prompt='独立核对这条跨事项的归属异议。reporting 是提出异议时正在核查的事项，recorded 是引文实际存放的事项。比较两个事项的原话和已经存下的有向 links，判断当前归属及相关引用是否完整。'
    + '返回 {"decision":"原归属及引用正确"或"应转入被审事项"或"仍有问题","evidence":["mN",...],"reason":"原文理由"}。'
    + '核实原归属正确或应转入时，列出全部异议引文、至少一句 reporting 的相关对照原话、以及所列链接的两端。不能确定、漏了应有关联或应归第三个事项时选仍有问题。';
  const comparison={reporting:{id:reporting.id,passages:passages(reporting)},recorded:{id:owner,passages:passages(recorded)},links,objection:{ids,reason}};
  const text=yield {stage,index:nextIndex(),request:request(prompt,{...context,comparison})};
  let verdict, proof;
  try {
    verdict=parseObject(text,stage);
    if (!verdict || Object.keys(verdict).length!==3 || typeof verdict.reason!=='string' || !verdict.reason.trim() || verdict.reason.length>1024) return [finding];
    proof=scopeCitations(verdict.evidence,quotes);
  } catch (error) {
    if (!['MEMORY_EVENT_AUDIT_OUTPUT','MEMORY_EVENT_PLAN_OUTPUT'].includes(error.code)) throw error;
    return [finding];
  }
  const needed=[...ids,...links.flatMap(link=>[link.from[0],link.to[0]])];
  const available=new Set([...recorded.asserted,...reporting.asserted,...needed]);
  if (!needed.every(id=>proof.includes(id)) || !proof.some(id=>reporting.asserted.includes(id)) || !proof.every(id=>available.has(id))) return [finding];
  if (verdict.decision==='原归属及引用正确') return [];
  if (verdict.decision==='应转入被审事项') return [owner,reporting.id].map(id=>[id,kind,proof,verdict.reason]);
  return [finding];
}

export function* citedAudit({stage, groups, facts, literal, quotes, context, request, parseObject, maximum, nextIndex, version = 2, allGroups=groups, allFacts=facts}) {
  const judgments = [], groupReviews = [];
  for (const group of groups) {
    const all = facts.map((fact,i) => ({fact,i})).filter(({fact}) => fact[0] === group.id);
    const entries = all.filter(({fact})=>!literal.has(fact));
    const describe = ({fact:[,statement,citations,,links]}) => ({statement,
      evidence:[...new Set([...citations,...links.flatMap(link => link.slice(0,2))])].map(id => [id,quotes.get(id)])});
    const statements = entries.map(describe);
    for (let start=0; start<entries.length; start+=10) {
      const part = entries.slice(start,start+10);
      const checks = statements.slice(start,start+10).map((s,i) => ({i,...s}));
      const input = request(verdictPrompt,{...context,checks});
      function decode(text) {
        const rows = evidenceRows(text,'MEMORY_EVENT_AUDIT_OUTPUT',maximum);
        if (rows.length !== part.length || new Set(rows.map(r => r[0])).size !== part.length) throw badAudit();
        return rows.map(([i,verdict,ids,...reason]) => {
          if (!Number.isSafeInteger(i) || !part[i] || !['支持','质疑'].includes(verdict)
            || !Array.isArray(ids) || !ids.length || (verdict === '支持' ? reason.length !== 0 : reason.length !== 1)) throw badAudit();
          // Repeating the same true source does not supply a missing
          // endpoint. checkPage still requires every distinct original end.
          const evidence=version>=3 ? [...new Set(ids.map(matterId))] : ids;
          return [part[i].i,verdict,evidence,...reason];
        });
      }
      const index = nextIndex();
      const text = yield {stage,index,request:input};
      try { judgments.push(...decode(text)); }
      catch (error) {
        if (error.code !== 'MEMORY_EVENT_AUDIT_OUTPUT') throw error;
        const retry = request(verdictPrompt + ' 上一回执的行数、编号或引文格式无效；请对每个 i 重新核实，编号抄自 checks[i].evidence。',{...context,checks});
        judgments.push(...decode(yield {stage,index,attempt:1,retryOf:error.code,request:retry}));
      }
    }
    const item = {anchor:group.anchors[0],label:group.label,sourceFacts:group.asserted.map(id => [id,quotes.get(id)]),
      annotations:all.filter(({fact})=>fact[5]==='label').map(describe)};
    const ownership=allGroups.map(g=>({id:g.id,subject:g.label,sourceIds:g.asserted}));
    const index=nextIndex(),data={...context,item,ownership};
    const text = yield {stage,index,request:request(coveragePrompt,data)};
    function coverage(text) {
    const result = parseObject(text,stage);
    if (Array.isArray(result?.findings)) result.findings=result.findings.map(r=>{
      if (r && !Array.isArray(r) && Object.keys(r).length===3 && ['type','matters','detail'].every(k=>Object.hasOwn(r,k))) return [r.type,r.matters,r.detail];
      if (version>=3 && r && typeof r==='object' && !Array.isArray(r) && Object.hasOwn(r,'type') && Object.keys(r).length===3) {
        const ids=['matters','evidence'].filter(k=>Object.hasOwn(r,k));
        const detail=['detail','missing','reason'].filter(k=>Object.hasOwn(r,k));
        if (ids.length===1 && detail.length===1) return [r.type,r[ids[0]],r[detail[0]]];
      }
      return r;
    });
    const anchor = matterId(result?.anchor);
    const quotesMatch = typeof result?.anchor==='string' && result.anchor===quotes.get(item.anchor)
      && [...quotes.values()].filter(q=>q===result.anchor).length===1;
    if (!result || Object.keys(result).some(k=>!['anchor','findings'].includes(k)) || ('anchor' in result && anchor!==item.anchor && !quotesMatch)
      || !Array.isArray(result.findings) || result.findings.some(r => !Array.isArray(r) || r.length !== 3 || typeof r[2]!=='string'
        || !r[2].trim() || r[2].length>1024 || !['遗漏事实','遗漏关系','归属'].includes(r[0]))) throw badAudit();
    return result.findings.flatMap(row=>{
      if (version>=3) {
        const ids=scopeCitations(row[1],quotes);
        const uncertain=ids.filter(id=>context.purpose.uncertainMatterIds?.includes(id) || allGroups.some(g=>g.ambiguous?.includes(id)));
        if (uncertain.length) {
          const affected=allGroups.filter(g=>ids.some(id=>g.members.includes(id)));
          if (!affected.length) throw badAudit();
          return affected.map(g=>[g.id,'归属',ids,row[2]]);
        }
      }
      return routeFinding(row,group,allGroups,context,quotes);
    });
    }
    let findings;
    try { findings=coverage(text); }
    catch (error) {
      if (!['MEMORY_EVENT_AUDIT_OUTPUT','MEMORY_EVENT_PLAN_OUTPUT'].includes(error.code)) throw error;
      const retry=request(coveragePrompt+' 上次回执格式无效。保留原有的所有异议及引文，重新逐条核对，只返回 JSON 对象。',{...data,previousResponse:text});
      findings=coverage(yield {stage,index,attempt:1,retryOf:'MEMORY_EVENT_AUDIT_OUTPUT',request:retry});
    }
    const literalObjections=[];
    for (const finding of findings) {
      const [owner,kind,ids,reason]=finding;
      if (version>=3 && owner===group.id && kind==='遗漏事实' && ids.every(id=>all.some(({fact})=>
        fact[5]==='fact' && literal.has(fact) && fact[2].length===1 && fact[2][0]===id))) {
        literalObjections.push(finding);continue;
      }
      const storedElsewhere=version>=3 && kind==='遗漏事实' && ids.every(id=>allFacts.some(fact=>
        fact[0]===owner && fact[5]==='fact' && literal.has(fact) && fact[2].length===1 && fact[2][0]===id));
      if ((kind==='归属' || storedElsewhere) && owner!==group.id) {
        const recorded=allGroups.find(g=>g.id===owner);
        if (ids.every(id=>recorded.asserted.includes(id))) {
          const unresolved=yield* reviewForeignOwnership(finding,group,recorded,{stage,quotes,facts:allFacts,context,request,parseObject,nextIndex});
          groupReviews.push(...unresolved);
          if (storedElsewhere && unresolved.length && !unresolved.some(row=>row[0]===group.id)) {
            groupReviews.push([group.id,'归属',[...new Set([...ids,group.anchors[0]])],reason]);
          }
          continue;
        }
      }
      const incoming=kind==='遗漏关系' && allFacts.find(f=>literal.has(f) && f[0]!==owner && f[4].some(([from,to])=>
        group.asserted.includes(to) && ids.includes(from) && ids.every(id=>id===from || id===to)));
      if (incoming) {
        const [[from,to]]=incoming[4];
        const prompt='独立仲裁这条漏项。已保存的 link 从需解释的句子指向提供上下文的句子，跨组引用只存一次。阅读两端原话和 objection。'
          + '若现有关系已表达所述含义，返回 {"covered":true,"evidence":["两端原句编号"]}。若仍缺独立事实、条件、人物或不同关系，covered 填 false。不要仅为查询相反方向增存一条反向依赖。';
        const data={...context,link:{owner:incoming[0],meaning:incoming[1],from:[from,quotes.get(from)],to:[to,quotes.get(to)]},objection:reason};
        const text=yield {stage,index:nextIndex(),request:request(prompt,data)};
        const verdict=parseObject(text,stage);
        if (!verdict || typeof verdict.covered!=='boolean' || !Array.isArray(verdict.evidence) || Object.keys(verdict).length!==2) throw badAudit();
        const proof=scopeCitations(verdict.evidence,quotes);
        if (verdict.covered && proof.includes(from) && proof.includes(to)) continue;
      }
      groupReviews.push(finding);
    }
    if (literalObjections.length) {
      const objections=literalObjections.map(([, ,ids,reason],i)=>({i,reason,stored:ids.map(id=>[id,quotes.get(id)])}));
      const instruction='复核 objections 声称遗漏的事实。stored 是本事项已经逐字保存的原句，annotations 是实际保留的标注。逐项说明还缺什么。'
        + '只交 JSON 数组，每项 [i,"原句完整覆盖"或"仍缺字段或关系"或"归属待核"或"仍缺事实",证据编号数组,"具体依据"]。'
        + '日期、否定、必要条件、状态指向、通知方向与责任人仍须齐全。只找到原句但缺少这些语义时不能选完整覆盖。'
        + '每项证据都要引齐该项 stored 编号；无需改写原文。';
      const reply=yield {stage,index:nextIndex(),request:request(instruction,{...context,item,objections})};
      let decisions=[];
      try {decisions=evidenceRows(reply,'MEMORY_EVENT_AUDIT_OUTPUT',maximum);}
      catch (e) {if (e.code!=='MEMORY_EVENT_AUDIT_OUTPUT') throw e;}
      const complete=decisions.length===objections.length && new Set(decisions.map(d=>d[0])).size===objections.length;
      for (const [i,finding] of literalObjections.entries()) {
        const row=complete && decisions.find(d=>d[0]===i);
        if (!Array.isArray(row) || row.length!==4 || !Array.isArray(row[2]) || !finding[2].every(id=>row[2].includes(id))
          || row[2].some(id=>!group.asserted.includes(id)) || typeof row[3]!=='string' || !row[3].trim() || row[3].length>1024) {
          groupReviews.push(finding);continue;
        }
        if (row[1]==='原句完整覆盖') continue;
        if (row[1]==='仍缺字段或关系' || row[1]==='归属待核') groupReviews.push([group.id,row[1]==='归属待核'?'归属':'遗漏关系',row[2],row[3]]);
        else groupReviews.push(finding);
      }
    }
    groupReviews.push([group.id,'核毕',[item.anchor]]);
  }
  return [...judgments,...groupReviews];
}
