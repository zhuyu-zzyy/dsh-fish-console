// UI logic only. Does not use OS keyboard automation or a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {attachLocalChat} from '../../lib/avatar/desktop/local-chat.js';
import {expressions} from '../../lib/avatar/expression-engine.js';

function setup(t, localOnly = false) {
  globalThis.window = Object.assign(new EventTarget(), {fishWindows:true, fishMacApp:true});
  class Input extends EventTarget {
    children = []; textContent = ''; value = ''; hidden = true;
    setAttribute(name, value) { this[name] = value; }
    focus() { this.focused = true; }
    blur() { this.focused = false; }
    requestSubmit() { this.onsubmit(new Event('submit',{cancelable:true})); }
  }
  const elements = new Map(), posts = [];
  const $ = id => { if (!elements.has(id)) elements.set(id,new Input()); return elements.get(id); };
  const chat = attachLocalChat({$, post: m=>posts.push(m), getGeneration:()=>7, notice:()=>{}, layout:()=>{}, showSettings:()=>{}});
  chat.bind({localOnly, chatEnabled:true, chatIdentity:[7,'demo'], offline:false});
  chat.show();
  t.after(()=>{ chat.collapse(); delete globalThis.window; });
  return {chat,$,posts,sends:()=>posts.filter(m=>m.kind==='desktopMessage')};
}

test('Windows local mode cannot send or request topics', t=>{
  const {$,posts,sends}=setup(t,true);
  $('words').value='合成输入';
  $('compose').requestSubmit();
  assert.equal(sends().length,0);
  assert.equal(posts.some(m=>m.kind==='topicList'),false);
  assert.equal($('send').disabled,true);
  $('configureChat').onclick();
  assert.equal(posts.at(-1).kind,'openCenter');
});

test('composition blocks form submission and deactivation, retry keeps original ID', t=>{
  const {$,chat,sends}=setup(t);
  $('words').value='中文输入';
  $('words').dispatchEvent(new Event('compositionstart'));
  $('compose').requestSubmit();
  window.dispatchEvent(new Event('fishDeactivate'));
  assert.equal($('compose').hidden,false);
  assert.equal(sends().length,0);
  $('words').dispatchEvent(new Event('compositionend'));
  assert.equal(sends().length,0);
  $('compose').requestSubmit();
  $('compose').requestSubmit();
  assert.equal(sends().length,1);
  const id=sends()[0].request_id;
  assert.match(id,/^[a-f0-9]{32}$/);
  chat.sent({request_id:id,error:'模拟回执未知'});
  $('compose').requestSubmit();
  assert.equal(sends()[1].request_id,id);
  chat.sent({request_id:id});
  assert.equal($('words').value,'');
  assert.equal($('compose').hidden,true);
});

test('incoming greeting does not reassign existing draft, quick reply respects explicit reference', t=>{
  const {$,chat,sends}=setup(t);
  $('words').value='草稿';
  chat.question({question_id:42,text:'乙'});
  $('compose').requestSubmit();
  assert.equal(sends()[0].reply_message_id,null);
  chat.sent({request_id:sends()[0].request_id});
  chat.question({question_id:58,text:'乙'});
  $('quickReplies').onclick({target:{tagName:'BUTTON',textContent:'合成快捷回复'}});
  assert.equal(sends()[1].reply_message_id,58);
  chat.sent({request_id:sends()[1].request_id});
  assert.equal(sends().length,2);
});

test('all 16 original expression inputs retain finite face values', ()=>{
  assert.equal(Object.keys(expressions).length,16);
  for(const entry of Object.values(expressions)){
    assert.ok(entry.label && Object.values(entry.face).every(Number.isFinite));
  }
});

