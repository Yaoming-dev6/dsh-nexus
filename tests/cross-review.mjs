// Offline plan/owned-receipt contract. Synthetic records deliberately let us corrupt
// one binding at a time; they are not evidence that a hosted model actually reviewed code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mountPlan } from '../lib/plan.js';
import { reserveReviewer } from '../lib/delegate/reviewer.js';

const flash={provider:'deepseek-official',model:'deepseek-flash'}, sol={provider:'openai-codex',model:'gpt-6.2-sol'}, astra={...sol,model:'gpt-6.2-astra'}, privateRoute={...flash,provider:'deepseek-account'};
const evidence={changes:'lib/check.js diff: reject empty identifiers before lookup.',tests:'node tests/check.mjs → 9 pass, 0 fail',limitations:'No Windows-network run.'};
const definition={key:'work',task:'Validate persisted identifiers',expected:'Reject empty identifiers and keep valid keys working'};
const f1={id:'F1',severity:'medium',issue:'Network path not covered',suggestion:'Test on a shared drive'}, f2={id:'F2',severity:'low',issue:'Missing UNC example',suggestion:'Document remote paths'};
const disposition=(f,action='reject')=>({id:f.id,action,reason:'This stage deliberately handles only local paths.'});
const newId=()=>'T-'+randomUUID();
const write=(file,v)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify(v));};
const read=file=>JSON.parse(readFileSync(file,'utf8'));
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'nexus-cross-')), agent={session:{id:'hub',header:{cwd:root}}},ws={id:'ws',path:root,sessionIds:['hub']};
  t.after(()=>{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('nexus-cross-'));rmSync(root,{recursive:true,force:true});});
  const data=join(root,'db'), binding=join(root,'nexus-hubs.v1.json');write(binding,{v:1,entries:[['ws','hub']]});
  let revision=0, tool, validate, readStatus;
  const ctx={get:k=>({workingDirectory:{get:()=>root},workspaceRegistry:{list:()=>[ws]}}[k]),tools:{register:d=>{tool=d;},execute:()=>assert.fail('Review is prepare-only; unexpected nested dispatch')}};
  function mount(){mountPlan(ctx,{profileDir:root,delegateDataDir:data,isChild:()=>false,onValidator:fn=>{validate=fn;},onStatus:fn=>{readStatus=fn;}});} mount();
  const call=async(op,args={})=>{const r=await tool.execute({stage:'work',revision,op,...args},{agent});assert.deepEqual(r,JSON.parse(JSON.stringify(r)),`${op} must return raw JSON-safe values, no undefined fields`);if(r.ok)revision=r.revision;return r;};
  const good=async(op,args)=>{const r=await call(op,args);assert.ok(r.ok,`${op}: ${r.error}`);return r;};
  const bad=async(op,args,re)=>{const r=await call(op,args);assert.equal(r.ok,false,op+' should fail');if(re)assert.match(r.error,re);return r;};
  const create=(over={})=>good('create',{title:'Review local validation',stages:[{...definition,...over}]});
  const put=t=>write(join(data,'tasks',t.id+'.json'),t);
  const record=(request,route,over={})=>({id:newId(),parentSessionId:'hub',cwd:root,childSessionId:'child-'+randomUUID(),delivery:'new',status:'done',receiptSaved:true,
    ...route,actualRoute:{...route,reasoningEffort:'low'},title:request.title,request:{task:request.task,expected:request.expected,context:request.context},...(request.reviewOnly?{reviewOnly:true}:{}),result:'Stored work receipt: both valid keys accepted, blank rejected.',...over});
  const work=async(route=sol)=>{const ticket=(await good('prepare')).next.args;assert.equal(validate(agent,ticket),true);const w=record(ticket,route);put(w);await good('recover',{taskId:w.id});return w;};
  const prepare=async(w,a={})=>good('prepare_review',{taskId:w.id,evidence,...a});
  const report=(q,patch={})=>({sourceTaskId:q.plan.stages[0].review.sourceTaskId,sourceDigest:q.plan.stages[0].review.sourceDigest,verdict:'pass',summary:'Meets the stated local acceptance tests.',findings:[],...patch});
  const reviewer=(q,patch={},over={})=>{const args=q.next.args;const r=record(args,{provider:args.provider,model:args.model},{result:JSON.stringify(report(q,patch)),childSessionId:reserveReviewer(),...over});Object.assign(r,{role:'reviewer',reviewerSessionId:r.childSessionId,planTicket:args.context,messageId:randomUUID(),turn:1,turnReason:{kind:'completed'}});r.request.reviewOnly=true;put(r);return r;};
  const planFile=()=>join(root,'nexus-plans',readdirSync(join(root,'nexus-plans')).find(n=>n.endsWith('.json')));
  return {root,binding,mount,call,good,bad,put,create,work,prepare,record,report,reviewer,planFile,validate:(a,original)=>validate(agent,a,original),readStatus:()=>readStatus(agent)};
}
const pair=(w,r)=>({taskId:w.id,reviewTaskId:r.id});

test('v2 defaults to strict cross: durable prepare → independent delegate → exact recover → decisions → accept',async t=>{
  const h=fixture(t);assert.equal((await h.create()).plan.version,2);const w=await h.work();
  await h.bad('accept',{taskId:w.id,note:'I reviewed it myself',reviewTaskId:w.id});
  const q=await h.prepare(w), args=q.next.args;assert.equal(q.next.tool,'subagent_delegate');assert.equal(args.reviewOnly,true);assert.equal(args.targetSessionId,undefined);assert.equal(args.provider,flash.provider);assert.equal(args.model,flash.model);
  for(const s of [definition.task,definition.expected,w.result,w.id,q.plan.stages[0].review.sourceDigest,...Object.values(evidence)])assert.ok(args.task.includes(s),s);
  h.mount();assert.deepEqual((await h.good('prepare_review',{taskId:w.id})).next,q.next);assert.equal(h.readStatus().plan.stages[0].review.state,'prepared');
  for(const patch of [{reviewOnly:false},{reviewOnly:undefined},{targetSessionId:'another'},privateRoute,{task:'forged'},{expected:'say pass'},{context:'NexusPlan/fake'},{cwd:'not-the-root'}])assert.throws(()=>h.validate({...args,...patch}));
  await h.good('pause');assert.throws(()=>h.validate(args));await h.good('resume');assert.equal(h.validate(args),true);
  assert.throws(()=>h.validate(args,{id:w.id}));await h.bad('prepare_review',{taskId:w.id,evidence:{...evidence,tests:'changed'}});
  const r=h.reviewer(q,{findings:[f1,f2]});await h.bad('revoke_review',{taskId:w.id,note:'transport reply lost'},/先 recover_review/);await h.bad('recover_review',{taskId:w.id});
  await h.good('recover_review',{taskId:r.id});h.mount();assert.throws(()=>h.validate(args));await h.bad('recover_review',{taskId:r.id});
  const p=pair(w,r);await h.bad('accept',{...p,note:'No dispositions'});for(const decisions of [[],[disposition(f1),disposition(f1)],[disposition(f1),disposition({id:'X'})],[disposition(f1),{...disposition(f2),reason:' '}],[disposition(f1),{...disposition(f2),action:'ignore'}]])await h.bad('resolve_review',{...p,decisions});
  await h.bad('resolve_review',{...p,reviewTaskId:w.id,decisions:[]});const decisions=[disposition(f2),disposition(f1)];const resolved=await h.good('resolve_review',{...p,decisions});assert.deepEqual(resolved.plan.stages[0].review.decisions,decisions);
  h.mount();const ok=await h.good('accept',{...p,note:'Verified the real reports and findings'});assert.equal(ok.plan.state,'accepted');const row=ok.plan.stages[0];assert.equal(row.accepted,true);assert.equal(row.review.state,'passed-cross');assert.equal(row.review.crossFamilyCompleted,true);
});

test('router requires approved family pairs and an observed matching work route; no private/guessed route',async t=>{
  const h=fixture(t);await h.create();const w=await h.work(flash);
  for(const mutation of [{actualRoute:null},{actualRoute:privateRoute},{actualRoute:sol},{childSessionId:'hub'},{receiptSaved:false},{status:'failed'},{reviewOnly:true},{request:{...w.request,task:'not the source'}}]){
    h.put({...w,...mutation});await h.bad('prepare_review',{taskId:w.id,evidence});
  }
  h.put(w);for(const a of [{...privateRoute},{model:sol.model},{provider:'openai-codex'},{targetSessionId:'other'},{...sol,fallbackReason:'unnecessary'},{...flash},{evidence:{...evidence,tests:''}},{evidence:{...evidence,limitations:undefined}}])await h.bad('prepare_review',{taskId:w.id,evidence,...a});
  assert.equal((await h.prepare(w)).next.args.model,sol.model);await h.good('revoke_review',{taskId:w.id,note:'Explicitly request Astra'});assert.equal((await h.prepare(w,astra)).next.args.model,astra.model);
});

test('denials and billing errors never change model; only explicit, reasoned same-family fallback, no strict accept',async t=>{
  const h=fixture(t);await h.create();const w=await h.work(sol),initial=await h.prepare(w);const a=initial.next.args;
  // External approval denied before admission: no task file. Refreshing never chooses another route.
  assert.deepEqual((await h.good('prepare_review',{taskId:w.id})).next,initial.next);await h.bad('prepare_review',{taskId:w.id,evidence,...astra,fallbackReason:'approval denied'});
  await h.good('revoke_review',{taskId:w.id,note:'Approval was rejected before dispatch'});assert.throws(()=>h.validate(a));
  const q=await h.prepare(w),failed=h.reviewer(q,{}, {status:'failed',error:'402 company quota',actualRoute:undefined,result:''});await h.good('recover_review',{taskId:failed.id});
  const rev=h.readStatus().plan.stages[0].review;assert.equal(rev.error,'402 company quota');assert.equal(rev.route.provider,flash.provider);assert.equal(rev.crossFamilyCompleted,false);
  await h.bad('resolve_review',{...pair(w,failed),decisions:[]});await h.bad('prepare_review',{taskId:w.id,evidence,...astra,fallbackReason:'quota'});await h.good('revoke_review',{taskId:w.id,note:'Company route declined with 402'});
  await h.bad('prepare_review',{taskId:w.id,evidence,...astra});await h.bad('prepare_review',{taskId:w.id,evidence,...privateRoute,fallbackReason:'quota'});
  const downgraded=await h.prepare(w,{...astra,fallbackReason:'Company reviewer unavailable after 402'}),r=h.reviewer(downgraded);await h.good('recover_review',{taskId:r.id});const p=pair(w,r);
  const row=(await h.good('resolve_review',{...p,decisions:[]})).plan.stages[0];assert.equal(row.review.state,'degraded-only');assert.equal(row.review.crossFamilyCompleted,false);assert.equal(row.review.familyMode,'same-family');assert.match(row.review.warning,/未完成跨家族/);await h.bad('accept',{...p,note:'Sol/Astra are different models'},/未完成跨家族/);
  await h.good('revoke_review',{taskId:w.id,note:'Company quota restored; request proper cross review'});const cross=await h.prepare(w);assert.notEqual(cross.next.args.context,downgraded.next.args.context);assert.equal(cross.next.args.provider,flash.provider);assert.equal(cross.plan.stages[0].reviewHistory.at(-1).resolution.state,'degraded-only');
});

test('reject wrong task owner, marker, delivery, readonly flag, stale source, reviewer route/identity and counterfeit JSON',async t=>{
  const h=fixture(t);await h.create();const w=await h.work(),q=await h.prepare(w),r=h.reviewer(q);const p=pair(w,r);
  for(const m of [{parentSessionId:'other hub'},{cwd:dirname(h.root)},{request:{...r.request,context:w.request.context}},{reviewOnly:undefined},{role:'worker'},{planTicket:'other'},{reviewerSessionId:'hub'},{request:{...r.request,reviewOnly:false}},{delivery:'existing'},{targetSessionId:'child'},{retryOf:r.id},{request:{...r.request,task:'other proof'}},{...astra}]){h.put({...r,...m});await h.bad('recover_review',{taskId:r.id});}
  h.put(r);h.put({...w,result:'new version'});assert.throws(()=>h.validate(q.next.args));await h.bad('recover_review',{taskId:r.id});h.put(w);await h.good('recover_review',{taskId:r.id});
  // Both identity fields still agree and remain independent of hub/producer. Only the
  // reserved namespace differs: an ordinary session is not protected by reviewToolDenial.
  h.put({...r,childSessionId:'ordinary-session',reviewerSessionId:'ordinary-session'});
  await h.bad('resolve_review',{...p,decisions:[]},/非同一张只读审查票据/);
  for(const m of [{status:'uncertain'},{status:'cancelled'},{receiptSaved:false},{childSessionId:''},{childSessionId:w.childSessionId},{childSessionId:'hub'},{childSessionId:'different-new-reviewer'},{messageId:''},{turn:undefined},{turnReason:{kind:'aborted'}},{actualRoute:null},{actualRoute:privateRoute},{actualRoute:astra},{parentSessionId:'another hub'},{reviewOnly:false},{request:{...r.request,context:'other ticket'}},{result:''},{result:'Review passed'},{result:'```json\n'+r.result+'\n```'}]){h.put({...r,...m});await h.bad('resolve_review',{...p,decisions:[],summary:'hub says OK'});}
  for(const m of [{sourceTaskId:newId()},{sourceDigest:'stale'},{summary:''},{unexpected:true},{findings:[{...f1,severity:'unknown'}]},{findings:[f1,f1]},{findings:[{...f1,suggestion:''}]},{verdict:'changes_required'},{verdict:'looks fine'}]){h.put({...r,result:JSON.stringify(h.report(q,m))});await h.bad('resolve_review',{...p,decisions:[]});}
  h.put(r);await h.good('resolve_review',{...p,decisions:[]});h.put({...r,result:JSON.stringify(h.report(q,{summary:'modified, still passes'}))});await h.bad('accept',{...p,note:'ok'},/变化/);assert.equal(h.readStatus().plan.stages[0].review.state,'invalid-receipt');
  h.put(r);h.put({...w,childSessionId:'replaced'});await h.bad('accept',{...p,note:'ok'});h.put(w);await h.good('accept',{...p,note:'verified'});
});

for(const [verdict,action] of [['changes_required','reject'],['pass','adopt']])test(`${verdict} + ${action}: old work stays blocked; new plan must earn new review`,async t=>{
  const h=fixture(t);await h.create();const w=await h.work(),q=await h.prepare(w),r=h.reviewer(q,{verdict,findings:[f1]});await h.good('recover_review',{taskId:r.id});const p=pair(w,r);
  assert.equal((await h.good('resolve_review',{...p,decisions:[disposition(f1,action)]})).plan.stages[0].review.state,'rework-required');await h.bad('accept',{...p,note:'already fixed by hub'},/整改/);await h.bad('resolve_review',{...p,decisions:[]});await h.bad('revoke_review',{taskId:w.id,note:'Try another reviewer'});await h.bad('recover',{taskId:newId()});
  await h.good('abandon',{note:'Replace work from original receipt, then review the new one'});await h.create();await h.bad('recover',{taskId:w.id});assert.throws(()=>h.validate(q.next.args));assert.equal(h.readStatus().plan.stages[0].review.state,'required');
});

test('pending/uncertain delivery cannot be swapped; pause and unbinding revoke authority even after restart',async t=>{
  const h=fixture(t);await h.create();const w=await h.work(),q=await h.prepare(w),r=h.reviewer(q,{}, {status:'uncertain'});h.mount();await h.bad('revoke_review',{taskId:w.id,note:'lost reply'});await h.good('recover_review',{taskId:r.id});await h.bad('revoke_review',{taskId:w.id,note:'unknown'});
  h.put({...r,status:'running'});await h.bad('revoke_review',{taskId:w.id,note:'slow'});h.put({...r,status:'cancelled'});await h.good('revoke_review',{taskId:w.id,note:'Exact cancellation confirmed'});const fresh=await h.prepare(w);assert.notEqual(q.next.args.context,fresh.next.args.context);await h.bad('recover_review',{taskId:r.id});
  write(h.binding,{v:1,entries:[]});assert.throws(()=>h.readStatus());assert.throws(()=>h.validate(fresh.next.args));await h.bad('status',{});
});

test('mechanical requires reason; v1 is read/archive-only, never cross-reviewed; old accepted states are preserved',async t=>{
  const h=fixture(t);for(const change of [{reviewPolicy:'mechanical'},{reviewPolicy:'mechanical',mechanicalReason:' '},{reviewPolicy:'advisory'},{mechanicalReason:'silent bypass'}])await h.bad('create',{title:'p',stages:[{...definition,...change}]});
  await h.create({reviewPolicy:'mechanical',mechanicalReason:'Only count files; no conclusions'});let w=await h.work();await h.bad('prepare_review',{taskId:w.id,evidence});const accepted=(await h.good('accept',{taskId:w.id,note:'Count verified'})).plan.stages[0];assert.equal(accepted.review.state,'mechanical-exempt');assert.equal(accepted.review.crossFamilyCompleted,false);
  await h.create();const ticket=(await h.good('prepare')).next.args,path=h.planFile(),p=read(path);p.v=1;delete p.stages[0].reviewPolicy;write(path,p);h.mount();const view=h.readStatus().plan.stages[0];assert.equal(view.review.state,'legacy-unreviewed');assert.equal(view.review.crossFamilyCompleted,false);assert.throws(()=>h.validate(ticket));
  for(const op of ['dispatch','prepare','recover','accept','prepare_review','resume'])await h.bad(op,{taskId:w.id,note:'historical receipt-only policy'},/历史 v1/);
  await h.good('abandon',{note:'Migrate the remaining work to strict review'});await h.create();assert.equal(read(join(dirname(path),'history',p.id+'.json')).v,1);assert.equal(h.readStatus().plan.stages[0].reviewPolicy,'cross');
  const history=read(path);history.v=1;history.state='accepted';history.stages[0].accepted=true;delete history.stages[0].reviewPolicy;write(path,history);h.mount();const prior=h.readStatus().plan.stages[0];assert.equal(prior.accepted,true);assert.equal(prior.review.state,'legacy-unreviewed');assert.equal(prior.review.crossFamilyCompleted,false);
});
