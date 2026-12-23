import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {appendFile, cp, mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {testPet} from './native-pet-fixture.js';

const avatar = fileURLToPath(new URL('../lib/avatar/', import.meta.url));

async function probe() {
  const receive = window.fishReceive;
  window.fishReceive = async packet => {
    receive(packet);
    if (packet.kind !== 'initialScale') return;
    const rotation = { swing: 7, eat_rice: 12 };
    receive({kind:'bind',generation:1,active:false,rotation,desktopByDefault:true,voice:false});
    document.getElementById('avatar').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}));
    const controls = ['rotationSettings','rotationForm','swingSeconds','eatSeconds','rotationStatus'];
    const scene = document.getElementById('scene');
    scene.value = 'sleep';
    scene.dispatchEvent(new Event('change'));
    const scale = document.getElementById('scale');
    scale.value = 57;
    scale.dispatchEvent(new Event('input'));
    receive({kind:'rotation',generation:1,value:rotation});
    receive({kind:'rotationSaved',generation:1,id:3,value:rotation});
    await new Promise(resolve => setTimeout(resolve, 450));
    receive({kind:'prepareClose',generation:1,id:'test'});
    post({kind:'probe', scale:scale.valueAsNumber, mode:scene.value,
          oldControls:controls.filter(id=>document.getElementById(id)),
          actual:document.getElementById('avatar').dataset.fishScene});
    document.getElementById('close').click();
  };
}

for (const repeats of [1,2]) {
  test(repeats === 1 ? '旧轮换消息不产生保存或覆盖场景' : '旧轮换不阻塞收回、重新打开和独立缩放', {
    skip: process.platform !== 'darwin' || process.env.FISH_CONSOLE_NATIVE_LAYOUT !== '1',
  }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(),'fish-old-settings-'));
    try {
      await cp(avatar,root,{recursive:true});
      await appendFile(path.join(root,'desktop/pet.js'),'\n('+probe.toString()+')();\n');
      const exe = await testPet(root);
      for (let i=0; i<repeats; ++i) {
        const {stdout}=await promisify(execFile)(exe,[root],{timeout:18000});
        const events=stdout.trim().split('\n').map(line=>JSON.parse(line));
        assert.ok(!events.some(e=>['setRotation','error'].includes(e.kind)), stdout);
        assert.deepEqual(events.filter(e=>e.kind==='closeReady').map(e=>e.id),['test'], stdout);
        assert.deepEqual(events.find(e=>e.kind==='probe'), {kind:'probe',scale:57,mode:'sleep',actual:'sleep',oldControls:[]}, stdout);
      }
    } finally { await rm(root,{recursive:true,force:true}); }
  });
}
