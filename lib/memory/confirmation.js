// Confirmations accept a small personal-domain grammar. The object, duration
// and routine may be composed; a free-text label cannot attest to an activity.
export const categoryNames={communication:'沟通偏好',food:'饮食偏好',hobby:'兴趣爱好',habit:'生活习惯',preference:'个人偏好'};
export const deletionNotice='已删除该条全局记忆，后续不会再通过全局记忆使用它。本次操作不会删除原始聊天记录。';
const material='(?:橡皮|软木|胡桃木|桦木|枫木|木|竹|纸|布|棉线|毛线|丝线|陶泥|黏土|毛毡|亚麻)';
const design='(?:花叶|花瓣|树叶|几何|条纹|方形|圆形|小型|立体|拼色|素色)';
const craft=new RegExp('^(?:雕刻|刻|折|编织|编|拼装|拼|制作|做|缝制|钩织)(?:'+material+design+'?|'+design+material+'?|'+material+'|'+design+')?(?:印章|章|书签|纸鹤|纸花|杯垫|模型|灯笼|挂饰|小包|手链)$','u');
const art=/^(?:画|绘制)(?:水彩|铅笔|钢笔|炭笔|彩铅)?(?:风景|花草|静物|速写|肖像|小动物)(?:画|速写)?$|^(?:吹|弹|拉|练习)(?:陶笛|口琴|长笛|吉他|古琴|小提琴|尤克里里)$|^(?:填|解|做)(?:纵横|数字|逻辑|图形)?(?:字谜|拼图|数独|谜题)$/u;
const routine=/^(?:睡前|睡觉前|起床后|醒来后|饭后|晚饭后|早餐后|洗漱后|每天早晨|每天晚上)(?:会|要|都)?(.+)$/u;
const amount=/^(?:[1-9]\d?|[一二两三四五六七八九十]{1,3})(?:分钟|页|行|格|遍|首|幅|个)$/u;
const reading=/^(?:读|看)(?:纸质书|散文|诗集|诗歌|小说|绘本|书)$/u;
const food=/^(?:(?:喝|吃)(?:无糖|微甜|温热|常温|冰|温|凉|少糖)?(?:燕麦奶|豆奶|豆浆|牛奶|花茶|绿茶|乌龙茶|红茶|咖啡|酸奶|面条|米饭|水果|饺子)|(?:带点|偏|微|稍带)(?:酸|甜|辣|苦|咸)(?:味|味儿)?(?:的食物|的口味|的)?|(?:低盐|清淡|少油|微辣)的(?:食物|口味))$/u;
const communication=/^(?:尽量|最好)?(?:先|优先)?(?:用|看|读|发)(?:文字|短消息|文字消息|语音消息)(?:再(?:回|回复)|沟通|交流)?$|^(?:把字|把文字|把消息)(?:读完|看完)再(?:回|回复)$/u;
const timedActivity=s=>{
  if(art.test(s)||craft.test(s)||reading.test(s)||/^(?:散步|喝温水|写日记|伸展|拉伸)$/u.test(s))return true;
  const m=/^(读|看|写|练习|弹|填|画|吹|拉)([\d一二两三四五六七八九十]+(?:分钟|页|行|格|遍|首|幅|个))(.+)$/u.exec(s);
  return !!m&&amount.test(m[2])&&(reading.test(m[1]+m[3])||art.test(m[1]+m[3])||m[1]+m[3]==='写日记');
};
export function personalValue(text,known){
  if(typeof text!=='string'||text.length<2||text.length>42)return null;
  if(known.has(text))return {kind:known.get(text),value:text};
  if(food.test(text))return {kind:'food',value:text};
  if(communication.test(text))return {kind:'communication',value:text};
  const habit=routine.exec(text);
  if(habit&&timedActivity(habit[1]))return {kind:'habit',value:text};
  if(craft.test(text)||art.test(text)||reading.test(text))return {kind:'hobby',value:text};
  return null;
}
const save=/^(?:(?:请|麻烦)?(?:帮我|替我)?(?:记住|记下来|记下|保存)(?:(?:这条|我的|一条)(?:个人)?(?:陪伴)?(?:记忆|偏好))?)[，,：:、\s]*/u;
const ending=/[。！!]\s*$/u;
const cancel=/^(?:取消(?:保存|修改|更新|删除|记忆)?|不保存|不要保存|别记了|不要记了)$/u;
const yes=/^确认(?:保存|修改|更新|删除|记忆)?$/u;
const refuse=/不要记|别记|别存|不保存|不要保存|不用记|不许记|(?:仅限|只用|只在本次|只限)|临时|暂时|今天|这次|假设|假如|如果|虚构|扮演|猜测|也许|转述|听说|[？?]/u;
const work=/^[\p{Script=Han}A-Za-z0-9]{1,24}(?:由|归)[\p{Script=Han}]{2,8}(?:负责|执行|核对)$/u;
const own=/^我(?:自己|本人)?(?:一直|平时|通常|长期|一向|特别|很|比较)?(?:喜欢|偏爱|偏好|习惯|的爱好是|的兴趣是|的习惯是)(.+)$/u;
const unquote=s=>s.replace(/^“([^”]+)”$/u,'$1').replace(/^「([^」]+)」$/u,'$1').trim();
const kinds = new Map(['hobby','habit','food','communication'].map(k=>[categoryNames[k],k]));
const recordId = /^[a-f0-9]{64}$/u;
export function queryOf(raw){
  const text=raw.trim().replace(/[。！？!?]$/u,'');
  if(/^(?:我的全局记忆|查看(?:我的)?(?:全部|全局)记忆)$/u.test(text))return {kind:'all'};
  const category=/^查看(?:我的)?(.+)$/u.exec(text);
  if(category && kinds.has(category[1]))return {kind:kinds.get(category[1])};
  const item=/^查看记忆(来源)?\s+(\S+)$/u.exec(text);
  if(item)return {kind:'all',id:item[2],source:!!item[1],invalid:!recordId.test(item[2])};
  return null;
}
export function commandType(raw){
  if(typeof raw!=='string')return null;
  const text=raw.trim().replace(ending,'');
  if(queryOf(raw))return 'query';
  if(/^确认(?:保存|修改|删除)(?:\s|$)/u.test(text))return 'confirm';
  if(/^(?:新增|修改|删除)记忆/u.test(text))return 'request';
  if(cancel.test(text))return 'cancel';
  if(yes.test(text))return 'confirm';
  if(save.test(text)||/^(?:以后和我聊天时[，,]|(?:把|将)(?:之前关于|我的|“)|(?:删除|忘掉|更正|更新)(?:记忆|偏好)|我.{1,80}[，,](?:请)?更新(?:一下)?记忆)/u.test(text)||
    /^(?:把|将).{2,70}(?:改成|改为|的偏好删掉|的偏好删除)/u.test(text)||
    /(?:帮我|替我)(?:记住|记下|保存)|(?:保存|写入)(?:到|为)(?:我的|全局|长期|个人)*(?:偏好|记忆)/u.test(text))return 'request';
  if(/(?:你(?:还)?记得我(?:的|喜欢|以前|平时|有|保存)|(?:记忆库|全局记忆|长期记忆).{0,12}(?:有|查|存)|(?:存|保存|记录)过.{0,16}[吗么？?])/u.test(text))return 'not_queried';
  return null;
}
export function confirmationAction(raw,known){
  const text=raw.trim().replace(ending,'');
  if(text.length>300||refuse.test(text))return null;
  if(/^(?:新增|修改|删除)记忆/u.test(text)){
    const parts=text.split(/\s+/u),verb=parts.shift();
    const id=verb==='新增记忆'?null:parts.shift();
    if(verb!=='新增记忆'&&!recordId.test(id??''))return null;
    if(verb==='删除记忆')return parts.length?null:{op:'remove',id,items:[]};
    if(parts.length!==2||!kinds.has(parts[0]))return null;
    const quote=parts[1],item=personalValue(quote,known);
    if(!item||item.kind!==kinds.get(parts[0]))return null;
    return {op:verb==='新增记忆'?'add':'replace',id,items:[{...item,quote,offset:raw.lastIndexOf(quote)}]};
  }
  const tail=text.replace(save,'');
  const offsetOf=s=>raw.indexOf(s);
  if(tail===text){
    const changed=/^(?:把|将)(.{1,52}?)(?:改成|改为)(.{2,52})$/u.exec(text);
    const deleted=/^(?:把|将)(?:之前关于|我的)?(.{2,52}?)(?:的偏好|的记忆)(?:删除|删掉|忘掉)$/u.exec(text)||
      /^我(?:已经)?不再?喜欢(.{2,52}?)了?[，,](?:请)?更新(?:一下)?记忆$/u.exec(text);
    if(changed||deleted){
      const old=unquote((changed??deleted)[1]);
      const prior=personalValue(old,known)??(/^[喝吃]/u.test(old)&&known.has(old.slice(1))?{value:old.slice(1)}:null);
      if(!prior)return null;
      const alias=/^[喝吃]/u.test(old)&&known.get(old.slice(1))==='food'?old.slice(1):null;
      if(deleted)return {op:'remove',old:prior.value,alias,items:[]};
      const quote=unquote(changed[2]),next=personalValue(quote,known);
      if(!next||quote===prior.value)return null;
      return {op:'replace',old:prior.value,alias,items:[{...next,quote,offset:raw.lastIndexOf(quote)}]};
    }
    const talk=/^以后和我聊天时[，,]\s*(.+)$/u.exec(text);
    const item=talk&&personalValue(talk[1],known);
    return item?.kind==='communication'?{op:'add',items:[{...item,quote:talk[1],offset:offsetOf(talk[1])}]}:null;
  }
  const segments=Array.from(tail.matchAll(/[^，,。；;！!\n]+/gu));
  if(!segments.length||segments.length>4)return null;
  const unique=new Set(),items=[];
  for(const segment of segments){
    const clause=segment[0].trim();
    if(work.test(clause))continue;
    const match=own.exec(clause);
    if(!match)return null;
    const item=personalValue(match[1],known);
    if(!item||unique.has(item.value))return null;
    unique.add(item.value);
    items.push({...item,quote:match[1],offset:raw.indexOf(tail)+segment.index+segment[0].indexOf(match[1],segment[0].indexOf(clause)+clause.length-match[1].length)});
  }
  return items.length?{op:'add',items}:null;
}

export function draftMessage(action,token,target){
  const items=action.items.map(r=>categoryNames[r.kind]+' · '+r.value).join('\n');
  const content=action.op==='remove'?'要删除的偏好 · '+target:action.op==='replace'?'原偏好 · '+target+'\n改为 '+items:items;
  return content+'\n尚未提交。使用范围为同一用户和空间的已授权陪伴会话。\n回复“确认'+({add:'保存',remove:'删除',replace:'修改'}[action.op])+' '+token+'”提交，或回复“取消”。';
}

export const conversationGuidance='自然回答当前问题。只有系统的操作回执才能告知用户本次已保存、修改或删除。普通聊天不要主动承诺记住或自动想起。用户询问如何长期保留时，可以说明在已授权的私聊里提出个人偏好，核对预览、回复带草稿编号的确认命令并看到成功回执后，可在其他已授权私聊明确查询。';
const confirmationHelp='这次尚未查询全局记忆。可在已授权私聊发送“我的全局记忆”查看已确认的记录。';
const modelPromise=/(?:我(?:这边)?(?:来|再|会|能|可以|一定|都|就|帮你|替你|给你|把这[些个条]?|已经|已|刚刚|也|都会|会一直|已经帮你)*|下次.{0,4})(?:记住(?:了|的|你|它)|记(?:下来|下了|上|好了|进)|牢记)|(?:以后|每次|下次).{0,12}(?:一定|都[会能]|自动)(?:想起|记得|记住)|\bI(?:['’]ll| will| have|['’]ve) (?:always |automatically )?(?:remember|saved (?:this|your preference))/iu;
const modelReceipt=/(?:已经?|刚刚|成功)(?:帮你|替你|为你)?(?:保存|存入|写入|删除|更新|撤销)(?:了)?(?:[这那条项个份的你我\s]*(?:全局|长期|个人|陪伴)?(?:记忆|偏好|爱好|习惯)|[至到](?:了)?(?:全局|长期|记忆))|^(?:好的[，,]\s*)?(?:已(?:经)?(?:保存|记录|删除|更新|撤销)|(?:保存|删除|更新)成功)[了啦哦！!。.\s]*$/u;

// Buffer a sentence through its punctuation so a split model claim cannot briefly appear on screen.
// Use the same wording for visible deltas and for the completed native assistant message.
export function presentDialogue(){
  const blocks=new Map();
  let explained=false;
  function visible(sentence){
    const clauses=sentence.split(/(?<=[，,；;])/u);
    const at=clauses.findIndex(c=>modelPromise.test(c)||modelReceipt.test(c.trim())||/(?:没有|没|尚未|还没|从未|并未|未曾)(?:被|帮你|为你|找到|查到|看到|给你)?(?:保存|存过|记录过|存入)|(?:还需|需要)(?:要)?你确认.{0,8}(?:保存|记住)|(?:数据库|记忆库).{0,12}(?:失败|为空|没有|出错)|(?:记忆|偏好).{0,6}(?:已保存|已删除|没存|未保存)/u.test(c));
    if(at<0&&!modelReceipt.test(sentence.trim()))return sentence;
    const introductory=/^\s*(?:如果|比如|例如|要不|方便|若|倘若|你愿意|如果你想)/u.test(sentence);
    const prefix=at>0&&!introductory?clauses.slice(0,at).join('').trimEnd().replace(/[，,；;]$/u,'。'):'';
    const help=explained?'':confirmationHelp;
    explained=true;
    return prefix+help;
  }
  return chunk=>{
    if(chunk.type==='block-start'&&chunk.blockType==='text')blocks.set(chunk.index,{tail:'',shown:''});
    const b=blocks.get(chunk.index);
    if(!b)return [chunk];
    let text='';
    if(chunk.type==='text-delta'){
      b.tail+=chunk.text;
      const end=b.tail.search(/[。！？!?\n][^。！？!?\n]*$/u);
      if(end<0)return [];
      text=b.tail.slice(0,end+1);b.tail=b.tail.slice(end+1);
    }else if(chunk.type==='block-end'&&chunk.block?.type==='text'){
      text=b.tail;
      if(!b.shown&&!text)text=chunk.block.text;
    }else return [chunk];
    const part=(text.match(/[^。！？!?\n]*[。！？!?\n]|[^。！？!?\n]+$/gu)??[]).map(visible).join('');
    b.shown+=part;
    const result=part?[{type:'text-delta',index:chunk.index,text:part}]:[];
    if(chunk.type==='block-end'){
      result.push({...chunk,block:{...chunk.block,text:b.shown}});
      blocks.delete(chunk.index);
    }
    return result;
  };
}
