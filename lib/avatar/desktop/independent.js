import { isMode } from '../scene-rules.js';
import {attachLocalChat} from './local-chat.js';

// Only the authenticated native device can submit input to its local conversation.
export function attachDesktop({$, post, appearanceDriver, controller, player, event, setVoice, setPreferenceExpression, notice, layout,
    showSettings, getGeneration, getVoice, getExpression}) {
  const receive = window.fishReceive;
  let last = 0, current = null, connected = false;
  const ambient = new Map();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let preferReduced = false;
  reduced.addEventListener('change', () => player.setReduced(preferReduced || reduced.matches));
  const update = change => post({kind:'appearanceChange', generation:getGeneration(), change});
  const chat = attachLocalChat({$, post, getGeneration, notice, layout, showSettings});
  $('defaultMode').parentNode.lastChild.textContent = ' 启动小肥鱼时自动打开桌宠';
  $('scale').addEventListener('change', () => update({scale:$('scale').valueAsNumber}));
  $('resetScale').addEventListener('click', () => update({scale:100}));
  $('voice').onclick = async () => { update({voice:await setVoice(!getVoice())}); };
  $('scene').addEventListener('change', () => update({scene:$('scene').value}));
  $('expression').addEventListener('change', () => update({expression:getExpression()}));
  const terminal = new Set(['completed','failed','timed_out','cancelled']);
  function activity(m) {
    if (m.id <= last || (m.proactive && !$('compose').hidden)) return;
    last = m.id;
    if (!m.selected) {
      if (terminal.has(m.state)) ambient.delete(m.run);
      else ambient.set(m.run,m.state);
      controller.ambient({count:ambient.size, tools:[...ambient.values()].includes('tool') ? ['工具'] : [], progress:''});
      return;
    }
    const turn = String(m.run);
    if (m.state === 'started') { current=turn; event({type:'turn/start',data:{turn}}); }
    if (m.state === 'completed' && m.text && current !== turn) {
      current=turn; event({type:'turn/start',data:{turn}});
    }
    if (!appearanceDriver && current === null && terminal.has(m.state) && m.state!=='completed')
      event({type:'turn/end',data:{reason:{kind:m.state==='cancelled'?'aborted':'error'}}});
    if (current !== turn) return;
    if (m.state === 'model') event({type:'step/start',data:{turn}});
    if (m.state === 'tool') event({type:'tool/call',data:{turn,callId:'current',name:'工具'}});
    if (m.state === 'tool_done') event({type:'tool/result',data:{turn,message:{toolCallId:'current'}}});
    if (terminal.has(m.state)) {
      if (m.state === 'completed' && m.text) {
        event({type:'assistant/message',data:{turn,message:{content:[{type:'text',text:m.text}]}}});
        post({kind:'captioned', generation:getGeneration(), run:m.run, length:[...m.text].length});
        chat.question(m);
      }
      event({type:'turn/end',data:{turn,reason:{kind:m.state==='completed'?'completed':m.state==='cancelled'?'aborted':'error'}}});
      current = null;
    }
  }
  window.fishReceive = m => {
    if (m.kind === 'presenceProbe' && m.generation === getGeneration()) {
      post({kind:'presenceSample', generation:getGeneration(), request:m.request, chat_open:!$('compose').hidden});
      return;
    }
    if (m.kind === 'bind') {
      const reconnecting = !connected;
      connected = !m.offline;
      last=0;current=null;ambient.clear();appearanceDriver?.reset();
      chat.rememberDraft();
      receive(m);
      chat.bind(m);
      const opt=m.preferences;
      if (opt) {
        $('scale').value=opt.scale;
        preferReduced=opt.reduced;
        player.setReduced(preferReduced || reduced.matches);
        const mode = isMode(opt.scene) ? opt.scene : 'main';
        player.select(mode);
        setPreferenceExpression(opt.expression === 'random' || (mode !== 'main' && opt.expression === 'closed')
          ? opt.expression : 'auto');
      }
      $('pet').setAttribute('aria-label',(m.name || '小肥鱼')+'桌宠');
      if (m.offline) notice('后端离线 · 等待重新连接');
      else if (m.localOnly && window.fishMacApp && reconnecting) notice('本地模式 · 请在控制中心配置 Kimi K3');
      layout();
      return;
    }
    if (m.kind === 'petCommand' && m.generation === getGeneration()) {
      const [cmd,value] = m.name.split(':');
      if (cmd === 'chat') chat.show();
      else if (cmd === 'hide') $('close').click();
      else if (cmd === 'settings') { chat.collapse(); showSettings(true); }
      else if (cmd === 'collapse') { chat.collapse(); showSettings(false); }
      else if (cmd === 'scene' || cmd === 'scale') {
        if (!connected) return notice('后端离线 · 请连接后再修改外观');
        if (cmd === 'scene' && !isMode(value)) return notice('不支持的待机场景');
        const control = $(cmd);
        control.value = value;
        control.dispatchEvent(new Event('input'));
        control.dispatchEvent(new Event('change'));
      }
      return;
    }
    if (appearanceDriver && m.kind==='expression' && m.generation===getGeneration()) {
      if (appearanceDriver.receive(m,performance.now()) && m.clearInteraction) {current=null; controller.reset();}
      return;
    }
    if (appearanceDriver && m.kind==='expressionMetrics' && m.generation===getGeneration()) {
      post({kind:'expressionMetrics',generation:getGeneration(),metrics:appearanceDriver.status()});
      return;
    }
    if (m.kind==='desktopTopics' && m.generation===getGeneration()) {chat.topics(m);return;}
    if (m.kind==='desktopSent' && m.generation===getGeneration()) chat.sent(m);
    else if (m.kind==='activity' && m.generation===getGeneration()) activity(m);
    else receive(m);
  };
}
