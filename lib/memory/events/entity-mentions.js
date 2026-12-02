// Local offsets are in the original JS string (UTF-16), as in event_sources.
// Display names are never passed off as literal source spans.
const conditional=/^(?:只有|必须|需要|须等)[^。！？；]{1,130}?(?:才(?:允许|能|可以|准予|会|可)|方可)([^，。！？；]{1,24})[。，；！.]?$/u;
const unique=(text,part)=>text.indexOf(part)>=0 && text.indexOf(part)===text.lastIndexOf(part);
function span(input,id,part) {
  const matter=input.matters.find(m=>m.id===id);
  for(const key of matter?.segmentIds??[]) {
    const seg=input.segments.find(s=>s.id===key);
    if(!seg || !unique(seg.quote,part)) continue;
    const start=seg.start+seg.quote.indexOf(part),end=start+part.length;
    const source=input.sources.find(s=>s.id===seg.sourceId);
    if(source?.text.slice(start,end)===part) return {matter:id,source:source.id,start,end,quote:part};
  }
  return null;
}
export function resolveDerivedName(context,anchor,label,members,original) {
  if(typeof label!=='string' || label.length>80 || !context.purpose.assertedMatterIds.includes(anchor)) return null;
  const quote=original.get(anchor);
  if(!quote) return null;
  for(let cut=label.length-2;cut>=2;cut--) {
    const subject=label.slice(0,cut),action=label.slice(cut);
    if(!/^[\p{L}\p{N}·-]+$/u.test(subject+action) || !quote.startsWith(subject)) continue;
    const tail=quote.slice(subject.length), local=conditional.exec(tail);
    let target;
    if(local?.[1]===action) target=anchor;
    // A separate line may explicitly repeat the subject before its condition.
    // It must be the next eligible matter, with the same speaker and no gap.
    if(!target && !context.input.window?.boundaryIncomplete && /^(?:的安排|这个事项)?[。：:]$/u.test(tail)) {
      const next='m'+(Number(anchor.slice(1))+1),q=original.get(next);
      if(members.includes(next) && context.purpose.assertedMatterIds.includes(next) && q?.startsWith(subject) && conditional.exec(q.slice(subject.length))?.[1]===action) target=next;
    }
    if(!target) continue;
    const mentions=[span(context.input,anchor,subject),span(context.input,target,action)];
    if(mentions.some(s=>!s)) continue;
    const speakers=mentions.map(m=>context.input.sources.find(s=>s.id===m.source)?.speaker);
    if(!speakers[0] || speakers[0]!==speakers[1]) continue;
    return {anchor,literalName:subject,canonicalName:label,nameType:'derived',mentions};
  }
  return null;
}
