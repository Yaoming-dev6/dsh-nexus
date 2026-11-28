// Real candidate plan + candidate delegate + file store, offline host agents.
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {harness,suite,next,flash,astra} from './delegate-fixture.mjs';import {mountPlan} from '../lib/plan.js';
const s=suite('plan-delegate');
await s.test('PTC 准备→原派单实收→防重→恢复关联→精确回执验收，暂停阻止原票',async()=>{
 let validate,tool;const h=harness().mount({validatePlanTicket:(...args)=>validate(...args)});try{
 const id=h.parent.session.id;fs.writeFileSync(path.join(h.root,'nexus-hubs.v1.json'),JSON.stringify({v:1,entries:[[h.ws.id,id]]}));
 const ctx={get:key=>key==='workspaceRegistry'?{list:()=>[h.ws],archivedSessionIds:[]}:key==='workingDirectory'?{get:()=>h.root}:null,tools:{register:d=>{tool=d;},execute:async batch=>({results:[{result:{value:await h.tool('delegate',JSON.parse(batch.calls[0].arguments))}}]})}};
 mountPlan(ctx,{profileDir:h.root,delegateDataDir:h.dataDir,isChild:()=>false,onValidator:f=>{validate=f;}});let rev=0;
 const call=async(op,more={})=>{const r=await tool.execute({op,revision:rev,...more},{agent:h.parent,signal:new AbortController().signal});if(r.ok)rev=r.revision;return r;};
 const valid=async(op,more)=>{const r=await call(op,more);assert.ok(r.ok,JSON.stringify(r));return r;};
 const stage='review';await valid('create',{title:'长'.repeat(100),stages:[{key:stage,task:'check',expected:'local result',reviewPolicy:'mechanical',mechanicalReason:'确定性夹具计数，不做结论性判断'}]});const ticket=(await valid('prepare',{stage,...flash})).next.args;
 await valid('pause');assert.equal((await h.dispatch(ticket)).ok,false);await valid('resume');assert.equal((await h.dispatch({...ticket,expected:'changed'})).ok,false);assert.equal(h.sends.length,0);
 h.mode='error';const first=await h.dispatch({...ticket,waitSeconds:1});assert.ok(first.ok,JSON.stringify(first));assert.equal(first.status,'failed');assert.equal((await h.dispatch(ticket)).ok,false);assert.equal(h.sends.length,1);await valid('recover',{stage,taskId:first.id});await valid('pause');
 const retry=()=>h.tool('retry',{id:first.id,confirmSideEffects:true});assert.equal((await retry()).ok,false);assert.equal(h.sends.length,1);await valid('resume');h.mode='success';const r=await retry();assert.ok(r.ok,JSON.stringify(r));await next();await next();await valid('recover',{stage,taskId:r.id});
 assert.equal((await call('accept',{stage,taskId:first.id,note:'wrong'})).ok,false);assert.equal((await valid('accept',{stage,taskId:r.id,note:'已核对实际回执'})).plan.state,'accepted');assert.equal(h.sends.length,2);
 await valid('create',{title:'Native',stages:[{key:'fresh',task:'check',expected:'receipt',reviewPolicy:'mechanical',mechanicalReason:'仅核对已有标识'}]});const q=await valid('dispatch',{stage:'fresh',...astra});const id2=q.plan.stages[0].taskId;await next();await next();assert.equal(h.record(id2).model,astra.model);assert.equal(h.record(id2).status,'done');await valid('accept',{stage:'fresh',taskId:id2,note:'本单完成'});
 }finally{h.close();}});
s.end();
