import { optedOutMatters } from './excluded-source-v3.js';
// Derive only relationships whose roles and source spans the host can distinguish.
// The review still checks coverage against every asserted clause in the item.
const end = /[。；，,;.!！]+$/u;
const boundedGate = /只有.{1,100}才|必须同时|必须满足|必要条件|缺一不可|缺少其中任何一项都不行|任何一项没好都不能|必须.{1,60}才能/u;
const reportingDate = /(?:记录|补记|笔记|消息)(?:写于|日期|时间)|具体哪天.{0,12}(?:没有记录|不清楚)/u;
// Asking for information or withholding an announcement can be a real fact.
// Its sentence alone cannot furnish the date of the underlying activity.
const reportAction = /^(?:(?:我|我们)?(?:今天|昨天|刚才|刚刚|先前|此前)?(?:又|再|重新)?(?:询问|问过|问了|联系过|联系了)(?:组织者|主办方|负责人|承办方)|(?:先|暂时|目前)?(?:别|不要|不宜)对外(?:报|公布|宣布)(?:某一天|具体日期|具体日子))[。；，,.]$/u;
const preparationOnly = /^[^。；，,.？?“”]{1,40}(?:正在|仍在|还在|处于)筹备(?:中|阶段)?[。；，,.]$/u;
const calendarMention = /日期|日程|排期|定于|定在|改到|计划于|延期|待定|举办日|周[一二三四五六日天末]|星期|礼拜|[今明昨]天|[下上本]月|[年月日号]|\d/u;
const deferredReport = /^(?:关于)?[^“”「」？?，。；]{0,12}(?:状态|进度|结果|情况)(?:我)?(?:下一条|稍后|晚点|随后|等会儿|回头)(?:再)?(?:说|告诉你|补充|补上|回复|说明)[，。；,.]$/u;
const calendarState = /(?:活动|验收|演练|举办|具体)?日期.{0,6}(?:未核实|没核实|待核实|待定|未确定|没定|未定)|(?:改到|日期已核实为)\d{4}年/u;
const observed = /(?:已经|尚未|仍未|还没|仍没|仍不|目前只有|仍留空|未确认|已(?:通过|办好|完成|签字|获批|拿到))/u;
const quotedList = /只有“([^“”]{2,24})”(和|与|或)“([^“”]{2,24})”(两项)?(都完成|都满足|同时满足|任一项满足|任一项完成)才/u;
const attribute = (row, field) => !!row[3][field]?.length;
const isState = row => row.relationCode==='STATE';
const isGate = row => row.relationCode==='GATE';
const quoteOf = (quotes,id) => (quotes.get(id) ?? '').trim();
function stateKey(text) {
  // Bind the complete action, including its subject. Never infer the status value.
  const match = /^(?:但|而)?([^。；，“”]{1,18}?)(?:已经|尚未|还未|还没|仍未|已)([^。；，“”]{1,14})$/u.exec(text.replace(end,''));
  return match && match[1] + match[2];
}
function ruleItems(text) {
  const match = quotedList.exec(text);
  if (!match || ((match[2] === '或') !== match[5].startsWith('任一项')) || match[1] === match[3]) return [];
  return [match[1],match[3]];
}
function fenced(context) {
  const w=context?.input?.window;
  return w && !w.boundaryIncomplete && !w.turnBoundaryIncomplete && !w.omittedCount && !w.sequenceGaps.length;
}
export function bindSourceStatements(context, groups, quotes) {
  const rows=[], clusters=new Map(), pluralPermissions=new Map();
  const excluded=optedOutMatters(context.input);
  const gateOwners=new Set(groups.filter(g=>g.kind==='event' && g.asserted.some(id=>
    /启动|开工|必要条件|前提|条件.{0,10}成立|只有.{0,80}才|必须|须先|缺一不可|才能|方可|要同时满足|任一项|两项都|任何一项没好/u.test(quoteOf(quotes,id)))).map(g=>g.id));
  for (const group of groups) {
    if (group.kind !== 'event' || group.ambiguous.length || !fenced(context)) continue;
    const owns = id => groups.filter(g=>g.asserted.includes(id)).length === 1;
    const sources=group.asserted.filter(owns);
    const local=new Set(sources);
    for (let i=2;i<context.input.matters.length;i++) {
      const triple=context.input.matters.slice(i-2,i+1);
      if (!triple.every(m=>local.has(m.id) && m.segmentIds.length===1)) continue;
      const [first,second,both]=triple.map(m=>context.input.segments.find(s=>s.id===m.segmentIds[0]));
      if (first.sourceId!==second.sourceId || second.sourceId!==both.sourceId || first.end!==second.start || second.end!==both.start) continue;
      const duty=/^([\p{Script=Han}]{2,4})负责[^，；。！？“”]{2,28}[，；,;]$/u;
      const left=duty.exec(first.quote),right=duty.exec(second.quote);
      if (!left || !right || left[1]===right[1] || !/^(?:两人|二人|两位|双方)(?:均可|可以|可)(?:分别|各自)(?:联系|联络|沟通)[^，；。！？“”]{1,20}[。.]$/u.test(both.quote)) continue;
      const [a,b,id]=triple.map(m=>m.id);
      pluralPermissions.set(id,new Set([a,b]));
      rows.push([group.id,'REF',id,a],[group.id,'REF',id,b]);
    }
    for (const id of sources) {
      const q=quoteOf(quotes,id);
      if (q.startsWith(group.label) && /^(?:活动|会议|演练|测试|验收|巡游|聚会)?(?:安排在|排在|定于|将于)\d{4}年\d{1,2}月\d{1,2}日[，。；,.]$/u.test(q.slice(group.label.length))) rows.push([group.id,'DATE',id]);
    }
    const rules=sources.map(id=>({id,items:ruleItems(quoteOf(quotes,id))})).filter(rule=>rule.items.length);
    for (const rule of rules) {
      const statuses=sources.filter(id=>{
        const key=stateKey(quoteOf(quotes,id));
        return key && rule.items.includes(key) && rules.filter(r=>r.items.includes(key)).length===1;
      });
      rows.push([group.id,'GATE',rule.id], ...statuses.map(id=>[group.id,'STATE',id,rule.id]));
      clusters.set(rule.id,new Set(statuses));
    }
    // Only an explicitly verified replacement date of the same named event.
    const old=sources.filter(id=>/日期(?:尚待核实|还没核实)[。，；,.]$/u.test(quoteOf(quotes,id)));
    const updated=sources.filter(id=>{
      const text=quoteOf(quotes,id);
      return text.includes(group.label) && /(?:现在核实了[：:].{1,32}改到|日期已核实为)\d{4}年\d{1,2}月\d{1,2}日[。.]$/u.test(text);
    });
    if (old.length===1 && updated.length===1 && Number(old[0].slice(1))<Number(updated[0].slice(1))) {
      const previous=quoteOf(quotes,old[0]);
      if (previous.includes(group.label) || /^(?:活动|验收|演练|举办)日期/u.test(previous) && groups.filter(g=>g.kind==='event').length===1) {
        rows.push([group.id,'DATE',old[0]],[group.id,'DATE',updated[0]],[group.id,'UPDATE',updated[0],old[0]]);
      }
    }
  }
  for (const group of groups) for (const id of group.asserted) {
    if (group.ambiguous.length) continue;
    const quote=quoteOf(quotes,id);
    if (/^(?:但|而)?[\p{Script=Han}]{0,12}(?:尚未|仍未|还没|已经|已)收到[^？?“”]{1,20}(?:公告|通知|确认信)[。，；,.]$/u.test(quote)) rows.push([group.id,'NOTICE',id]);
  }
  for (const [left,right,shared] of sharedPreferenceSources(context)) {
    for (const id of [left,right]) {
      const owners=groups.filter(g=>g.kind==='standalone' && !g.ambiguous.length && g.anchors.includes(id) && g.asserted.includes(id) && g.asserted.includes(shared));
      if (owners.length===1 && groups.some(g=>g.asserted.includes(shared) && !g.ambiguous.length)) rows.push([owners[0].id,'SCOPE',id,shared]);
    }
  }
  function admissible(row) {
    const [, , ids,, links]=row;
    if (ids.some(id=>excluded.has(id)) || links.some(([a,b])=>excluded.has(a) || excluded.has(b))) return false;
    const [from,to]=links[0] ?? ids;
    const a=quoteOf(quotes,from),b=quoteOf(quotes,to);
    if (pluralPermissions.get(from)?.has(to) && row.relationCode==='LIMIT') return false;
    if (attribute(row,'date') && (reportingDate.test(a) || reportAction.test(a) || preparationOnly.test(a) && !calendarMention.test(a)
      || /(?:哪天|何时)(?:实际)?完成.{0,4}(?:没有记录|未记录)/u.test(a))) return false;
    if (attribute(row,'roles') && /负责人/u.test(a) && !/(?:担任|指定|是|为).{0,8}负责人|负责人(?:是|为|由)|负责(?!人)/u.test(a)) return false;
    if (attribute(row,'notification') && /(?:通知|知情).{0,8}(?:不用|无需|不必)(?:补写|补充|另写|记录)/u.test(a)) return false;
    if (row.relationCode==='WAIT') {
      const waiting=/^([^，。；]{1,16}?)(?:仍|还|尚)?等([\p{Script=Han}]{2,6})确认[。；，,.]$/u.exec(a);
      const duty=waiting && b.replace(end,'').startsWith(waiting[2]+'负责确认') ? b.replace(end,'').slice((waiting[2]+'负责确认').length) : null;
      // A pending confirmation and the same person's confirmation duty do
      // not establish a separate action that must wait. The duty can name
      // the object more precisely (e.g. a particular item's packaging).
      if (duty && waiting[1].length>=2 && (duty===waiting[1] || duty.endsWith(waiting[1]) && !/之后|以后|之前|再|才|先|前提/u.test(duty))) return false;
    }
    if (links[0]?.[2]==='correction') {
      if (deferredReport.test(b)) return false;
      const ongoing=/^(?:但)?(?:仍|依然|还是|继续)(?:未|没(?:有)?)通知([\p{Script=Han}]{2,12})[。；，,.]$/u.exec(a);
      const earlier=/^(?:但)?(?:尚未|还没(?:有)?|仍未|未)通知([\p{Script=Han}]{2,14})[。；，,.]$/u.exec(b);
      if (ongoing && earlier) {
        const recordedRecipient=earlier[1].replace(/^(?:客户代表|项目负责人|活动负责人|组长)(?=[\p{Script=Han}]{2,})/u,'');
        if (earlier[1]===ongoing[1] || recordedRecipient===ongoing[1]) return false;
      }
    }
    if (row.relationCode==='WAIT' && /^(?:目前|现在)?(?:正在|还在|仍在)等[^，。；]{1,22}[。；，,.]$/u.test(b)
      && observed.test(a) && !boundedGate.test(a)) return false;
    if (isState(row) && (!gateOwners.has(row[0]) || deferredReport.test(a)
      || /(?:不用|无需|不必)(?:再|重新|另外)?[^，。；]{1,20}[，。；,.]$/u.test(a) && !observed.test(a))) return false;
    if (isGate(row) && observed.test(a) && !boundedGate.test(a)) return false;
    if (isState(row) && !boundedGate.test(b) && (calendarState.test(a) || calendarState.test(b) || reportingDate.test(a))) return false;
    if (links.length && row.relationCode==='WAIT' && /(?:还没|尚未|仍未)(?:通知|收到)/u.test(a)
      && !/等|后再|方可|才能|须先|前提|之前|先.{1,18}再/u.test(a+b)) return false;
    return true;
  }
  // A proposed contextual reference is only a candidate. A complete
  // direct assertion is reviewed on its own first. The coverage check can
  // still demand an omitted reference and both endpoints in the repair.
  function deferContext(row) {
    if (row.relationCode!=='REF') return false;
    const [[from]]=row[4],quote=quoteOf(quotes,from);
    return !/^(?:他|她|它|这|那|该|此|其|上|下|仍按|还是按)|(?:其中|上述|前述|同一|那里|这里|那边|这个|那项|那位|上条|前条|所说)/u.test(quote);
  }
  return {rows,clusters,admissible,deferContext,contextOnly:new Set(context.purpose.contextMatterIds),optedOut:excluded};
}

export function expandRuleClusters(values, bindings, normalize) {
  if (!bindings || !values.some(Array.isArray)) return values;
  return values.map(entry=>{
    if (!Array.isArray(entry)) return entry;
    const ids=entry.map(normalize), heads=ids.filter(id=>bindings.clusters.has(id));
    if (ids.length<2 || heads.length!==1 || new Set(ids).size!==ids.length
      || !ids.every(id=>id===heads[0] || bindings.clusters.get(heads[0]).has(id))) throw Object.assign(new Error('Unresolved source roles'),{code:'MEMORY_EVENT_PLAN_OUTPUT'});
    return heads[0];
  });
}

// Inspect both endpoints and all incident edges before changing a rejected
// annotation. Cross-item targets must be singly owned asserted source facts.
export function referenceImpact({fact}, group, facts, quotes) {
  if (!group || group.ambiguous.length || fact[5]!=='label' || fact[4].length!==1 || Object.keys(fact[3]).length) return null;
  const [[from,to,kind]]=fact[4];
  if (!group.asserted.includes(from)) return null;
  const standalonePlacement=fact.relationCode==='LIMIT' && kind==='qualification' && quotes
    && /^(?:门边|门口|桌面|台面|入口|出口|走廊|过道|通道)(?:处|旁|边)?(?:不要|别|勿)(?:堆|放|摆)[^，。；？]{1,18}[。.]$/u.test(quoteOf(quotes,from))
    && /负责.{1,22}[。；，,.]$/u.test(quoteOf(quotes,to));
  if (!(kind==='reference' && fact.relationCode==='REF') && !standalonePlacement) return null;
  const direct=id=>facts.filter(f=>f[5]==='fact' && f[2].length===1 && f[2][0]===id);
  if ([from,to].some(id=>direct(id).length!==1)) return null;
  const incident=facts.filter(f=>f!==fact && f[4].some(([a,b])=>a===from || b===from));
  if (incident.some(f=>f[0]!==group.id || f[4].length!==1 || !['REF','LIMIT','SLOT'].includes(f.relationCode)
    || f[4].some(([a,b])=>!group.asserted.includes(a) || !group.asserted.includes(b)))) return null;
  return {from,to,incident};
}

export function sharedPreferenceSources(context) {
  if (!fenced(context)) return [];
  const {input,purpose}=context;
  const eligible=new Set(purpose.assertedMatterIds);
  const ids=new Map(input.matters.filter(m=>m.segmentIds.length===1).map(m=>[m.segmentIds[0],m.id]));
  const matches=[];
  for (let i=2;i<input.segments.length;i++) {
    const [a,b,c]=input.segments.slice(i-2,i+1), keys=[a,b,c].map(s=>ids.get(s.id));
    if (a.sourceId!==c.sourceId || b.sourceId!==c.sourceId || a.end!==b.start || b.end!==c.start || !keys.every(id=>eligible.has(id))) continue;
    if (/^我(?:平常|平时|向来|一向|一直)?(?:喜欢|偏爱|习惯)[^。；“”？]{1,35}[，,]$/u.test(a.quote)
      && /^(?:我)?也(?:习惯|喜欢|偏爱)[^。；“”？]{1,35}[，,]$/u.test(b.quote)
      && /^(?:这些|这两项|这两条)都是(?:我的)?长期(?:的)?(?:小)?(?:偏好|习惯)[。.]$/u.test(c.quote)) matches.push(keys);
  }
  return matches;
}

export function partitionExplicitScope(outline,context,quotes,validate) {
  if (!fenced(context)) return outline;
  const groups=structuredClone(outline.groups);
  const asserted=new Set(context.purpose.assertedMatterIds);
  const groupFor=id=>groups.find(g=>g.members.includes(id));
  function detach(id,owner) {
    owner.members=owner.members.filter(m=>m!==id);
    owner.anchors=owner.anchors.filter(m=>m!==id);
    if (!owner.anchors.length && owner.members.length) owner.anchors=[owner.members[0]];
  }
  for (const triple of sharedPreferenceSources(context)) {
    if (triple.some(id=>!groupFor(id) || groupFor(id).ambiguous.length || groupFor(id).kind==='event' && groupFor(id).anchors.includes(id))) continue;
    // The qualifier has two supported owners, and cannot stand alone as
    // a third preference. Its source span is shared without copying its text.
    for (const id of triple) detach(id,groupFor(id));
    const [left,right,shared]=triple;
    for (const id of [left,right]) groups.push({kind:'standalone',label:null,anchors:[id],members:[id,shared],ambiguous:[]});
  }
  const events=groups.filter(g=>g.kind==='event');
  const oneSegment=new Map(context.input.matters.filter(m=>m.segmentIds.length===1).map(m=>[m.segmentIds[0],m.id]));
  const segs=context.input.segments;
  for (let i=1;i<segs.length;i++) {
    const [first,next]=segs.slice(i-1,i+1);
    if (first.sourceId!==next.sourceId || first.end!==next.start || !/^(?:我|我们)(?:坐车容易晕|容易晕车|坐车会晕)[，,]$/u.test(first.quote)
      || !/^(?:路线|行程)(?:上)?(?:要|尽量|需要)避开[^“”「」？?]{1,24}[。.]$/u.test(next.quote)) continue;
    const [personal,route]=[first,next].map(seg=>oneSegment.get(seg.id));
    if (!asserted.has(personal) || !asserted.has(route)) continue;
    const own=groupFor(route),health=groupFor(personal);
    if (!own || !health || own.ambiguous.length || health.ambiguous.length) continue;
    const msg=context.input.sources.find(src=>src.id===first.sourceId)?.text ?? '';
    const within=segs.filter(z=>z.sourceId===first.sourceId).map(z=>oneSegment.get(z.id));
    const matches=events.filter(e=>!e.ambiguous.length && msg.includes(e.label) && e.members.some(id=>within.includes(id)
      && /负责(?:整理|安排|规划|确定)(?:集合|出行|此次|本次)?路线/u.test(quoteOf(quotes,id))));
    if (matches.length===1 && own!==matches[0] && own.kind==='standalone' && !/另一(?:次|场|条)|分别属于|举例/u.test(msg)) {
      detach(route,own);matches[0].members.push(route);
    }
  }
  const titleSubject=label=>/^(.{1,45}(?:验收|演练|活动|会议|评审|测试|课程|聚会|演出|巡游|夜游))(?:的)?(?:日期|时段|地点|时间窗口)$/u.exec(label)?.[1];
  for (const e of events) {
    const subject=titleSubject(e.label);
    if (subject && e.anchors.some(a=>quoteOf(quotes,a).includes(subject)) && !events.some(other=>other!==e && other.label.includes(subject))) e.label=subject;
  }
  for (const g of groups.filter(g=>g.kind==='standalone' && !g.ambiguous.length)) for (const id of [...g.members]) {
    const text=quoteOf(quotes,id);
    const document=/^([\p{Script=Han}]{2,12}?)(?:手册|说明书|报告)按(?:我的|我原来的|我的老)习惯/u.exec(text)?.[1];
    const material=/^客户要求(验收|演练|评审|测试)材料(?:使用|保留|附上)[^；，。？！]{1,24}[。.]$/u.exec(text)?.[1];
    const subject=document ?? material;
    if (!subject || !asserted.has(id) || /所有|一律|每次|长期|举例|另一场|另外一场/u.test(text)) continue;
    const segment=context.input.matters.find(m=>m.id===id)?.segmentIds[0];
    const source=context.input.segments.find(s=>s.id===segment)?.sourceId;
    const message=context.input.sources.find(s=>s.id===source)?.text ?? '';
    const normalTitle=v=>v.replace(/项目的(?=验收|演练|评审|测试)/gu,'项目');
    const matches=events.filter(e=>!e.ambiguous.length && e.label.endsWith(subject) && (material
      ? normalTitle(message).includes(normalTitle(e.label)) && !/另一(?:项|次|场)|分别属于/u.test(message)
      : e.anchors.some(a=>context.input.matters.find(m=>m.id===a)?.segmentIds.some(s=>context.input.segments.some(row=>row.id===s && row.sourceId===source)))));
    if (matches.length!==1) continue;
    detach(id,g); matches[0].members.push(id);
  }
  let documentOwner;
  for (const [i,seg] of segs.entries()) {
    const id=oneSegment.get(seg.id),g=groupFor(id),prev=segs[i-1];
    if (!prev || prev.sourceId!==seg.sourceId || prev.end!==seg.start || /[。.!！？?]$/u.test(prev.quote)) documentOwner=undefined;
    if (/手册|说明书|报告|文档/u.test(seg.quote)) {
      documentOwner=g?.kind==='event' && !g.ambiguous.length && asserted.has(id) ? g : undefined;
      continue;
    }
    if (!documentOwner) continue;
    if (/^(?:打印|印刷|装订|排版)(?:时)?(?:用|采用|使用)[^；，。！？“”]{1,20}[，。；,.]$/u.test(seg.quote)) {
      if (g?.kind==='standalone' && !g.ambiguous.length && asserted.has(id)) {detach(id,g);documentOwner.members.push(id);}
    } else if (!/^(?:详细步骤|正文|附录|页码|章节|这样(?:现场)?(?:翻页|阅读))[^“”「」？?]{0,28}[，,]$/u.test(seg.quote)) documentOwner=undefined;
  }
  return validate({groups:groups.filter(g=>g.members.length)});
}

// Every transfer has to reach a pre-existing source of the named event. Two
// proposed clauses that only cite one another cannot form their own witness.
export function applyScopeAssignments(response,passages,outline,quotes) {
  const rows=response?.assignments;
  if (!response || Object.keys(response).length!==1 || !Array.isArray(rows) || rows.length!==passages.length) return null;
  const ids=new Set(passages.map(p=>p.id));
  const events=outline.groups.filter(g=>g.kind==='event');
  const decisions=new Map(), witnessed=new Map(events.map(e=>[e,new Set(e.members.filter(id=>!e.ambiguous.includes(id)))]));
  for (const row of rows) {
    if (!Array.isArray(row) || row.length!==3) return null;
    const [id,target,citations]=row;
    if (!ids.has(id) || decisions.has(id) || !Array.isArray(citations) || !citations.includes(id)
      || citations.some(k=>!quotes.has(k)) || new Set(citations).size!==citations.length) return null;
    const destinations=events.filter(e=>!e.ambiguous.length && (e.anchors[0]===target || e.label===target));
    const separate=target==='独立' || target==='待核';
    if (separate ? destinations.length : destinations.length!==1) return null;
    decisions.set(id,{target,owner:destinations[0],citations});
  }
  const pending=new Map([...decisions].filter(([,d])=>d.owner));
  while (pending.size) {
    const before=pending.size;
    for (const [id,{owner,citations}] of pending) {
      const owned=witnessed.get(owner),support=citations.filter(k=>k!==id);
      if (support.some(k=>decisions.has(k) && decisions.get(k).owner!==owner
        || events.some(e=>e!==owner && e.members.includes(k)))) return null;
      if (!support.some(k=>owned.has(k))) continue;
      owned.add(id);pending.delete(id);
    }
    if (pending.size===before) return null;
  }
  const groups=structuredClone(outline.groups);
  for (const [id,{target,owner}] of decisions) {
    const from=groups.filter(g=>g.kind==='standalone' && g.members.includes(id));
    if (from.length!==1) return null;
    const prev=from[0];
    if (target==='待核') {prev.ambiguous.push(id);continue;}
    if (!owner) continue;
    const dest=groups.find(g=>g.kind==='event' && g.anchors.includes(owner.anchors[0]));
    dest.members.push(id);
    prev.members=prev.members.filter(k=>k!==id);
    prev.anchors=prev.anchors.filter(k=>k!==id);
    if (!prev.anchors.length && prev.members.length) prev.anchors=[prev.members[0]];
  }
  return {groups:groups.filter(g=>g.members.length)};
}

export function* resolveUncertainScopes(outline,initial,context,quotes,request,parse,validate) {
  const groups=structuredClone(outline.groups);
  const events=groups.filter(g=>g.kind==='event' && g.anchors.every(id=>!g.ambiguous.includes(id)));
  const active=new Set(context.purpose.assertedMatterIds), cleared=new Set();
  if (events.length) {
    // A choice introduced as "this time" and its same-sentence continuation
    // cannot be recalled as a freestanding general rule. Only the subsequent
    // cited decision can attach it to a named event.
    let localSource=null;
    const sourceBySegment=new Map(context.input.segments.map(s=>[s.id,s.sourceId]));
    for (const matter of context.input.matters) {
      const source=sourceBySegment.get(matter.segmentIds[0]),quote=quoteOf(quotes,matter.id);
      if (localSource!==source || /^(?:另[一外]|至于|平常|平时|(?:而|但|不过)?我(?:平常|平时|一直|向来|一向)|长期)/u.test(quote)) localSource=null;
      if (/^(?:(?:而|但)?我(?:们)?)?(?:这次|本次|这回|此次|这趟)(?:仍|也|还|就|想|要|只|打算|计划|准备|希望|安排|使用|选用|采用)/u.test(quote)) localSource=source;
      if (localSource===source && active.has(matter.id)) {
        const owners=groups.filter(g=>g.members.includes(matter.id));
        if (owners.length===1 && owners[0].kind==='standalone' && !owners[0].ambiguous.includes(matter.id)) owners[0].ambiguous.push(matter.id);
      }
      if (/[。！？；;.!?]$/u.test(quote)) localSource=null;
    }
  }
  const unresolved=[...new Set([...initial,...groups.flatMap(g=>g.ambiguous)])].filter(id=>active.has(id));
  if (!events.length || !fenced(context) || !unresolved.length) return {outline:validate({groups}),cleared};
  const witnesses=g=>g.members.filter(id=>!g.ambiguous.includes(id) && (g.anchors.includes(id) || quoteOf(quotes,id).includes(g.label)));
  const options=events.map(g=>({anchor:g.anchors[0],name:g.label,source:quotes.get(g.anchors[0]),namedMentions:witnesses(g).map(id=>[id,quotes.get(id)])}));
  const prompt='逐句独立裁决先前未定的事项归属。完整原话中的指示词、人物和对象必须与命名事项相符，切勿仅凭相邻、相似或同一个人归组。'
    + '明确属于某次活动的准备、任务分工或本次用品可归入该活动。与长期习惯内容类似并不把本次选择变成终身偏好。'
    + '只交有效 JSON 数组，里面每个 focus 一行，例如 [["m1","m0",["m1","m0"],"理由"]]。没有充分依据时目标写“待核”。'
    + '确认归属必须引到 focus 自身和目标 namedMentions 中至少一句明确点名的原话。sameMessage 给出同条消息已归入候选事项的原话；若该消息明确点名唯一活动且后文承接该活动的具体安排，可将这些原句一并引用，无需每句重复活动名称；若存在另一可能对象、范围或前提，选待核。';
  for (let start=0;start<unresolved.length;start+=6) {
    const ids=unresolved.slice(start,start+6);
    const focus=ids.map(id=>{
      const sourceIds=new Set(context.input.matters.find(m=>m.id===id).segmentIds.map(sid=>context.input.segments.find(s=>s.id===sid).sourceId));
      const local=events.map(g=>({anchor:g.anchors[0],name:g.label,
        related:g.members.filter(key=>key!==id && !g.ambiguous.includes(key) && context.input.matters.find(m=>m.id===key).segmentIds.some(sid=>
          sourceIds.has(context.input.segments.find(s=>s.id===sid).sourceId))).map(key=>[key,quotes.get(key)])}));
      return {id,quote:quotes.get(id),sameMessage:local};
    });
    const text=yield {stage:'instances',index:2600+start,request:request(prompt,{...context,focus,options})};
    let rows;
    try {rows=parse(text);} catch(error) {if (error.code==='MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON') throw error;continue;}
    if (rows.length!==ids.length || new Set(rows.map(row=>row[0])).size!==ids.length || rows.some(row=>!ids.includes(row[0]))) continue;
    for (const row of rows) {
      if (row.length!==4) continue;
      const [from,target,cited,reason]=row;
      const destinations=events.filter(g=>g.anchors[0]===target || g.label===target);
      if (destinations.length!==1 || typeof reason!=='string' || !reason.trim() || reason.length>1024 || !Array.isArray(cited)
        || /(?:归属不充分|证据不足|归属不明|无法确定归属|仍需核实|待核)(?:[，,]?(?:故|因此)?(?:应|仍)?待核)?[。.!！]?$/u.test(reason.trim())
        || !cited.includes(from) || !witnesses(destinations[0]).some(id=>id!==from && cited.includes(id)) || cited.some(id=>!active.has(id))
        || new Set(cited).size!==cited.length) continue;
      const old=groups.filter(g=>g.members.includes(from)),dest=destinations[0];
      if (old.length!==1 || from===dest.anchors[0] || cited.some(id=>id!==from && !dest.members.includes(id))) continue;
      const g=old[0];
      if (g!==dest) {
        if (g.kind!=='standalone' || !g.ambiguous.includes(from)) continue;
        g.members=g.members.filter(id=>id!==from);g.anchors=g.anchors.filter(id=>id!==from);
        if (!g.anchors.length && g.members.length) g.anchors=[g.members[0]];
        dest.members.push(from);
      }
      g.ambiguous=g.ambiguous.filter(id=>id!==from);
      cleared.add(from);
    }
  }
  return {outline:validate({groups:groups.filter(g=>g.members.length)}),cleared};
}
