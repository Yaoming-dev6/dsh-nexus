import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {modeActor,modeCommand} from './session-mode-fixture.mjs';
import {mountSessionMode} from '../lib/session-mode.js';import {apply} from '../lib/index.js';
import {ledgerFor} from '../lib/ledger/index.js';import {harness,suite,next,sol} from './delegate-fixture.mjs';
const s=suite('session-mode');
function fixture(){const root=mkdtempSync(join(tmpdir(),'nexus-mode-')),cmds=new Map(),agents=new Map();let reverse=[],global=true;
 const a=modeActor('session-a',root),b=modeActor('session-b',root);for(const v of [a,b])agents.set(v.session.id,v);
 const services={};const ctx={get:n=>n==='agents'?{get:id=>agents.get(id),turnBoundaryOf:s=>s.boundary}:services[n],provide(){},inject:(_,f)=>f({commands:{register:d=>cmds.set(d.name,d)}}),effect:f=>reverse.push(f())};
 const mount=()=>mountSessionMode(ctx,{profileDir:root,globalAllowed:()=>global});const env={root,cmds,a,b,services,m:mount(),cmd:(agent,args,name='nexus')=>modeCommand(cmds,agent,name,args),reload(){reverse.forEach(f=>f());reverse=[];this.m=mount();},global:on=>global=on,close(){reverse.forEach(f=>f());rmSync(root,{recursive:true,force:true});}};return env;
}
await s.test('normal by default; reads and invalid/cross-session commands make no sidecar',async()=>{const h=fixture();try{
 for(const a of [h.a,h.b])assert.equal(h.m.get(a).enabled,false);await h.cmd(h.a,'status');assert.equal((await h.cmd(h.a,'on session-b')).kind,'error');assert.equal(h.m.set(h.b,{source:'ui',mode:'nexus',revision:0}).ok,false);assert.deepEqual(readdirSync(h.root),[]);
}finally{h.close()}});
await s.test('next committed turn without backfill; pending UI state survives remount, changes are local and observable',async()=>{const h=fixture();try{
 const a=h.a.session;a.append('turn/start',{turn:1});a.append('user/message',{text:'past'});await h.cmd(h.a,'on 0','nexus-mode-ui');assert.equal(h.m.get(a).pending,true);assert.equal(h.m.get(a).enabled,false);h.reload();assert.equal(h.m.get(a).pending,true);a.append('turn/end',{turn:1});const start=a.append('turn/start',{turn:2});assert.equal(h.m.get(a).sinceSeq,start.seq);assert.ok(h.m.get(a).enabled);assert.equal(h.m.get(h.b).enabled,false);assert.equal(h.m.inspect(a).history[0].source,'ui');assert.equal((await h.cmd(h.a,'off 0','nexus-mode-ui')).kind,'error');assert.ok(h.m.get(a).enabled);await h.cmd(h.a,'off');assert.equal(h.m.get(a).enabled,false);assert.deepEqual(h.m.inspect(a).history.map(x=>[x.from,x.to]),[['normal','nexus'],['nexus','normal']]);
}finally{h.close()}});
await s.test('missing, corrupt, mismatched and failed DONE over a prior grant never re-enable; fork ignores prefix',async()=>{const h=fixture();try{
 await h.cmd(h.a,'on');await h.cmd(h.b,'on');await h.cmd(h.a,'on');assert.ok(h.m.get(h.a).enabled);
 const session=h.a.session,events=session.snapshotEvents(),original=events.at(-1),run=events.at(-2),restore=(rows,own=true)=>{const x={...session,seq:rows.length,isOwnSeq:()=>own,snapshotEvents:(from=0,to=rows.length)=>rows.slice(from,to)};return h.m.get(x);};
 for(const edit of [d=>({...d,text:'{}'}),d=>({...d,commandId:'foreign'}),d=>({...d,kind:'error'}),d=>({...d,text:d.text.replace('"runSeq":'+run.seq,'"runSeq":99')})]){const v=restore([...events.slice(0,-1),{...original,data:edit(original.data)}]);assert.equal(v.enabled,false);assert.ok(v.warning);assert.ok(h.m.get(h.b).enabled);}
 assert.equal(restore(events.slice(0,-1)).enabled,false);assert.equal(restore(events,false).enabled,false);assert.ok(restore(events).enabled);assert.equal(h.m.inspect(h.a).artifacts.modeFile,null);assert.deepEqual(readdirSync(h.root),[]);const broken={...session,snapshotEvents(){throw Error('denied');}};assert.equal(h.m.get(broken).enabled,false);assert.match(h.m.get(broken).warning,/denied/);
 await h.cmd(h.a,'off');h.reload();assert.equal(h.m.get(h.a).enabled,false);assert.ok(h.m.get(h.b).enabled);
}finally{h.close()}});
await s.test('confirmed flush failure vetoes mode and never calls backend-wide flush',async()=>{const h=fixture();try{
 await h.cmd(h.a,'on');let flushed=0;h.services.sessions={flush:s=>{assert.equal(s,h.a.session);flushed++;throw Error('profile storage offline');}};
 h.services.sessionPersistence={flush(){throw Error('GLOBAL FLUSH MUST NOT RUN');}};
 const r=await h.cmd(h.a,'on');assert.equal(r.kind,'error');assert.match(r.text,/storage offline/);assert.equal(flushed,1);assert.equal(h.m.get(h.a).enabled,false);h.reload();assert.equal(h.m.get(h.a).enabled,false);
}finally{h.close()}});
await s.test('global off inhibits UI/commands, releases only tracked sessions; no consent manufactured by enable',async()=>{const h=fixture();try{
 await h.cmd(h.a,'on');assert.ok(h.m.get(h.a).enabled);let stopped=[];h.m.onOff(sid=>stopped.push(sid));h.global(false);h.m.refreshGlobal();assert.deepEqual(stopped,[h.a.session.id]);assert.equal(h.m.get(h.a).enabled,false);assert.match((await h.cmd(h.b,'on')).text,/全局/);h.global(true);assert.equal(h.m.get(h.b).enabled,false);assert.ok(h.m.get(h.a).enabled);
}finally{h.close()}});
function full(){const h=harness({mode:'gap'}).mount(),ctx=h.parent.ctx, cmds=new Map();const a=modeActor(h.parent.session.id,h.root);Object.assign(h.parent,{session:a.session});a.session.append('subagent/model-selection-policy',{allowedModels:h.policy});h.agents.set(a.session.id,h.parent);h.services.commands={register:d=>cmds.set(d.name,d)};h.services.profileContext={dir:h.dataDir};ctx.inject=(keys,f)=>{if(keys.every(k=>h.services[k]))f(Object.fromEntries(keys.map(k=>[k,h.services[k]])));};apply(ctx);h.modeCommand=(a,v)=>modeCommand(cmds,a,'nexus',v);return h;}
await s.test('production wiring: inherited child can opt out without changing parent; old task/owner ledger closes honestly',async()=>{const h=full();try{
 const m=h.services.nexusSessionMode;assert.equal((await h.dispatch()).ok,false);await h.modeCommand(h.parent,'on');const r=await h.dispatch(sol,false);await next();assert.ok(r.ok,r.error);assert.ok(m.get(h.last).enabled);assert.equal(m.get(h.last).source,'inherit');const ledger=ledgerFor(h.root,h.parent.session.id);const task=()=>ledger.tasks().find(x=>x.taskId===r.id);assert.equal(task().status,'running');
 await h.modeCommand(h.parent,'off');await next();const state=JSON.parse(readFileSync(join(h.dataDir,'subagent-delegate','tasks',r.id+'.json')));assert.equal(state.stopRequested,'cancelled');assert.equal(state.status,'uncertain');assert.equal(task().status,state.status);assert.equal(h.cancels.length,0);assert.ok(m.get(h.last).enabled);await h.modeCommand(h.last,'off');assert.equal(m.get(h.parent).enabled,false);await h.modeCommand(h.parent,'on');assert.equal(m.get(h.last).enabled,false);assert.equal((await h.tool('delegate',{task:'nested'},h.last)).ok,false);
}finally{h.close()}});
for(const fail of [false,true])await s.test(`repeat ON with a real queued delivery: ${fail?'failed receipt cancels exactly ours':'successful receipt preserves existing task'}`,async()=>{const h=full();try{
 h.mode='queue';const m=h.services.nexusSessionMode;await h.modeCommand(h.parent,'on');const before=m.get(h.parent);const r=await h.dispatch(sol,false);await next();assert.equal(h.last.queue.length,1);const id=h.last.queue[0].id;
 const gate=Promise.withResolvers();h.services.sessions={...h.services.sessions,flush:()=>gate.promise};const pending=h.modeCommand(h.parent,'on');await Promise.resolve();
 assert.equal(m.get(h.parent).enabled,false);assert.ok(m.continues(h.parent));assert.equal((await h.dispatch(sol,false)).ok,false);assert.deepEqual(h.last.queue.map(x=>x.id),[id]);assert.equal(h.removes.length,0);
 if(fail)gate.reject(Error('failed repeated ON flush'));else gate.resolve();const out=await pending;await next();const row=JSON.parse(readFileSync(join(h.dataDir,'subagent-delegate','tasks',r.id+'.json')));
 assert.equal(m.get(h.parent).enabled,!fail);assert.equal(out.kind,fail?'error':'success');if(fail){assert.equal(row.status,'cancelled');assert.equal(h.last.queue.length,0);assert.deepEqual(h.removes,[id]);}else{assert.equal(row.status,'running');assert.equal(row.stopRequested,undefined);assert.equal(m.get(h.parent).revision,before.revision);assert.equal(m.get(h.parent).sinceSeq,before.sinceSeq);assert.equal(h.last.queue.length,1);assert.deepEqual(h.removes,[]);}
 }finally{h.close();}});
await s.test('stop codes classify truncated/filtered/context overflow; manual overflow replay rejected',async()=>{for(const [code,expect] of [['CONTENT_REFUSED','content_filter'],['CONTEXT_WINDOW_EXCEEDED','context_overflow'],['length','length']]){const h=harness().mount();try{h.beforeStep=a=>{const end=a.end.bind(a);a.end=()=>end(code);};const r=await h.dispatch();assert.equal(r.status,'failed');assert.equal(r.stopCode,expect);assert.equal(h.record(r.id).stop.retryable,false);if(expect==='context_overflow')assert.equal((await h.tool('retry',{id:r.id,confirmSideEffects:true})).ok,false);}finally{h.close()}}});
s.end();
