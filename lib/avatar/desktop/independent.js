// The native page only receives the backend's live desktop projection.
export function attachDesktop({$, post, appearanceDriver, controller, player, event, setVoice, setPreferenceExpression, notice, layout,
    showSettings, getGeneration, getVoice, getExpression}) {
  const receive = window.fishReceive;
  let last = 0, current = null;
  const ambient = new Map();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let preferReduced = false;
  reduced.addEventListener('change', () => player.setReduced(preferReduced || reduced.matches));
  const update = change => post({kind:'appearanceChange', generation:getGeneration(), change});
  $('chat').hidden = true;
  $('compose').onsubmit = e => e.preventDefault();
  $('chat').onclick = () => showSettings(true);
  $('edgePeek').title = '点击设置 · 向左拖出';
  $('edgePeek').setAttribute('aria-label', '小肥鱼在右侧探头，点击设置或向左拖出');
  $('defaultMode').parentNode.lastChild.textContent = ' 启动小肥鱼时自动打开桌宠';
  $('scale').addEventListener('change', () => update({scale:$('scale').valueAsNumber}));
  $('resetScale').addEventListener('click', () => update({scale:100}));
  $('voice').onclick = async () => { update({voice:await setVoice(!getVoice())}); };
  $('scene').addEventListener('change', () => update({scene:$('scene').value}));
  $('expression').addEventListener('change', () => update({expression:getExpression()}));
  const terminal = new Set(['completed','failed','timed_out','cancelled']);
  function activity(m) {
    if (m.id <= last) return;
    last = m.id;
    if (!m.selected) {
      if (terminal.has(m.state)) ambient.delete(m.run);
      else ambient.set(m.run,m.state);
      controller.ambient({count:ambient.size, tools:[...ambient.values()].includes('tool') ? ['工具'] : [], progress:''});
      return;
    }
    const turn = String(m.run);
    if (m.state === 'started') { current=turn; event({type:'turn/start',data:{turn}}); }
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
      }
      event({type:'turn/end',data:{turn,reason:{kind:m.state==='completed'?'completed':m.state==='cancelled'?'aborted':'error'}}});
      current = null;
    }
  }
  window.fishReceive = m => {
    if (m.kind === 'bind') {
      last=0;current=null;ambient.clear();appearanceDriver?.reset();
      receive(m);
      const opt=m.preferences;
      if (opt) {
        $('scale').value=opt.scale;
        preferReduced=opt.reduced;
        player.setReduced(preferReduced || reduced.matches);
        player.select(opt.scene);
        setPreferenceExpression(opt.expression);
      }
      $('pet').setAttribute('aria-label',(m.name || '小肥鱼')+'桌宠');
      if (m.offline) notice('后端离线 · 等待重新连接');
      layout();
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
    if (m.kind==='activity' && m.generation===getGeneration()) activity(m);
    else receive(m);
  };
}
