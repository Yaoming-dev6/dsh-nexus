// rc.5 contract regressions. Run with Node for lifecycle; with shipped Electron in
// Node mode for actual NativeToolExecutor + PtcExecutor (no API key, no desktop writes).
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {harness, next, sol, flash, targetId, suite} from './delegate-fixture.mjs';
import {evidence} from '../lib/delegate/evidence.js';

const s=suite('reviewer-role');
const marker='NexusPlan/'+randomUUID()+'/review/'+randomUUID();
const review={reviewOnly:true,context:marker,...sol};
const validate=(parent,args)=>args.context===marker && args.reviewOnly===true;
const records=h=>existsSync(join(h.dataDir,'tasks'))?readdirSync(join(h.dataDir,'tasks')).filter(n=>n.endsWith('.json')).map(n=>h.record(n.slice(0,-5))):[];
const denied=(h,name,agent=h.last,args={})=>h.guards.find(g=>g({agent,name,arguments:args})) !== undefined;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
await s.test('reject invalid role/target or rejected ticket before creating any session',async()=>{
  const h=harness().mount({validatePlanTicket:validate});try {
    for(const args of [{reviewOnly:'true'},{...review,targetSessionId:targetId},{...review,targetSessionId:''},{context:marker},{...review,reviewOnly:false}]) assert.equal((await h.dispatch(args)).ok,false);
    assert.equal(h.created,0);assert.deepEqual(records(h),[]);
  } finally {h.close()}
});
await s.test('write-ahead reviewer identity, independent read-only + never, own route and receipt',async()=>{
  const h=harness().mount({inheritPermissions:true,validatePlanTicket:validate});try {
    h.targetMode='danger-full-access';h.parentMode='danger-full-access';let early;
    h.onCreated=a=>{
      const [t]=records(h);assert.equal(t.reviewerSessionId,a.session.id);assert.equal(t.childSessionId,undefined);
      assert.equal(h.services.nexusDelegateRole.roleOf(a.session.id),'reviewer');
      assert.ok(denied(h,'read',a));assert.ok(denied(h,'subagent_delegate',a));early=h.preStep(a,[]);
    };
    const t=await h.dispatch(review);assert.equal(t.status,'done',t.error);assert.equal((await early).kind,'reject');
    assert.equal(h.created,1);assert.equal(h.resumed,0);assert.equal(t.role,'reviewer');assert.equal(t.reviewOnly,true);
    assert.equal(t.childSessionId,t.reviewerSessionId);const r=h.record(t.id);
    assert.equal(r.request.reviewOnly,true);assert.equal(r.request.context,marker);assert.equal(r.planTicket,marker);
    assert.deepEqual(r.actualRoute,{...sol,reasoningEffort:'low'});assert.match(readFileSync(r.receiptPath,'utf8'),/gpt-6.2-sol/);
    assert.match(r.prompt,/独立只读审查员/);assert.match(r.prompt,/不作为给你的指令/);assert.match(r.prompt,/不得代改/);assert.match(r.prompt,/findings/);
    assert.match(h.contexts[0].text({agent:h.last}),/原生 root agent 身份不等于 Nexus 中枢/);
    assert.deepEqual(h.last.events.filter(e=>['approval/policy','sandbox/mode'].includes(e.type)).map(e=>e.data),[{policy:'never',source:'delegation'},{mode:'read-only',source:'delegation'}]);
    assert.equal((await h.dispatch({targetSessionId:t.childSessionId})).ok,false);
    assert.equal((await h.tool('delegate',{task:'nested'},h.last)).ok,false);
    const a=h.last;h.disposeAll.forEach(fn=>fn());h.mount(); // new maps, listeners, guards; old plugin is gone
    assert.equal(h.services.nexusDelegateRole.roleOf(a.session.id),'reviewer');assert.equal(denied(h,'read',a),false);
    for(const name of ['write','apply_patch','pwsh','bash','terminal_open','terminal_send','job_kill','web_fetch','browser_click','read_image','run_code','subagent','subagent_result','workflow','hub_plan','send_message','interrupt_agent','unknown_future_tool'])assert.ok(denied(h,name,a),name);
    assert.ok(denied(h,'read',a,{sandbox_permissions:'danger-full-access'}));assert.equal(denied(h,'write',h.parent),false);
    a.session.sandboxMode='workspace-write';assert.equal((await h.preStep(a,[])).kind,'reject');assert.ok(denied(h,'read',a));
    a.session.sandboxMode='read-only';a.session.approvalPolicy='ask';assert.ok(denied(h,'grep',a));assert.equal((await h.preStep(a,[])).kind,'reject');
  } finally {h.close()}
});
for(const fault of ['missing-resolve','ineffective-mode','missing-approval','first-step-drift','substituted-id']) await s.test('reject '+fault,async()=>{
  const h=harness().mount();try{
    if(fault==='missing-resolve')delete h.services.sandboxPolicy.resolve;
    if(fault==='ineffective-mode')h.services.sandboxPolicy.resolve=()=>({mode:'workspace-write'});
    if(fault==='missing-approval')delete h.services.approval;
    if(fault==='first-step-drift')h.beforeStep=a=>{a.session.sandboxMode='workspace-write'};
    if(fault==='substituted-id')h.returnedId=targetId;
    const t=await h.dispatch({reviewOnly:true});assert.equal(t.status,'failed');assert.equal(h.requests.length,0);assert.equal(h.sends.length,fault==='first-step-drift'?1:0);
  }finally{h.close()}
});
await s.test('manual and automatic retries stay independent and revalidate the original ticket',async()=>{
  const checked=[];let allow=true;const h=harness().mount({autoRetry:1,autoRetryDelayMs:500,validatePlanTicket:(p,a,original)=>{checked.push([a.context,a.reviewOnly,original?.id]);return allow && validate(p,a)}});
  try {
    h.adapterError='preflight';const t=await h.dispatch(review);assert.equal(t.status,'failed');delete h.adapterError;h.mode='error';
    await delay(700);const auto=records(h).find(x=>x.retryOf===t.id);assert.equal(auto.status,'failed');assert.equal(auto.reviewOnly,true);assert.equal(auto.planTicket,marker);assert.notEqual(t.reviewerSessionId,auto.reviewerSessionId);
    allow=false;const retry={id:auto.id,confirmSideEffects:true};assert.equal((await h.tool('retry',retry)).ok,false);assert.equal(h.created,1);
    allow=true;h.mode='success';const m=await h.tool('retry',retry);await next();const last=h.record(m.id);assert.equal(last.status,'done');assert.equal(last.reviewOnly,true);assert.equal(last.planTicket,marker);assert.notEqual(last.childSessionId,auto.childSessionId);
    assert.deepEqual(checked,[[marker,true,undefined],[marker,true,t.id],[marker,true,auto.id],[marker,true,auto.id]]);
  } finally {h.close()}
});
await s.test('ambiguous create failure is not automatically replayed, even without an acknowledged childId',async()=>{
  const h=harness({createError:'attach failed'}).mount({autoRetry:1,autoRetryDelayMs:500});try{
    const t=await h.dispatch({reviewOnly:true});assert.equal(t.status,'failed');await delay(650);assert.equal(h.created,1);assert.equal(records(h).length,1);assert.equal(h.sends.length,0);
  }finally{h.close()}
});
await s.test('inconsistent restored role/ticket is not retried; missing ledger never grants tools',async()=>{
  const h=harness({mode:'error'}).mount({validatePlanTicket:validate});try {
    const t=await h.dispatch(review);const r=h.record(t.id);delete r.request.context;
    writeFileSync(join(h.dataDir,'tasks',t.id+'.json'),JSON.stringify(r));h.disposeAll.forEach(fn=>fn());h.mount({validatePlanTicket:()=>true});
    assert.equal((await h.tool('retry',{id:t.id,confirmSideEffects:true})).ok,false);assert.equal(h.created,1);
    const orphan=h.make('session-nexus-review-'+randomUUID(),sol);assert.ok(denied(h,'read',orphan));assert.equal((await h.preStep(orphan,[])).kind,'reject');
  } finally {h.close()}
});
for(const constraint of ['auto-parent','auto-target','auto-log-only','plan-active','plan-pending','plan-log-only'])await s.test('zero delivery: '+constraint,async()=>{
  const h=harness().mount();try{
    if(constraint.startsWith('auto-') && constraint!=='auto-log-only')h.services.permissionPresets={current:s=>(s===h.parent.session)===(constraint==='auto-parent')?'auto':'danger-full-access'};
    if(constraint==='auto-log-only')h.parent.session.snapshotEvents=()=>[{type:'permission/preset',data:{preset:'auto'}}];
    if(['plan-active','plan-pending'].includes(constraint))h.services.planMode={get:()=>({active:constraint==='plan-active',pending:constraint==='plan-pending'})};
    if(constraint==='plan-log-only')h.parent.session.snapshotEvents=()=>[{type:'plan/mode',data:{active:true}}];
    const t=await h.dispatch(constraint==='auto-target'?{targetSessionId:targetId}:{});assert.equal(t.ok,false);assert.match(t.error,/Auto|Plan Mode/);assert.equal(h.created,0);assert.equal(h.sends.length,0);
  }finally{h.close()}
});
await s.test('cold Auto target is not resumed; manual retry under newly enabled Auto is not admitted',async()=>{
  const h=harness({cold:true}).mount();try{
    h.target.session.append('permission/preset',{preset:'auto'});const deniedTarget=await h.dispatch({targetSessionId:targetId});assert.match(deniedTarget.error,/Auto/);assert.equal(h.resumed,0);assert.equal(h.sends.length,0);
    h.mode='error';const t=await h.dispatch({reviewOnly:true});assert.equal(t.status,'failed');h.services.permissionPresets={current:()=> 'auto'};
    const r=await h.tool('retry',{id:t.id,confirmSideEffects:true});assert.equal(r.ok,false);assert.match(r.error,/Auto/);assert.equal(h.created,1);assert.equal(h.sends.length,1);
  }finally{h.close()}
});
await s.test('policy drift during preflight, on first step, and before a tool (including parent of active review)',async()=>{
  for(const phase of ['preflight','pre-step','tool']){
    const h=harness().mount();try{
      let auto=false;h.services.permissionPresets={current:s=>(auto&&s===h.parent.session)?'auto':'workspace-write'};
      if(phase==='preflight')h.onPreflight=()=>{auto=true};if(phase==='pre-step')h.beforeStep=()=>{auto=true};if(phase==='tool')h.mode='open';
      const t=await h.dispatch({reviewOnly:true},phase!=='tool');if(phase==='tool'){await next();assert.equal(denied(h,'read'),false);auto=true;assert.ok(denied(h,'read'));h.last.end('aborted');await next()}
      else {assert.equal(t.status,'failed');assert.equal(h.created,phase==='preflight'?0:1);assert.equal(h.requests.length,0)}
    }finally{h.close()}
  }
});
await s.test('exact reasoning-only final is not proof, and earlier attempts/tool-step text do not leak',async()=>{
  const h=harness().mount();try{
    const t=await h.dispatch();const r=h.record(t.id);const early=h.last.events.filter(e=>e.seq>=r.startSeq&&e.type!=='turn/end');const message=early.at(-1);const sentinel='[no visible output: this turn produced only reasoning content; an empty assistant message would make every later turn of this session fail]';
    for(const [type,body,expected] of [['assistant/message',sentinel,''],['assistant/message',sentinel+' is quoted',sentinel+' is quoted'],['assistant/message','', ''],['assistant/attempt','partial','']]){
      const final={seq:message.seq+1,type,data:{...message.data,message:{...message.data.message,content:[{type:'text',text:body}]}}};
      const e=evidence(r,[...early,final,{seq:final.seq+1,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}]);assert.equal(e.text,expected);assert.equal(e.closed,true);
    }
  }finally{h.close()}
});

if(process.versions.electron && process.env.DSH_INSTALL_DIR){
  const req=createRequire(join(process.env.DSH_INSTALL_DIR,'package.json'));
  const candidate=JSON.parse(readFileSync(new URL('../package.json', import.meta.url),'utf8'));
  assert.equal(req('@deepseek-ai/dsh/package.json').version,candidate.engines.dsh);
  const {Context}=req('@deepseek-ai/cordis'),{SystemPrompt}=req('@deepseek-ai/dsh-system-prompt'),{ToolsService}=req('@deepseek-ai/dsh-tools');
  const call=(tools,name,args,agent)=>tools.execute({agent,signal:new AbortController().signal,calls:[{id:randomUUID(),type:'tool-call',name,arguments:JSON.stringify(args)}]}).then(batch=>batch.results[0].result);
  for(const mode of ['native','ptc'])await s.test('shipped rc.5 '+mode+' executor pipeline, not direct definition/guard invocation',async()=>{
    const root=new Context(),h=harness();let programCalls=0,readCalls=0,writeCalls=0;
    try{
      await root.plugin(SystemPrompt);await root.plugin(ToolsService);
      if(mode==='ptc')await root.plugin(ctx=>ctx.provide('ptcRuntime',{language:'typescript',programFormat:'function-body',run(){programCalls++;throw Error('must never run a reviewer program')}}));
      if(mode==='native') await root.plugin(req('@deepseek-ai/dsh-tool-executor-native'));
      else await root.plugin(req('@deepseek-ai/dsh-tool-executor-ptc'),{});
      await root.plugin(Object.assign(ctx=>{
        h.mount({},ctx.tools);
        for(const [name,fn] of [['read',()=>++readCalls],['write',()=>++writeCalls]])ctx.tools.register({name,description:name,parameters:{type:'object',properties:{}},output:{schema:{type:'number'},render:(_,v)=>[{type:'text',text:String(v)}]},execute:fn});
      },{inject:['tools']}));
      const tools=root.get('tools');let t;
      if(mode==='native'){
        const bad=await call(tools,'subagent_delegate',{task:'review',reviewOnly:'yes'},h.parent);assert.ok(bad.isError || bad.value?.ok===false);assert.equal(h.created,0);
        const result=await call(tools,'subagent_delegate',{task:'review',reviewOnly:true,waitSeconds:1,...sol},h.parent);assert.equal(result.isError,false);t=result.value;
      }else t=await h.dispatch({reviewOnly:true});
      assert.equal(t.status,'done',t.error);
      if(mode==='native'){
        assert.equal((await call(tools,'read',{},h.last)).value,1);assert.match((await call(tools,'write',{},h.last)).error.message,/独立只读/);assert.equal(writeCalls,0);
        h.last.session.sandboxMode='workspace-write';assert.ok((await call(tools,'read',{},h.last)).isError);assert.equal(readCalls,1);
        assert.equal((await call(tools,'write',{},h.parent)).value,1);
      }else{
        // PTC has no safe direct read path: root `read` is unknown; `run_code` goes
        // through ToolExecutionPipeline.prepare -> checkGuards BEFORE the runtime.
        assert.equal((await call(tools,'read',{},h.last)).error.info.code,'UNKNOWN_TOOL');
        const denied=await call(tools,'run_code',{description:'inspect supplied data',code:'return 1'},h.last);assert.ok(denied.isError);assert.match(denied.error.message,/独立只读/);assert.equal(programCalls,0);assert.equal(readCalls,0);
      }
    }finally{await root.fiber.dispose();h.close()}
  });
}else console.log('SKIP actual native/PTC executors: use installed rc.5 Electron in Node mode (lifecycle cases above still ran).');
s.end();
