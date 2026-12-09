import test from 'node:test';
import assert from 'node:assert/strict';
import {presentation} from '../../lib/avatar/expression-engine.js';
import {createAvatarPlayer} from '../../lib/avatar/scenes.js';

function setup() {
  let state='IDLE', sequence=0;
  const view=presentation(), fades=[];
  const controller={activity:()=>({state, since:0, revision:0}), cue:()=>null};
  const player=createAvatarPlayer(controller,()=>0,false,{now:()=>0,hour:()=>12,
    presentation:view,onLifeFade:x=>fades.push(x)});
  function send(scene,time) {
    view.receive({seq:++sequence, epoch:1, source:'simulation',
      value:{mood:'settled',reaction:'natural',strength:0,energy:80,life:{phase:'day',scene}}},time);
    return player.scene(time);
  }
  return {player,send,view,fades,busy:value=>{state=value;}};
}
test('idle schedule debounces, holds a scene, fades once and drops short-lived hints',()=>{
  const {player:p,send,fades}=setup();
  send('swing',0); send('main',1800);
  assert.equal(p.scene(3500),'main'); send('eat_rice',60000);
  assert.equal(p.scene(64000),'main');assert.equal(p.scene(64180),'eat_rice');
  send('sleep',72000); send('swing',78000);assert.equal(p.scene(90000),'eat_rice');
  assert.equal(p.scene(94180),'eat_rice');assert.equal(p.scene(94360),'swing');
  send('swing',100000);assert.equal(p.scene(160000),'swing');
  assert.deepEqual(fades,['out','in','out','in']);
});
test('manual, ongoing work and reduced motion keep priority; invalid and revoked signals clear',()=>{
  const {player:p,send,view,busy}=setup();
  send('sleep',0);p.scene(4000);assert.equal(p.scene(4180),'sleep');
  busy('THINKING');assert.equal(p.scene(5000),'main');
  p.select('eat_rice',6000);assert.equal(p.scene(6100),'eat_rice');
  busy('IDLE');p.select('auto',7000);p.setReduced(true);assert.equal(p.scene(7001),'main');
  p.setReduced(false);send('unknown-scene',8000);assert.equal(view.lifeScene,undefined);
  view.receive({epoch:2,seq:9,source:'none',value:null,boundary:true},10000);
  assert.equal(view.enabled,false);assert.equal(view.lifeScene,undefined);
});
