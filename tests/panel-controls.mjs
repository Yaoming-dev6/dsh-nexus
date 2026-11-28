// HTTP authorization boundary: real mounted fetch routes; native tool execution is recorded, not simulated as model work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {mount as panel} from '../lib/panel/server.js';
import {mount as hubTools} from '../lib/hub/index.js';
import {harness,astra,parentId,targetId,next} from './delegate-fixture.mjs';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-control-'));
let checks=0;const check=(label,fn)=>{fn();checks++;console.log('PASS',label);};
try {
  const profile=path.join(tmp,'profile'),root=path.join(tmp,'ws'),other=path.join(tmp,'other'),base=path.join(tmp,'custom'),store=path.join(base,'tasks');
  for(const d of [profile,root,other,store,path.join(profile,'subagent-delegate/tasks')])fs.mkdirSync(d,{recursive:true});
  const hub='session-hub-original',target='session-target-owned',peer='session-another-hub',ws={id:'workspace-1',path:root,sessionIds:[hub,target,peer]},agent={status:'idle',session:{id:hub,header:{cwd:root}}};
  const binding=sid=>fs.writeFileSync(path.join(profile,'nexus-hubs.v1.json'),JSON.stringify({v:1,entries:[[ws.id,sid]]}));binding(hub);
  const tid='T-'+randomUUID(),replacement='T-'+randomUUID(),route={provider:'openai-codex',model:'gpt-6.2-astra',reasoningEffort:'high'};
  const original={id:tid,replayVersion:1,status:'failed',parentSessionId:hub,delivery:'existing',targetSessionId:target,cwd:root,title:'rare failure',request:{task:'明'.repeat(44000),context:'keep-me',expected:'a full receipt'},...route,actualRoute:route,error:'MODEL_UNAVAILABLE: fixture',result:'custom receipt',createdAt:new Date().toISOString()};
  const write=patch=>fs.writeFileSync(path.join(store,tid+'.json'),JSON.stringify({...original,...patch}));write({});
  fs.writeFileSync(path.join(profile,'subagent-delegate/tasks',tid+'.json'),JSON.stringify({...original,result:'wrong-store'}));
  const commandDefs=new Map(),commands={register:d=>commandDefs.set(d.name,d)};let enabled=true,globalEnabled=true;const modes={get:a=>({sessionId:(a?.session||a)?.id,mode:enabled?'nexus':'normal',requested:enabled?'nexus':'normal',revision:1,enabled,globalEnabled,pending:false})};
  const routes=new Map(),defs=new Map(),calls=[],archived=[];let targetDir=root,nativeError='',loadDir=base,liveDir=root;
  const ctx={tools:{guard(){},register(d){defs.set(d.name,d);},async execute({agent:a,calls:[call]}){const args=JSON.parse(call.arguments);calls.push({owner:a.session.id,name:call.name,args});const task={id:tid,status:call.name==='subagent_reconcile'?'uncertain':'cancelled'};return {results:[{result:{value:nativeError?{ok:false,error:nativeError}:['subagent_dispatch','subagent_delegate','subagent_retry'].includes(call.name)?{ok:true,id:replacement,status:'queued'}:{ok:true,task}}}]};}},effect(fn){fn();},inject(_deps,fn){fn({commands,connection:{fetch:{register(r){routes.set(r.path,r);}}}});},get(k){return ({nexusSessionMode:modes,profileContext:{dir:profile},workspaceRegistry:{list:()=>[ws],get:id=>id===ws.id?ws:null,archivedSessionIds:archived},sessions:{get:s=>ws.sessionIds.includes(s)?{header:{cwd:s===target?targetDir:root}}:null},agents:{get:s=>s===hub?agent:null},workingDirectory:{get:()=>liveDir},sessionQuery:{async readSession(s){return {session:{cwd:s===target?targetDir:root},events:[]};}}})[k];}};
  panel(ctx,{},{loadConfig:()=>({value:{delegate:{dataDir:loadDir}}}),planStatus:a=>{assert.equal(a,agent);return {plan:{stages:[{key:'test',taskId:tid,reviewPolicy:'cross',accepted:false,review:{state:'pending',familyMode:'same-family',crossFamilyCompleted:false,privateEvidence:'never expose this'}}]}};}});
  hubTools(ctx,{},{config:{delegate:{dataDir:base}}});loadDir=other; // active writer path does not switch after config save
  const request=async (url,body)=>{const r=await routes.get(url.split('?')[0]).fetch(new Request('http://fixture'+url,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:undefined));return {status:r.status,b:await r.json()};};
  const human=async(def,agent,payload)=>{const r=await def.handler({agent,rawInput:JSON.stringify(payload),signal:new AbortController().signal});const b=JSON.parse(r.text);return {status:r.kind==='success'?200:b.status,b};};
  let inspections=0;modes.inspect=a=>{inspections++;assert.equal(a,agent);return {...modes.get(a),artifacts:{tasks:3,active:1,uncertain:0,memoryDirectory:'PRIVATE_OWNER_PATH',ledgerHealth:{status:'degraded',authoritative:false,failures:[{reason:'PRIVATE_OWNER_REASON'}]}}};};
  const diag=async payload=>human(commandDefs.get('nexus-panel'),agent,payload);const health=await diag({op:'session-health'});
  check('真实接收命令的会话只得到自己的降级与计数，不复制原始失败原因',()=>{assert.equal(health.status,200);assert.equal(health.b.sessionId,hub);assert.equal(health.b.status,'degraded');assert.equal(health.b.tasks,3);assert.equal(inspections,1);assert.ok(!JSON.stringify(health).includes('PRIVATE_OWNER'));});
  const foreign=await diag({op:'session-health',session:peer});const unauth=await human(commandDefs.get('nexus-panel'),{session:{id:hub}},{op:'session-health'});const viaHttp=await request('/api/nexus/collab?session='+hub+'&details=1');
  check('跨会话目标、伪造 agent 和 GET details 不进入属主诊断，也不泄露他会话错误',()=>{assert.equal(foreign.status,400);assert.equal(unauth.status,409);assert.equal(inspections,1);assert.equal(viaHttp.status,200);assert.ok(!JSON.stringify(viaHttp).includes('PRIVATE_OWNER'));assert.ok(!JSON.stringify(viaHttp).includes('ledgerHealth'));});
  const act=body=>human(commandDefs.get('nexus-panel'),agent,{workspace:ws.id,hub,confirm:true,...body});
  const bypass=await request('/api/nexus/collab/action',{op:'dispatch',workspace:ws.id,hub,confirm:true,task:'ignored'});
  check('即使伪造 hub 和确认，REST 也无派单/配置/模式写权',()=>{assert.equal(bypass.status,405);assert.equal(calls.length,0);});
  const denied=async (label,body,status=409)=>{const n=calls.length;const r=await act(body);check(label,()=>{assert.equal(r.status,status,JSON.stringify(r));assert.equal(calls.length,n);});};
  const list=await request('/api/nexus/collab?workspace='+ws.id+'&hub='+hub),detail=await request('/api/nexus/collab?workspace='+ws.id+'&hub='+hub+'&task='+tid),h=await request('/api/nexus/hub?session='+hub),summary=await defs.get('hub_summary').execute({}, {agent});
  check('同一非默认存储：面板列表、详情、hub HTTP/工具回执一致',()=>{assert.equal(list.b.tasks[0].id,tid);assert.equal(detail.b.receipt,'custom receipt');assert.equal(h.b.recent[0].receipt,detail.b.receipt);assert.equal(summary.tasks[0].receipt,detail.b.receipt);assert.equal(detail.b.task.requestedRoute.model,route.model);assert.equal(detail.b.task.expected,original.request.expected);});
  check('面板只显示审核快照，不用成功回执伪造跨审或泄露证据',()=>{assert.equal(detail.b.task.reviewGate.stage,'test');assert.equal(detail.b.task.reviewGate.crossFamilyCompleted,false);assert.equal(detail.b.task.reviewGate.accepted,false);assert.ok(!JSON.stringify(detail.b.task.reviewGate).includes('never expose'));assert.equal(detail.b.task.reviewOnly,false);});
  const retry={op:'retry',id:tid,confirmSideEffects:true};let r=await act(retry);
  check('原单 ID 重派：不经剪裁 UI 文本、不接受调用方覆盖',()=>{assert.equal(r.b.id,replacement);assert.deepEqual(calls.at(-1),{owner:hub,name:'subagent_retry',args:{id:tid,confirmSideEffects:true}});});
  await denied('未二次确认', {...retry,confirmSideEffects:false},400);await denied('拒绝覆盖已有目标', {...retry,targetSessionId:peer},400);
  await denied('拒绝注入未经授权的存储路径',{...retry,dataDir:other},400);await denied('拒绝伪造中枢',{...retry,hub:peer});
  write({parentSessionId:peer});await denied('拒绝其它父任务的重派',retry,404);write({cwd:other});await denied('拒绝跨工作区任务取消',{op:'cancel',id:tid},404);
  enabled=false;await denied('普通会话不能以真实人类命令派单',retry);enabled=true;globalEnabled=false;await denied('总闸关拒绝会话开着的旧页写入',retry);globalEnabled=true;await denied('无明确确认拒绝动作',{...retry,confirm:false},400);
  for(const status of ['queued','running','uncertain','done']){write({status});await denied(status+' 不可重派',retry);}
  write({replayVersion:undefined});await denied('老档可读但不允许猜测回放',retry);write({});
  archived.push(target);await denied('拒绝已归档原目标',retry);archived.pop();targetDir=other;await denied('拒绝已迁出根目录的原目标',retry);targetDir=root;
  ws.sessionIds=ws.sessionIds.filter(s=>s!==target);await denied('拒绝无工作区成员资格的原目标',retry);ws.sessionIds.push(target);
  liveDir=other;await denied('拒绝已离开当前工作区的中枢',retry);liveDir=root;agent.status='running';await denied('拒绝忙中枢',retry);agent.status='idle';
  {
    const l='/api/nexus/collab?workspace='+ws.id+'&hub='+hub,d=l+'&task='+tid;
    write({reviewOnly:true,childSessionId:target,request:{task:'REVIEW MATERIAL'},result:'REVIEW RECEIPT'});
    const visible=await request(l);check('合法列表不披露审查档案原文',()=>{assert.equal(visible.status,200);assert.equal(visible.b.tasks[0].reviewOnly,true);assert.ok(!JSON.stringify(visible.b).includes('REVIEW MATERIAL'));});
    liveDir=other;const denyList=await request(l),denyDetail=await request(d),denySummary=await defs.get('hub_summary').execute({}, {agent});check('失效 cwd 的列表/详情/中枢摘要均不读回执',()=>{assert.equal(denyList.status,409);assert.equal(denyDetail.status,409);assert.equal(denySummary.ok,false);assert.ok(!JSON.stringify(denyDetail.b).includes('REVIEW'));});liveDir=root;
    const get=ctx.get.bind(ctx);ctx.get=k=>k==='sessionQuery'?{async readSession(sid){liveDir=other;return {session:{id:sid,cwd:root},events:[]};}}:get(k);
    const moved=await request(d);check('异步读取事件期间迁移，也不返回已取得的审查回执',()=>{assert.equal(moved.status,409);assert.ok(!JSON.stringify(moved.b).includes('REVIEW'));});ctx.get=get;liveDir=root;
    ctx.get=k=>['agents','sessions'].includes(k)?{get:()=>undefined}:get(k);const cold=await request(l);check('完全冷中枢不因读取面板而恢复或显示审查材料',()=>{assert.equal(cold.status,409);assert.equal(cold.b.error,'open-hub-first');});ctx.get=get;write({});
  }
  write({status:'running'});r=await act({op:'cancel',id:tid});check('同 owner+workspace 取消走真实工具入口',()=>{assert.equal(r.b.task.status,'cancelled');assert.deepEqual(calls.at(-1),{owner:hub,name:'subagent_cancel',args:{id:tid}});});
  write({status:'uncertain'});await denied('待核对状态不能强行取消',{op:'cancel',id:tid});r=await act({op:'reconcile',id:tid});check('待核对走原单 reconcile，不谎报成功结束',()=>{assert.equal(r.b.task.status,'uncertain');assert.equal(calls.at(-1).name,'subagent_reconcile');});
  write({});nativeError='宿主策略拒绝：原路由授权已撤回';r=await act(retry);check('最终重派授权被拒：保留原生原因',()=>{assert.equal(r.status,409);assert.equal(r.b.detail,nativeError);});nativeError='';
  await denied('禁止私人计费账户',{op:'dispatch',task:'probe',provider:'deepseek-account',model:'deepseek-flash'},400);await denied('仅 effort 不可接受',{op:'dispatch',task:'probe',reasoningEffort:'max'},400);
  for(const [provider,model] of [['openai-codex','gpt-6.2-sol'],['openai-codex','gpt-6.2-astra'],['deepseek-official','deepseek-flash']]){r=await act({op:'dispatch',task:'probe',provider,model,reasoningEffort:'high'});check('显式路由 '+model,()=>{const c=calls.at(-1);assert.equal(r.status,200);assert.equal(c.args.provider,provider);assert.equal(c.args.model,model);assert.equal(c.args.reasoningEffort,'high');});}
  r=await act({op:'dispatch',task:'summarize',fresh:true,context:'Only read the table.',expected:'Two totals.'});check('显式新建与交接原文经过同一原生派单入口',()=>{assert.equal(r.status,200);const a=calls.at(-1).args;assert.equal(a.fresh,true);assert.equal(a.context,'Only read the table.');assert.equal(a.expected,'Two totals.');});
  // Native rc.5 executor failure: not all presets admit direct tool calls. Never synthesize acceptance.
  ctx.tools.execute=async()=>({results:[{result:{isError:true,error:{message:'native executor does not admit this tool',info:{code:'UNKNOWN_TOOL'}}}}]});
  r=await act(retry);check('rc.5 UNKNOWN_TOOL：明确提示改在中枢对话调用',()=>{assert.equal(r.status,409);assert.equal(r.b.error,'delegate-not-visible');assert.ok(!r.b.id);});
  // End-to-end through the actual delegate tool + durable task record, still using rc.5 host/model doubles.
  const actual=harness({mode:'error',targetRoute:{...astra,reasoningEffort:'high'}}).mount({sessionMode:modes});
  try{
    const profile2=path.join(actual.root,'profile');fs.mkdirSync(profile2);fs.writeFileSync(path.join(profile2,'nexus-hubs.v1.json'),JSON.stringify({v:1,entries:[[actual.ws.id,parentId]]}));
    const endpoints=new Map();actual.parent.status='idle';actual.agents.set(parentId,actual.parent);
    const pctx={tools:{guard(){},async execute({agent,calls:[call],signal}){return {results:[{result:{value:await actual.tools.get(call.name).execute(JSON.parse(call.arguments),{agent,signal})}}]};}},get(k){if(k==='nexusSessionMode')return modes;if(k==='profileContext')return {dir:profile2};if(k==='workspaceRegistry')return {...actual.parent.ctx.get(k),get:key=>key===actual.ws.id?actual.ws:null};if(k==='sessions')return {get:id=>actual.agents.get(id)?.session};return actual.parent.ctx.get(k);},inject(_d,fn){fn({commands,connection:{fetch:{register:r=>endpoints.set(r.path,r)}}});}};
    panel(pctx,{}, {delegateDataDir:actual.dataDir});
    const cmd={task:'验证'.repeat(11000),title:'长目标',context:'补充上下文',expected:'预期交付',targetSessionId:targetId,...actual.target.selected};
    const t=await actual.dispatch(cmd);assert.equal(t.status,'failed',JSON.stringify(t));actual.mode='success';
    const repeat=()=>human(commandDefs.get('nexus-panel'),actual.parent,{op:'retry',workspace:actual.ws.id,hub:parentId,id:t.id,confirm:true,confirmSideEffects:true});
    const sent=actual.sends.length;actual.policy=[];const refused=await repeat();check('真实引擎撤销授权后拒绝原单且零新投递',()=>{assert.equal(refused.status,409);assert.equal(actual.sends.length,sent);});
    actual.policy=[astra];const [x,y]=await Promise.all([repeat(),repeat()]);const pass=[x,y].find(v=>v.status===200),no=[x,y].find(v=>v.status===409);await next();
    check('真实引擎按原 ID 接单：并发仅一单，长正文/目标/Astra/high/上下文/交付不丢',()=>{assert.ok(pass,JSON.stringify([x,y]));assert.ok(no);assert.equal(actual.sends.length,sent+1);const n=actual.record(pass.b.id);assert.equal(n.retryOf,t.id);assert.equal(n.status,'done');assert.equal(n.targetSessionId,cmd.targetSessionId);assert.equal(n.provider,cmd.provider);assert.equal(n.model,cmd.model);assert.equal(n.reasoningEffort,cmd.reasoningEffort);assert.deepEqual(n.request,{task:cmd.task,context:cmd.context,expected:cmd.expected});assert.ok(n.result.includes(n.messageId));});
  }finally{actual.close();}
  console.log('panel-controls: '+checks+'/'+checks+' PASS');
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
