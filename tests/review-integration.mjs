// Exercise the candidate plan and delegate together. Only host/model I/O are replaced.
import assert from 'node:assert/strict';import {writeFileSync} from 'node:fs';import {join} from 'node:path';import {mountPlan} from '../lib/plan.js';import {harness,suite,sol,astra,flash} from './delegate-fixture.mjs';
import {createRequire} from 'node:module';import {randomUUID} from 'node:crypto';
const host=process.versions.electron&&process.env.DSH_INSTALL_DIR?createRequire(join(process.env.DSH_INSTALL_DIR,'package.json')):null;
const s=suite(host?'review-native-integration':'review-integration');
for(const [producer,expected,degraded] of [[sol,flash,false],[flash,sol,false],[sol,astra,true]])await s.test(`${producer.model} -> ${expected.model}: ${degraded?'独立但不放行':'双单验收'}`,async()=>{
 let validate,def,status,root,nativeTools;const h=harness().mount({validatePlanTicket:(...args)=>validate(...args)});try{
  const hub=h.parent.session.id;writeFileSync(join(h.root,'nexus-hubs.v1.json'),JSON.stringify({v:1,entries:[[h.ws.id,hub]]}));
  const ctx={get:k=>h.parent.ctx.get(k),tools:{register:d=>{def=d;}}};mountPlan(ctx,{profileDir:h.root,delegateDataDir:h.dataDir,isChild:()=>false,onValidator:f=>{validate=f;},onStatus:f=>{status=f;}});
  if(host){const {Context}=host('@deepseek-ai/cordis');root=new Context();await root.plugin(host('@deepseek-ai/dsh-system-prompt').SystemPrompt);await root.plugin(host('@deepseek-ai/dsh-tools').ToolsService);await root.plugin(host('@deepseek-ai/dsh-tool-executor-native'));await root.plugin(Object.assign(c=>{c.tools.register(def);},{inject:['tools']}));nativeTools=root.get('tools');}
  let rev=0;const stage='ship';const call=async(op,args={})=>{let r;const a={op,revision:rev,...args},env={agent:h.parent,signal:new AbortController().signal};if(nativeTools){const batch=await nativeTools.execute({...env,calls:[{type:'tool-call',name:'hub_plan',id:randomUUID(),arguments:JSON.stringify(a)}]});const item=batch.results[0].result;assert.ok(!item.isError,`${op}: ${JSON.stringify(item.error)}`);r=item.value;}else r=await def.execute(a,env);if(r.ok)rev=r.revision;return r;};const good=async(op,args)=>{const r=await call(op,args);assert.ok(r.ok,`${op}: ${r.error}`);return r;};
  await good('create',{title:'verify artifact',stages:[{key:stage,task:'return artifact digest',expected:'receipt with source identifier'}]});const seed=await good('prepare',{stage,...producer});const work=await h.dispatch({...seed.next.args,waitSeconds:1});assert.equal(work.status,'done',work.error);await good('recover',{stage,taskId:work.id});
  assert.equal((await call('accept',{stage,taskId:work.id,note:'unreviewed'})).ok,false);
  const rv=await good('prepare_review',{stage,taskId:work.id,evidence:{changes:'fixture content and dispatch output',tests:'fixture produced its own identifier',limitations:'no remote request'},...(degraded?{...expected,fallbackReason:'company route not authorized in this example'}:{})});
  const a=rv.next.args;assert.equal(a.reviewOnly,true);assert.equal(a.model,expected.model);assert.equal(a.targetSessionId,undefined);const digest=status(h.parent).plan.stages[0].review.sourceDigest;
  const stripped={...a};delete stripped.reviewOnly;assert.equal((await h.dispatch(stripped)).ok,false);
  const findings=[{id:'F1',severity:'low',issue:'Is this ID visible?',suggestion:'Check the source receipt.'}];
  h.beforeStep=child=>{const reply=child.reply.bind(child);child.reply=()=>reply(JSON.stringify({sourceTaskId:work.id,sourceDigest:digest,verdict:'pass',summary:'Compared receipt and fixture',findings}));};
  const reviewer=await h.dispatch({...a,waitSeconds:1});assert.equal(reviewer.status,'done',JSON.stringify(reviewer));const rr=h.record(reviewer.id);assert.equal(rr.reviewOnly,true);assert.equal(rr.actualRoute.model,expected.model);assert.notEqual(rr.childSessionId,work.childSessionId);
  await good('recover_review',{stage,taskId:rr.id});assert.equal((await call('resolve_review',{stage,taskId:work.id,reviewTaskId:rr.id,decisions:[]})).ok,false);
  await good('resolve_review',{stage,taskId:work.id,reviewTaskId:rr.id,decisions:[{id:'F1',action:'reject',reason:'The original receipt already includes the exact identifier.'}]});const closed=await call('accept',{stage,taskId:work.id,reviewTaskId:rr.id,note:'checked reviewer and artifact'});
  assert.equal(closed.ok,!degraded,JSON.stringify(closed));assert.equal(status(h.parent).plan.stages[0].accepted,!degraded);assert.equal(status(h.parent).plan.stages[0].review.crossFamilyCompleted,!degraded);assert.equal(h.sends.length,2);
 }finally{await root?.fiber.dispose();h.close();}
});s.end();
