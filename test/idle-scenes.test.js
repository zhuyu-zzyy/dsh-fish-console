import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createAvatarPlayer, idleScenes, expressionOptions } from '../lib/avatar/scenes.js';
import { createController } from '../lib/avatar/controller.js';
import { parseCue } from '../lib/avatar/cues.js';
import { openModel } from '../lib/avatar/core.js';
import { sampleCurve } from '../lib/avatar/actions.js';

const root = new URL('../lib/avatar/', import.meta.url);
const json = async url => JSON.parse(await readFile(url, 'utf8'));
async function assets(id) {
  const entry = new URL('scenes/' + id + '/' + id + '.model3.json', root);
  const { FileReferences: refs } = await json(entry);
  const expressions = Object.fromEntries(await Promise.all(refs.Expressions.map(async row =>
    [row.Name, await json(new URL(row.File, entry))])));
  return { refs, entry, expressions, motions: { idle: await json(new URL(refs.Motions.idle[0].File, entry)) } };
}
function run(reduced = false, hour = 14, options = {}) {
  let time = 0, sequence = 0;
  const controller = createController({ now: () => time, publish() {}, cancel() {}, speak() {} });
  controller.reset();
  const player = createAvatarPlayer(controller, () => 0, reduced, { ...options, now: () => time, hour: options.hour ?? (() => hour) });
  return { player, controller, at(t) { time = t; return player.scene(t); },
    event(type, data) { controller.event({ seq: ++sequence, type, data }); } };
}

test('待机按时间与昼夜切换，消息、录音、工具、回答和错误都优先于预览', () => {
  const h = run(false, 22);
  for (const t of [19999,20000,104000,119999]) assert.equal(h.at(t), 'main');
  assert.equal(h.at(120000),'sleep');
  assert.ok(h.player.select('sleep'));
  h.event('agent/inbox/spliced', { inserted: [{ source: { kind: 'user' } }] });
  assert.equal(h.at(120001), 'main');
  h.event('turn/start', { turn: 'a' }); h.event('tool/call', { turn: 'a', callId: 'tool', name: '查资料' });
  assert.equal(h.at(121000), 'main'); assert.equal(h.player.select('sleep'), false);
  h.event('tool/result', { turn: 'a', message: { toolCallId: 'tool' } });
  h.controller.playback(true); h.event('turn/end', { turn: 'a', reason: { kind: 'completed' } });
  assert.equal(h.at(161000), 'main');
  h.controller.playback(false); assert.equal(h.at(161001), 'main');
  assert.equal(h.at(181001),'main');
  h.controller.listen(true); assert.equal(h.at(181002),'main');
  h.controller.listen(false); h.event('turn/start',{turn:'b'}); h.event('turn/end',{turn:'b',reason:{kind:'error'}});
  assert.equal(h.at(400000),'main'); assert.equal(h.player.select('eat_rice'),false);
  assert.equal(run(false,14).at(140000),'main');
  const r=run(true);assert.equal(r.at(300000),'main');assert.ok(r.player.select('sleep'));assert.equal(r.at(300001),'sleep');
});

test('日间空闲、旧秒数、跨午夜和唤醒只遵循原有夜间条件', () => {
  for (const hour of [6, 9, 12, 15, 21]) {
    const h = run(false, hour, { rotation: { swing: 5, eat_rice: 6 } });
    for (let t=0; t<86400000; t+=4973) assert.equal(h.at(t),'main');
  }
  let hour=21;
  const h=run(false, 21, {hour:()=>hour});
  assert.equal(h.at(500000),'main');
  hour=22;
  assert.equal(h.at(500001),'sleep');
  hour=0;
  assert.equal(h.at(700000),'sleep');
  h.player.wake();
  assert.equal(h.at(819999),'main');
  assert.equal(h.at(820000),'sleep');
  hour=6;
  assert.equal(h.at(820001),'main');
});

test('Agent 场景提示只在本轮空闲后播放一轮，新输入可以取消，历史状态不能重放', async () => {
  const h=run(), art=await assets('sleep');
  assert.equal(parseCue({idleScene:'eat_rice',ParamMouthOpenY:1}),null);
  assert.equal(parseCue({idleScene:'sleep',idleExpression:'happy'}),null);
  assert.equal(parseCue({idleExpression:'content'}),null);
  h.event('turn/start',{turn:'a'});h.event('fish-avatar/cue',{turn:'a',idleScene:'sleep',idleExpression:'closed'});
  assert.equal(h.at(1000),'main');h.controller.playback(true);
  h.event('turn/end',{turn:'a',reason:{kind:'completed'}});assert.equal(h.at(6000),'main');
  h.controller.playback(false);assert.equal(h.at(6001),'sleep');h.player.frame(6001,art,'sleep');
  assert.equal(h.player.frame(6351,art,'sleep').ParamEyeLOpen,0);
  const end = 6001 + art.motions.idle.Meta.Duration * 1000;
  assert.equal(h.at(end - 1),'sleep');assert.equal(h.at(end),'main');
  h.event('turn/start',{turn:'b'});h.event('fish-avatar/cue',{turn:'b',idleScene:'sleep'});
  h.player.wake();h.event('turn/end',{turn:'b',reason:{kind:'completed'}});
  assert.equal(h.at(10000),'main');h.controller.reset();assert.equal(h.at(10010),'main');
});

test('每个 Motion 和表情 ID 在对应 MOC3 中有绑定，模型在真实 Core 中响应全部动作轨', async () => {
  const wasm = await readFile(new URL('purism.wasm',root));
  for (const id of Object.keys(idleScenes)) {
    const a=await assets(id);
    await readFile(new URL(a.refs.Textures[0],a.entry));
    const model=await openModel(wasm,await readFile(new URL(a.refs.Moc,a.entry)));
    const motion=a.motions.idle;
    assert.equal(motion.Meta.Fps,30);assert.equal(motion.Meta.Loop,true);
    const ids=Object.keys(a.expressions);
    assert.deepEqual(new Set(ids),new Set(['closed']));
    for(const exp of Object.values(a.expressions))for(const {Id} of exp.Parameters)assert.ok(model.indexes.has(Id),id+' '+Id);
    for(const curve of motion.Curves){
      assert.ok(model.indexes.has(curve.Id),id+' '+curve.Id);
      const segments=curve.Segments,values=[segments[1]];
      for(let i=2;i<segments.length;){const n=segments[i]===1?7:3;values.push(segments[i+n-1]);i+=n;}
      const snapshot = value => {
        model.update({[curve.Id]:value});
        return [...model.opacities,...model.meshes.flatMap(mesh=>Array.from(mesh.xy))];
      };
      const lo=snapshot(Math.min(...values)),hi=snapshot(Math.max(...values));
      assert.ok(hi.every(Number.isFinite));assert.ok(hi.some((v,i)=>Math.abs(v-lo[i])>1e-5),id+' inert '+curve.Id);
    }
  }
});

test('卧姿呼吸、闭眼、共享表情和低动态定姿', async () => {
  const sleep=await assets('sleep'), h=run();
  assert.equal(sleep.refs.Expressions[0].File,'../expressions/closed.exp3.json');
  h.player.select('sleep'); h.player.frame(0,sleep,'sleep');
  const resting=h.player.frame(1600,sleep,'sleep');
  assert.equal(resting.ParamBreath,.7);
  assert.equal(resting.ParamEyeLOpen,0); assert.equal(resting.ParamEyeROpen,0);
  const low=run(true); low.player.select('sleep');
  const start=low.player.frame(0,sleep,'sleep');
  assert.deepEqual(low.player.frame(2900,sleep,'sleep'),start);
});

test('随机表情限定在当前模型的实际能力内', async () => {
  const sleep=await assets('sleep');
  const h=run(false,14,{random:()=>assert.fail('单一闭眼表情不应反复抽取')});
  h.player.select('sleep');
  assert.ok(h.player.expression('random'));
  for (const t of [0,500,14500,24000,60000]) {
    assert.equal(h.at(t),'sleep');
    const pose=h.player.frame(t,sleep,'sleep');
    assert.equal(pose.ParamEyeLOpen,0); assert.equal(pose.ParamEyeROpen,0);
  }
  assert.ok(h.player.expression('closed'));
  assert.equal(h.player.expression('action:blink'),false);
});

test('选择和试播拒绝已删除的场景，不改变手选睡姿', () => {
  const h=run();
  assert.deepEqual(Object.keys(idleScenes),['sleep']);
  assert.ok(h.player.select('sleep'));
  for (const old of ['swing','eat_rice','__proto__','../other']) {
    assert.equal(h.player.select(old),false);
    assert.equal(h.player.preview(old),false);
    assert.equal(h.at(360000),'sleep');
  }
  const allowed=id=>expressionOptions(id).filter(row=>!row.disabled).map(row=>row.value);
  assert.deepEqual(allowed('sleep'),['auto','random','closed']);
  assert.deepEqual(allowed('main'),['auto','random','action:front','action:blink','action:glance']);
});

test('过时的场景字段不吞掉进度、表情、字幕和工具结果', () => {
  for (const old of ['swing','eat_rice']) {
    const cue={idleScene:old,idleExpression:'content', action:'nod',emotion:'happy',progress:'合成进度'};
    assert.equal(parseCue({idleScene:old}),null);
    assert.deepEqual(parseCue(cue),{emotion:'happy',action:'nod',progress:'合成进度',idleScene:undefined,idleExpression:undefined});
    let latest, time=0;
    const c=createController({now:()=>time,publish:s=>{latest=s;},speak(){},cancel(){}});
    let seq=0;
    const send=(type,data={})=>c.event({type,seq:++seq,data:{turn:'test',...data}});
    c.reset(); send('turn/start');
    send('tool/call',{callId:'one',name:'合成工具'}); send('fish-avatar/cue',cue);
    assert.equal(c.activity().idleCue,undefined);
    assert.equal(latest.progress,'合成进度');
    send('tool/result',{message:{toolCallId:'one'}});
    send('assistant/message',{message:{content:[{type:'text',text:'合成字幕'}]}});
    send('turn/end',{reason:{kind:'completed'}});
    assert.equal(latest.caption,'合成字幕');
    assert.equal(c.activity().state,'SPEAKING');
    assert.equal(latest.emotion,'happy'); assert.equal(latest.tool,'');
    time=5000; assert.equal(c.activity().state,'IDLE');
    c.reset(); assert.equal(latest.caption,'');
  }
});

test('绕过解析器的旧 idleCue 和过时作息快照也不能请求已删除模型', () => {
  for(const old of ['swing','eat_rice']) {
    const status={state:'IDLE',since:0,revision:0,idleCue:{scene:old}};
    const h=createAvatarPlayer({activity:()=>status},()=>0,false,
      {now:()=>0,hour:()=>12,presentation:{lifeScene:old}});
    for(const t of [0,4200,20000,120000,86400000]) assert.equal(h.scene(t),'main');
  }
});

test('睡觉以被面呼吸为主，床架固定且独立 Zzz 能浮现和淡出', async () => {
  const a = await assets('sleep');
  const model = await openModel(await readFile(new URL('purism.wasm', root)), await readFile(new URL(a.refs.Moc, a.entry)));
  const poses = [0, 1.7, 3.8].map(time => {
    model.update(Object.fromEntries(a.motions.idle.Curves.map(curve => [curve.Id, sampleCurve(curve, time)])));
    return Object.fromEntries(model.meshes.map(mesh => [mesh.id, {
      xy: Array.from(mesh.xy, value => value * model.pixelsPerUnit), opacity: model.opacities[mesh.index],
    }]));
  });
  for (const id of ['BedBack', 'Mattress', 'BedFootL', 'BedFootR']) {
    assert.ok(poses[0][id].xy.every((value, index) => Math.abs(value - poses[1][id].xy[index]) < .05), id + ' 应保持稳定');
  }
  const blanketRise = poses[1].Quilt.xy.filter((_, index) => index % 2 === 1)
    .map((value, index) => value - poses[0].Quilt.xy[index * 2 + 1]);
  assert.ok(Math.max(...blanketRise) >= 25, '被面起伏在桌宠尺寸下应至少约 5 像素');
  for (const id of ['ZzzSmall', 'ZzzMiddle', 'ZzzLarge']) {
    assert.ok(poses[1][id], id + ' 独立图层存在');
    assert.equal(poses[0][id].opacity, 0);
    assert.ok(poses[1][id].opacity > .7);
    assert.equal(poses[2][id].opacity, 0);
  }
});
