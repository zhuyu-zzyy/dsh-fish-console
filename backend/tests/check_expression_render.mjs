import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createVoice} from '../../lib/avatar/voice.js';
import {openModel} from '../../lib/avatar/core.js';
import {presentation,expressions,limits,available} from '../../lib/avatar/expression-engine.js';
import {createAvatarPlayer} from '../../lib/avatar/scenes.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const avatar=join(root,'lib/avatar'), wasm=readFileSync(join(avatar,'purism.wasm'));
const catalog={}, timings={};
for (const scene of ['main','sleep']) {
  const folder=scene==='main'?join(avatar,'model'):join(avatar,'scenes',scene);
  const base=scene==='main'?'fish':scene;
  const refs=JSON.parse(readFileSync(join(folder,base+'.model3.json'))).FileReferences;
  const info=JSON.parse(readFileSync(join(folder,refs.DisplayInfo)));
  const m=await openModel(wasm,readFileSync(join(folder,refs.Moc)));
  const ids=[...m.indexes.keys()];
  assert.deepEqual(ids.toSorted(),info.Parameters.map(x=>x.Id).toSorted());
  const pose=Object.fromEntries(ids.map(i=>[i,0]));
  const sample=()=>[...m.opacities,...m.meshes.flatMap(mesh=>Array.from(mesh.xy))];
  m.update(pose);
  const baseFrame=sample(), changes={};
  for (const id of ids) {
    m.update({...pose,[id]:1});
    let after=sample();
    changes[id]=after.reduce((n,v,i)=>n+(Math.abs(v-baseFrame[i])>1e-7),0);
    assert.ok(changes[id]>0,id);
  }
  catalog[scene]={parameters:ids,meshes:m.meshes.length,changed_coordinates_or_opacities:changes,
    original_expressions:refs.Expressions.map(e=>e.Name),original_motions:Object.keys(refs.Motions),
    map:Object.fromEntries(Object.keys(expressions).map(k=>[k,available(scene,ids,k)]))};
}
const packet=(seq,reaction,extra={})=>({seq,epoch:1,source:'simulation',value:{mood:'settled',reaction,strength:1,energy:100},...extra});
const assets={parameters:new Set(catalog.main.parameters)};
const pose={ParamEyeLOpen:1,ParamEyeROpen:1,ParamMouthOpenY:.68};
test('all sixteen faces use supported model IDs; sleep preserves the closed art',()=>{
  assert.equal(Object.keys(expressions).length,16);
  for (const [scene,info] of Object.entries(catalog)) {
    for (const [key,list] of Object.entries(info.map)) {
      assert.ok(list.every(id=>info.parameters.includes(id)));
      const driver=presentation(), params={parameters:new Set(info.parameters)};
      assert.ok(driver.receive(packet(1,key),0));
      const actual=driver.frame(pose,160,params,scene,'IDLE',false,false);
      assert.equal(driver.status().frame.reaction,key);
      assert.ok(Object.values(actual).every(Number.isFinite));
      if(scene==='sleep') {assert.deepEqual(list,[]);assert.deepEqual(actual,pose);}
      else if(key!=='natural') assert.ok(list.length);
    }
  }
});
test('the eyelids preserve a blink and speech retains its mouth envelope',()=>{
  const p=presentation(); p.receive(packet(1,'shy'),0);
  const output=p.frame({...pose,ParamEyeLOpen:0},20,assets,'main','SPEAKING',false,false);
  assert.equal(output.ParamEyeLOpen,0); assert.equal(output.ParamMouthOpenY,.68);
  assert.ok(!('ParamAngleZ' in output));
  assert.equal(p.frame(pose,40,assets,'sleep','IDLE',false,false).ParamEyeLOpen,1);
});
test('speed, smooth transition, minimum hold, pulse limits, freeze and boundaries',()=>{
  const p=presentation();
  p.receive(packet(1,'shy',{pulse:true}),0);
  let f=p.frame(pose,0,assets,'main','IDLE',false,false);
  assert.ok(f.ParamAngleZ<0 && f.ParamAngleZ>-3);
  p.receive(packet(2,'excited',{pulse:true}),16);
  p.frame(pose,300,assets,'main','IDLE',false,false);
  assert.equal(p.status().frame.reaction,'shy');
  p.frame(pose,limits.hold+1,assets,'main','IDLE',false,false);
  assert.equal(p.status().frame.reaction,'excited'); assert.equal(p.status().pulses,1);
  for(let i=1;i<=100;i++) p.frame(pose,690+i*16,assets,'main','IDLE',false,false);
  assert.ok(p.speed>1.15 && p.speed<=1.211);
  assert.deepEqual(p.frame(pose,2400,assets,'main','IDLE',true,false),pose);
  p.frame(pose,2420,assets,'main','IDLE',false,true);
  assert.ok(!('ParamEyeBallY' in p.status().frame.parameters));
  assert.equal(p.receive(packet(1,'happy'),2600),false);
  assert.equal(p.receive({...packet(3,'happy'),epoch:0},2700),false);
  p.receive({seq:4,epoch:2,value:null,boundary:true},3000);
  assert.deepEqual(p.frame(pose,3016,assets,'main','IDLE',false,false),pose);
});
test('manual scene wins while busy; automatic scene holds against rapid activity changes',()=>{
  let state='IDLE',now=0,rev=0;
  const controller={activity:()=>({state,since:0,revision:rev}),cue:()=>null};
  const p=createAvatarPlayer(controller,()=>0,false,{now:()=>now,hour:()=>12,presentation:presentation()});
  assert.equal(p.scene(21000),'main');
  p.select('sleep',22000); state='THINKING'; assert.equal(p.scene(23000),'sleep');
  p.select('auto',24000);assert.equal(p.scene(24001),'main');
  state='IDLE';assert.equal(p.scene(24002),'main');
});
test('a silent analyser recovers lip sync from real decoded audio only while the source plays',async()=>{
  const samples=new Float32Array(1200);
  samples.fill(.25,400,800);
  let clock,play,ended;
  class Audio {
    constructor(){clock=this;this.currentTime=0;this.state='running';}
    async resume(){}
    createAnalyser(){return {connect(){},disconnect(){},getFloatTimeDomainData(w){w.fill(0);}};}
    async decodeAudioData(){return {length:samples.length,sampleRate:1000,getChannelData:()=>samples};}
    createBufferSource(){return {connect(){},disconnect(){},stop(){},start(){ended=()=>this.onended();}};}
    async close(){}
  }
  const started=new Promise(resolve=>{play=resolve;});
  const v=createVoice({Audio,request:async()=>({ok:true,arrayBuffer:async()=>new ArrayBuffer(1)}),
    playback:active=>{if(active)play();},notice:assert.fail});
  await v.enable(); v.enqueue('合成语音'); await started;
  clock.currentTime=.06;assert.equal(v.level(),0);
  clock.currentTime=.62;assert.ok(v.level()>.3);
  clock.currentTime=1;assert.equal(v.level(),0);
  ended(); v.disable(); assert.equal(v.level(),null);v.dispose();
});

test('actual per-frame composition budget',()=>{
  for (const [scene,data] of Object.entries(catalog)) {
    const engine=presentation(),a={parameters:new Set(data.parameters)};
    engine.receive(packet(1,'shy'),0);
    const n=20000,start=performance.now();
    for(let i=0;i<n;i++) engine.frame(pose,i*16,a,scene,'IDLE',false,false);
    timings[scene]={frames:n,microseconds_per_frame:Math.round((performance.now()-start)*1000/n*100)/100};
  }
  const dir=process.env.FISH_SCENE_EVIDENCE || join(root,'docs/evidence/emotion-stage4'); mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'resources.json'),JSON.stringify({scenes:catalog,performance:timings},null,2)+'\n');
});
