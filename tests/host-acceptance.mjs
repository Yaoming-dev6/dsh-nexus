// A7: a local composition, NOT an installed profile, browser, remote LLM or billable dispatch.
// Run with the shipped Electron as Node. No package manager, listener, GUI or credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID, createHash} from 'node:crypto';
import {setTimeout as tick} from 'node:timers/promises';
if (!process.versions.electron || !process.env.DSH_INSTALL_DIR) {
  console.log('SKIP local host acceptance: use the installed Electron in Node mode and set DSH_INSTALL_DIR');process.exit(0);
}
const req=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json'));
const cli=req('./package.json');assert.equal(cli.name,'@deepseek-ai/dsh');
const wanted=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).engines.dsh;
if(cli.version!==wanted){console.log('SKIP local host acceptance (host contract unverified): expected '+wanted+', found '+cli.version);process.exit(0);}
const base=fs.realpathSync(os.tmpdir()),tmp=fs.mkdtempSync(path.join(base,'nexus-acceptance-'));
const profile=path.join(tmp,'profile'),workspace=path.join(tmp,'workspace');
for(const d of [profile,workspace]) fs.mkdirSync(d);
process.env.DSH_HOME=tmp;process.env.DSH_PROFILE_DIR=profile;process.env.DSH_PROFILE='acceptance';
const host=n=>req('@deepseek-ai/dsh-'+n);
const {Context}=req('@deepseek-ai/cordis'),{LlmAdapter}=host('llm');
const root=new Context(), routes=new Map(), traces=[], started=performance.now();
const route={provider:'deepseek-official',model:'deepseek-flash'}; // allow-listed name; ONLY the in-process adapter below owns it.
const cap=16384, receiptMarker='SYNTHETIC-RECEIPT-'+randomUUID();
const ws={id:'workspace-'+randomUUID(),path:workspace,sessionIds:[]};
const sha=buf=>createHash('sha256').update(buf).digest('hex');
const say=(k,v)=>console.log(k+' '+JSON.stringify(v));
const assertTime=async(test,why)=>{const until=performance.now()+8000;while(!test()){if(performance.now()>until)throw Error('timeout: '+why);await tick(10);}};
const get=n=>root.get(n);
class LocalAdapter extends LlmAdapter {
  async resolveModel(provider,model){assert.deepEqual({provider,model},route);return {provider,id:model,name:model,context:{contextWindow:cap},defaultMaxTokens:256};}
  async *stream(opts){
    opts.signal?.throwIfAborted();const summary=opts.purpose==='compaction';
    const text=opts.messages.flatMap(m=>m.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
    const lookup=!opts.messages.some(m=>m.role==='tool') && opts.messages.filter(m=>m.role==='user').flatMap(m=>m.content??[]).map(b=>b.text?.match(/^RETRIEVE (T-[\da-f-]{36})$/)).find(Boolean);
    if(!summary && opts.sessionId===ws.sessionIds[0] && lookup){
      const id=randomUUID(),name='subagent_result',args=JSON.stringify({id:lookup[1],full:true});
      yield {type:'block-start',index:0,blockType:'tool-call'};yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    const found=text.match(/SYNTHETIC-RECEIPT-[\da-f-]{36}/)?.[0];
    const answer=summary?('Local deterministic checkpoint; extracted receipt: '+(found??'not found')):
      (opts.sessionId===ws.sessionIds[0]?'Acknowledged local test input.':receiptMarker);
    const inputTokens=Math.max(1,Math.ceil(text.length/4));
    traces.push({kind:summary?'summary':'turn',sid:opts.sessionId,ms:Math.round(performance.now()-started),inputTokens,receiptInInput:text.includes(receiptMarker)});
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:answer};
    yield {type:'block-end',index:0,block:{type:'text',text:answer}};
    yield {type:'usage',usage:{inputTokens,outputTokens:Math.ceil(answer.length/4)}};yield {type:'finish',reason:{kind:'stop'}};
  }
}
const handles=[];
async function makeAgent(sid='session-'+randomUUID()){
  const h=await get('agents').create({sessionId:sid,agentOptions:route,meta:{cwd:workspace}});
  handles.push(h);ws.sessionIds.push(sid);return get('agents').get(sid);
}
async function action(b){
 const hub=get('agents').get(ws.sessionIds[0]);const r=await get('commands').execute(hub,'/nexus-panel '+JSON.stringify({...b,confirm:true}),[],AbortSignal.timeout(8000));
 assert.equal(r?.result.kind,'success',r?.result.text);return JSON.parse(r.result.text);
}
async function use(agent,name,args){
 const signal=AbortSignal.timeout(8000),tools=get('tools');const admitted=await tools.resolve({agent,signal,modelSelection:route});
 try{const r=(await tools.execute({agent,signal,toolSet:admitted,calls:[{type:'tool-call',name,id:randomUUID(),arguments:JSON.stringify(args)}]})).results[0].result;
   assert.ok(!r.isError,JSON.stringify(r.error));return r.value;
 }finally{admitted.dispose();}
}
async function turn(agent,text){const before=agent.session.seq;
 agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]});
 await agent.whenIdle();const log=agent.session.snapshotEvents(before);const end=log.find(e=>e.type==='turn/end');
 assert.equal(end?.data?.reason?.kind,'completed',JSON.stringify(end?.data));return log;
}
try{
 fs.writeFileSync(path.join(profile,'nexus.config.json'),JSON.stringify({safety:{enabled:false},delegate:{notifyMode:'off'},memory:{budget:{thresholdRatio:.75,compactRatio:.85}}}));
 for(const n of ['llm','session','session-projection','agent','system-prompt','tools','tool-executor-native','token-meter','agent-loop','commands'])await root.plugin(host(n).default??host(n));
 await root.plugin(host('compaction-basic').default,{auto:false});
 await root.plugin(ctx=>{
   ctx.get('llm').registerAdapter([route.provider],new LocalAdapter());
   ctx.provide('connection',{fetch:{register:def=>{routes.set(def.path,def);return ()=>routes.delete(def.path);}}});
   ctx.provide('profileContext',{dir:profile});
   ctx.provide('workspaceRegistry',{get:id=>id===ws.id?ws:null,list:()=>[ws],resolveByPath:async p=>p===workspace?ws:null,archivedSessionIds:[]});
   ctx.provide('workingDirectory',{ensure:async a=>a.session.header.cwd,get:s=>s.header.cwd});
   const policy={overrideOf:s=>s.snapshotEvents().findLast(e=>e.type==='sandbox/mode')?.data.mode,resolve:({session})=>({mode:policy.overrideOf(session)||'read-only',workspaceRoot:workspace,additionalWritableRoots:[]})};ctx.provide('sandboxPolicy',policy);
   ctx.provide('sessionController',{create:async({workspaceId,sessionId})=>{assert.equal(workspaceId,ws.id);return {sessionId:(await makeAgent(sessionId)).session.id};}});
 });
 const candidate=await import('../lib/index.js');let state;
 await root.plugin(Object.assign(ctx=>{state=candidate.apply(ctx);},{inject:candidate.inject}));
 for(const k of ['delegate','memory','panel'])assert.ok(state?.modules[k]?.enabled&&!state.modules[k].error,k+': '+state?.modules[k]?.error);
 const hub=await makeAgent(),hubId=hub.session.id;
 // The initiating actor must enable their own session through the actual command.
 const mode=get('nexusSessionMode');assert.equal(mode.get(hub).enabled,false);const enabled=await get('commands').execute(hub,'/nexus-mode-ui on 0',[],AbortSignal.timeout(8000));assert.equal(enabled?.result.kind,'success',enabled?.result.text);assert.equal(mode.get(hub).enabled,true);
 await action({op:'bind',workspace:ws.id,session:hubId,expected:null});
 const queued=await action({op:'dispatch',workspace:ws.id,hub:hubId,title:'Local receipt',task:'Return the local fixture receipt.',...route});
 const tid=queued.id,taskFile=path.join(profile,'subagent-delegate','tasks',tid+'.json'),receiptFile=path.join(profile,'subagent-delegate','receipts',tid+'.md');
 const record=()=>JSON.parse(fs.readFileSync(taskFile,'utf8'));
 await assertTime(()=>!['running','queued'].includes(record().status),'delegate settlement');const rec=record();
 assert.equal(rec.status,'done',JSON.stringify({status:rec.status,error:rec.error,turnReason:rec.turnReason}));assert.equal(rec.result,receiptMarker);assert.equal(rec.receiptSaved,true);
 const child=get('agents').get(rec.childSessionId);assert.ok(child&&child!==hub);const log=child.session.snapshotEvents();
 assert.ok(log.some(e=>e.type==='turn/end'&&e.data.turn===rec.turn&&e.data.reason.kind==='completed'));
 assert.ok(log.some(e=>e.type==='user/message'&&e.data.id===rec.messageId&&e.data.source.senderSessionId===hubId));
 const ledger=fs.readFileSync(path.join(workspace,'.nexus','ledger',sha(hubId),'tasks.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 const own=ledger.filter(r=>r.taskId===tid);assert.equal(own.at(-1).status,'done');assert.equal(own.at(-1).target,rec.childSessionId);
 const receiptHash=sha(fs.readFileSync(receiptFile)),beforeResult=await use(hub,'subagent_result',{id:tid,full:true});assert.equal(beforeResult.text,receiptMarker);
 say('PASS local panel-handler → Native → fresh AgentLoop turn → receipt/ledger',{task:tid,child:rec.childSessionId,turn:rec.turn,statuses:own.map(r=>r.status),receiptSHA256:receiptHash});
 // A real model-emitted tool call brings the receipt into the hub surface; no injection of fabricated Session events.
 const retrieved=await turn(hub,'RETRIEVE '+tid);assert.ok(retrieved.some(e=>e.type==='tool/result' && JSON.stringify(e.data).includes(receiptMarker)),retrieved.map(e=>e.type).join(','));
 assert.equal(traces.filter(x=>x.kind==='summary').length,0);
 const text='abcdefgh01234567 '.repeat(340);let count=0;
 for(;count<18&&!traces.some(x=>x.kind==='summary');count++){
   await turn(hub,'Long deterministic input '+count+' '+text);await tick(0);
 }
 await assertTime(()=>hub.session.snapshotEvents().some(e=>e.type==='compaction/end'),'candidate idle compaction');
 await hub.whenIdle();const events=hub.session.snapshotEvents(),ce=events.find(e=>e.type==='compaction/end'),cs=events.find(e=>e.type==='compaction/start');
 assert.ok(cs&&ce&&cs.seq<ce.seq);assert.equal(cs.data.sourceCommandId,'nexus');
 const checkpoint=events.find(e=>e.type==='user/message'&&e.data.source.kind==='compact-checkpoint');assert.ok(checkpoint);
 assert.ok(events.some(e=>e.type==='tool/result'&&JSON.stringify(e.data).includes(receiptMarker)));
 assert.ok(checkpoint.data.content.some(b=>b.type==='text'&&b.text.includes(receiptMarker)));assert.ok(traces.find(x=>x.kind==='summary').receiptInInput);
 assert.equal(sha(fs.readFileSync(receiptFile)),receiptHash);assert.equal((await use(hub,'subagent_result',{id:tid,full:true})).text,beforeResult.text);
 const decisions=fs.readFileSync(path.join(state.modules.memory.runtime.rootFor(hub.session),'state','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);const compact=decisions.findLast(x=>x.kind==='compact'&&x.sessionId===hubId&&x.result==='ok');assert.ok(compact, 'Nexus persisted successful idle decision');
 const panelResponse=await routes.get('/api/nexus/collab').fetch(new Request('http://offline.invalid/api/nexus/collab?session='+encodeURIComponent(hubId)+'&details=1'));
 assert.equal(panelResponse.status,200);const overview=await panelResponse.json();assert.equal(overview.role,'hub');assert.equal(overview.pressure.compactThreshold,compact.compactThreshold);assert.equal(overview.pressure.markThreshold,compact.markThreshold);assert.equal(overview.pressure.contextWindow,cap);assert.equal(overview.pressure.provider,route.provider);
 assert.equal(compact.reason,'idle');assert.ok(compact.pressureBefore>=compact.compactThreshold);assert.ok(compact.compactThreshold>=compact.markThreshold);
 const inside=events.slice(cs.seq,ce.seq+1);assert.ok(!inside.some(e=>e.type==='turn/start'||e.type==='turn/end'));assert.ok(events.findLast(e=>e.seq<cs.seq&&e.type==='turn/end'),'a real turn settled before compaction');
 const nextLog=await turn(hub,'POST_CHECKPOINT short follow-up');const nextPressure=get('tokenMeter').contextPressure(hub.session).pressureTokens;
 assert.ok(nextPressure<compact.pressureBefore);assert.ok(traces.at(-1).receiptInInput,'the next request still sees the checkpoint receipt');assert.equal(traces.filter(t=>t.kind==='summary').length,1);
 say('PASS local long conversation → Nexus idle → host compaction → receipt unchanged',{host:cli.version,node:process.versions.node,electron:process.versions.electron,syntheticTurns:count,window:cap,bracket:[cs.seq,ce.seq],checkpointSeq:checkpoint.seq,summaryCalls:1,decision:compact,nextTurnSeq:nextLog.find(e=>e.type==='turn/start').seq,nextPressure,elapsedMs:Math.round(performance.now()-started),receiptSHA256:receiptHash});
 // The panel uses subagent_delegate, not hub_plan. Exercise the other entrance independently.
 let revision=0;const plan=async(op,args)=>{const v=await use(hub,'hub_plan',{op,revision,...args});assert.equal(v.ok,true,JSON.stringify(v));revision=v.revision;return v;};
 const stage='copy';await plan('create',{title:'Local synthetic plan',stages:[{key:stage,task:'Copy the deterministic test receipt.',expected:'The synthetic receipt.',reviewPolicy:'mechanical',mechanicalReason:'本地夹具只复制已有标识，不评估结论。'}]});
 const submitted=await plan('dispatch',{stage,...route}),planId=submitted.plan.stages[0].taskId;
 assert.ok(planId&&planId!==tid);const planRecord=()=>JSON.parse(fs.readFileSync(path.join(profile,'subagent-delegate','tasks',planId+'.json'),'utf8'));
 await assertTime(()=>!['running','queued'].includes(planRecord().status),'native hub_plan delegate');const pr=planRecord();assert.equal(pr.status,'done',pr.error);assert.equal(pr.result,receiptMarker);
 const planChild=get('agents').get(pr.childSessionId);assert.ok(planChild&&planChild!==hub&&(planChild!==child||pr.delivery==='existing'&&pr.turn>rec.turn));
 assert.ok(planChild.session.snapshotEvents().some(e=>e.type==='turn/end'&&e.data.turn===pr.turn&&e.data.reason.kind==='completed'));
 const finalPlan=await plan('accept',{stage,taskId:planId,note:'Verified exact child turn, canonical receipt and ledger.'});assert.equal(finalPlan.plan.state,'accepted');
 const last=fs.readFileSync(path.join(workspace,'.nexus','ledger',sha(hubId),'tasks.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.taskId===planId).at(-1);
 assert.equal(last.status,'done');assert.equal(last.target,pr.childSessionId);
 say('PASS local hub_plan → Native delegate → independent real turn → exact-stage acceptance',{task:planId,child:pr.childSessionId,turn:pr.turn,ledger:last.status,planState:finalPlan.plan.state,elapsedMs:Math.round(performance.now()-started)});
}finally{
 for(const h of handles.reverse())await h.dispose();await root.fiber.dispose();
 if(path.dirname(tmp)!==base||!path.basename(tmp).startsWith('nexus-acceptance-'))throw Error('refusing unsafe cleanup');fs.rmSync(tmp,{force:true,recursive:true});
}
