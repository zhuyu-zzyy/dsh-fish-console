import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateLines, extractCompanionCandidates, qualifiedAutomaticItems } from '../lib/memory/companion-candidates.js';
import { projectPreferences, requestedCategories } from '../lib/memory/companion-profile.js';
import { cleanMemoryConfig } from '../lib/memory/config.js';

const signal=new AbortController().signal;
function stream(result) {
  return (async function*(){
    const text=JSON.stringify(result);
    yield {type:'block-start',index:0,blockType:'text'};
    yield {type:'text-delta',index:0,text};
    yield {type:'block-end',index:0,block:{type:'text',text}};
    yield {type:'finish',reason:{kind:'stop'}};
  })();
}
const item=(line,value,kind='hobby',duration='ongoing')=>({line,kind,duration,subject:'self',value,previous:''});
test('同一原句的独立活动逐项保留，杜撰的值、漏掉的否定和未经确认的归属不能写入',async()=>{
  const source='说到休息，我多年来最享受观星与磨镜，也爱吹埙。平时我不喝有糖的饮料。';
  const lines=candidateLines(source,{open:true});
  const result={scope:'personal',items:[item(1,'观星与磨镜'),item(1,'吹埙'),item(1,'骑马'),item(2,'有糖的饮料','food'),item(2,'不喝有糖的饮料','food')]};
  const found=await extractCompanionCandidates(lines,()=>stream(result),signal);
  assert.deepEqual(qualifiedAutomaticItems(source,found).map(i=>i.value),['观星与磨镜','吹埙','不喝有糖的饮料']);
  const implicit='每逢休息总要修老相机。';
  const ambiguous=await extractCompanionCandidates(candidateLines(implicit,{open:true}),()=>stream({scope:'personal',items:[item(1,'修老相机')]}),signal);
  assert.deepEqual(qualifiedAutomaticItems(implicit,ambiguous),[]);
  assert.equal(qualifiedAutomaticItems(implicit,ambiguous,true)[0].value,'修老相机');
  for (const suffix of ['这是虚构写作练习。','只用于本次聊天。','在客户验收时用。','我的密码是synthetic-only。'])
    assert.deepEqual(qualifiedAutomaticItems(source+suffix,found),[]);
});
test('短画像容纳同类独立活动，完整分类不截断，细节优先返回有关记录',()=>{
  const rows=Array.from({length:27},(_,i)=>({id:'h'+i,kind:'hobby',value:'藏品'+i}));
  rows[25].value='修理机械座钟';
  for (const mode of ['chat','detail','category','statement'])
    assert.equal(projectPreferences(rows.slice(0,3),{mode,kinds:['hobby'],terms:[]}).length,3);
  assert.equal(projectPreferences(rows,{mode:'category',kinds:['hobby'],terms:[]}).length,27);
  assert.ok(projectPreferences(rows,{mode:'detail',kinds:['hobby'],terms:['座钟']}).some(r=>r.id==='h25'));
  assert.ok(projectPreferences(rows,{mode:'chat',kinds:[],terms:[]}).length<=8);
  assert.deepEqual(projectPreferences(rows,{mode:'external',kinds:['hobby'],terms:[]}),[]);
});
test('需要补读时语义分类只收到问题和可选类别，拒绝虚构类别',async()=>{
  const q='帮我向笔友介绍我平常的消遣。';
  const send=req=>{
    assert.deepEqual(JSON.parse(req.messages[1].content[0].text),{question:q,available:['hobby','food']});
    return stream({kinds:['hobby']});
  };
  assert.deepEqual(await requestedCategories(q,['hobby','food'],send,signal),['hobby']);
  await assert.rejects(requestedCategories(q,['hobby'],()=>stream({kinds:['work']}),signal));
});
test('自动保存授权升级不会授予画像读取，暂停与活跃读写授权互斥',()=>{
  const group={workspace:'/synthetic',roleId:'r',spaceId:'s',principalId:'u',since:100,autoSaveSince:200};
  const clean=g=>cleanMemoryConfig({version:1,enabled:true,bindings:[],workspaceGrants:[g]}).workspaceGrants[0];
  assert.equal(clean(group).recallSince,undefined);
  assert.throws(()=>clean({...group,recallSince:99}));
  assert.throws(()=>clean({...group,paused:true}));
  assert.equal(clean({...group,recallSince:250}).recallSince,250);
});
