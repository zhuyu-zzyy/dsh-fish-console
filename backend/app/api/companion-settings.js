"use strict";
let companionConfig,screenConfig,previewId,screenTimeout;
const coLabels={pending:"待执行",reasoning:"推理中",dispatching:"正在投递",pet_pending:"等待桌宠显示",waiting:"等待本人回复",answered:"已关联本人回复",expired:"等待已超时",closed:"已结束等待",cancelled:"已取消",skipped:"已跳过",failed:"失败",unknown:"投递结果待核实",not_started:"未开启等待",legacy_unverified:"历史标记为已回复，缺少关联消息"};
const tgtName={smart:"智能选择",pet:"本机桌宠",qq:"本人 QQ"};
const deliveryLabels={not_sent:"未投递",in_progress:"正在确认投递",captioned:"桌宠已显示字幕",qq_accepted:"腾讯已接受",rejected:"腾讯拒绝",unknown:"结果待核实"};
function companionDetails(t){
 const lines=[tgtName[t.target]+" · "+(t.run_id?"运行 #"+t.run_id:"待生成"),"任务 "+t.id,
   "投递状态 · "+deliveryLabels[t.delivery_status],"交互状态 · "+coLabels[t.interaction_status]];
 if(t.interaction_status==="not_started")lines.push("执行状态 · "+coLabels[t.state]);
 if(t.dispatched)lines.push("投递时间 · "+new Date(t.dispatched).toLocaleString());
 if(t.message_id)lines.push("发出消息 #"+t.message_id);
 if(t.expires_at)lines.push("等待截止 · "+new Date(t.expires_at).toLocaleString());
 if(t.reply_message_id)lines.push("关联回复 · "+tgtName[t.reply_channel]+" · 消息 #"+t.reply_message_id);
 if(t.state==="waiting"&&t.target==="pet")lines.push("在桌宠的「回复这条问候」中发送即可回应。也可以手动结束等待，或等候到期。");
 if(t.error)lines.push("原因 · "+(t.error==="reply_timeout"?"等待时间已到":t.error));
 if(t.receipt?.http_status)lines.push("HTTP "+t.receipt.http_status);
 if(t.receipt?.trace_id)lines.push("腾讯追踪号 · "+t.receipt.trace_id);
 if(t.receipt?.outbound_id)lines.push("QQ 消息编号 · "+t.receipt.outbound_id);
 return lines.join("\n");
}
function cancellable(t){return t&&["pending","reasoning","pet_pending"].includes(t.state)}
function closable(t){return t&&["waiting","unknown"].includes(t.state)}
let cognitionState, cognitionLoad = 0;
function renderCognitionTarget(){
 const select=el("cogTarget"), target=cognitionState?.targets.find(t=>t.target===select.value);
 const list=el("cogMemories"); list.replaceChildren();
 for(const item of cognitionState?.memories||[]){
   const label=document.createElement("label"), box=document.createElement("input");
   box.type="checkbox"; box.value=item.id; box.dataset.version=item.version;
   box.checked=target?.memories[item.id]===item.version;
   label.append(box,document.createTextNode(" "+item.value));list.append(label);
 }
 if(!list.children.length)list.textContent="暂无获准召回的确认记忆。";
 const greeting=target?.target.startsWith("greeting:");
 el("cogTopicRow").hidden=!greeting;
 options("cogTopic",[["","不使用话题前文"],...(cognitionState?.topics||[]).map(id=>[id,"话题 "+id])],target?.topic_id||"");
 el("cogMoodRow").hidden=!target||greeting&&!target.topic_id;
 el("cogMood").checked=!!target?.mood;el("cogSave").disabled=!target;
}
function renderCognition(data){
 cognitionState=data;
 const select=el("cogTarget");
 options("cogTarget",data.targets.map(t=>[t.target,t.target==="greeting:qq"?"本人 QQ 问候":t.target==="greeting:pet"?"本机桌宠问候":"话题 "+t.target.slice(6)]),select.value);
 renderCognitionTarget();
}
async function loadCognition(){
 const request=++cognitionLoad;
 const data=await api("/companion/cognition");
 if(request===cognitionLoad && el("cognitionPanel").open)renderCognition(data);
}
listen("cognitionPanel","toggle",async()=>{
 if(el("cognitionPanel").open)await loadCognition();
 else{cognitionLoad++;cognitionState=null;el("cogMemories").replaceChildren();el("cogStatus").textContent="";el("cogSave").disabled=true;}
});
listen("cogTarget","change",()=>{el("cogStatus").textContent="";renderCognitionTarget();});
listen("cogTopic","change",()=>{el("cogMoodRow").hidden=!el("cogTopic").value;if(el("cogMoodRow").hidden)el("cogMood").checked=false;});
listen("cogSave","click",async()=>{
 const target=cognitionState?.targets.find(t=>t.target===el("cogTarget").value);if(!target)return;
 const memories=Object.fromEntries([...el("cogMemories").querySelectorAll("input:checked")].map(box=>[box.value,Number(box.dataset.version)]));
 if(!confirm("保存这个用途的记忆和心情授权？修改即时生效。"))return;
 const body={scope:cognitionState.scope,target:target.target,revision:target.revision,memories,topic_id:target.target.startsWith("greeting:")?(el("cogTopic").value||null):null,mood:!el("cogMoodRow").hidden&&el("cogMood").checked};
 try{await api("/companion/cognition","PUT",body);await loadCognition();el("cogStatus").textContent="已保存用途授权。";}
 catch(e){await loadCognition();throw e;}
});
let budgetRequest=0;
async function showBudget(){
 const request=++budgetRequest;
 const result=await api("/companion/context-budget","POST",{purpose:el("budgetPurpose").value,input_limit:Number(el("budgetLimit").value)});
 if(request!==budgetRequest)return;
 const caps=result.source_caps;
 el("budgetResult").textContent="输入上限 "+result.input_cap+" Token · 输出预留 "+result.output_reserve+" · 安全余量 "+result.safety_margin+
   "。历史 ≤ "+caps.history+"，记忆 ≤ "+caps.memory+"，任务状态 ≤ "+caps.task_state+"，情绪 ≤ "+caps.emotion+"。";
}
listen("budgetPanel","toggle",async()=>{if(el("budgetPanel").open)await showBudget();});
listen("budgetPurpose","change",showBudget);listen("budgetLimit","change",showBudget);
let sharingState;
function showSharingCommand(){
 const id=el("sharingTopics").value;
 el("sharingCommand").textContent=id?"续聊 "+id+" 你的回复":"还没有共享话题。";
}
function renderSharing(s){
 sharingState=s;
 el("sharingState").textContent=!s.available?"请先绑定本人 QQ 私聊。":s.enabled?"已授权本人 QQ 与本机桌宠共享选中的话题。":"跨渠道共享已关闭。";
 el("sharingToggle").disabled=!s.available;el("sharingToggle").textContent=s.enabled?"撤销共享":"开启共享";
 el("sharingHelp").hidden=!s.enabled;
 options("sharingTopics",s.topics.map(t=>[t.id,tgtName[t.origin]+(t.question_id?"问候 #"+t.question_id:"话题")+" · "+t.id]),null);
 showSharingCommand();
}
listen("sharingTopics","change",showSharingCommand);
listen("sharingToggle","click",async()=>{
 const s=sharingState;
 if(!s || !s.available)return;
 if(!s.enabled && !confirm("允许当前绑定的本人 QQ 和本机桌宠在选中话题时，将近期话题内容发送给模型？"))return;
 el("sharingToggle").disabled=true;
 try{renderSharing(await api("/companion/sharing","PUT",{conversation:s.conversation,scope:s.scope,revision:s.revision,enabled:!s.enabled}));if(el("cognitionPanel").open)await loadCognition();}
 catch(err){renderSharing(await api("/companion/sharing"));throw err;}
});
async function loadCompanion(){
 const selected=el("coTasks").value;
 const c=companionConfig=await api("/companion");const o=c.options;
 delete el("coForm").dataset.edited;
 el("coState").textContent=c.owner_room?"已绑定本人 QQ 私聊 #"+c.owner_room:"请先绑定本人 QQ";
 el("coMac").checked=o.mac_activity;el("coQQFallback").checked=o.smart_qq;el("coDnd").checked=o.do_not_disturb;
 el("coRecent").value=o.recent_minutes;el("coBusy").value=o.busy_minutes;
 el("trialChannelRow").hidden=o.target!=="smart";
 el("coEnabled").checked=o.enabled;el("coTarget").value=o.target;el("coZone").value=o.timezone;
 el("coStart").value=o.start;el("coEnd").value=o.end;el("coDaily").value=o.per_day;el("coCool").value=o.cooldown;
 el("coIdle").checked=o.idle;el("coMinutes").value=o.idle_minutes;el("coWait").value=o.wait_minutes;
 document.querySelectorAll('[name="topics"]').forEach(x=>{x.checked=o.topics.includes(x.value)});
 const current=c.current_task;
 el("coCurrent").textContent=current?companionDetails(current):"当前没有进行中的主动任务。";
 el("coCancel").disabled=!cancellable(current);el("coEndWait").disabled=!closable(current);
 el("coQQ").textContent=c.last_qq_delivery?companionDetails(c.last_qq_delivery):"暂无本人 QQ 主动投递记录。";
 const others=c.tasks.filter(t=>t.id!==current?.id);
 options("coTasks",others.map(t=>[t.id,tgtName[t.target]+" · "+coLabels[t.interaction_status==="legacy_unverified"?"legacy_unverified":t.state]+" · "+new Date(t.due).toLocaleString()]),
         others.some(t=>t.id===selected)?selected:null);
 showCompanionTask();
 renderSharing(await api("/companion/sharing"));
 showDecisions(await api("/companion/decisions"));
}
function showCompanionTask(){
 const t=companionConfig.tasks.find(x=>x.id===el("coTasks").value);
 el("coReceipt").textContent=t?companionDetails(t):"暂无其他任务记录。";
 el("coHistoryCancel").hidden=!cancellable(t);el("coHistoryEnd").hidden=!closable(t);
}
listen("coRefresh","click",loadCompanion);listen("coTasks","change",showCompanionTask);
listen("coForm","submit",async()=>{
 const options={mac_activity:el("coMac").checked,smart_qq:el("coQQFallback").checked,do_not_disturb:el("coDnd").checked,
 recent_minutes:el("coRecent").valueAsNumber,busy_minutes:el("coBusy").valueAsNumber,enabled:el("coEnabled").checked,target:el("coTarget").value,timezone:el("coZone").value,
 start:el("coStart").value,end:el("coEnd").value,idle:el("coIdle").checked,idle_minutes:el("coMinutes").valueAsNumber,
 wait_minutes:el("coWait").valueAsNumber,per_day:el("coDaily").valueAsNumber,cooldown:el("coCool").valueAsNumber,topics:[...document.querySelectorAll('[name="topics"]:checked')].map(x=>x.value)};
 if(!confirm("保存主动陪伴设置？暂停陪伴、切换目标或撤销话题授权会结束相关任务。"))return;
 await api("/companion","PUT",{revision:companionConfig.revision,options});await loadCompanion();
 if(macSection)el("notice").textContent="主动陪伴偏好已保存。";
});
listen("coTarget","change",()=>{el("trialChannelRow").hidden=el("coTarget").value!=="smart"});
listen("coTrial","click",async()=>{const target=el("coTarget").value==="smart"?el("trialChannel").value:el("coTarget").value;
 if(!confirm("允许 15 秒后向"+tgtName[target]+"试问一次？本次仍遵守时段和频率限制。"))return;
 await api("/companion/trials","POST",{revision:companionConfig.revision,target,request_id:crypto.randomUUID()});await loadCompanion()});
for(const [id,action,current] of [["coCancel","cancel",true],["coEndWait","end-wait",true],["coHistoryCancel","cancel",false],["coHistoryEnd","end-wait",false]]){
 listen(id,"click",async()=>{
   const key=current?companionConfig.current_task?.id:el("coTasks").value;
   if(key){await api("/companion/tasks/"+encodeURIComponent(key)+"/"+action,"POST",{});await loadCompanion()}
 });
}
const routeReason={
 disabled:"日常空闲问候已关闭",authorization_changed:"主人绑定或授权已变化",companion_paused:"陪伴已暂停",
 do_not_disturb:"处于免打扰",owner_busy:"主人选择了稍后再聊",quiet_hours:"超出可打扰时段",
 waiting_for_reply:"已有问候正在进行或等待回复",daily_limit:"今日合计次数已满",cooldown:"未到两个渠道共用的最短间隔",
 owner_active:"主人正在聊天",desktop_chat_open:"桌宠聊天窗口已打开",desktop_unknown:"桌宠状态未确认",
 machine_unknown:"Mac 锁屏或休眠状态未确认",activity_unknown:"近期活动未授权或未确认",idle_not_due:"未达到空闲时长",
 idle_window_elapsed:"这次空闲问候已过时",no_owner_speech:"尚无有效的主人发言",task_active:"已有任务正在处理",
 pet_interactive:"桌宠可交互，符合本机投递条件",qq_accepted:"腾讯已接受",captioned:"桌宠已显示字幕",
 mac_locked:"Mac 已锁屏",mac_sleeping:"Mac 处于休息状态",pet_offline:"桌宠不可交互",computer_idle:"电脑已长时间无人操作",
 qq_not_authorized:"未授权此次 QQ 主动投递",qq_ready:"QQ 已就绪",qq_offline:"QQ 已离线",qq_unknown:"QQ 连接状态未确认",
 qq_selected:"已明确选择本人 QQ",channel_changed:"原定渠道已不适用",delivery_unknown:"投递结果待核实",
 qq_rejected:"QQ 拒绝了投递",agent_declined:"小鱼决定暂不打扰",inference_failed:"模型未能完成问候",
 policy_changed:"陪伴设置已更新",manual_cancel:"已手动取消问候",companion_cancelled:"相关问候已取消",
 role_changed:"角色授权已变化",topic_not_allowed:"话题授权已撤销",expired:"问候已过时",output_too_long:"问候超过长度限制"
};
const routePhase={idle:"空闲检查",generation:"生成前",generation_result:"生成结果",before_delivery:"投递前",
 cancel:"任务取消",qq_send:"QQ 发送前",receipt:"回执",limits:"频率检查",authorization:"授权检查"};
function showDecisions(data){
 const until=Date.parse(data.busy_until);
 el("coQuiet").textContent=until>Date.now()?"忙碌冷却至 "+new Date(until).toLocaleString():"";
 const parent=el("coDecisions");parent.replaceChildren();
 if(!data.items.length){parent.textContent="尚无主动陪伴决策。";return;}
 for(const item of data.items){
   const detail=document.createElement("details"),summary=document.createElement("summary"),body=document.createElement("p");
   summary.textContent=[new Date(item.recorded).toLocaleString(),routePhase[item.phase]||item.phase,
      routeReason[item.reason]||item.reason].join(" · ");
   const labels={awake:"清醒",locked:"锁屏",sleeping:"休眠",unknown:"未知",recent:"近期有操作",idle:"长时间无操作",
     not_authorized:"未采集",interactive:"可交互",chat_open:"聊天中",offline:"离线",ready:"就绪"};
   const s=item.summary;
   body.textContent=[item.policy+" / 设置 v"+item.revision,item.task_id?"任务 "+item.task_id:"",
     item.channel?tgtName[item.channel]:"暂不投递",s.strategy?"策略 "+tgtName[s.strategy]:"",
     s.per_day?"每日上限 "+s.per_day+" 次 · 最短间隔 "+s.cooldown_minutes+" 分钟":"",s.machine?"Mac "+labels[s.machine]+" · 活动 "+labels[s.activity]+
     " · 桌宠"+labels[s.desktop]+" · QQ "+labels[s.qq]:""].filter(Boolean).join(" · ");
   detail.append(summary,body);parent.append(detail);
 }
}
listen("routeExperiment","submit",async()=>{
 const strategy=el("simStrategy").value, conditions={strategy,machine:el("simMachine").value,
   desktop:el("simDesktop").value,activity:el("simActivity").value,qq:el("simQQ").value,
   qq_authorized:el("simGranted").checked,owner_active:el("simChat").checked,busy:el("simBusy").checked,
   dnd:el("simDnd").checked,quiet_hours:el("simQuiet").checked,waiting:el("simWait").checked,within_cooldown:el("simCool").checked};
 const result=await api("/companion/simulate","POST",{conditions,minutes_since_speech:el("simAge").valueAsNumber,
    idle_minutes:el("simIdle").valueAsNumber,count_today:el("simCount").valueAsNumber,daily_limit:el("simDaily").valueAsNumber});
 el("simResult").textContent=(result.channel?"选择"+tgtName[result.channel]:"暂不搭话")+" · "+
   (routeReason[result.reason]||result.reason)+(result.generation_allowed?"。允许生成一次问候。":"。无需调用模型。");
});
function clearScreen(){clearTimeout(screenTimeout);previewId=null;const img=el("scImage");img.removeAttribute("src");img.hidden=true;el("scAnalyze").disabled=true;el("scResult").textContent=""}
window.addEventListener("pagehide",clearScreen);document.addEventListener("visibilitychange",()=>{if(document.hidden)clearScreen()});
async function loadScreen(){
 clearScreen();
 const s=await api("/perception");
 if(screenConfig && s.revision < screenConfig.revision)return;
 screenConfig=s;
 const o=s.options;
 el("scStatus").textContent=(s.mac.permitted?"macOS 录屏已允许":"macOS 录屏未获准")+" · "+(s.owner_room?"本人会话 #"+s.owner_room:"未绑定本人")+" · "+(s.vision.supported===true?"网关已通过合成图验证":"网关识图尚未验证通过");
 for(const [name,id] of Object.entries({x:"scX",y:"scY",width:"scWidth",height:"scHeight",ttl:"scTtl",purpose:"scPurpose"}))el(id).value=o[name];
 el("scEnabled").checked=o.enabled;el("scPaused").checked=o.paused;el("scExternal").checked=o.external;
 el("scCapture").disabled=!(s.mac.permitted&&o.enabled&&!o.paused&&s.owner_room);
 el("scSaveStatus").textContent="";
}
listen("scRefresh","click",loadScreen);
el("scForm").addEventListener("input",({target})=>{
 if((target.id==="scPurpose" && target.value==="local_preview") || (target.id==="scEnabled" && !target.checked)){
  el("scExternal").checked=false;
 }
 el("scSaveStatus").textContent="更改尚未保存";
});
listen("scForm","submit",async()=>{
 const status=el("scSaveStatus");
 if(!screenConfig){status.textContent="请先刷新权限，再保存设置。";return}
 const options={enabled:el("scEnabled").checked,paused:el("scPaused").checked,external:el("scExternal").checked,purpose:el("scPurpose").value,room_id:screenConfig.owner_room};
 for(const [name,id] of Object.entries({x:"scX",y:"scY",width:"scWidth",height:"scHeight",ttl:"scTtl"}))options[name]=el(id).valueAsNumber;
 if(options.enabled && !options.room_id){status.textContent="未保存。请先在「角色与身份」绑定本人 QQ 会话。";return}
 if(options.external){
  if(!options.enabled){status.textContent="未保存。发送预览前，请先勾选允许手动截图。";return}
  const question=options.purpose==="local_preview"
   ? "将授权用途从「仅本机预览」改为「本人会话的看图协助」，并允许将你逐张确认的预览发送至当前模型网关？"
   : "允许将你逐张确认的预览发送至当前模型网关，用于本人会话的看图协助？";
  if(!confirm(question)){status.textContent="已取消，本次更改未保存。";return}
  options.purpose="owner_screen_assistance";
 }
 el("scSave").disabled=true;
 status.textContent="正在保存…";
 let saved=false;
 try{
  await api("/perception","PUT",{revision:screenConfig.revision,options});
  saved=true;
  await loadScreen();
  status.textContent="感知设置已保存";
 }catch(error){
  status.textContent=(saved?"已保存，重新读取设置失败。":"未保存。")+error.message;
 }finally{
  el("scSave").disabled=false;
 }
});
listen("scProbe","click",async()=>{
 if(macSection&&!confirm("发送一张合成色块到已配置的 Kimi 网关并验证识图能力？不会获取屏幕内容，可能产生模型费用。"))return;
 await api("/perception/probe","POST",{});await loadScreen()});
listen("scCapture","click",async()=>{clearScreen();const s=screenConfig, r=await api("/perception/preview","POST",{revision:s.revision,room_id:s.owner_room});
 if(el("screenPane").hidden||document.hidden)return;el("scImage").src="data:image/png;base64,"+r.image;el("scImage").hidden=false;
 previewId=r.preview_id;el("scAnalyze").disabled=!(s.options.external&&s.vision.supported===true);screenTimeout=setTimeout(clearScreen,1000*r.expires_in)});
listen("scAnalyze","click",async()=>{if(!previewId||!confirm("现在发送画面中这张截图到模型网关？"))return;
 const body={revision:screenConfig.revision,room_id:screenConfig.owner_room,preview_id:previewId,confirm:true};clearScreen();
 const r=await api("/perception/analyze","POST",body);el("scResult").textContent=r.description});
