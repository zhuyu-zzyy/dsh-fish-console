// An explicit source-local opt-out is a constraint on recall, including use
// as context for another item. It never edits the original conversation.
const fictionFrame=/^(?:[^。！？“”「」]{0,36}(?:纯虚构|完全虚构|虚构.{0,8}(?:练习|故事)|写作练习))[^。！？]{0,36}[：:]/u;
const wholeOptOut=/(?:^|[。；，,;！!])(?:请)?(?:不用|不要|不必|无需|别|请勿)(?:再)?(?:为我)?(?:保留|留存|保存|记下|记录)(?:任何|这段|这条|这次|上述|任何相关的)?(?:长期|工作|陪伴)?记忆[。.!！]?$/u;
const scopedOptOut=/(?:不要|别|不得)(?:作为|存入|写入)(?:长期|工作|陪伴)?记忆(?:保存)?[。.!！]?$|(?:不要|别)(?:把|将)[^。！？“”「」]{1,48}(?:当成|记录成|记作|保存成)我的[^。！？“”「」]{1,25}(?:偏好|安排|资料|事实)[。.!！]?$/u;
const explicitMessage=/([。；，,;！!]|^)(?:请)?(?:不要|别|请勿)(?:把|将)(?:这整段对话|整条消息|以上所有内容|本条消息的全部内容)(?:写入|存入|保存到|保存为|记作)(?:长期|工作|陪伴)?记忆[。.!！]?$/u;
const realitySwitch=/(?:另外|另有|不过|但是|但)[^。；！？]{0,9}(?:真实|现实中|请记住|单独保存)|除了.{1,16}以外/u;
export function optedOutMatters(input) {
  const ids=new Set(),segments=new Map(input.segments.map(s=>[s.id,s]));
  for (const src of input.sources) {
    const text=src.text.trim();
    const entire=explicitMessage.test(text);
    if (!entire && (!fictionFrame.test(text) || (!wholeOptOut.test(text) && !scopedOptOut.test(text)))) continue;
    const switchIndex=entire ? undefined : realitySwitch.exec(src.text)?.index;
    for (const matter of input.matters) {
      const parts=matter.segmentIds.map(id=>segments.get(id));
      if (!parts.every(s=>s?.sourceId===src.id)) continue;
      const beforeSwitch=switchIndex===undefined || parts.every(s=>s.end<=switchIndex);
      if (beforeSwitch || parts.every(s=>wholeOptOut.test(s.quote) || scopedOptOut.test(s.quote))) ids.add(matter.id);
    }
  }
  return ids;
}
