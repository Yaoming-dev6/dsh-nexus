import {id,taskId,fail} from './tasks.js';

// The invoking Agent of a human command is the authority for writes. A query or client-supplied
// session ID is never used to manufacture that authority or to activate a cold session.
export function sessionView(ctx,sid,subject){
  const fallback={sessionId:sid,mode:'normal',requested:'normal',enabled:false,globalEnabled:null,pending:false,revision:null,changedAt:null,source:null,artifacts:null,warning:'无法核实会话状态，按普通模式运行；请打开本对话后刷新。'};
  try{
    subject??=ctx.get('agents')?.get?.(sid)||ctx.get('sessions')?.get?.(sid);
    const session=subject?.session||subject;
    if(!id(sid)||session?.id!==sid)return fallback;
    // HTTP session IDs are selectors, not a proof of user/session authority. Never call inspect or return raw diagnostics from this path.
    const m=ctx.get('nexusSessionMode')?.get?.(subject);
    if(m?.sessionId!==sid||!['normal','nexus'].includes(m.mode)||typeof m.globalEnabled!=='boolean'||!Number.isSafeInteger(m.revision)||typeof m.enabled!=='boolean')return fallback;
    const enabled=m.globalEnabled&&m.enabled&&m.mode==='nexus';
    return {sessionId:sid,mode:enabled?'nexus':'normal',requested:m.requested,enabled,globalEnabled:m.globalEnabled,pending:m.pending===true,revision:m.revision,changedAt:m.changedAt||null,source:m.source||null,artifacts:null,warning:m.warning?'本会话模式有提示；具体原因请在本会话运行 /nexus status。':null};
  }catch{return fallback;}
}
export function requireMode(ctx,agent){const state=sessionView(ctx,agent?.session?.id,agent);if(!state.enabled||state.pending||state.warning)throw fail(409,'mode-not-active',state.warning||(!state.globalEnabled?'全局总闸未开启或无法核实。':'本会话未开启 Nexus 或正在切换。'));return state;}

export function registerPanelCommand(ctx,adapter,validateRoute){
  ctx.inject(['commands'],inner=>{inner.commands?.register({name:'nexus-panel',recordInput:false,description:'Nexus 面板的人类操作：只对当前接收命令的会话生效。',handler:async({agent,rawInput,signal})=>{
    try{
      if(typeof rawInput!=='string'||Buffer.byteLength(rawInput)>65536)throw fail(400,'invalid-action');
      let b;try{b=JSON.parse(rawInput);}catch{throw fail(400,'invalid-action');}
      if(!b||Object.getPrototypeOf(b)!==Object.prototype)throw fail(400,'invalid-action');
      const sid=agent?.session?.id,keys=Object.keys(b),only=(...allowed)=>keys.every(k=>allowed.includes(k));
      if(!id(sid)||ctx.get('agents')?.get?.(sid)!==agent)throw fail(409,'open-hub-first');
      signal?.throwIfAborted();let value;
      if(b.op==='session-health'){
        // No target parameter and no workspace-wide lookup. Only the owner of this command can ask.
        if(!only('op'))throw fail(400,'invalid-action');
        const sample=ctx.get('nexusSessionMode')?.inspect?.(agent);
        if(sample?.sessionId!==sid)throw fail(409,'session-health-unavailable');
        const artifacts=sample.artifacts||{},status=artifacts.ledgerHealth?.status;
        const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
        // Detailed reasons/paths belong in /nexus status, not in command/done or the REST overview.
        return {kind:'success',text:JSON.stringify({sessionId:sid,status:['degraded','no-recent-failure'].includes(status)?status:'unknown',tasks:count(artifacts.tasks),active:count(artifacts.active),uncertain:count(artifacts.uncertain),checkedAt:new Date().toISOString()})};
      }
        requireMode(ctx,agent);
        if(b.confirm!==true)throw fail(400,'confirmation-required');
        if(!id(b.workspace))throw fail(400,'invalid-action');
        if(b.op==='bind'&&only('op','confirm','workspace','session','expected')&&id(b.session)&&(b.expected===null||id(b.expected))){
          if(b.session!==sid)throw fail(409,'actor-mismatch');value=await adapter.bind(b,signal);
        }else if(b.hub!==sid)throw fail(409,'actor-mismatch');
        else if(b.op==='dispatch'&&only('op','confirm','workspace','hub','task','title','targetSessionId','provider','model','reasoningEffort','fresh','context','expected')&&(b.fresh===undefined||typeof b.fresh==='boolean'&&!(b.fresh&&b.targetSessionId))&&[b.context,b.expected].every(v=>v===undefined||typeof v==='string'&&v.length<=2000)&&typeof b.task==='string'&&b.task.trim()&&b.task.length<=5000&&(b.title===undefined||(typeof b.title==='string'&&b.title.length<=100))&&(b.targetSessionId===undefined||id(b.targetSessionId))&&validateRoute(b))value=await adapter.dispatch(b,signal);
        else if(['cancel','retry','reconcile'].includes(b.op)&&taskId(b.id)&&only('op','confirm','workspace','hub','id',...(b.op==='retry'?['confirmSideEffects']:[]))&&(b.op!=='retry'||b.confirmSideEffects===true))value=await adapter.control(b,signal);
        else throw fail(400,'invalid-action');
      // Do not duplicate task text / receipts in command/done. UI refetches records under current authorization.
      const out=b.op==='bind'?{session:value.session}:value.id?{id:value.id,status:value.status}:{task:{id:value.task.id,status:value.task.status},cancellationRequested:value.cancellationRequested};
      return {kind:'success',text:JSON.stringify(out)};
    }catch(e){return {kind:'error',text:JSON.stringify({error:e.status?e.message:'nexus-unavailable',detail:e.detail||(!e.status?String(e?.message||e).slice(0,200):undefined),status:e.status||503})};}
  }});});
}
