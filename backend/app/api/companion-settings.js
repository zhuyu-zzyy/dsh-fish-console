"use strict";
let companionConfig,screenConfig,previewId,screenTimeout;
const coLabels={pending:"待执行",reasoning:"推理中",dispatching:"正在投递",pet_pending:"等待桌宠显示",waiting:"等待本人回复",answered:"已收到回复",closed:"已结束等待",cancelled:"已取消",skipped:"已跳过",failed:"失败",unknown:"投递结果待核实"};
const tgtName={pet:"本机桌宠",qq:"本人 QQ"};
async function loadCompanion(){
 const c=companionConfig=await api("/companion");const o=c.options;
 el("coState").textContent=c.owner_room?"已绑定本人 QQ 私聊 #"+c.owner_room:"请先绑定本人 QQ";
 el("coEnabled").checked=o.enabled;el("coTarget").value=o.target;el("coZone").value=o.timezone;
 el("coStart").value=o.start;el("coEnd").value=o.end;el("coDaily").value=o.per_day;el("coCool").value=o.cooldown;
 el("coIdle").checked=o.idle;el("coMinutes").value=o.idle_minutes;
 document.querySelectorAll('[name="topics"]').forEach(x=>{x.checked=o.topics.includes(x.value)});
 const q=c.qq_capability;
 el("coQQ").textContent=q.result==="accepted"?"最近一次腾讯已接受本人主动私聊":q.result==="rejected"?"腾讯拒绝了最近一次主动投递 · "+q.code:q.result==="unknown"?"最近一次主动投递结果待核实":"本机器人主动私聊的实投权限尚未验证";
 options("coTasks",c.tasks.map(t=>[t.id,tgtName[t.target]+" · "+coLabels[t.state]+" · "+new Date(t.due).toLocaleString()]));
 showCompanionTask();
}
function showCompanionTask(){
 const t=companionConfig.tasks.find(x=>x.id===el("coTasks").value);
 el("coReceipt").textContent=t?["任务 "+t.id,"Agent Run "+(t.run_id||"尚未启动"),t.error||"",t.receipt?JSON.stringify(t.receipt,null,2):""].filter(Boolean).join("\n"):"暂无任务";
 el("coCancel").disabled=!t||!["pending","reasoning","pet_pending"].includes(t.state);
 el("coEndWait").disabled=!t||!["waiting","unknown"].includes(t.state);
}
listen("coRefresh","click",loadCompanion);listen("coTasks","change",showCompanionTask);
listen("coForm","submit",async()=>{
 const options={enabled:el("coEnabled").checked,target:el("coTarget").value,timezone:el("coZone").value,
 start:el("coStart").value,end:el("coEnd").value,idle:el("coIdle").checked,idle_minutes:el("coMinutes").valueAsNumber,
 per_day:el("coDaily").valueAsNumber,cooldown:el("coCool").valueAsNumber,topics:[...document.querySelectorAll('[name="topics"]:checked')].map(x=>x.value)};
 if(!confirm("保存本次投递授权，并取消原设置下仍在等待的任务？"))return;
 await api("/companion","PUT",{revision:companionConfig.revision,options});await loadCompanion();
});
listen("coTrial","click",async()=>{const target=el("coTarget").value;
 if(!confirm("允许 15 秒后向"+tgtName[target]+"试问一次？本次仍遵守时段和频率限制。"))return;
 await api("/companion/trials","POST",{revision:companionConfig.revision,target,request_id:crypto.randomUUID()});await loadCompanion()});
for(const [id,action] of [["coCancel","cancel"],["coEndWait","end-wait"]])listen(id,"click",async()=>{await api("/companion/tasks/"+el("coTasks").value+"/"+action,"POST",{});await loadCompanion()});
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
listen("scProbe","click",async()=>{await api("/perception/probe","POST",{});await loadScreen()});
listen("scCapture","click",async()=>{clearScreen();const s=screenConfig, r=await api("/perception/preview","POST",{revision:s.revision,room_id:s.owner_room});
 if(el("screenPane").hidden||document.hidden)return;el("scImage").src="data:image/png;base64,"+r.image;el("scImage").hidden=false;
 previewId=r.preview_id;el("scAnalyze").disabled=!(s.options.external&&s.vision.supported===true);screenTimeout=setTimeout(clearScreen,1000*r.expires_in)});
listen("scAnalyze","click",async()=>{if(!previewId||!confirm("现在发送画面中这张截图到模型网关？"))return;
 const body={revision:screenConfig.revision,room_id:screenConfig.owner_room,preview_id:previewId,confirm:true};clearScreen();
 const r=await api("/perception/analyze","POST",body);el("scResult").textContent=r.description});
