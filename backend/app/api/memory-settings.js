"use strict";
let memoryState, backupState, restorePreview;
let memoryRequest=0, editorRevision=0, previewRevision=0;
const memoryKinds={hobby:"兴趣爱好",habit:"生活习惯",food:"饮食偏好",communication:"沟通偏好",milestone:"项目里程碑",fact:"已陈述事实"};
const memoryStates={candidate:"待确认",confirmed:"已确认",automatic:"自动保存",deleted:"已删除"};
const memoryFlags=["extract","store","recall","automatic","facts"];
function clearPreview(){previewRevision++;restorePreview=null;el("restoreApply").disabled=true;el("restorePlan").replaceChildren()}
function showSelected(){
 editorRevision++;
 const row=memoryState?.records.find(r=>r.id===el("memId").value);
 el("memEvidence").textContent="";
 el("memValue").value=row?.value||"";
 el("memKind").value=row?.kind||"hobby";
 if(macSection){
   el("memShow").disabled=!row;
   el("memEdit").disabled=!row||row.state==="deleted"||!memoryState.permissions.store;
   el("memConfirm").disabled=el("memEdit").disabled||row.state==="confirmed";
   el("memDelete").disabled=!row||row.state==="deleted";
   if(!row)el("memEvidence").textContent="暂无可查看的记录。";
 }
}
function backupActions(){
 if(!macSection)return;
 const chosen=backupState?.history.find(row=>row.id===el("backupId").value);
 el("backupGet").disabled=!chosen;
 el("backupUndo").disabled=chosen?.reason!=="before_restore";
}
el("backupId").addEventListener("change",backupActions);
el("memId").addEventListener("change",showSelected);
el("memValue").addEventListener("input",()=>editorRevision++);
el("memKind").addEventListener("change",()=>editorRevision++);
async function loadMemory(startRevision=editorRevision){
 const request=++memoryRequest;
 const [s,backups]=await Promise.all([api("/memory"),api("/memory/backups")]);
 if(request!==memoryRequest || el("memPane").hidden)return;
 const id=el("memId").value, previous=memoryState?.records.find(r=>r.id===id), selected=s.records.find(r=>r.id===id);
 const keepDraft=startRevision!==editorRevision && selected && previous?.version===selected.version;
 const kind=el("memKind").value;
 memoryState=s;backupState=backups;
 el("memoryTarget").textContent=s.room_id?"本人 QQ 私聊 #"+s.room_id+(s.since?" · 授权自 "+new Date(s.since).toLocaleString():" · 尚未授权"):"请先绑定本人 QQ";
 for(const k of memoryFlags)el("mem-"+k).checked=s.permissions[k];
 el("memBudget").value=s.permissions.tokens;el("memGrant").disabled=!s.room_id;el("memAdd").disabled=!s.permissions.store;
 options("memKind",Object.entries(memoryKinds),keepDraft?kind:undefined);
 options("memId",s.records.map(r=>[r.id,memoryStates[r.state]+" · "+memoryKinds[r.kind]+" · "+(r.value||"已删除")+" · v"+r.version]),selected?.id);
 if(!keepDraft)showSelected();
 el("backupDays").value=backupState.days;
 options("backupId",backupState.history.map(b=>[b.id,new Date(b.created).toLocaleString()+" · "+({manual:"手动",scheduled:"定时",before_restore:"恢复前",before_import:"导入前"}[b.reason]||b.reason)]));
 el("nextBackup").textContent=backupState.next?"下次备份 "+new Date(backupState.next).toLocaleString():"定时备份已关闭";
 backupActions();
 clearPreview();
}
function selectedPreference(){const item=memoryState.records.find(r=>r.id===el("memId").value);if(!item)throw Error("请选择偏好");return item}
listen("memoryRefresh","click",loadMemory);
listen("memGrant","click",async()=>{const permissions=Object.fromEntries(memoryFlags.map(k=>[k,el("mem-"+k).checked]));
 permissions.tokens=el("memBudget").valueAsNumber;
 if(!confirm("把这些授权应用到当前绑定的本人 QQ 私聊？"))return;
 await api("/memory/grant","PUT",{room_id:memoryState.room_id,revision:memoryState.revision,permissions});await loadMemory();
 if(macSection)el("notice").textContent="记忆授权已更新。"});
listen("memShow","click",async()=>{
 const row=selectedPreference(), revision=++editorRevision;
 const r=await api("/memory/records/"+row.id);
 if(revision!==editorRevision || el("memPane").hidden || el("memId").value!==row.id)return;
 if(r.id!==row.id || r.version!==row.version)throw Error("偏好版本已变化，请刷新记忆");
 el("memEvidence").textContent=JSON.stringify(r.source,null,2);el("memValue").value=r.value;el("memKind").value=r.kind;
});
listen("memAdd","click",async()=>{const revision=editorRevision;await api("/memory/records","POST",{grant:memoryState.grant,kind:el("memKind").value,value:el("memValue").value});await loadMemory(revision);
 if(macSection)el("notice").textContent="已保存这条记忆。"});
for(const [id,action] of [["memConfirm","confirm"],["memEdit","edit"],["memDelete","delete"]])listen(id,"click",async()=>{
 const r=selectedPreference(), revision=editorRevision;if(!confirm("将对所选偏好执行“"+el(id).textContent+"”？"))return;
 await api("/memory/records/"+r.id,"PATCH",{version:r.version,action,...(action==="edit"?{kind:el("memKind").value,value:el("memValue").value}:{})});await loadMemory(revision);
 if(macSection)el("notice").textContent={edit:"记忆已更新。",confirm:"记忆已确认。",delete:"记忆已删除。"}[action]});
async function downloadBackup(id){if(!id)throw Error("请选择备份");const {archive}=await api("/memory/backups/"+id);
 const bytes=Uint8Array.from(atob(archive),c=>c.charCodeAt(0)), url=URL.createObjectURL(new Blob([bytes]));
 const a=document.createElement("a");a.href=url;a.download=id+".fishmemory";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
listen("backupCreate","click",async()=>{const r=await api("/memory/backups","POST",{password:el("backupPass").value});el("backupPass").value="";await downloadBackup(r.id);await loadMemory()});
listen("backupGet","click",()=>downloadBackup(el("backupId").value));
listen("backupTimer","click",async()=>{const days=Number(el("backupDays").value);await api("/memory/schedule","PUT",{revision:backupState.revision,days,password:days?el("backupPass").value:null});el("backupPass").value="";await loadMemory()});
listen("backupUndo","click",async()=>{if(!confirm("撤销这次恢复写入的偏好？后续修改和删除标记受保护。"))return;
 const r=await api("/memory/backups/"+el("backupId").value+"/rollback","POST",{password:el("backupPass").value});el("backupPass").value="";await loadMemory();el("notice").textContent="撤销 "+r.reverted+" 条，保留删除标记 "+r.tombstones_retained+" 条"});
async function restoreBody(){
 const file=el("restoreFile").files[0];if(!file||file.size>12*1024*1024)throw Error("请选择 12 MB 以内的加密文件");
 const password=el("backupPass").value, mode=el("restoreMode").value;
 const fileUrl=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(file)});
 return {archive:fileUrl.split(",")[1],password,mode};
}
for(const id of ["restoreMode","restoreFile","backupPass"])el(id).addEventListener("input",clearPreview);
listen("restoreCheck","click",async()=>{
 clearPreview();
 const revision=previewRevision, body=await restoreBody();
 if(revision!==previewRevision || el("memPane").hidden)return;
 const plan=await api("/memory/restore/preview","POST",body);
 if(revision!==previewRevision || el("memPane").hidden)return;
 restorePreview=plan;
 const node=el("restorePlan");node.textContent="备份 "+plan.records+" 条，写入 "+plan.writes+" 条，保留或拦截 "+plan.retained_or_blocked+" 条，完整恢复会移除 "+plan.delete_missing+" 条。";
 for(const c of plan.conflicts){const label=document.createElement("label");label.textContent=memoryKinds[c.kind]+" · "+c.id;
  const s=document.createElement("select");s.dataset.memoryConflict=c.id;s.append(new Option("请选择",""),new Option("保留本机："+c.local,"local"),new Option("采用备份："+c.incoming,"incoming"));label.append(s);node.append(label)}
 el("restoreApply").disabled=false;
});
listen("restoreApply","click",async()=>{if(!restorePreview||!confirm("按本次预览恢复，并先建立加密备份？"))return;
 const plan=restorePreview, revision=previewRevision;
 const choices=Object.fromEntries([...el("restorePlan").querySelectorAll("select")].map(s=>[s.dataset.memoryConflict,s.value]));
 if(Object.values(choices).includes(""))throw Error("请逐项选择冲突处理方式");
 const body=await restoreBody();
 if(revision!==previewRevision || el("memPane").hidden)return;
 clearPreview();
 const r=await api("/memory/restore/apply","POST",{...body,preview:plan.preview,choices});
 el("backupPass").value="";await loadMemory();el("notice").textContent="恢复完成，恢复前备份 "+r.before.id});
