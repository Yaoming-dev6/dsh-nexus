// Offline rc.5 contract double, with separate claim/admission/log/stop boundaries.
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { apply } from '../lib/delegate/index.js';
export const flash = {provider:'deepseek-official',model:'deepseek-flash'}, sol={provider:'openai-codex',model:'gpt-6.2-sol'}, astra={provider:'openai-codex',model:'gpt-6.2-astra'};
export const parentId = 'session-parent-12345678', targetId = 'session-target-12345678';
export const privateRoute = {provider:'deepseek-account',model:'deepseek-flash'};
export const next = () => new Promise(r => setImmediate(r));
export function harness(opts={}) {
  const root = mkdtempSync(join(tmpdir(),'nexus-delegate-')), dataDir=join(root,'db');
  const h={root,dataDir,requests:[],preflights:[],sends:[],selects:[],removes:[],cancels:[],appends:[],notices:[],created:0,resumed:0,mode:'success',...opts};
  h.agents=new Map(); h.guards=[]; h.contexts=[]; h.ws={id:'ws',path:root,sessionIds:[parentId,targetId]};
  h.policy=[flash,sol,astra]; h.parentRoute={...flash}; h.parentMode='workspace-write'; h.targetMode='read-only';
  // Existing delegation suites exercise explicitly authorized sessions. The new
  // session-mode suite mounts the real mode owner and tests the normal default.
  const services={nexusSessionMode:{get:a=>({enabled:!!a}),inherit:()=>({ok:true}),onOff:()=>()=>{}},workingDirectory:{ensure:async()=>root,get:s=>h.effectiveCwd === undefined ? s.header.cwd : h.effectiveCwd},workspaceRegistry:{list:()=>[h.ws],archivedSessionIds:[],resolveByPath:async()=>h.ws},
    agents:{get:id=>h.agents.get(id),turnBoundaryOf:s=>s.boundary,resume:()=>assert.fail('must not use raw resume')},
    agentPresets:{presetForSession:()=>h.target.preset},
    sessionQuery:{readSession:async id=>({session:{id,cwd:root},events:h.target.events}),observeSession:async id=>({header:h.target.session.header.id? h.target.session.header : {id,cwd:root},cursor:h.target.session.seq-1,events:h.target.events,projections:{values:{agentPreset:h.recordedPreset,workingDirectory:root,modelSelection:{next:h.target.selected},inbox:{'next-turn':h.target.queue,'next-step':[]}}},[Symbol.dispose](){}})}, 
    sessionController:{create:async req=>{h.created++; if(h.createError) throw Error(h.createError);const id=h.returnedId || req?.sessionId || ('session-new-12345678-'+h.created); if(!h.inactive){h.last=h.make(id,h.initialRoute||flash);h.agents.set(id,h.last);h.onCreated?.(h.last)}return {sessionId:id}},
      resolveAgent:async id=>{if(h.resolveError) return {error:new Error(h.resolveError)}; if(!h.agents.has(id)){h.resumed++;h.agents.set(id,h.target);h.target.preset=h.restoredPreset ?? h.recordedPreset;h.target.session.append('session/end-seed',{});h.onResumed?.(h.target)}return {agent:h.agents.get(id)}}},
    systemPrompt:{context:c=>{h.contexts.push(c);return ()=>{}}},approval:{overrideOf:s=>s.approvalPolicy},sandboxPolicy:{overrideOf:s=>s.id===parentId?h.parentMode:(s.sandboxMode??h.targetMode),resolve:({session:s})=>({mode:s.id===parentId?h.parentMode:(s.sandboxMode||h.targetMode),workspaceRoot:root,additionalWritableRoots:s.id===parentId?h.parentRoots:h.childRoots})},
    llm:{resolveCallConfig:async r=>{h.preflights.push({...r});await h.onPreflight?.(r);if(h.adapterError || (r.reasoningEffort && !['low','high','max'].includes(r.reasoningEffort))) throw Error(h.adapterError || 'unsupported effort'); return {...r,reasoningEffort:r.reasoningEffort || 'low'}}}};
  h.services=services;
  h.make=(id,initial)=>{
    const a={ctx:{get:n=>services[n]},events:[],selected:initial,status:'idle',seq:0,count:0,open:null,queue:[],maintenance:false};
    a.session={id,seq:0,isOwnSeq:seq=>seq>=0 && seq<a.session.seq,header:{id,cwd:root,createdAt:Date.now()},boundary:{openTurnStartSeq:null,lastTurn:0},snapshotEvents:(from=0)=>a.events.filter(e=>e.seq>=from),requestHeader:()=>a.header,
      append:(type,data)=>{const e={seq:a.session.seq++,time:Date.now(),type,data};a.events.push(e);if(type==='approval/policy')a.session.approvalPolicy=data.policy;if(type==='sandbox/mode'){ h.appends.push(data); a.session.sandboxMode=data.mode; } if(type==='request/header')a.header=data.header;
        if(type==='turn/start')a.session.boundary={lastTurn:data.turn,openTurnStartSeq:e.seq};if(type==='turn/end')a.session.boundary.openTurnStartSeq=null;
        h.emit('session/event',a.session,e);return e;}};
    a.model={current:()=>a.selected, select:r=>{a.selected=r;h.selects.push({...r})}};
    a.inbox={get nextTurn(){return a.queue},get nextStep(){return []},remove:id=>{h.removes.push(id); const i=a.queue.findIndex(m=>m.id===id);if(i<0 || h.cannotRemove)return false;
      const [m]=a.queue.splice(i,1);h.emit('agent/inbox/discarded',{agent:a,message:m});return true;}};
    a.cancel=(...args)=>{h.cancels.push(args);if(h.cancelEnds)a.end('aborted')};a.idle=Promise.withResolvers();a.whenIdle=()=>a.idle.promise;
    a.runMaintenance=async fn=>{if(a.status!=='idle'||a.maintenance) throw Error('active work/maintenance');a.maintenance=true;try{await fn(new AbortController().signal)}finally{a.maintenance=false; if(a.queue.length && h.mode!=='queue') await a.play()}};
    a.followup=m=>{a.queue.push(m);h.sends.push(m);if(h.throwAfterEnqueue)throw Error('after enqueue')};
    a.start=(m,claim=true)=>{a.status='running';a.open=++a.count;a.session.append('turn/start',{turn:a.open});a.msg=m;if(claim)h.emit('agent/inbox/claimed',{agent:a,message:m,turn:a.open})};
    a.log=()=>a.session.append('user/message',a.msg);
    a.reply=(text)=>{const r={...a.selected,reasoningEffort:a.selected.reasoningEffort || 'low'};h.requests.push(r);a.session.append('request/header',{header:{config:r}});a.session.append('assistant/message',{turn:a.open,step:1,message:{role:'assistant',source:{kind:'model',provider:r.provider,model:r.model},content:[{type:'text',text}]}})};
    a.end=(kind,error)=>{a.session.append('turn/end',{turn:a.open,reason:{kind,...error && {error:{code:'TEST',message:error}}}});a.open=null;a.status='idle';a.idle.resolve()};
    a.play=async()=>{const m=a.queue.shift();if(!m)return; if(h.mode==='gap'){a.start(m,false);return}a.start(m);if(h.mode==='claimed')return;
      h.beforeStep?.(a);const dec=await h.preStep(a,[m]);if(dec.kind==='reject'){a.end('blocked');return}a.log(); if(h.mode==='open') return;
      if(h.mode==='error'){a.end('error','fixture model error');return}a.reply(h.mode==='interleave'?'our partial':'receipt '+m.id);a.end(h.mode==='interleave'?'aborted':'completed');
      if(h.mode==='interleave'){a.start({id:'other',source:{kind:'user'}},false);a.log();a.reply('foreign receipt');a.end('completed')}
    }; return a;
  };
  h.target=h.make(targetId,h.targetRoute||flash);h.recordedPreset='non-default-preset'; if(!h.cold) h.agents.set(targetId,h.target);
  h.parent={session:{id:parentId,header:{cwd:root},requestHeader:()=>({config:{...flash,reasoningEffort:'max'}}),snapshotEvents:()=>h.policy ? [{type:'subagent/model-selection-policy',data:{allowedModels:h.policy}}] : []},model:{current:()=>h.parentRoute},options:{...flash,reasoningEffort:'max'},followup:m=>h.notices.push(m),inject:m=>h.notices.push(m)};
  h.mount=(raw={},realTools)=>{
    h.listeners=new Map();h.tools=new Map();h.disposeAll=[];h.guards=[];h.contexts=[];
    const ctx={get:n=>services[n],workingDirectory:services.workingDirectory,logger:{warn(){}},provide:(n,v)=>{services[n]=v;},tools:{register:d=>{h.tools.set(d.name,d);return realTools?.register(d);},guard:g=>{h.guards.push(g);return realTools?.guard(g);}},effect:fn=>{const d=fn();if(d)h.disposeAll.push(d)},on:(n,fn)=>h.listeners.set(n,fn)};
    h.parent.ctx=ctx; h.emit=(n,...xs)=>h.listeners.get(n)?.(...xs);h.preStep=(agent,messages)=>h.emit('agent/pre-step',{agent,messages,modelSelection:agent.model.current(),turn:agent.open},()=>({kind:'enter',messages}));
    apply(ctx,{autoRetry:0,inheritPermissions:false,notifyMode:'off',dataDir,...raw});return h;
  };
  h.tool=(name,args,agent=h.parent)=>h.tools.get('subagent_'+name).execute(args,{agent,signal:new AbortController().signal});
  h.dispatch=(args={},wait=true)=>h.tool('delegate',{task:'probe task',...wait&&{waitSeconds:1},...args});
  h.record=id=>JSON.parse(readFileSync(join(dataDir,'tasks',id+'.json'),'utf8'));
  h.close=()=>{h.disposeAll?.forEach(fn=>fn());rmSync(root,{recursive:true,force:true})};
  return h;
}
export function suite(label){let pass=0;return {async test(n,fn){await fn();pass++;console.log('PASS '+n)},end(){console.log(`${label}: ${pass}/${pass} PASS`)}}}
