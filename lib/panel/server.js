import {atomicWrite} from '../io.js';
import {readProviderPressure} from '../provider.js';
import {sessionView,requireMode,registerPanelCommand} from './session.js';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
export const name='dsh-nexus';
export const inject=['tools'];
import { getVersion, getClientRev } from '../version.js';
import {id,taskId,clip,fail,sameDirectory,readRecord,delegateReader,shape,dataDirectory} from './tasks.js';
export {sameDirectory,delegateReader} from './tasks.js';
const panelRoutes=new Map([['openai-codex',new Set(['gpt-6.2-sol','gpt-6.2-astra'])],['deepseek-official',new Set(['deepseek-flash'])]]);
function validRoute(b){
  if(b.provider===undefined&&b.model===undefined)return b.reasoningEffort===undefined;
  return panelRoutes.get(b.provider)?.has(b.model)===true && (b.reasoningEffort===undefined || (typeof b.reasoningEffort==='string' && /^[A-Za-z0-9_-]{1,32}$/u.test(b.reasoningEffort)));
}
function storeAt(dir){
  const file=path.join(dir,'nexus-hubs.v1.json');
  return {
    read(){try{const record=readRecord(file,65536);if(record?.v!==1||!Array.isArray(record.entries)||record.entries.length>128||record.entries.some(pair=>!Array.isArray(pair)||pair.length!==2||!pair.every(id)))throw fail(409,'invalid-hub-store');const data=new Map(record.entries);if(data.size!==record.entries.length)throw fail(409,'invalid-hub-store');return data;}catch(e){if(e.code==='ENOENT')return new Map();throw e; }},
    save(entries){if(entries.size>128)throw fail(409,'too-many-workspaces');atomicWrite(file,JSON.stringify({v:1,entries:[...entries]})+'\n',{root:dir});},
  };
}
export function relayEvents(events,owner,peer,source){
  const out=[];
  for(let i=events.length-1,scanned=0;i>=0&&out.length<30&&scanned<4000;i--,scanned++){
    const e=events[i], s=e?.data?.source;
    if(e?.type!=='user/message'||s?.senderSessionId!==peer||!(s.kind==='agent-message'||(source==='hub'&&s.kind==='subagent-settled')))continue;
    const text=(Array.isArray(e.data?.content)?e.data.content:[]).filter(b=>b?.type==='text').slice(0,12).map(b=>clip(b.text,1800)).join('\n').slice(0,4000);
    out.push({key:owner+':'+e.seq,at:Number.isFinite(e.time)?e.time:0,kind:s.kind==='subagent-settled'?'settled':source==='hub'?'toHub':'toChild',text});
  }
  return out;
}
export function createAdapter(ctx,profile,{store=storeAt(profile),tasks=delegateReader(profile),planStatus,pressure=()=>null}={}){
  const get=s=>ctx.get(s);
  const registry=()=>{const ws=get('workspaceRegistry');if(!ws)throw fail(503,'workspace-unavailable');return ws;};
  const query=()=>{const q=get('sessionQuery');if(!q)throw fail(503,'session-query-unavailable');return q;};
  const lookup=key=>{if(!id(key))throw fail(400,'invalid-id');const w=registry().get(key);if(!w)throw fail(404,'workspace-not-found');return w;};
  const archive=sid=>registry().archivedSessionIds?.includes(sid)===true;
  async function header(sid){const live=get('sessions')?.get?.(sid)?.header;if(live)return live;return (await query().readSession(sid)).session;}
  function verifyCurrent(w,sid){
    const fresh=lookup(w.id);
    if(!id(sid)||archive(sid)||!fresh.sessionIds.includes(sid)||!sameDirectory(fresh.path,w.path))throw fail(409,'outside-workspace');
    return fresh;
  }
  async function verifyHub(w,sid){
    verifyCurrent(w,sid);
    const nexusRole=get('nexusDelegateRole')?.roleOf?.(sid);
    if(nexusRole)throw fail(409,'nexus-child-session');
    const h=await header(sid), fresh=verifyCurrent(w,sid);
    if(h?.origin==='subagent'||h?.parentSession||!sameDirectory(h?.cwd,fresh.path))throw fail(409,'not-workspace-root');
    // A header states where the session began, not its effective working directory. Do not
    // resume a cold hub merely to disclose tasks. Recheck after every awaited timeline read.
    const live=get('agents')?.get?.(sid)?.session || get('sessions')?.get?.(sid);
    if(!live||live.id!==sid)throw fail(409,'open-hub-first');
    if(!sameDirectory(get('workingDirectory')?.get?.(live),fresh.path))throw fail(409,'outside-workspace');
    requireMode(ctx,get('agents')?.get?.(sid)||{session:live});
    return sid;
  }
  function childKind(h,w,hub,child){
    if(archive(child)||!sameDirectory(h?.cwd,w.path))return null;
    if(h.origin==='subagent')return h.parentSession===hub?'native':null;
    // A Delegate-owned record plus the same native Workspace membership is needed
    // for a legacy ordinary conversation. Never infer lineage from its title.
    return (!h.parentSession||h.parentSession===hub)&&w.sessionIds.includes(child)?'workspace':null;
  }
  const getActive=w=>store.read().get(w.id)||null;
  let queue=Promise.resolve();
  const serialize=fn=>{const p=queue.then(fn);queue=p.catch(()=>{});return p;};
  async function bind({workspace,session,expected=null},signal){return serialize(async()=>{
    signal?.throwIfAborted();const w=lookup(workspace), current=getActive(w);
    if(current!==expected)throw fail(409,'hub-changed');
    const sid=session;
    await verifyHub(w,sid);
    const boundParent=current&&current!==sid?tasks(current):null;
    if(boundParent?.some(t=>t.childSessionId===sid&&sameDirectory(t.cwd,w.path)))throw fail(409,'not-workspace-root');
    signal?.throwIfAborted();requireMode(ctx,get('agents')?.get?.(sid));
    const data=store.read();if((data.get(w.id)||null)!==current)throw fail(409,'hub-changed');
    if([...data].some(([key,value])=>key!==w.id&&value===sid))throw fail(409,'hub-already-bound');
    data.set(w.id,sid);store.save(data);return {session:sid};
  });}
  async function overview(sid,{details=false}={}){
    const view=sessionView(ctx,sid); const liveSession=id(sid)?get('agents')?.get?.(sid)?.session||get('sessions')?.get?.(sid):null;
    const snapshot=details?pressure(liveSession?.id===sid?liveSession:null):null;
    if(!view.enabled||view.pending||view.warning)return {version:getVersion(),clientRev:getClientRev(),session:sid,sessionMode:view,pressure:snapshot,workspaces:[],role:'normal',canBind:false};
    let h; if(id(sid)){try{h=await header(sid);}catch{}}
    const all=registry().list();const mapping=store.read();
    const rows=all.filter(w=>w.sessionIds.includes(sid)).slice(0,128).map(w=>{
      const hub=mapping.get(w.id)||null, agent=hub?get('agents')?.get?.(hub):null, liveHub=hub?get('sessions')?.get?.(hub):null;
      const hubState=!hub?'none':archive(hub)||!w.sessionIds.includes(hub)?'unavailable':liveHub?.header?.cwd&&!sameDirectory(liveHub.header.cwd,w.path)?'outOfDirectory':!agent?'bound':!sameDirectory(get('workingDirectory')?.get?.(agent.session),w.path)?'outOfDirectory':agent.status==='idle'?'ready':'busy';
      return {id:w.id,title:clip(w.title),path:w.path,hub,hubState,member:id(sid)&&w.sessionIds.includes(sid),...(sid===hub&&hub&&w.sessionIds.includes(hub)&&!archive(hub)?{targets:w.sessionIds.filter(v=>v!==hub&&id(v)&&!archive(v)).slice(0,200)}:{})};
    });
    const mine=rows.filter(w=>w.member);
    let role='normal', parent=null, canBind=false, childWorkspace=null;
    const nexusRole=(()=>{try{return id(sid)?String(get('nexusDelegateRole')?.roleOf?.(sid)||''):'';}catch{return '';}})();
    const nexusParent=(()=>{try{return id(sid)?(get('nexusDelegateRole')?.parentOf?.(sid)||null):null;}catch{return null;}})();
    if(id(sid)){
      if(h?.origin==='subagent'||nexusRole){
        role='child';
        const parentId=nexusParent||h?.parentSession;
        const list=all.filter(w=>id(parentId)&&!archive(parentId)&&!archive(sid)&&mapping.get(w.id)===parentId&&w.sessionIds.includes(parentId)&&sameDirectory(h?.cwd,w.path));
        if(list.length===1){parent=parentId;childWorkspace=list[0].id;}
        if(nexusParent)parent=nexusParent;
      }else if(mine.length===1&&h&&!h.parentSession&&!archive(sid)&&sameDirectory(h.cwd,all.find(w=>w.id===mine[0].id)?.path)){
        const w=all.find(item=>item.id===mine[0].id), hub=mine[0].hub;
        if(hub===sid){role='hub';canBind=true;}
        else if(hub&&tasks(hub)?.some(task=>task.childSessionId===sid&&sameDirectory(task.cwd,w.path))){role='child';parent=hub;childWorkspace=w.id;}
        else canBind=true;
      }
    }
    return {version:getVersion(),clientRev:getClientRev(),workspaces:rows,session:sid,sessionMode:sessionView(ctx,sid),pressure:snapshot,workspace:childWorkspace||(mine.length===1?mine[0].id:null),role,parent,canBind};
  }
  async function collaboration({workspace,hub,task},signal){
    const w=lookup(workspace);if(!id(hub)||getActive(w)!==hub)throw fail(409,'hub-changed');
    await verifyHub(w,hub);signal?.throwIfAborted();
    if(getActive(verifyCurrent(w,hub))!==hub)throw fail(409,'hub-changed');
    const rows=tasks(hub,task);
    if(!task)return {available:rows!==null,tasks:(rows||[]).filter(t=>sameDirectory(t.cwd,w.path)).slice(0,30).map(shape)};
    if(!taskId(task))throw fail(400,'invalid-task');
    const item=(rows||[]).find(t=>t.id===task&&sameDirectory(t.cwd,w.path));if(!item)throw fail(404,'task-not-found');
    const model=shape(item);const messages=[];let classification=null;let timelineAvailable=false;
    if(model.child){
      try{
        const q=query();const c=await q.readSession(model.child);
        classification=childKind(c.session,verifyCurrent(w,hub),hub,model.child);
        if(!classification)throw fail(409,'outside-workspace');
        signal?.throwIfAborted();const parent=await q.readSession(hub);signal?.throwIfAborted();
        messages.push(...relayEvents(parent.events,hub,model.child,'hub'),...relayEvents(c.events,model.child,hub,'child'));
        // Managed local spawn queues its initial prompt as the child's first ordinary user message.
        const initial=classification!=='native'||c.session.isSeeded===true?null:c.events.find(e=>e.type==='user/message'&&e.data?.source?.kind==='user');
        if(initial){const text=initial.data.content?.filter(b=>b.type==='text').slice(0,8).map(b=>clip(b.text,3500)).join('\n').slice(0,5000);if(text)messages.push({key:model.child+':'+initial.seq,at:initial.time,kind:'assignment',text});}
        timelineAvailable=true;
      }catch(e){signal?.throwIfAborted();if(e?.status===409)throw e;}
    }
    await verifyHub(w,hub);
    const current=verifyCurrent(w,hub);
    if(getActive(current)!==hub)throw fail(409,'hub-changed');
    if(classification&&(archive(model.child)||(classification==='workspace'&&!current.sessionIds.includes(model.child))))throw fail(409,'outside-workspace');
    const live=classification&&get('sessions')?.get?.(model.child);
    const occupancy=classification?pressure(live?.id===model.child?live:null):null;
    // Ask the plan owner for its verified view; a completed child is not a completed review.
    // Only expose a bounded status, never the evidence dossier, dispositions or ticket parameters.
    let reviewGate=null;
    if(typeof planStatus==='function')try{
      const liveHub=get('agents')?.get?.(hub);const plan=liveHub && planStatus(liveHub)?.plan;
      const stage=plan?.stages?.find(r=>r.taskId===item.id||r.review?.taskId===item.id);
      if(stage) reviewGate={stage:clip(stage.key,32),policy:clip(stage.reviewPolicy||'legacy-unreviewed',32),reviewState:clip(stage.review?.state,64),mode:clip(stage.review?.familyMode,32),crossFamilyCompleted:stage.review?.crossFamilyCompleted===true,accepted:stage.accepted===true||stage.state==='accepted'};
    }catch{ /* cold hub or unverifiable plan: never claim review */ }
    return {task:{...model,reviewGate,child:classification?model.child:null,classification},occupancy,receipt:clip(item.result,40000),truncated:typeof item.result==='string'&&item.result.length>40000,timelineAvailable,messages:(Array.isArray(messages)?messages:[]).sort((a,b)=>a.at-b.at||a.key.localeCompare(b.key)).slice(-40)};
  }
  function guard(exec){
    if(!['subagent_delegate','subagent','subagent_fork'].includes(exec.name))return;
    const sid=exec.agent?.session?.id;
    if(!id(sid)||!sessionView(ctx,sid,exec.agent).enabled)return;
    try{
      const pair=[...store.read()].find(([,value])=>value===sid);if(!pair)return;
      const w=lookup(pair[0]);const h=exec.agent?.session?.header;
      if(archive(sid)||!w.sessionIds.includes(sid)||h?.origin==='subagent'||h?.parentSession||!sameDirectory(h?.cwd,w.path))return 'Nexus：中枢已不属于绑定工作区，请重新确认中枢。';
      const current=get('workingDirectory')?.get?.(exec.agent.session);
      if(!sameDirectory(current,w.path))return 'Nexus：中枢的当前工作目录不是工作区根目录；请先切回工作区。';
      const cwd=exec.arguments?.cwd;
      if(cwd!==undefined&&cwd!=='.'&&!sameDirectory(cwd,w.path))return 'Nexus：中枢的子对话必须使用同一个工作区根目录，请省略 cwd 或使用 .。';
    }catch{return 'Nexus：无法验证中枢的工作区边界，已拒绝本次委派。';}
  }
  function hubAgent(w,hub,signal){
    signal?.throwIfAborted();
    if(getActive(verifyCurrent(w,hub))!==hub)throw fail(409,'hub-changed');
    const agent=get('agents')?.get?.(hub);if(!agent||agent.session?.id!==hub)throw fail(409,'open-hub-first');
    requireMode(ctx,agent);
    if(agent.status!=='idle')throw fail(409,'hub-busy');
    if(!sameDirectory(get('workingDirectory')?.get?.(agent.session),w.path))throw fail(409,'outside-workspace');
    return agent;
  }
  async function targetCheck(w,hub,sid,allowNative=false){
    if(!id(sid)||sid===hub||archive(sid))throw fail(409,'outside-workspace');
    let h;try{h=await header(sid);}catch{throw fail(409,'outside-workspace');}
    const fresh=verifyCurrent(w,hub), kind=childKind(h,fresh,hub,sid);
    if(!kind||(!allowNative&&!fresh.sessionIds.includes(sid)))throw fail(409,'outside-workspace');
    const agent=get('agents')?.get?.(sid);
    if(agent&&!sameDirectory(get('workingDirectory')?.get?.(agent.session),fresh.path))throw fail(409,'outside-workspace');
  }
  async function invoke(agent,name,args,signal){
    const result=(await ctx.tools.execute({agent,signal,calls:[{type:'tool-call',id:'nexus-'+randomUUID(),name,arguments:JSON.stringify(args)}]}))?.results?.[0]?.result;
    if(result?.isError&&(result.error?.info?.code==='UNKNOWN_TOOL'||result.error?.code==='UNKNOWN_TOOL'))throw fail(409,'delegate-not-visible');
    if(result?.isError||result?.value?.ok!==true)throw fail(409,'native-delegate-rejected',result?.error?.message||result?.value?.error);
    return result.value;
  }
  async function dispatch({workspace,hub,task,title,targetSessionId,provider,model,reasoningEffort,fresh,context,expected},signal){return serialize(async()=>{
    const w=lookup(workspace);if(getActive(w)!==hub)throw fail(409,'hub-changed');
    await verifyHub(w,hub);
    if(targetSessionId!==undefined)await targetCheck(w,hub,targetSessionId);
    const v=await invoke(hubAgent(w,hub,signal),'subagent_delegate',{task,title,targetSessionId,provider,model,reasoningEffort,fresh,context,expected,cwd:w.path,waitSeconds:0},signal);
    if(!taskId(v.id))throw fail(409,'native-delegate-rejected');return shape(v);
  });}
  function owned(w,hub,tid){
    const t=tasks(hub,tid)?.find(t=>t.id===tid&&t.parentSessionId===hub&&sameDirectory(t.cwd,w.path));
    if(!t)throw fail(404,'task-not-found');return t;
  }
  async function control({workspace,hub,op,id:tid,confirmSideEffects},signal){return serialize(async()=>{
    const w=lookup(workspace);if(getActive(w)!==hub)throw fail(409,'hub-changed');
    await verifyHub(w,hub);const t=owned(w,hub,tid);
    if(t.targetSessionId)await targetCheck(w,hub,t.targetSessionId);
    if(op!=='retry'&&t.childSessionId&&t.childSessionId!==t.targetSessionId)await targetCheck(w,hub,t.childSessionId,true);
    const fresh=owned(w,hub,tid), m=shape(fresh);
    if(t.targetSessionId!==fresh.targetSessionId||t.childSessionId!==fresh.childSessionId)throw fail(409,'task-changed');
    if(!(op==='retry'?m.retryable&&confirmSideEffects===true:op==='cancel'?m.cancellable:op==='reconcile'&&m.reconcilable))throw fail(409,'task-not-actionable');
    // Only the delegate owns the authoritative replay payload, live locks and final routing/authorization decision.
    const v=await invoke(hubAgent(w,hub,signal),'subagent_'+op,{id:tid,...(op==='retry'?{confirmSideEffects:true}:{})},signal);
    if(op==='retry'){if(!taskId(v.id)||v.id===tid)throw fail(409,'native-delegate-rejected');return shape(v);}
    if(v.task?.id!==tid)throw fail(409,'native-delegate-rejected');return {task:shape(v.task),cancellationRequested:v.cancellationRequested===true};
  });}
  async function treeScope(root,sid){
    const list=registry().list().filter(w=>sameDirectory(w.path,root));
    if(list.length!==1)throw fail(409,'outside-workspace');
    const w=list[0],hub=getActive(w);if(!hub)throw fail(409,'no-bound-hub');
    if(sid!==hub)throw fail(409,'open-hub-first');
    verifyCurrent(w,sid);
    await verifyHub(w,hub);
    if(getActive(verifyCurrent(w,hub))!==hub)throw fail(409,'hub-changed');
    if(sid)verifyCurrent(w,sid);
    return {root:w.path,hub};
  }
  return {overview,bind,collaboration,guard,dispatch,control,treeScope};
}
const json=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
const settle = (p) => { try { if (p && typeof p.then === 'function') p.then(undefined, () => {}); } catch { /* ignore */ } return p; };
export function apply(ctx, config = {}) {
  const panelHandlers = (config && config.panelHandlers) || null;
  // P3-12：legacy 别名与 collab 路由算在一起才代表面板可用；两边都记进同一个 sink。
  const routeSink = (config && config.routeSink) || { paths: [], collabPaths: [], reason: '' };
  if (!Array.isArray(routeSink.collabPaths)) routeSink.collabPaths = [];
  const profile=ctx.get('profileContext')?.dir || process.env.DSH_PROFILE_DIR;
  if(!profile||!path.isAbsolute(profile))throw new Error('Nexus requires an explicit profile directory');
  const adapter=createAdapter(ctx,profile,{tasks:delegateReader(profile,dataDirectory(profile,config,config.taskDeps)),planStatus:config.taskDeps?.planStatus,pressure:config.pressure});
  registerPanelCommand(ctx,adapter,validRoute);
  try { settle(ctx.tools.guard(adapter.guard)); } catch { /* 宿主不支持 guard 时面板仍只读 */ }
  ctx.inject(['connection'],inner=>{
    const reg=inner.connection?.fetch?.register;
    if(typeof reg!=='function'){routeSink.reason=routeSink.reason||'collab-no-connection-service';return;}
    const fetch=async req=>{
    try{
      const q=new URL(req.url).searchParams;
      if(req.method==='GET' && q.has('panel')){
        const panel=q.get('panel');
        if(!panelHandlers) return json({ ok:false, error:'panel-handlers-missing' },503);
        try{
          if(panel==='mode')return json({sessionMode:sessionView(ctx,q.get('session'))});
          if(panel==='status') return panelHandlers.status(q.get('session'));
          if(panel==='config')return panelHandlers.config(q.get('session'));
          if(panel==='tree') return json(await panelHandlers.tree(q.get('session')||'', q.get('cwd')||'',adapter.treeScope));
          return json({ ok:false, error:'unknown-panel' },400);
        }catch(e){ return json({ ok:false, error:String(e&&e.message||e).slice(0,200) },500); }
      }
      if(req.method==='GET'){
        if([...q.keys()].some(k=>!['session','workspace','hub','task','panel','cwd','details'].includes(k)||q.getAll(k).length!==1))throw fail(400,'invalid-query');
        if(q.has('workspace')||q.has('hub')||q.has('task'))return json(await adapter.collaboration({workspace:q.get('workspace'),hub:q.get('hub'),task:q.get('task')},req.signal));
        const sid=q.get('session');if(sid!==null&&!id(sid))throw fail(400,'invalid-id');return json(await adapter.overview(sid,{details:q.get('details')==='1'}));
      }
      throw fail(405,'use-session-command');
    }catch(e){return json({error:e?.status?e.message:'nexus-unavailable',...(e?.detail?{detail:e.detail}:{})},e?.status||503);}
    };
    for(const [path,methods,requestBody] of [['/api/nexus/collab',['GET'],'buffered'],['/api/nexus/collab/action',['POST'],'streaming']]){
      try{reg.call(inner.connection.fetch,{path,methods,requestBody,fetch});routeSink.collabPaths.push(path);}
      catch{routeSink.collabReason='collab-register-failed';}
    }
  });
  return {treeScope:adapter.treeScope,routeSink};
}


/** 合并包入口：面板服务端（只读接口 + 动作）。 */
export function mount(ctx, cfg = {}, deps = {}) {
  const pickCwd = (s) => (s && (s.header?.cwd || s.cwd)) || '';
  const resolveCwd = (sid) => {
    try { const a = ctx.get('agents'); const live = a && a.get ? a.get(sid) : null; const c = pickCwd(live && live.session); if (c) return { cwd: c, from: 'agent' }; } catch { /* ignore */ }
    try { const s2 = ctx.get('sessions'); const live = s2 && s2.get ? s2.get(sid) : null; const c = pickCwd(live); if (c) return { cwd: c, from: 'session' }; } catch { /* ignore */ }
    return { cwd: '', from: 'none' };
  };
  const activeConfig=deps.config||deps.loadConfig?.()?.value;
  const pressure=session=>{try{return deps.readPressure?.(session)??readProviderPressure(ctx,session,activeConfig);}catch{return null;}};
  const panelHandlers = {
    status: async sid => {
      if(!sessionView(ctx,sid).enabled)return json({ok:false,error:'mode-not-active'},409);
      const s=await deps.statusFn?.()||{};
      return json({ok:true,version:s.version||getVersion(),clientRev:s.clientRev||getClientRev(),dispatch:s.dispatch||null,modules:s.modules||{},checks:s.checks||null,configError:s.configError||null});
    },
    config: sid => {
      if(!sessionView(ctx,sid).enabled)return json({ok:false,error:'mode-not-active'},409);
      if(!activeConfig)return json({ok:false,error:'config-unavailable'},503);
      return json({ok:true,config:Object.fromEntries(['memory','delegate','safety','panel'].map(key=>[key,{enabled:activeConfig[key]?.enabled===true}]))});
    },
    tree: async (sid,cwd,authorize) => {
      let root=cwd||'', from=root?'query':'';
      if(!root&&sid){const r=resolveCwd(sid);root=r.cwd;from=r.from;}
      if(!root)return {ok:false,error:'missing-cwd'};
      try{
        const scope=await authorize(root,sid), ledger=deps.ledgerFor?.(scope.root,scope.hub);
        if(!ledger)return {ok:false,error:'no-ledger'};
        // The enclosing ledger is rooted at the verified workspace. Legacy unowned and foreign rows are not children.
        const owned=ledger.tasks().filter(t=>t.parent===scope.hub&&(!t.cwd||sameDirectory(t.cwd,scope.root)));
        const taskIds=new Set(owned.map(t=>t.taskId));
        const children=ledger.tree(scope.hub).children.filter(c=>c.parent===scope.hub&&taskIds.has(c.id));
        return {ok:true,cwd:scope.root,cwdFrom:from,hub:scope.hub,count:children.length,children,tasks:owned.slice(-50)};
      }catch(e){return {ok:false,error:e?.status?e.message:'tree-unavailable'};}
    },
  };
  // P3-12：一份 routes 同时记 legacy 别名（config/tree/status 3 条）与 collab 路由（GET + action 2 条），
  // 计数按数组实时算；`registered` 保留旧语义（legacy 三条齐），`healthy` 才是「面板真的能用」。
  const routes = { registered: false, reason: '', paths: [], collabPaths: [], collabReason: '' };
  Object.defineProperties(routes, {
    legacy: { get: () => routes.paths.length, enumerable: true },
    collab: { get: () => routes.collabPaths.length, enumerable: true },
    total: { get: () => routes.paths.length + routes.collabPaths.length, enumerable: true },
    collabRegistered: { get: () => routes.collabPaths.length >= 2, enumerable: true },
    healthy: { get: () => routes.registered === true && routes.collabPaths.length >= 2, enumerable: true },
  });
  const out = apply(ctx, { ...cfg, ledgerFor: deps.ledgerFor, version: deps.version, panelHandlers, pressure, taskDeps:deps, routeSink: routes });
  const registerAll = (conn) => {
  const reg = conn && conn.fetch && conn.fetch.register;
  if (typeof reg !== 'function') { routes.reason = 'no-connection-service'; return; }
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const add = (path, methods, fetch, requestBody = 'buffered') => {
    try { reg.call(conn.fetch, { path, methods, requestBody, fetch }); routes.paths.push(path); }
    catch (err) { routes.reason = String(err && err.message || err).slice(0, 120); }
  };

  // Legacy aliases are read-only. The UI uses collab GET; writes require a Host human command with its actual receiving Agent.
  add('/api/nexus/config', ['GET','POST'], async req=> req.method==='GET'?panelHandlers.config(new URL(req.url).searchParams.get('session')):json({ok:false,error:'use-session-command'},405));

  add('/api/nexus/tree', ['GET'], async req=>{
    const q=new URL(req.url).searchParams, result=await panelHandlers.tree(q.get('session')||'',q.get('cwd')||'',out.treeScope);
    return json(result,result.ok?200:result.error==='missing-cwd'?400:['no-ledger','tree-unavailable'].includes(result.error)?503:409);
  });

  // ⑥ 状态灯
  add('/api/nexus/status', ['GET'], async req=>panelHandlers.status(new URL(req.url).searchParams.get('session')));

  routes.registered = routes.paths.length >= 3;
  };
  // 宿主把 web 路由挂在 ctx.inject(['connection']) 的 inner 上；
  // ctx.get('connection') 拿的是外层实例，注册上去浏览器一律 404（本轮踩到）。
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['connection'], (inner) => { try { registerAll(inner.connection); } catch (err) { routes.reason = String(err && err.message || err).slice(0, 120); } });
    else registerAll(ctx.get('connection'));
  } catch (err) { routes.reason = String(err && err.message || err).slice(0, 120); }
  return { treeScope: out.treeScope, routes };
}
