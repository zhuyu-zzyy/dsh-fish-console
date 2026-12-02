// Keep the source's owner and role with the value. A calendar date, an
// event window and the availability of a resource have different truth conditions.
const clock=/(?:(?:[上下午早晚凌晨中午]{1,2})?(?:\d{1,2}[:：]\d{2}|[零〇一二两三四五六七八九十\d]{1,3}[点时](?:[零一二两三四五六七八九十\d]{1,3}分|半|整)?))/.source;
const range=new RegExp('('+clock+'\\s*(?:(?:进行|持续|延续)?(?:到|至)|[—–~-])\\s*'+clock+')','u');
const calendar=/(?:\d{4}年)?(?:[\d一二三四五六七八九十]{1,3})月[\d一二三四五六七八九十廿]{1,3}[号日]/u;
const subjectText=/^[\p{L}\p{N}·-]{1,36}$/u;
const modality=/(?:取消|并非|并不|没有|不会|尚未|不再|不可|不能|未能|未确认|若|假如|假设|如果|原定|此前|可能|暂定|拟定|比如|例如|[？?“”「」])/u;
const conditional=/只有|才(?:可|能)|除非|仅当|最迟|截至|之前必须|之后才|有效期|有效至/u;
const hasOwner=(prefix,name)=>!!name && (prefix.includes(name) ||
  name.length>=2 && prefix.includes(name.slice(-2)) && /活动|演练|小聚|合奏|会议|验收|课程|排练|测试|联调|展览|试飞/u.test(name.slice(-2)));
const temporal=(type,owner,slot,value,status,evidence)=>({type,owner,slot,value,status,evidence});
function availability(q) {
  const m=/^(?:另外|此外|而且|而|但)?([\p{L}\p{N}·-]{1,30}?)(?:已经确认|已确认|确认|目前|仅|的)?(?:可用|可借用|可借|空闲|开放)(?:的)?(?:时段|时间段|时间窗口|时间|窗口)/u.exec(q);
  return m && subjectText.test(m[1]) ? m[1] : null;
}
export function classifySchedule(quote,name='',id='') {
  const window=range.exec(quote),day=calendar.exec(quote),resource=availability(quote);
  const before=quote.slice(0,window?.index??quote.length);
  if(resource && window && !modality.test(before)) return temporal('resource_availability',resource,'resource_availability',window[1],'known',[id]);
  if(window && !modality.test(before)) {
    if(/(?:有效期|有效时段)/u.test(before)) return temporal('validity',null,'validity_period',window[1],'known',[id]);
    if(/(?:每次|每天|每日|每堂|每节)/u.test(before)) return temporal('recurring','@','daily_time_range',window[1],'known',[id]);
    if(hasOwner(before,name) || /^(?:当天|当日|本次|此次)?(?:正式)?(?:演练|会议|活动|合奏|小聚|课程|演出|比赛|展览)(?:的)?(?:正式)?(?:当天|当日)?(?:时间窗口|时段|时间|定在|安排在|从)/u.test(before))
      return temporal('event_window','@','event_time_range',window[1],'known',[id]);
    const child=/^([\p{L}\p{N}·-]{2,24}?)(?:的)?(?:执行时段|操作时段|办理时段|作业窗口|执行窗口)/u.exec(before);
    if(child) return temporal('task_window',child[1],'task_execution_window',window[1],'known',[id]);
  }
  if(day && !modality.test(quote.slice(0,day.index)) && !/记录|文本|笔记|消息|补记|签字页/u.test(quote.slice(0,day.index))) {
    if(/截止|最迟|期限/u.test(quote.slice(0,day.index))) return temporal('deadline','@','end_date',day[0],'known',[id]);
    const prefix=quote.slice(0,day.index);
    const tail=name && prefix.includes(name) ? prefix.slice(prefix.indexOf(name)+name.length) : '';
    const milestone=/^(?:的)?(验收|交付|送审|复核|签署|封样|交接|试运行)(?:的)?日期/u.exec(tail);
    if(milestone) return temporal('milestone',milestone[1],'milestone_date',day[0],'known',[id]);
    if(hasOwner(quote.slice(0,day.index),name) || /(?:举办日|举办日期|活动日期|演练日期|开始日期|开课日期)/u.test(quote.slice(0,day.index)))
      return temporal('event_date','@','start_date',day[0],'known',[id]);
  }
  return null;
}
export function eventSchedule(group,quotes,input) {
  if(group.kind!=='event' || group.ambiguous?.length) return [];
  const cells=[];
  const segments=new Map(input.segments.map(s=>[s.id,s]));
  const matters=new Map(input.matters.map(m=>[m.id,m.segmentIds.map(k=>segments.get(k))]));
  for(const id of group.asserted) {
    const q=quotes.get(id),cell=classifySchedule(q,group.label,id);
    if(cell) {cells.push(cell);continue;}
    if(!/^(?:具体|正式|活动的具体)(?:时段|时间窗口)(?:仍|还|尚)?(?:待|有待|要等)[^。？；]{0,20}(?:确认|核实)[。；，,！.]?$/u.test(q)) continue;
    const previous='m'+(Number(id.slice(1))-1),a=matters.get(previous)?.at(-1),b=matters.get(id)?.[0];
    if(a && b && a.sourceId===b.sourceId && a.end===b.start && group.asserted.includes(previous) && hasOwner(quotes.get(previous),group.label))
      cells.push(temporal('event_window','@','event_time_range',null,'pending_confirmation',[previous,id]));
  }
  return cells;
}
export function scheduleConstraint(row,cells,quotes) {
  if(!cells?.length) return null;
  const [, ,ids,facets,links]=row;
  const byId=id=>cells.find(c=>c.evidence.at(-1)===id);
  for(const id of facets.time??[]) {
    const c=byId(id);
    if(c && ['resource_availability','task_window','validity','event_date','milestone','deadline'].includes(c.type)) return 'different_time_owner_or_attribute';
  }
  for(const id of facets.date??[]) {
    const c=byId(id);
    if(c && !['event_date','milestone','deadline'].includes(c.type)) return 'different_date_attribute';
  }
  for(const [from,to,kind] of links) {
    const a=byId(from),b=byId(to);
    if(kind==='adoption') {
      // A literal time and an explicit explanation of what that time denotes
      // cannot establish acceptance of somebody's suggestion in either direction.
      const gloss=a ? quotes.get(to) : b ? quotes.get(from) : '';
      if(/^(?:这|该|上述|前述)(?:段|一段|个)(?:时间|时段)?(?:是|指|说的是)[^，。；！？]{1,28}(?:时段|时间|窗口)[，。；.!！]?$/u.test(gloss) &&
        !/(?:建议|提议|采纳|同意|按照|提议者|[“「？?])/u.test(quotes.get(from)+quotes.get(to))) return 'time_scope_is_not_adoption';
    }
    if(!a || !b || a.slot===b.slot || conditional.test(quotes.get(from))) continue;
    if(kind==='qualification' || kind==='correction') return 'incompatible_temporal_relation';
  }
  return null;
}
export function temporalClaimIssue(scope,claim,decision) {
  if(!['time','supersedes'].includes(claim.fields[0])) return null;
  const [,subject,slot,status,value]=claim.fields;
  if(claim.fields[0]==='time' && status==='known' && typeof value==='string' &&
    /^(?:仍|继续|将)?(?:沿用|按(?:照)?前|同前|照旧|前述|前条|先前的安排|原安排|待确认|待定)/u.test(value) && !calendar.test(value) && !range.test(value))
    return 'reference_is_not_time_value';
  const cells=eventSchedule({kind:'event',label:scope.ownerName,asserted:scope.clauses.map(c=>c.id)},new Map(scope.clauses.map(c=>[c.id,c.quote])),{segments:[],matters:[]});
  if(claim.fields[0]==='time' && status==='known' && value && scope.clauses.some(c=>decision.evidence.includes(c.id) && c.quote.includes(value) && /(?:暂定|拟定|暂拟)[^。；]{0,12}$/u.test(c.quote.slice(0,c.quote.indexOf(value))))) return 'tentative_schedule';
  const cited=cells.filter(c=>decision.evidence.includes(c.evidence.at(-1)) && value!==null && (c.value===value || c.value?.includes(value)));
  if(cited.some(c=>c.owner===subject && c.slot===slot)) return null;
  if(cited.some(c=>c.owner!==subject || c.slot!==slot)) return 'time_owner_or_attribute_mismatch';
  return null;
}
