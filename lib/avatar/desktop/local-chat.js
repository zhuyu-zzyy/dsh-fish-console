// Input belongs to the native device. The web renderer never receives its credential.
export function attachLocalChat({$, post, getGeneration, notice, layout, showSettings}) {
  const chat = $('chat'), form = $('compose'), words = $('words'), send = $('send');
  const quick = $('quickReplies'), topic = $('desktopTopic'), avatar = $('avatar');
  let enabled = false, question = null, offer = null, identity = null, attempt = null, sending = false;
  let localOnly = false;
  let idleTimer, pointer, draft = null;
  const shared = $('sharedTopic');
  let target = '';
  shared.onchange = () => { target=shared.value; reference(null); attempt=null; layout(); };
  function open(show, focus = false) {
    form.hidden = !show;
    chat.setAttribute('aria-expanded', String(show));
    if (show) {
      if (localOnly && $('notice').textContent.includes('请在控制中心配置')) notice('');
      showSettings(false);
      if (enabled) post({kind:'topicList', generation:getGeneration()});
    }
    layout();
    if (show && focus) { post({kind:'focus'}); words.focus(); }
    if (!show && focus) { words.blur(); post({kind:'defocus'}); }
    clearTimeout(idleTimer);
    if (show) idleTimer = setTimeout(() => { if (!words.value && !sending) open(false); }, 60000);
  }
  function reference(value) {
    question = value;
    const shown = value || offer;
    topic.hidden = !shown;
    $('linkQuestion').hidden = !shown || !!value;
    $('newTopic').hidden = !value;
    $('desktopQuestion').textContent = shown ? (value ? '回复这条问候 · ' : '新问候 · ') + shown.text : '';
    $('desktopQuestion').title = shown?.text || '';
  }
  function busy(value) {
    sending = value;
    shared.disabled = value;
    send.disabled = value || !enabled;
    words.readOnly = $('newTopic').disabled = $('linkQuestion').disabled = value;
    for (const button of quick.children) button.disabled = value;
  }
  chat.hidden = true;
  function enter(show) {
    if (enabled || localOnly) open(show, true);
    else if (window.fishMacApp) notice('暂时无法对话，请检查连接和陪伴工作区。');
    else showSettings(true);
  }
  chat.onclick = () => enter(form.hidden);
  $('configureChat').onclick = () => post({kind:'openCenter', generation:getGeneration()});
  avatar.addEventListener('pointerdown', e => {
    pointer = e.button === 0 ? {id:e.pointerId, x:e.screenX, y:e.screenY, moved:false} : null;
  });
  avatar.addEventListener('pointermove', e => {
    if (pointer?.id === e.pointerId && Math.hypot(e.screenX-pointer.x, e.screenY-pointer.y) >= 4) pointer.moved = true;
  });
  avatar.addEventListener('pointerup', e => {
    if (pointer?.id === e.pointerId && !pointer.moved
        && Math.hypot(e.screenX-pointer.x, e.screenY-pointer.y) < 4) enter(form.hidden);
    pointer = null;
  });
  avatar.addEventListener('pointercancel', () => { pointer = null; });
  window.addEventListener(window.fishWindows ? 'fishDeactivate' : 'blur', () => {
    if (!sending && !composing) open(false);
  });
  $('newTopic').onclick = () => { reference(null); attempt = null; words.focus(); layout(); };
  $('linkQuestion').onclick = () => { target=shared.value=''; reference(offer); attempt = null; words.focus(); layout(); };
  quick.onclick = e => {
    if (e.target.tagName !== 'BUTTON' || !enabled || sending) return;
    words.value = e.target.textContent;
    form.requestSubmit();
  };
  let composing = false;
  words.addEventListener('compositionstart', () => { composing = true; });
  words.addEventListener('compositionend', () => { composing = false; });
  form.onsubmit = e => {
    e.preventDefault();
    const body = words.value.trim();
    if (!body) return;
    const newShared = target.startsWith('new:');
    const text = newShared ? '新建话题 '+body : target ? '续聊 '+target+' '+body : body;
    if (!enabled || !text || sending || composing) return;
    const ref = target ? null : question?.id || null;
    const proof = newShared ? target.slice(4) : null;
    if (!attempt || attempt.text !== text || attempt.reply_message_id !== ref || attempt.topic_grant !== proof) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const request_id = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      attempt = {text, request_id, reply_message_id:ref, topic_grant:proof};
    }
    busy(true);
    post({kind:'desktopMessage', generation:getGeneration(), ...attempt});
  };
  return {
    show() { enter(true); },
    collapse() { if (!form.hidden) open(false, true); },
    topics(m) {
      const previous = target;
      shared.replaceChildren(new Option('仅本机桌宠', ''));
      if (m.enabled) {
        shared.add(new Option('新建共享话题', 'new:'+m.scope+':'+m.revision));
        for (const t of m.topics) shared.add(new Option((t.origin==='qq'?'QQ':'桌宠')+(t.question_id?'问候 #'+t.question_id:'话题')+' · '+t.id, t.id));
      }
      if (previous && !Array.from(shared.options).some(option => option.value === previous)) {
        shared.add(new Option('原话题已不可用，请重新选择', previous));
      }
      shared.value = previous;
      $('sharedTopicLabel').hidden = !enabled || (!m.enabled && !previous);
      layout();
    },
    rememberDraft() {
      if (enabled) draft = words.value.trim() ? {identity, text:words.value, attempt, question, target} : null;
    },
    bind(m) {
      target = shared.value = ''; $('sharedTopicLabel').hidden = true;
      localOnly = window.fishMacApp === true && m.localOnly === true;
      enabled = m.chatEnabled === true && !m.offline && !localOnly;
      identity = enabled ? JSON.stringify(m.chatIdentity) : null;
      attempt = null;
      offer = null;
      busy(false);
      reference(null);
      open(false);
      if (enabled && identity === draft?.identity) {
        words.value = draft.text;
        target = draft.target;
        attempt = draft.attempt;
        reference(draft.question);
      }
      if (!m.offline) draft = null;
      quick.hidden = !enabled;
      chat.hidden = $('chatTarget').hidden = !(enabled || localOnly);
      $('configureChat').hidden = !localOnly;
      $('chatTarget').textContent = localOnly ? '本地模式 · 请在控制中心配置 Kimi K3' :
        enabled ? '本机桌宠 · 主人会话' : '';
      $('edgePeek').title = enabled || localOnly ? '点我对话 · 右键设置 · 向左拖出' : '点击设置 · 向左拖出';
      $('edgePeek').setAttribute('aria-label', $('edgePeek').title);
    },
    question(m) {
      if (!enabled || identity === null || !Number.isSafeInteger(m.question_id) || !m.text) return;
      // An incoming question must not change the meaning of a draft already being typed.
      offer = {id:m.question_id, text:m.text};
      if (words.value.trim() || sending) { reference(null); return; }
      reference(offer);
      open(true);
    },
    sent(m) {
      if (m.request_id !== attempt?.request_id) return;
      busy(false);
      if (m.error) { open(true); notice(m.error); return; }
      words.value = ''; target = shared.value = '';
      draft = null;
      if (question && offer?.id === question.id) offer = null;
      attempt = null;
      reference(null);
      open(false);
    },
  };
}
