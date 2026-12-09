// A read-only presentation layer. All targets are authored against the original four models.
// Values are offsets from neutral (eye openness is a multiplier); speech owns MouthOpenY.
const make = (label, original, eyes, smile, brow, mouth, tilt, gazeX, gazeY, pitch = 0, asymmetric = 0) => ({
  label, original, face: {EyeLOpen:eyes-1, EyeROpen:eyes-1, EyeSmile:smile, BrowLY:brow+asymmetric,
    BrowRY:brow-asymmetric, MouthForm:mouth, AngleZ:tilt, EyeBallX:gazeX, EyeBallY:gazeY, AngleY:pitch},
});
export const expressions = Object.freeze({
  happy:make('开心','happy',.83,.88,.24,.9,3,0,.08),
  gentle:make('温柔','组合',.90,.43,.16,.48,-3,-.08,.05),
  calm:make('平静','neutral',.96,.12,.02,.09,0,0,0),
  excited:make('兴奋','组合',1.15,.57,.78,.98,6,.16,.24,5),
  shy:make('害羞','组合',.75,.58,.25,.44,-10,-.63,-.48,-5),
  surprised:make('惊喜','surprised',1.20,.08,.95,.19,-4,.1,.34,5),
  curious:make('好奇','curious',1.12,.1,.45,.12,12,.43,.19,2,.15),
  proud:make('得意','组合',.8,.55,.35,.78,6,.38,.31,6,.15),
  worried:make('关切','组合',1.03,.03,-.27,-.27,-7,.08,-.12,-2,.4),
  sad:make('难过','sad',.80,0,-.76,-.85,-6,-.21,-.5,-5),
  disappointed:make('失落','组合',.73,0,-.57,-.55,4,.23,-.42,-4),
  angry:make('生气','组合',.82,0,-.86,-.68,2,0,.24,2,.09),
  resigned:make('无奈','confused',.79,0,-.05,-.31,-10,.48,-.12,-2,.59),
  sleepy:make('困倦','组合',.48,.04,-.26,.01,-7,-.09,-.35,-6),
  lazy:make('慵懒','组合',.68,.25,.06,.17,8,.31,-.14,-3),
  natural:make('自然','neutral',1,0,0,0,0,0,0),
});
const baseline = {settled:'natural',cheerful:'happy',quiet:'calm',lively:'excited',subdued:'sad'};
const caps = {EyeLOpen:[0,1.2],EyeROpen:[0,1.2],EyeSmile:[0,1],BrowLY:[-1,1],BrowRY:[-1,1],
  MouthForm:[-1,1],AngleZ:[-15,15],EyeBallX:[-1,1],EyeBallY:[-1,1],AngleY:[-12,12]};
const keys = Object.keys(caps);
const clip = (v,min,max) => Math.min(max, Math.max(min,v));
export const limits = { hold:680, pulseCooldown:2000, sceneCooldown:1600 };
export function available(scene, parameters, expression) {
  const spec=expressions[expression];
  if (!spec) return [];
  return keys.filter(k=>scene!=='sleep' && spec.face[k]!==0 && parameters.includes('Param'+k)).map(k=>'Param'+k);
}
export function presentation() {
  let view=null, active=null, queued=null, changed=-Infinity, lastAt=null, pulseAt=-Infinity;
  let deltas={}, speed=1, pulses=0, switches=0, frames=0, lastFrame=null, lastSource='';
  let epoch=0, seen=0, speakingFrames=0, peakMouth=0;
  function clear() {view=active=queued=null; deltas={}; lastAt=null; pulseAt=changed=-Infinity; speed=1; lastFrame=null; lastSource='';}
  function receive(p,t) {
    if (!Number.isSafeInteger(p.seq) || p.seq<=seen || !Number.isSafeInteger(p.epoch) || p.epoch<epoch) return false;
    seen=p.seq;
    if (p.boundary || p.epoch!==epoch) {clear();epoch=p.epoch;}
    const s=p.value;
    if (!s) {clear(); return true;}
    if (!Object.hasOwn(baseline,s.mood) || !Object.hasOwn(expressions,s.reaction) ||
        !Number.isFinite(s.strength) || !Number.isFinite(s.energy)) {clear(); return false;}
    view={...s,strength:clip(s.strength,0,1),energy:clip(s.energy,0,100)};
    if (!['morning','day','midday','afternoon','evening','night'].includes(s.life?.phase) ||
        !['main','swing','eat_rice','sleep'].includes(s.life?.scene)) delete view.life;
    lastSource=p.source;
    const pending=queued?.value===view.reaction && queued.pulse;
    queued={value:view.reaction, pulse:p.pulse===true || !!pending, at:pending ? queued.at : t};
    if (!active || p.sync || p.boundary) {active=queued.value; changed=t; if (!p.pulse || p.sync) queued=null;}
    return true;
  }
  function frame(pose,t,assets,scene,state,manual,reduced) {
    frames++;
    const dt=lastAt===null ? 16 : clip(t-lastAt,0,80);
    lastAt=t;
    if (!view) return pose;
    if (queued && (queued.value===active || t-changed>=limits.hold)) {
      if (active!==queued.value) {active=queued.value;changed=t;switches++;}
      if (queued.pulse && t-queued.at<1100 && t-pulseAt>=limits.pulseCooldown && !manual && !reduced && scene!=='sleep' && state==='IDLE') {
        pulseAt=t;pulses++;
      }
      queued=null;
    }
    const ease=1-Math.exp(-dt/(reduced ? 320 : 175));
    speed+=((reduced || manual || state!=='IDLE' ? 1 : .77+view.energy*.0044)-speed)*ease;
    const offset=expressions[active || 'natural'].face, base=expressions[baseline[view.mood]].face;
    const strength=active===view.reaction ? view.strength : Math.min(.5,view.strength);
    const pulse= !reduced && state==='IDLE' && !manual && t-pulseAt<800 ? Math.sin(Math.PI*(t-pulseAt)/800) : 0;
    const out={...pose}, applied={};
    for (const key of keys) {
      const param='Param'+key;
      if (!assets.parameters?.has(param) || scene==='sleep') continue;
      const head=key.startsWith('Angle') || key.startsWith('EyeBall');
      if (manual || state==='ERROR' || (head && (reduced || state!=='IDLE'))) {deltas[key]=0; continue;}
      const factor=state==='IDLE' || state==='SPEAKING' ? 1 : .45;
      const target=(base[key]*.28*(1-strength)+offset[key]*strength*(1+pulse*.11))*factor;
      const value=(deltas[key] || 0)+(target-(deltas[key] || 0))*ease;
      deltas[key]=value;
      const eyelid=key.endsWith('Open');
      const original=pose[param] ?? (eyelid ? 1 : 0);
      out[param]=clip(eyelid ? original*(1+value) : original+value,...caps[key]);
      applied[param]=Number(out[param].toFixed(3));
    }
    if (scene==='main' && state==='SPEAKING') {
      speakingFrames++;
      peakMouth=Math.max(peakMouth, out.ParamMouthOpenY || 0);
    }
    lastFrame={scene,state,reaction:active,mood:view.mood,strength,energy:view.energy,source:lastSource,
      ...(view.life ? {life:view.life} : {}),reduced,manual,speed:Number(speed.toFixed(3)),parameters:applied,mouth:out.ParamMouthOpenY ?? null};
    return out;
  }
  return {receive,frame,get lifeScene(){return view?.life?.scene;},get speed(){return speed;},get enabled(){return !!view;},
    reset(){clear();epoch=0;seen=0;},
    status(){return {enabled:!!view,frames,pulses,switches,speakingFrames,peakMouth,seq:seen,frame:lastFrame};}};
}
