// Offline contract tests; compare compatibility against the 1.5 formula, not a remote tokenizer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const fingerprint=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
import { normalize, saveConfig, loadConfig } from '../lib/config.js';
import { readProviderPressure, estimateTokens, anchorBudget } from '../lib/provider.js';
import { normalizeUsage, normalizeStop, normalizePressure, normalizeMessage } from '../lib/provider-normalize.js';
import { renderAnchors } from '../lib/memory/anchor.js';
import { extractFromEvent } from '../lib/memory/extract.js';
import { evidence } from '../lib/delegate/evidence.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';import { join, resolve, dirname } from 'node:path';
const ctx=cp=>({get:k=>k==='tokenMeter'?{contextPressure:()=>cp}:null});
const ds='deepseek-official', gpt='openai-codex';const session=(provider,contextWindow,maxTokens)=>({id:'s',requestContext:()=>({provider,model:'m',contextWindow}),requestHeader:()=>({config:{provider,model:'m',maxTokens}})});
const oldEstimate=t=>[...t].filter(c=>c.codePointAt(0)>0x2e7f).length+Math.ceil([...t].filter(c=>c.codePointAt(0)<=0x2e7f).length/4);

test('historical numeric bit-equivalence: two 1M interpretations, small output cap, and old config',()=>{
 for(const [w,reserve,head,input,mark,compress] of [[1048576,256000,65536,727040,581632,668877],[1000000,250000,62500,687500,550000,632500]]){
   for(const raw of [{},{memory:{budget:{reservedCompletionTokens:256000,headroomTokens:65536,thresholdRatio:.8,compactRatio:.92}}}]){
     const v=readProviderPressure(ctx({contextWindow:w,projectedTokens:mark,pressureTokens:mark-1}),session(ds,w,300000),normalize(raw).value);
     assert.deepEqual([v.reservedCompletionTokens,v.headroomTokens,v.inputBudget,v.markThreshold,v.compactThreshold],[reserve,head,input,mark,compress]);assert.equal(v.pressure,mark);assert.equal(v.windowSource,'runtime');
   }
 }const limited=readProviderPressure(ctx({contextWindow:200000,pressureTokens:0}),session(ds,200000,64),normalize({memory:{budget:{compactRatio:.7}}}).value);assert.equal(limited.reservedCompletionTokens,64);assert.equal(limited.compactThreshold,Math.ceil(limited.inputBudget*.7));
});
test('single provider declaration, no overrides on a different provider, non-fabricated first-step and fallback sources',()=>{
 const override={windowTokens:144000,reservedCompletionTokens:8000,headroomTokens:2000,compactRatio:.75,thresholdRatio:.6};const cfg=normalize({providers:{[gpt]:override}}).value;
 const s=session(gpt);for(const cp of [{contextWindow:0,projectedTokens:40000},{projectedTokens:40000}]){const p=readProviderPressure(ctx(cp),s,cfg);assert.equal(p.contextWindow,144000);assert.equal(p.windowSource,'provider-preset');assert.equal(p.estimatedWindow,true);assert.equal(p.markThreshold,80400);assert.equal(p.compactThreshold,100500);assert.match(p.thresholdSource,/providers.openai-codex/);assert.equal(p.percent,27.8);}
 const real=readProviderPressure(ctx({contextWindow:100000,pressureTokens:12500}),s,cfg);assert.equal(real.contextWindow,100000);assert.equal(real.windowSource,'runtime');assert.equal(real.percent,12.5);
 const unknown=readProviderPressure(ctx({}),session('other'),cfg);assert.equal(unknown.available,false);assert.equal(unknown.contextWindow,32768);assert.equal(unknown.windowSource,'fallback');assert.equal(unknown.pressure,null);assert.equal(unknown.percent,null);assert.match(unknown.warnings.join(' '),/unregistered/);
 const absent=readProviderPressure(ctx({contextWindow:9,projectedTokens:2}),null,cfg);assert.equal(absent.reason,'no-session');assert.equal(absent.provider,'unknown');assert.equal(absent.percent,null);
 const configured=readProviderPressure(ctx({}),session('new-route'),normalize({providers:{'new-route':override}}).value);assert.equal(configured.contextWindow,144000);assert.equal(configured.windowSource,'provider-preset');
 const bad=normalize({providers:{'bad':{windowTokens:5000,reservedCompletionTokens:-1}}});assert.ok(bad.warnings.length);assert.deepEqual(bad.value.providers,{});
});
test('provider estimate and full rendered anchor: old DeepSeek bytes unchanged; non-DS UTF-8-byte ceiling + proportional cap',()=>{
 const samples=['','ascii as before','中A文\nไทย中文🍵 emoji','\u2e7f\u2e80 é🌶️','😀'.repeat(10)];for(const text of samples){assert.equal(estimateTokens(text,ds),oldEstimate(text));assert.equal(estimateTokens(text,gpt),Buffer.byteLength(text));assert.ok(estimateTokens(text,gpt)>=oldEstimate(text));}
 const now=new Date(2026,10,27,12).getTime();const facts=Array.from({length:60},(_,i)=>({id:'f-'+i,kind:'决定',what:'需要保住 byte-compatible 事实 / '+i,ts:new Date(now).toISOString(),status:'active',score:3}));
 const ref=renderAnchors(facts,{budgetTokens:400,now});const actual=renderAnchors(facts,{budgetTokens:400,now,provider:ds});assert.equal(JSON.stringify(actual),JSON.stringify(ref));assert.equal(actual.tokens,oldEstimate(actual.text));assert.equal(fingerprint(actual),'6db2ab33fead00452564ea4e57b7f1f72c7563392270999c35a17eef04612f32','golden captured from the previous release');
 const other=renderAnchors(facts,{budgetTokens:400,now,provider:gpt});assert.ok(other.tokens>0 && other.tokens<=400);assert.equal(other.tokens,Buffer.byteLength(other.text));assert.ok(other.ids.length<=actual.ids.length);assert.equal(anchorBudget(400,{provider:gpt,contextWindow:128000}),128);
});
test('usage, reasoning and tool buckets; unknown warns, never treated as visible fact or synthetic zero',()=>{
 assert.deepEqual(normalizeUsage({prompt_tokens:250}),{input:250,output:null,warnings:['usage:unknown-output']});assert.equal(normalizeUsage({inputTokens:100,cacheReadTokens:30,cacheWriteTokens:10,outputTokens:5}).input,140);assert.equal(normalizePressure({usage:{prompt_tokens:80}}).pressure,80);assert.equal(normalizePressure({projectedTokens:-1,pressureTokens:0}).pressure,null);
 const m=normalizeMessage({content:[{type:'text',text:'原文'}, {type:'reasoning',text:'do not retain'}, {type:'new-api-kind',text:'not visible'}],tool_calls:[{}],reasoning_content:'do not retain'});assert.equal(m.text,'原文');assert.equal(m.reasoningBlocks,2);assert.equal(m.toolCalls,1);assert.match(m.warnings.join(','),/unknown-new-api-kind/);
 const old=[{type:'text',text:'记住：保留 ABC 原文。'},{type:'reasoning',text:'记住：伪造事实'},{type:'text',text:'约定：每周检查 xyz。'}],now=1000;
 const sample=b=>extractFromEvent({type:'user/message',data:{source:{kind:'user'},content:b}},{now,seq:1,sessionId:'s'});
 assert.equal(fingerprint(sample(old)),'810e44215f69ce841d41d4ff4c7d2f540e67159139a6583c09da0e90c56bb736','historical DeepSeek fixture bytes');
 assert.equal(JSON.stringify(sample(old)),JSON.stringify(sample([{type:'text',text:'记住：保留 ABC 原文。\n约定：每周检查 xyz。'}])));
});
test('own turn/last attempt only: native finish chunks and wire stop reasons cannot silently complete',()=>{
 const t={parentSessionId:'p',messageId:'own',prompt:'probe',provider:ds,model:'m',startSeq:0,turn:1,baselineRoute:{provider:ds,model:'m'}};
 const u={id:'own',role:'user',source:{kind:'agent-message',form:'relay',senderSessionId:'p'},content:[{type:'text',text:'probe'}]};
 const run=(reason,finish,prior)=>{const attempt=reason=>({type:'assistant/message',data:{turn:1,step:1,stream:[{type:'chunk',time:1,chunk:{type:'finish',reason}}],message:{content:[{type:'text',text:'candidate'}]}}});const events=[{type:'turn/start',data:{turn:1}},{type:'user/message',data:u},...(prior?[attempt(prior)]:[]),attempt(finish),{type:'turn/end',data:{turn:1,reason}}];return evidence(t,events.map((e,seq)=>({...e,seq})));};
 for(const [reason,code] of [[{kind:'max-tokens'},'length'],[{kind:'error',error:{code:'CONTENT_REFUSED'}},'content_filter'],[{kind:'error',error:{code:'CONTEXT_WINDOW_EXCEEDED'}},'context_overflow'],[{kind:'future'},'unknown_stop']]){const r=run(reason,{kind:'stop'});assert.equal(r.stop.code,code);assert.notEqual(r.stop.kind,'completed');assert.equal(r.stop.retryable,false);}
 for(const [finish,code] of [[{kind:'max-tokens'},'length'],[{kind:'error',failure:{code:'CONTENT_REFUSED'}},'content_filter'],[{kind:'error',failure:{code:'CONTEXT_WINDOW_EXCEEDED'}},'context_overflow']])assert.equal(run({kind:'completed'},finish).stop.code,code);
 assert.equal(run({kind:'completed'},{kind:'stop'},{kind:'error',failure:{code:'CONTENT_REFUSED'}}).stop.kind,'completed');assert.equal(normalizeStop({finish_reason:'length'}).code,'length');assert.equal(normalizeStop({finish_reason:'content_filter'}).code,'content_filter');assert.equal(normalizeStop({kind:'error',error:new Error('maximum context length 512')}).retryable,false);
});
test('delegate persists classified failure receipts; overflow before child creation never arms retry (positive timer control)',async t=>{
 const {harness,flash}=await import('./delegate-fixture.mjs');
 for(const [kind,code] of [['max-tokens','length'],['CONTENT_REFUSED','content_filter']]){
   const h=harness().mount();try{h.onCreated=a=>{const append=a.session.append;a.session.append=(type,data)=>append(type,type==='turn/end'?{...data,reason:kind==='max-tokens'?{kind}:{kind:'error',error:{code:kind,message:'blocked'}}}:data);};
     const v=await h.dispatch(flash);const rec=h.record(v.id);assert.equal(v.status,'failed');assert.equal(rec.stopCode,code);assert.ok(readFileSync(rec.receiptPath,'utf8').includes(code));
   }finally{h.close();}
 }
 const original=globalThis.setTimeout;let retryTimers=0;globalThis.setTimeout=(fn,ms,...args)=>{if(ms===5555)retryTimers++;return original(fn,ms,...args);};
 try{for(const [code,expectedCount] of [['CONTEXT_WINDOW_EXCEEDED',0],['SERVER',1]]){
   const h=harness().mount({autoRetry:1,autoRetryDelayMs:5555});try{h.onPreflight=()=>{throw Object.assign(new Error('fixture preflight failed'),{code});};const v=await h.dispatch(flash);assert.equal(v.status,'failed');assert.equal(h.created,0);assert.equal(h.sends.length,0);assert.equal(retryTimers,expectedCount);
     if(code==='CONTEXT_WINDOW_EXCEEDED'){assert.equal(h.record(v.id).stopCode,'context_overflow');assert.match(readFileSync(h.record(v.id).receiptPath,'utf8'),/context_overflow/);assert.equal((await h.tool('retry',{id:v.id,confirmSideEffects:true})).ok,false);}
   }finally{h.close();}
 }}finally{globalThis.setTimeout=original;}
});

test('admin custom config/store stay inside the profile; a session cannot redirect a storage root',()=>{
 const tmp=mkdtempSync(join(tmpdir(),'nx-config-path-')),root=join(tmp,'profile');mkdirSync(root);
 try{
   const file=join(root,'custom-config.json'),outside=join(tmp,'foreign.json'),admin={memory:{enabled:true},delegate:{dataDir:'other-task-store'}};writeFileSync(file,JSON.stringify(admin));writeFileSync(outside,'{"memory":{"enabled":false}}');
   assert.equal(loadConfig(root,file).value.delegate.dataDir,join(root,'other-task-store'));assert.equal(saveConfig({enabled:false},root,file).value.enabled,false);
   const before=readFileSync(file,'utf8');for(const patch of [{delegate:{dataDir:'../foreign'}},{memoryRoot:'../elsewhere'}])assert.throws(()=>saveConfig(patch,root,file));assert.equal(readFileSync(file,'utf8'),before);
   for(const dest of [outside,'package.json','sessions/a.json','node_modules/x/data.json','cordis.patch.yml','nexus-plans/a.json']){const cfg=loadConfig(root,dest);assert.ok(cfg.error,dest);assert.equal(cfg.value.enabled,false);assert.throws(()=>saveConfig({},root,dest));}assert.equal(readFileSync(outside,'utf8'),'{"memory":{"enabled":false}}');
   linkSync(outside,join(root,'alias.json'));assert.ok(loadConfig(root,'alias.json').error);assert.throws(()=>saveConfig({},root,'alias.json'));
   writeFileSync(join(root,'unrelated.json'),'{"report":"other app"}');assert.throws(()=>saveConfig({},root,'unrelated.json'));
   for(const dir of [tmp,join(root,'sessions'),join(root,'node_modules','nested')]){writeFileSync(file,JSON.stringify({...admin,delegate:{dataDir:dir}}));assert.ok(loadConfig(root,file).error);assert.throws(()=>saveConfig({enabled:true},root,file));}
   const used=join(root,'other-task-store');mkdirSync(used);writeFileSync(join(used,'notes.txt'),'unrelated');writeFileSync(file,JSON.stringify(admin));assert.ok(loadConfig(root,file).error);assert.equal(readFileSync(join(used,'notes.txt'),'utf8'),'unrelated');
 }finally{assert.equal(dirname(resolve(tmp)),resolve(tmpdir()));assert.match(tmp,/nx-config-path-/);rmSync(tmp,{recursive:true,force:true});}
});

test('configuration gate defaults on, invalid booleans fail closed and broken JSON cannot be overwritten',()=>{
 const root=mkdtempSync(join(tmpdir(),'nx-config-'));try {assert.equal(normalize({}).value.enabled,true);assert.equal(normalize({enabled:'yes'}).value.enabled,false);assert.ok(normalize({enabled:1}).warnings.length);
 const config=saveConfig({enabled:false,providers:{mine:{windowTokens:90000}}},root);assert.equal(loadConfig(root).value.enabled,false);assert.equal(loadConfig(root).value.providers.mine.windowTokens,90000);writeFileSync(config.path,'{bad');assert.throws(()=>saveConfig({enabled:true},root));assert.equal(readFileSync(config.path,'utf8'),'{bad');
 }finally{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.match(root,/nx-config-/);rmSync(root,{recursive:true,force:true});}
});
