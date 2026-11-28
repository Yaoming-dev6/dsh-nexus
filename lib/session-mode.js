// Session mode lives ONLY in host-owned Commands journal (command/run +
// command/done). No sidecar, fake command, custom Session event or migration.
// Detached, archived and restored Sessions retain the same journal. Deleting it
// deletes the selection. A fork's inherited prefix cannot confer consent.
import { watchFile, unwatchFile } from 'node:fs';
import { recordFailure } from './io.js';
const n = v => Number.isSafeInteger(v) && v>=0;
const validId = v => typeof v==='string' && v.length>0 && v.length<=256;
const zero=()=>({modeFile:null,modeStorage:'host command journal',tasks:0,active:0,uncertain:0,memoryDirectory:null,ledgerDirectory:null,partial:'not-inspected'});
const marker='\nNexus-Control: ';
function intent(d){
  if(d?.source?.kind!=='user' || !validId(d.commandId) || typeof d.args!=='string')return;
  const a=d.args.trim();if(d.name==='nexus' && /^(on|off)$/u.test(a))return {source:'command',to:a==='on'?'nexus':'normal'};
  const m=d.name==='nexus-mode-ui' && /^(on|off) (0|[1-9]\d*)$/u.exec(a);if(m && n(Number(m[2])))return {source:'ui',to:m[1]==='on'?'nexus':'normal',cas:Number(m[2])};
}
function control(r,s){return {v:1,id:s.id,createdAt:s.header.createdAt,commandId:r.commandId,runSeq:r.runSeq,base:r.base,source:r.source,from:r.from,to:r.to};}
function receipt(text,source){if(typeof text!=='string'||text.length>8192)return null;try{
  if(source==='ui')return JSON.parse(text).control;
  const i=text.lastIndexOf(marker);return i<0?null:JSON.parse(text.slice(i+marker.length));
}catch{return null;}}
function timeOf(event){return new Date(event.time).toISOString();}
function initial(){return {cursor:0,revision:0,requested:'normal',sinceSeq:null,wait:false,open:null,run:null,warning:null,history:[]};}
function record(state,entry){state.history.push(entry);if(state.history.length>128)state.history.shift();}
// rc.5 compatibility bridge, not the new projection API: its register() checkpoints
// EVERY Session, including ordinary chats. Do not manufacture that extra durable
// state. Missing authoritative methods fail closed. Session.seq is the exclusive
// next offset. Snapshot only the tail since
// the last read. Ignore similarly named chat/tool/plugin records entirely.
function fold(st,e,s){
  if(e.seq!==st.cursor++)throw Error('宿主日志有空洞或顺序不连续。');
  if(!s.isOwnSeq(e.seq))return;
  const d=e.data;
  if(e.type==='turn/start'){
    if(!n(d?.turn))throw Error('无法确认宿主回合起点。');st.open=d.turn;
    if(st.wait && st.requested==='nexus'){st.wait=false;st.sinceSeq=e.seq;}return;
  }
  if(e.type==='turn/end'){if(st.open===d?.turn)st.open=null;return;}
  if(e.type==='command/run'){
    const op=intent(d);if(!op || (op.cas!==undefined && op.cas!==st.revision))return;
    const run={...op,commandId:d.commandId,runSeq:e.seq,base:st.revision,from:st.requested,priorSince:st.sinceSeq,priorWait:st.wait};
    st.run=run; // Only latest valid intent may commit; out-of-order done never reopens.
    st.sinceSeq=null;st.wait=false;st.requested='normal';st.warning='已收到本会话切换命令；核实最终回执前保持普通模式。';return;
  }
  if(e.type!=='command/done' || !st.run || d?.commandId!==st.run.commandId)return;
  const r=st.run;st.run=null;
  const c=receipt(d.text,r.source),expected=control(r,s);
  if(d.kind!=='success'||!c||!Object.keys(expected).every(k=>expected[k]===c[k])){
    // Even if writing the DONE result failed, an OFF RUN is a fail-closed veto.
    // An unsuccessful ON cannot grant new permission.
    if(r.to==='normal'||st.requested==='normal')st.warning='会话切换回执缺失、失配或失败；不启用 Nexus。';
    return;
  }
  const changed=r.from!==r.to;
  st.requested=r.to;st.warning=null;
  if(!changed && r.to==='nexus'){st.wait=r.priorWait;st.sinceSeq=r.priorSince;}
  if(changed){st.revision=r.base+1;st.wait=r.to==='nexus' && st.open!==null;st.sinceSeq=r.to==='nexus'&&!st.wait?e.seq+1:null;
    record(st,{revision:st.revision,from:r.from,to:r.to,source:r.source,at:timeOf(e),seq:e.seq,commandId:r.commandId});}
}

export function mountSessionMode(ctx,{configPath,globalAllowed,artifacts=()=>({})}){
  const states=new WeakMap(), liveRepeat=new WeakMap(), active=new Map(), listeners=new Set(), diagnosed=new Map();let watching=false;
  // A redundant live ON is not OFF. Keep the previously authorized interval for
  // work already owned by this exact Session while its command is committing.
  // Never reconstruct this transient lease on restore or for another object.
  function enterRepeat(s,commandId){const run=state(s).run;if(active.get(s.id)===s && run?.commandId===commandId && run.from==='nexus' && run.to==='nexus' && n(run.priorSince))liveRepeat.set(s,commandId);}
  function finishRepeat(s,commandId){if(liveRepeat.get(s)===commandId){liveRepeat.delete(s);view(s);}}
  function diagnose(id,e){const error=String(e?.message||e);if(diagnosed.get(id)!==error){diagnosed.set(id,error);if(diagnosed.size>128)diagnosed.delete(diagnosed.keys().next().value);recordFailure({step:'读取/提交会话模式',input:id,sessionId:id,error,impact:'本会话退回普通模式。',next:'核对宿主命令日志、持久化状态和会话身份。'});}return error;}
  function stopWatch(){if(!active.size && watching){unwatchFile(configPath,refreshGlobal);watching=false;}}
  function off(id){active.delete(id);stopWatch();for(const f of listeners)try{f(id);}catch(e){diagnose(id,e);}}
  function global(){try{return globalAllowed()===true;}catch{return false;}}
  function refreshGlobal(){if(!global())for(const id of [...active.keys()])off(id);}
  function track(s,enabled){if(enabled){active.set(s.id,s);if(configPath&&!watching){watchFile(configPath,{persistent:false,interval:400},refreshGlobal);watching=true;}}else if(active.has(s.id))off(s.id);}
  function seedFor(s){const role=ctx.get('nexusDelegateRole');const seed=role?.seedOf?.(s.id);
    if(!seed)return null;
    if(!n(seed.seq)||seed.seq>s.seq || seed.createdAt!==s.header.createdAt || !validId(seed.parent) || !n(seed.at) || !['child','reviewer'].includes(role.roleOf(s.id)))throw Error('子任务专用派单身份或继承边界不完整。');
    return seed;
  }
  function state(s){if(!validId(s?.id)||s.id!==s.header?.id||!n(s.header.createdAt)||!n(s.seq)||typeof s.isOwnSeq!=='function')throw Error('缺少可信会话身份、日志或 fork 边界。');
    const seed=seedFor(s);let st=states.get(s);
    if(!st || st.seed!==seed){st=initial();st.seed=seed;if(seed){st.revision=1;st.requested='nexus';st.sinceSeq=seed.seq;record(st,{revision:1,from:'normal',to:'nexus',source:'inherit',at:new Date(seed.at).toISOString(),seq:seed.seq,parentSessionId:seed.parent});}states.set(s,st);}
    if(st.cursor>s.seq)throw Error('宿主日志倒退，不能采信旧的模式。');
    if(st.cursor<s.seq){const end=s.seq;for(const e of s.snapshotEvents(st.cursor,end))fold(st,e,s);if(st.cursor!==end)throw Error('宿主日志不完整。');}
    return st;
  }
  function view(a,detail=false){const s=a?.session||a,id=validId(s?.id)?s.id:null,globalEnabled=global();let v={sessionId:id,mode:'normal',requested:'normal',enabled:false,globalEnabled,pending:false,revision:0,sinceSeq:null,changedAt:null,source:null,warning:null,artifacts:zero()};
    if(!id)return {...v,warning:'没有可核实的当前会话。'};
    try{const st=state(s),last=st.history.at(-1);v={...v,requested:st.requested,revision:st.revision,pending:globalEnabled&&st.wait,source:last?.source??null,changedAt:last?.at??null,warning:st.warning||(!last?'无本会话开启记录，按普通模式。':null)};
      if(st.requested==='nexus' && !st.wait && globalEnabled){v.enabled=true;v.mode='nexus';v.sinceSeq=st.sinceSeq;}
      if(globalEnabled && st.run && active.get(id)===s && liveRepeat.get(s)===st.run.commandId){v.existingWorkEnabled=true;v.warning='重复开启正在核实：暂不受理新任务，已授权的任务继续。';}
      if(detail){v.history=st.history.map(x=>({...x}));Object.assign(v.artifacts,artifacts(s));}
    }catch(e){states.delete(s);v={...v,enabled:false,mode:'normal',sinceSeq:null,pending:false,warning:diagnose(id,e)};}
    if(!globalEnabled)v.warning='Nexus 全局总闸关闭或不可验证。'+(v.warning||'');track(s,v.enabled||v.existingWorkEnabled===true);return v;
  }
  function set(agent,args){const v=view(agent),fail=error=>({...v,ok:false,error});const s=agent?.session;
    if(!s||ctx.get('agents')?.get?.(s.id)!==agent)return fail('只接受已验证的当前会话用户命令。');
    try{const st=state(s),r=st.run;
      if(!validId(args?.commandId)||!r||r.commandId!==args.commandId||r.source!==args.source||r.to!==args.mode || r.base!==args.revision || st.revision!==args.revision)return fail('命令未获本会话授权或模式版本已变化，请刷新。');
      if(r.to==='nexus'&&!v.globalEnabled)return fail('全局总闸已关闭或不可验证；未启用 Nexus。');
      const changed=r.from!==r.to,pending=r.to==='nexus' && (changed?st.open!==null:r.priorWait);
      return {...v,ok:true,requested:r.to,mode:r.to==='nexus'&&!pending?'nexus':'normal',enabled:r.to==='nexus'&&!pending,pending,revision:r.base+(changed?1:0),control:control(r,s)};
    }catch(e){return fail(diagnose(s.id,e));}
  }
  const continues=a=>{const v=view(a);return v.enabled || v.existingWorkEnabled===true;};
  const api={get:a=>view(a),continues,inspect:a=>view(a,true),set,globalEnabled:global,refreshGlobal,onOff:f=>(listeners.add(f),()=>listeners.delete(f)),
    inherit(parent,child){try{if(!continues(parent)||parent===child||ctx.get('agents')?.get?.(parent.session.id)!==parent||ctx.get('agents')?.get?.(child?.session.id)!==child)return {ok:false,error:'父子会话当前身份或模式不符。'};
      const v=view(child);return v.enabled && v.source==='inherit' && seedFor(child.session)?.parent===parent.session.id?{ok:true,...v}:{ok:false,error:'缺少该父创建的独立子任务证据，或子会话有自己的选择。'};
    }catch(e){return {ok:false,error:String(e?.message||e)};}}};
  ctx.provide('nexusSessionMode',api);
  ctx.inject?.(['commands'],sub=>{
    for(const [name,source] of [['nexus','command'],['nexus-mode-ui','ui']])sub.commands?.register?.({name,definitionId:'nexus.'+name,recordInput:true,description:'只切换本会话 Nexus，无自动派单或历史回填。',input:{hint:source==='ui'?'on|off <revision>':'on | off | status'},
      handler:async({agent,rawInput,commandId,signal})=>{const s=agent.session;try{try{enterRepeat(s,commandId);}catch{/* view diagnoses invalid history */}signal?.throwIfAborted();const arg=rawInput.trim(),v=view(agent,true);
        if(source==='command'&&(arg===''||arg==='status'))return {kind:'success',text:JSON.stringify(v)};
        const m=(source==='command'?/^(on|off)$/u:/^(on|off) (0|[1-9]\d*)$/u).exec(arg);
        if(!m)return {kind:'error',text:'使用 /nexus on、/nexus off 或 /nexus status；未作修改。'};
        // Flush the user's RUN (particularly OFF's veto) before promising a change.
        // Commands writes DONE only AFTER this handler; its ordinary durability
        // checkpoint is host-owned. Never forge DONE or claim a power-loss guarantee.
        try{const sessions=ctx.get('sessions');if(typeof sessions?.flush==='function')await sessions.flush(agent.session);else if(ctx.get('sessionPersistence'))throw Error('没有仅针对本会话的持久化屏障。');}catch(e){return {kind:'error',text:'宿主未能持久化模式意图：'+diagnose(agent.session.id,e)};}
        signal?.throwIfAborted();const r=set(agent,{source,commandId,mode:m[1]==='on'?'nexus':'normal',revision:m[2]===undefined?v.revision:Number(m[2])});
        return {kind:r.ok?'success':'error',text:!r.ok?r.error:source==='ui'?JSON.stringify({sessionId:r.sessionId,mode:r.mode,requested:r.requested,pending:r.pending,revision:r.revision,control:r.control}):`本会话 ${r.sessionId}：${r.pending?'现在普通模式，下一回合启用 Nexus':r.enabled?'Nexus 模式（从本次回执后生效）':'普通模式'}；来源 command。${marker}${JSON.stringify(r.control)}`};
      }finally{if(liveRepeat.get(s)===commandId)setImmediate(()=>finishRepeat(s,commandId)).unref?.();} }});
  });
  // The command's own get already observes an OFF, even in a minimal host. This
  // feed ensures cancellation for conjoined command batches and failed handlers.
  ctx.on?.('session/event',(s,e)=>{if(!active.has(s.id))return;
    if(e.type==='command/done'){finishRepeat(s,e.data?.commandId);return;}
    if(e.type!=='command/run')return;const op=intent(e.data);if(op?.to==='normal')view(s);else if(op?.to==='nexus'){try{enterRepeat(s,e.data.commandId);}catch{view(s);}}
  });
  ctx.on?.('session/disposed',s=>{active.delete(s.id);states.delete(s);stopWatch();});
  ctx.effect?.(()=>()=>{if(watching)unwatchFile(configPath,refreshGlobal);watching=false;active.clear();listeners.clear();});return api;
}
