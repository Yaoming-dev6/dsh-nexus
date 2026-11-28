// Optional, operator-driven dependency board. No timers, no autonomous child creation.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { stagePolicy, prepareReview, checkSource, checkReviewRecord, reviewReceipt, resolveReport } from './review.js';
import { dirname, join } from 'node:path';
import {atomicWrite,ownedFile,safeDirectory} from './io.js';
import {declaration,artifactKey,orderArtifacts,overlaps,manifestSchema,handoffSchema,acceptPacket,decide,renderDecision} from './continuity.js';

const keyRE = /^[a-z][a-z0-9_-]{0,31}$/;
const taskRE = /^T-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const str = { type: 'string' };
const PLAN_LIMIT = 4 * 1024 * 1024;
const parameters = { type: 'object', additionalProperties: false, properties: {
  op: { type: 'string', enum: ['status','create','dispatch','prepare','accept','pause','resume','recover','abandon','prepare_review','recover_review','resolve_review','revoke_review'] },
  revision: { type: 'number', description: '上次 status 返回的 revision；首次为 0。' },
  title: str, stage: str, note: str, taskId: str, provider: str, model: str, reasoningEffort: str, targetSessionId: str,
  handoff:handoffSchema, reviewTaskId: str, fallbackReason: {type:'string',description:'仅显式指定同家族降级 reviewer 时，说明跨家族审查为何不可用；降级不能验收。'},
  evidence: {type:'object',additionalProperties:false,required:['changes','tests','limitations'],properties:{changes:str,tests:str,limitations:str}},
  decisions: {type:'array',items:{type:'object',additionalProperties:false,required:['id','action','reason'],properties:{id:str,action:{type:'string',enum:['adopt','reject']},reason:str}}},
  stages: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key','task','expected'], properties: { key: str, fresh:{type:'boolean',description:'普通阶段显式隔离，不加入复用池。与产物连续性不可并用。'}, continuity:manifestSchema, task: str, expected: str, reviewPolicy:{type:'string',enum:['cross','mechanical'],description:'默认严格 cross；仅机械无风险工作可显式豁免。'},mechanicalReason:str,dependsOn: { type: 'array', items: str } } } },
}, required: ['op'] };
function check(ok, text) { if (!ok) throw new Error(text); }
function boundedText(v, max, label) { check(typeof v === 'string' && v.trim() && v.trim().length <= max, `${label} 必填且不能超过 ${max} 字符。`); return v.trim(); }
function read(path, limit) {
  ownedFile(dirname(path),path);
  try { const st=lstatSync(path); check(st.isFile() && st.size<=limit, '记录不是普通文件或超出限制。'); const value=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));check(value && typeof value==='object' && !Array.isArray(value),'记录不是有效对象，拒绝将损坏内容当空记录。');return value; }
  catch(e) { if (e.code==='ENOENT') return null; throw e; }
}
function save(path,v,root) { atomicWrite(path,JSON.stringify(v),{root}); }
function stages(input,cwd) {
  check(Array.isArray(input)&&input.length>0&&input.length<=16,'计划须含 1–16 个阶段。');
  const used=new Set(); const rows=input.map(s=>{
    check(s && typeof s.key==='string' && keyRE.test(s.key)&&!used.has(s.key),'阶段 key 须是唯一的小写英文标识。');
    const deps=s.dependsOn??[]; check(Array.isArray(deps)&&deps.every(k=>used.has(k))&&new Set(deps).size===deps.length,'请按拓扑顺序填写，依赖必须是前面的阶段且不能重复。');
    check(s.fresh===undefined || (typeof s.fresh==='boolean' && !(s.fresh&&s.continuity)),'fresh 只用于没有 continuity 声明的普通阶段。');const c=declaration(cwd,s.continuity); used.add(s.key); return {key:s.key,...(s.fresh?{fresh:true}:{}),...(c?{continuity:c}:{}),task:boundedText(s.task,3000,'任务'),expected:boundedText(s.expected,1200,'验收标准'),dependsOn:[...deps],...stagePolicy(s),attempts:[],accepted:false};
  });orderArtifacts(rows);return rows;
}
function sameDir(a,b) { try{return realpathSync(a)===realpathSync(b);}catch{return false;} }

export function mountPlan(ctx,{profileDir,delegateDataDir,isChild,boundHub,onValidator,onStatus}) {
  const busy=new Set();
  function scope(agent) {
    const hub=agent?.session?.id; check(typeof hub==='string' && hub && !isChild(agent) && (!boundHub || boundHub(agent)), '只有已绑定的中枢可以控制工作计划。');
    const bindings=read(join(profileDir,'nexus-hubs.v1.json'),65536); const registry=ctx.get('workspaceRegistry');
    const w=(registry?.list?.()||[]).find(w=>bindings?.entries?.some(row=>row[0]===w.id&&row[1]===hub)&&w.sessionIds?.includes(hub));
    check(w && sameDir(agent.session.header?.cwd,w.path) && !registry.archivedSessionIds?.includes(hub) && sameDir(ctx.get('workingDirectory')?.get?.(agent.session),w.path), '中枢绑定或工作区已变化，拒绝操作。');
    const slug=createHash('sha256').update(JSON.stringify([w.id,hub])).digest('hex');return {hub,workspace:w.id,cwd:w.path,file:join(profileDir,'nexus-plans',slug+'.json')};
  }
  function taskFor(s,id) { if (!taskRE.test(id||'')) return null; const t=read(join(delegateDataDir,'tasks',id+'.json'),1048576); return t && t.id===id && t.parentSessionId===s.hub && sameDir(t.cwd,s.cwd) ? t:null; }
  function load(s) {
    const p=read(s.file,PLAN_LIMIT);
    if(p)check([1,2].includes(p.v)&&taskRE.test('T-'+p.id)&&p.hub===s.hub&&p.workspace===s.workspace&&Array.isArray(p.stages) &&
      (p.v===1 || p.stages.every(x=>['cross','mechanical'].includes(x.reviewPolicy) && (x.reviewPolicy!=='mechanical'||x.mechanicalReason?.trim()))),'无法验证工作计划；不覆盖旧记录。');
    if(p){check(['closed','accepted','open','paused'].includes(p.state)&&Number.isSafeInteger(p.revision)&&p.revision>=0&&p.stages.length>0&&p.stages.length<=16,'计划内容损坏，不覆盖记录。');
      const keys=new Set();for(const row of p.stages){check(row&&keyRE.test(row.key)&&!keys.has(row.key)&&typeof row.task==='string'&&typeof row.expected==='string'&&Array.isArray(row.dependsOn)&&row.dependsOn.every(k=>keys.has(k))&&Array.isArray(row.attempts)&&row.attempts.every(id=>taskRE.test(id))&&typeof row.accepted==='boolean','阶段记录损坏或存在不安全依赖。');keys.add(row.key);if(row.continuity)check(typeof row.continuity.artifact==='string' && manifestSchema.properties.risk.enum.includes(row.continuity.risk) && ['read','write'].includes(row.continuity.access) && typeof row.continuity.constraints==='string' && Array.isArray(row.continuity.tools),'产物声明损坏');}orderArtifacts(p.stages);}
    return p;
  }
  // Called at delegate's synchronous admission point. Review retries require a fresh ticket;
  // do not let the delegate's retry (manual or automatic) bypass review reconciliation.
  function validateTicket(agent,a,original) {
    const s=scope(agent), p=load(s);
    check(p?.v===2 && p.state==='open' && typeof a.context==='string' && a.context.startsWith('NexusPlan/'),'计划票据过期、暂停或已使用。');
    const r=p.stages.find(x=>x.review?.request.context===a.context || (original ? x.taskId===original.id && x.marker===a.context : !x.taskId && x.reservation===a.context));
    check(r && !r.accepted && r.dependsOn.every(k=>p.stages.find(x=>x.key===k)?.accepted),'计划票据过期、暂停或已使用。');
    let expected;
    if(r.review?.request.context===a.context) {
      check(p.v===2 && r.reviewPolicy==='cross' && !original && !r.review.taskId,'审查票据已使用或不可重派。');
      checkSource(r,r.review,taskFor(s,r.taskId)); expected=r.review.request;
    } else {
      check(!r.review && !r.reviewHistory?.length,'进入审查后不可替换原产出单。');
      if(r.continuity || p.workerPolicy==='reuse-eligible'){
        conflictingReservation(s,p,r);
        const fresh=decide(ctx,agent,s,p,r,r.selectionArgs||{},taskFor);
        check(JSON.stringify(fresh)===JSON.stringify(r.decision),'上游、目标或现场约束自出票以来已变化，请勿使用旧票。');
      }
      expected=original?{...r.request,...(original.autoReused?{targetSessionId:original.targetSessionId}:{}),provider:original.provider,model:original.model,reasoningEffort:original.reasoningEffort}:r.request;
    }
    for (const k of ['task','expected','title','context','targetSessionId','provider','model','reasoningEffort','reviewOnly']) check(expected?.[k]===a[k], '派单参数与阶段票据不一致：'+k);
    if(a.cwd!==undefined && a.cwd!=='.')check(sameDir(a.cwd,s.cwd),'计划工作目录不一致。');
    return true;
  }
  function matching(s,marker) {
    const dir=join(delegateDataDir,'tasks');safeDirectory(dir);let files;
    try {files=readdirSync(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}
    check(files.length<=16384,'任务目录超出本次可安全核对范围。');
    return files.filter(n=>n.endsWith('.json')&&taskRE.test(n.slice(0,-5))).map(n=>taskFor(s,n.slice(0,-5))).filter(t=>t&&t.request?.context===marker);
  }
  const admitted=(s,marker)=>matching(s,marker).length>0;
  // Check other boards in this profile/workspace, including an archived plan
  // with a still-live or unreconciled delivery. No process-global coordinator.
  function conflictingReservation(s,p,row) {
    const c=row.continuity;if(!c)return;
    const dir=dirname(s.file),history=join(dir,'history');
    for(const d of [dir,history]){
      safeDirectory(d);let names;try{names=readdirSync(d)}catch(e){if(e.code==='ENOENT')continue;throw e}
      check(names.length<=4096,'计划目录超出可安全核对范围，拒绝竞争派单。');
      for(const n of names){if(!n.endsWith('.json'))continue;const q=read(join(d,n),PLAN_LIMIT);if(!q||q.workspace!==p.workspace)continue;
        for(const x of q.stages){if((q.id===p.id&&row.key===x.key)||x.accepted||!x.continuity||!overlaps(x.continuity.artifact,c.artifact)||(x.continuity.access==='read'&&c.access==='read'))continue;
          if(!x.taskId&&!x.reservation)continue;
          if(q.state==='closed') {
            // Include pending reviewer/retry descendants; abandon revokes unused
            // tickets but does not prove that an already-delivered task stopped.
            const owner={...s,hub:q.hub};
            const proofs=[...matching(owner,x.marker||x.reservation),...(x.review?.request?.context?matching(owner,x.review.request.context):[])];
            if((!x.taskId||proofs.some(t=>t.id===x.taskId)) && (!x.review?.taskId||proofs.some(t=>t.id===x.review.taskId)) && proofs.every(t=>['done','failed','interrupted','timeout','cancelled'].includes(t.status)))continue;
          }
          throw new Error(`产物 ${c.artifact} 有另一待核对/活动票据 ${q.id}/${x.key}；须先收口，不另开分支。`);
        }
      }
    }
  }
  function reviewView(s,p,row,t) {
    const base={crossFamilyCompleted:false};
    if(p.v===1)return {...base,state:'legacy-unreviewed'};
    if(row.reviewPolicy==='mechanical')return {...base,state:'mechanical-exempt',reason:row.mechanicalReason};
    const r=row.review;
    if(!r)return {...base,state:'required'};
    const rt=taskFor(s,r.taskId),resolution=r.resolution;
    const view={...base,state:rt?.status || (r.taskId?'missing':'prepared'),taskId:r.taskId??null,sourceTaskId:r.sourceTaskId,sourceDigest:r.sourceDigest,route:r.route,familyMode:r.familyMode,fallbackReason:r.fallbackReason||null};
    if(r.familyMode==='same-family')view.warning='未完成跨家族审查；不能满足严格 cross。';
    if(rt?.error)view.error=String(rt.error).slice(0,500);
    if(rt?.status==='done' || resolution)try {
      const report=reviewReceipt(row,r,t,rt);
      check(!resolution || resolution.digest===report.digest,'审查回执已变化。');
      Object.assign(view,{state:resolution?.state??'awaiting-dispositions',actualRoute:report.route,verdict:report.verdict,summary:report.summary,findingCount:report.findings.length,crossFamilyCompleted:report.cross,...(resolution?{decisions:resolution.decisions}:{})});
    } catch(e){view.state='invalid-receipt';view.error=e.message;}
    return view;
  }
  function snapshot(s,p) {
    if(!p) return {ok:true,revision:0,plan:null};
    const list=p.stages.map(row=>{
      const t=taskFor(s,row.taskId); const waitingOn=row.dependsOn.filter(k=>!p.stages.find(x=>x.key===k)?.accepted);
      const state=row.accepted?'accepted':row.reservation?'needs-reconciliation':row.taskId?(t?.status??'missing'):waitingOn.length?'waiting':p.state==='open'?'ready':'held';
      return {key:row.key,task:row.task.slice(0,180),expected:row.expected.slice(0,240),dependsOn:row.dependsOn,waitingOn,state,accepted:row.accepted===true,taskId:row.taskId||null,provider:t?.provider||null,model:t?.model||null,note:(row.note||'').slice(0,200),attemptCount:row.attempts.length,
        taskPreviewTruncated:row.task.length>180,expectedPreviewTruncated:row.expected.length>240,fresh:row.fresh===true,continuity:row.continuity??null,decision:row.decision??null,handoff:row.handoff??null,reviewPolicy:p.v===1?'legacy':row.reviewPolicy,review:reviewView(s,p,row,t),reviewHistory:row.reviewHistory||[]};
    });return {ok:true,revision:p.revision,plan:{id:p.id,version:p.v,title:p.title,state:p.state,note:p.note||'',...(p.v===1?{warning:'历史 v1 未经交叉审查，仅可查看或封存；后续工作须新建 v2 计划。'}:{}),stages:list}};
  }
  const def={name:'hub_plan',description:'可在 stages[].continuity 声明唯一工作区相对产物、工具、约束、风险及读写需求，验收时用 handoff 提交六项精简交接。自动判断续用或新建，不替代独立审查。 中枢依赖计划。先 status，变更带 revision。create 不派单；dispatch 或 prepare→subagent_delegate→recover 派产出。默认严格跨家族：prepare_review 带原 taskId、evidence 取只读新单参数（不代派）→subagent_delegate→recover_review(taskId=审查单)→resolve_review(原 taskId、reviewTaskId、逐条 decisions)→accept(双单号、note)。revoke_review(原 taskId、note) 显式换未用/安全失败/已处理降级票；结果不明先核对。需整改则 abandon 后新计划产出并重审。pause/abandon 不取消已发单。',parameters,output:{schema:{type:'object',additionalProperties:true},render:(_args,v)=>[{type:'text',text:JSON.stringify(v)}]},execute:async(a={},exec={})=>{
    let owned=null;
    try {
      const s=scope(exec.agent), {file}=s; let p=load(s);
      if(a.op==='status')return snapshot(s,p);
      check(!busy.has(file),'计划变更正在提交，请先刷新。'); busy.add(file);owned=file;
      check(Number.isSafeInteger(a.revision)&&a.revision===(p?.revision??0),'revision 已变化，先读 status。');
      const commit=()=>{p.revision++;p.updatedAt=new Date().toISOString();check(Buffer.byteLength(JSON.stringify(p))<=PLAN_LIMIT,'计划记录过大；请封存并建立新计划。');save(file,p,profileDir);};
      if(a.op==='create') {
        check(!p||['closed','accepted'].includes(p.state),'已有计划；先完成或显式封存。');
        const next={v:2,workerPolicy:'reuse-eligible',id:randomUUID(),hub:s.hub,workspace:s.workspace,title:boundedText(a.title,100,'标题'),state:'open',revision:p?.revision??0,stages:stages(a.stages,s.cwd)};
        if(p){
          const archived=join(dirname(file),'history',p.id+'.json');const old=read(archived,PLAN_LIMIT);
          if(old)check(JSON.stringify(old)===JSON.stringify(p),'归档已有不同版本，不覆盖历史。');
          else atomicWrite(archived,JSON.stringify(p),{root:profileDir,createOnly:true});
        }
        p=next;commit();return snapshot(s,p);
      }
      check(p && ['open','paused'].includes(p.state),'没有可修改的活动计划。');
      check(p.v!==1 || a.op==='abandon','历史 v1 不可继续派单、恢复或验收；请 abandon 后新建 v2 计划。');
      if(a.op==='pause'||a.op==='resume'||a.op==='abandon') {
        if(a.op==='abandon')p.note=boundedText(a.note,600,'封存原因（不会取消任务）');
        p.state=a.op==='pause'?'paused':a.op==='resume'?'open':'closed';commit();return snapshot(s,p);
      }
      const row=p.stages.find(x=>x.key===a.stage);check(row && !row.accepted,'阶段不存在或已经验收。');
      check(row.dependsOn.every(k=>p.stages.find(x=>x.key===k)?.accepted),'前置阶段尚未验收。');
      if(['prepare_review','recover_review','resolve_review','revoke_review'].includes(a.op)) {
        check(p.state==='open' && p.v===2 && row.reviewPolicy==='cross','仅开放的 v2 cross 阶段可操作审查票据。');
        const work=taskFor(s,row.taskId), r=row.review;
        if(a.op!=='recover_review')check(taskRE.test(a.taskId||'') && a.taskId===row.taskId,'请指定阶段当前的原产出 taskId。');
        if(a.op==='prepare_review') {
          if(r){
            checkSource(row,r,work);
            check(!r.taskId,'已有审查任务；先核对已投递的原单。');
            // A status refresh may retrieve exactly the original unsent args. Never silently
            // substitute a different model/evidence when preparing the same stage twice.
            if(a.evidence!==undefined || ['provider','model','fallbackReason','targetSessionId','reasoningEffort'].some(k=>a[k]!==undefined)) {
              const repeated=prepareReview(p,row,work,r.request.context,a);
              check(JSON.stringify(repeated)===JSON.stringify(r),'已出票；更换证据或路由须先显式 revoke_review。');
            }
          } else {
            check((row.reviewHistory?.length||0)<16,'审查换票已达上限；请建新计划。');
            row.review=prepareReview(p,row,work,'NexusPlan/'+p.id+'/'+row.key+'/review/'+randomUUID(),a);commit();
          }
          return {...snapshot(s,p),next:{tool:'subagent_delegate',args:row.review.request}};
        }
        check(r,'没有当前审查票据。');
        if(a.op==='recover_review') {
          check(!r.taskId,'审查单已关联；请刷新 status。');
          const t=taskFor(s,a.taskId);checkReviewRecord(r,t);checkSource(row,r,work);
          r.taskId=t.id;commit();
        } else if(a.op==='resolve_review') {
          check(a.reviewTaskId && r.taskId===a.reviewTaskId && !r.resolution,'需指定当前审查单且尚未处置。');
          const report=reviewReceipt(row,r,work,taskFor(s,r.taskId));
          r.resolution=resolveReport(report,a.decisions);commit();
        } else {
          const note=boundedText(a.note,400,'撤销/换票理由');
          if(!r.taskId)check(!admitted(s,r.request.context),'此票已有投递；先 recover_review 关联，不得重复派单。');
          else {
            const t=taskFor(s,r.taskId);checkReviewRecord(r,t);
            if(r.resolution?.state==='degraded-only')check(reviewReceipt(row,r,work,t).digest===r.resolution.digest,'已处置回执变化，不能换票。');
            else check(['failed','cancelled','timeout','interrupted'].includes(t.status) && !r.resolution,'尚在运行、结果不明、未处置或需要整改：不能换票；必要时 abandon 后新计划。');
          }
          (row.reviewHistory??=[]).push({marker:r.request.context,sourceTaskId:r.sourceTaskId,sourceDigest:r.sourceDigest,taskId:r.taskId??null,route:r.route,familyMode:r.familyMode,fallbackReason:r.fallbackReason??null,resolution:r.resolution??null,note});
          delete row.review;commit();
        }
      } else if(a.op==='dispatch' || a.op==='prepare') {
        if(a.op==='prepare' && p.state==='open' && row.reservation && row.request && !row.taskId) return {...snapshot(s,p),next:{tool:'subagent_delegate',args:row.request}};
        if(a.op==='dispatch' && ctx.tools.selectExecutor && ctx.tools.definitions) {
          const announced=ctx.tools.selectExecutor(exec.agent).describe(ctx.tools.definitions(exec.agent,exec.toolSet)).schemas;
          check(announced.some(x=>x.name==='subagent_delegate'),'当前执行器不直接呈现派单工具；请用 prepare，通过获准的工具界面提交原参数一次，再 recover 关联原单。');
        }
        check(p.state==='open'&&!row.taskId&&!row.reservation,'计划暂停，或该阶段已派发/待核对；不重复投递。');
        check(Boolean(a.provider)===Boolean(a.model),'provider 与 model 必须成对填写。');
        check(!a.reasoningEffort||a.model,'指定 effort 时必须明确路由。');
        // Persist an identity before delivery. An ambiguous transport failure is never auto-retried.
        conflictingReservation(s,p,row);
        row.selectionArgs=Object.fromEntries(['targetSessionId','provider','model','reasoningEffort'].filter(k=>a[k]!==undefined).map(k=>[k,a[k]]));
        row.decision=decide(ctx,exec.agent,s,p,row,row.selectionArgs,taskFor);
        row.baseTask??=row.task;row.task=renderDecision(row,row.decision);
        row.reservation='NexusPlan/'+p.id+'/'+row.key+'/'+(row.decision.mode==='auto'?'pool/':'')+randomUUID();
        const args={title:(row.key+' · '+p.title).replace(/[\r\n]/gu,' ').slice(0,100),task:row.task,expected:row.expected,context:row.reservation,waitSeconds:0,
          ...(row.decision.targetSessionId?{targetSessionId:row.decision.targetSessionId}:{}),...(row.decision.route||{}),...(a.model?{provider:a.provider,model:a.model}:{}),...(a.reasoningEffort?{reasoningEffort:a.reasoningEffort}:{})};
        row.request=args;commit();
        if(a.op==='prepare')return {...snapshot(s,p),next:{tool:'subagent_delegate',args}};
        const result=await ctx.tools.execute({agent:exec.agent,signal:exec.signal,toolSet:exec.toolSet,calls:[{type:'tool-call',id:'nexus-plan-'+randomUUID(),name:'subagent_delegate',arguments:JSON.stringify(args)}]});
        // A mode/owner change during nested dispatch leaves the durable reservation
        // untouched. Recover the same original task when access is restored.
        const current=scope(exec.agent);check(current.file===s.file && load(current)?.revision===p.revision,'中枢模式、所有权或计划已变化，请恢复原单。');
        const v=result?.results?.[0]?.result;
        for (const c of result?.additionalContexts||[])exec.deferContext?.(c);if(result?.concluded)exec.concludeTurn?.();
        if((!v?.isError && v?.value?.ok===false) || (v?.isError && ['UNKNOWN_TOOL','ABORTED_BEFORE_DISPATCH','APPROVAL_REJECTED','APPROVAL_UNAVAILABLE','APPROVAL_CANCELLED'].includes(v.error?.info?.code))){ delete row.reservation;delete row.request;commit();throw new Error(String(v?.value?.error||v?.error?.message||'派单被拒绝。')); }
        check(!v?.isError&&v?.value?.ok===true&&taskRE.test(v.value.id),'派单结果不明。先核对 subagent_status/inbox，再 recover；不要重复派单。');
        row.taskId=v.value.id;row.marker=row.reservation;delete row.reservation;row.attempts.push(row.taskId);commit();
      } else if(a.op==='recover') {
        check(!row.review && !row.reviewHistory?.length,'进入审查后不可替换原产出单。');
        const t=taskFor(s,a.taskId);check(t && !p.stages.some(x=>x.attempts.includes(t.id)),'任务不存在、归属不符或已关联。');
        check(row.attempts.length<32,'阶段尝试数已达上限。');
        const marker=row.reservation||row.marker;
        check(marker && t.request?.context===marker && (!row.taskId || t.retryOf===row.taskId),'仅可关联本阶段的派单或其直接重派。');
        row.taskId=t.id;row.marker=marker;row.attempts.push(t.id);delete row.reservation;commit();
      } else if(a.op==='accept') {
        check(taskRE.test(a.taskId||'') && a.taskId===row.taskId,'验收必须明确指定该阶段当前绑定的 taskId。');
        const t=taskFor(s,row.taskId);check(t?.request?.context===row.marker && t?.status==='done'&&t.receiptSaved===true && typeof t.result==='string' && t.result.trim(),'任务尚无已保存的成功回执，不能验收。');
        check(p.state==='open','计划暂停，不能验收。');
        if(p.v===2 && row.reviewPolicy==='cross') {
          const r=row.review;
          check(r?.taskId && a.reviewTaskId===r.taskId && r.resolution,'严格 cross：须引用已独立审查并逐项处置的审查单。');
          const report=reviewReceipt(row,r,t,taskFor(s,r.taskId));
          check(r.resolution.digest===report.digest,'审查回执在处置后发生变化，不能验收。');
          check(r.resolution.state!=='rework-required','需要整改；旧产出不能验收。请 abandon 后用新计划产出、重审。');
          check(report.cross && r.resolution.state==='passed-cross','未完成跨家族审查：同家族降级不能满足严格 cross。');
        }
        if(row.continuity)row.handoff=acceptPacket(row,t,a.handoff);
        row.note=boundedText(a.note,600,'核对结论');row.accepted=true;row.acceptedAt=new Date().toISOString();if(p.stages.every(x=>x.accepted))p.state='accepted';commit();
      } else throw new Error('不支持的计划操作。');
      return snapshot(s,p);
    } catch(e) {return {ok:false,error:String(e.message||e).slice(0,500)};} finally {if(owned)busy.delete(owned);}
  }};
  onValidator?.(validateTicket);
  onStatus?.(agent=>{const s=scope(agent);return snapshot(s,load(s));});
  return ctx.tools.register(def, boundHub ? { when: ({agent}) => { try {return Boolean(boundHub(agent));} catch {return false;} } } : undefined);
}
