import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';import { join,dirname,resolve } from 'node:path';import { tmpdir } from 'node:os';
import { mountMemory } from '../lib/memory/mount.js';import { normalize } from '../lib/config.js';import { recentFailures } from '../lib/io.js';
function fixture(t){const root=mkdtempSync(join(tmpdir(),'nx-mode-mem-'));t.after(()=>{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.match(root,/nx-mode-mem-/);rmSync(root,{recursive:true,force:true});});
 const m=new Map(),handlers=new Map(),tools=new Map(),logs=[];let off,anchor,pressure=0,compactCount=0,resolveCall,signal;
 const A={id:'a',header:{cwd:root},requestContext:()=>({provider:'deepseek-official',model:'flash',contextWindow:2000})},B={...A,id:'b'};
 const services={nexusSessionMode:{get:s=>m.get(s.id)||{enabled:false,sinceSeq:null},onOff:f=>{off=f;}},tokenMeter:{contextPressure:()=>({pressureTokens:pressure,contextWindow:2000}),measure(){}},compaction:{compactNow:(_agent,sig)=>{compactCount++;signal=sig;return new Promise(r=>{resolveCall=r;});}},systemPrompt:{context:def=>{anchor=def.text;}}};
 const ctx={get:k=>services[k],on:(k,fn)=>handlers.set(k,fn),tools:{register:(def,options)=>{tools.set(def.name,{...def,...options});}}};const config=normalize({}).value;const {runtime,dispose}=mountMemory(ctx,config,l=>logs.push(l));t.after(dispose);
 const enqueue=(s,seq,text)=>handlers.get('session/event')(s,{seq,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text}]}});
 const pre=s=>handlers.get('agent/pre-step')({agent:{session:s}},()=>({kind:'continue'}));const idle=s=>handlers.get('agent/status')({status:'idle',agent:{session:s}});
 return {root,A,B,runtime,config,logs,tools,services,pre,idle,enqueue,mode:(s,since)=>{if(since===null){m.delete(s.id);off(s.id);}else m.set(s.id,{enabled:true,mode:'nexus',sinceSeq:since});},anchor:s=>anchor({session:s}),pressure:n=>{pressure=n;},signal:()=>signal,compactCount:()=>compactCount,finish:()=>resolveCall({compactionId:'x'})};}

test('ordinary => opt-in seq boundary => off; disabled session and same-cwd neighbor neither backfill nor leak',async t=>{
 const h=fixture(t),{A,B,runtime:r}=h;h.enqueue(A,1,'记住：开启前的话不可回填');await h.pre(A);await h.idle(A);assert.equal(h.anchor(A),'');const search=h.tools.get('nexus_memory_search');assert.equal((await search.execute({query:''},{agent:{session:A}})).ok,false);assert.equal(search.when({agent:{session:A}}),false);assert.equal(existsSync(join(h.root,'.nexus')),false);
 h.mode(A,10);h.enqueue(A,2,'记住：重播的旧话也不可回填');h.enqueue(A,11,'记住：每天把甲方文件送交审查。');h.enqueue(B,99,'记住：乙方普通模式不能收集');await h.pre(A);await h.pre(B);assert.match(h.anchor(A),/甲方文件/);assert.equal(h.anchor(B),'');assert.equal(r.searchBuffer({__session:A,query:'不可回填'}).hits.length,0);
 h.mode(B,100);h.enqueue(B,101,'记住：每天把乙方文件送交审查。');await h.pre(B);assert.notEqual(r.rootFor(A),r.rootFor(B));assert.equal(r.searchFacts({__session:A,query:'乙方文件'}).count,0);assert.equal(r.searchBuffer({__session:B,query:'甲方文件'}).count,0);assert.equal(r.statsFor(B).stats.extracted,1);
 h.enqueue(A,12,'记住：退回时还在队列的事实应丢弃');h.mode(A,null);assert.equal(h.anchor(A),'');assert.equal(r.queues.has(A.id),false);assert.equal(r.pendingCompact.has(A.id),false);assert.match(h.anchor(B),/乙方文件/);h.mode(A,20);h.enqueue(A,12,'记住：已经退出的历史不可重算');await h.pre(A);assert.equal(r.searchFacts({__session:A,query:'历史不可重算'}).count,0);assert.match(h.anchor(A),/甲方文件/);
});
test('mid-flight opt-out aborts host signal, unmarks, drops caches, and a late resolve cannot append/republish',async t=>{
 const h=fixture(t),{A,runtime:r}=h;h.mode(A,1);h.enqueue(A,2,'记住：这条会在压缩前落盘。');h.pressure(1900);await h.pre(A);assert.ok(r.pendingCompact.has(A.id));const path=join(r.rootFor(A),'state','events.jsonl');const pending=h.idle(A);assert.equal(h.compactCount(),1);h.mode(A,null);assert.equal(h.signal().aborted,true);const before=readFileSync(path,'utf8');h.finish();await pending;assert.equal(readFileSync(path,'utf8'),before);assert.equal(r.pressure.has(A.id),false);assert.equal(r.stores.size,0);await h.idle(A);assert.equal(h.compactCount(),1);
});
test('missing cwd/legacy external root fail closed with a scoped diagnostic, no implicit home fallback',async t=>{
 const h=fixture(t),s={id:'broken',header:{}};h.mode(s,0);h.enqueue(s,1,'记住：没有根不能写进其它项目。');await h.pre(s);assert.equal(h.runtime.rootFor(s),'');assert.ok(h.logs.some(l=>l.includes('no-absolute-session-cwd')));assert.ok(recentFailures().some(x=>x.sessionId===s.id && x.reason==='no-absolute-session-cwd'));
 h.config.memoryRoot=dirname(h.root);h.mode(h.B,0);assert.equal(h.runtime.rootFor(h.B),'');assert.ok(h.logs.some(l=>l.includes('outside-session-cwd')));assert.equal(existsSync(join(h.root,'.nexus')),false);
});
