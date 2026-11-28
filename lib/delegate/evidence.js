import { normalizeMessage, attemptData, finalStop } from '../provider-normalize.js';
// rc.5 SessionController.updateQueue can replace content without changing the
// message UUID. Match the exact envelope Nexus wrote, not merely its ID.
export function sameMessage(t, m) {
  return m?.id === t.messageId && m.role === 'user' && m.source?.kind === 'agent-message' && m.source.form === 'relay' &&
    m.source.senderSessionId === t.parentSessionId && Array.isArray(m.content) && m.content.length === 1 &&
    m.content[0]?.type === 'text' && m.content[0].text === t.prompt;
}
// Exact default sentinel emitted by dsh-reasoning-only-guard, not an actual final answer.
const emptyAnswer = '[no visible output: this turn produced only reasoning content; an empty assistant message would make every later turn of this session fail]';
const addressed = m => ['user','agent-message'].includes(m?.source?.kind);

// Write-ahead starts from a verified empty inbox. Replay rc.5's durable splice
// if claim/discard callbacks were missed. A different message with the same ID
// is never attributed to the original. Do not guess across a malformed suffix.
function queueProof(task, events) {
  let seq=task.startSeq, turn, claimedTurn, inserted=false, discarded=false, diverted=false;
  const queues={'next-turn':[], 'next-step':[]}, sharedTurns=new Set();
  for (const e of events) {
    if (e.seq !== seq++) return {ambiguous:true};
    const d=e.data;
    if (e.type==='turn/start') turn=d.turn;
    if (e.type==='turn/end') turn=undefined;
    if (e.type!=='agent/inbox/spliced') continue;
    const q=queues[d.target], n=d.removedCount ?? 0;
    if (!q || !Number.isSafeInteger(d.start) || !Number.isSafeInteger(n) || n<0 || d.start<0 || d.start+n>q.length || !Array.isArray(d.inserted)) return {ambiguous:true};
    const removed=q.splice(d.start,n,...d.inserted);
    if (removed.some(m=>sameMessage(task,m))) {
      if (d.outcome==='canceled') discarded=true;
      else if (d.outcome===undefined && Number.isSafeInteger(turn)) claimedTurn=turn;
      else return {ambiguous:true};
    }
    if (d.outcome===undefined && removed.some(m=>addressed(m)&&!sameMessage(task,m))) sharedTurns.add(turn);
    if (d.inserted.some(m=>sameMessage(task,m))) {
      // Reordering the original within the queue is not a discard.
      if (inserted && (!discarded || claimedTurn!==undefined)) return {ambiguous:true};
      inserted=true; discarded=false; diverted=d.target === 'next-step';
    }
  }
  return {claimedTurn,discarded,sharedTurns,diverted};
}
export function evidence(task, events) {
  if (!task.messageId || !Array.isArray(events)) return {};
  const q=queueProof(task,events);
  if (q.ambiguous) return {};
  if (q.discarded && task.turn===undefined && q.claimedTurn===undefined) return {discarded:true};
  if (q.claimedTurn!==undefined && task.turn!==undefined && q.claimedTurn!==task.turn) return {};
  let own=task.turn ?? q.claimedTurn, open, startSeq, seen=false, header=task.baselineRoute;
  let attemptStop=null,warnings=[],actualRoute, mismatch=false, mixed=false, reason, closed=false, text='';
  for (const e of events) {
    const d=e.data || {};
    if (e.type==='turn/start') { open=d.turn; startSeq=e.seq; mixed=false; }
    else if (e.type==='turn/end') {
      if (d.turn===own && own===open && Number.isSafeInteger(own)) { closed=true; reason=d.reason; break; }
      open=undefined;
    } else if (Number.isSafeInteger(open)) {
      if (e.type==='user/message') {
        if (d.id===task.messageId) {
          if (!sameMessage(task,d) || (own!==undefined && own!==open)) return {};
          own=open; seen=true;
        } else if (addressed(d)) mixed=true;
      }
      if (e.type==='request/header') header=routeFields(d.header?.config);
      if (open!==own || d.turn!==own || !['assistant/message','assistant/attempt'].includes(e.type)) continue;
      const source=d.message?.source;
      if (!actualRoute && header) actualRoute={...header};
      if (!header || header.provider!==task.provider || header.model!==task.model ||
        (task.reasoningEffort!==undefined && header.reasoningEffort!==task.reasoningEffort) ||
        (source && (source.provider!==task.provider || source.model!==task.model))) mismatch=true;
      const msg=normalizeMessage(d.message),attempt=attemptData(d);
      const value=msg.text.trim();attemptStop=attempt.stop;warnings=[...msg.warnings,...(attempt.usage?.warnings??[])];
      // Only the last committed assistant message can be a receipt. Do not keep
      // an earlier tool-step narrative or failed attempt when the final is empty.
      text = e.type === 'assistant/message' && value && value !== emptyAnswer ? value : '';
    }
  }
  mixed=!!(mixed || q.diverted || task.mixedClaim || q.sharedTurns?.has(own));
  return {diverted:q.diverted,turn:own,open:own!==undefined && open===own && !closed,startSeq,mixed,closed,reason,seen,actualRoute,mismatch,text,...(closed?{stop:finalStop(reason,attemptStop)}:{}),...(warnings.length?{warnings}:{})};
}
export function routeFields(v) {
  return v?.provider && v?.model ? {provider:v.provider,model:v.model,...(v.reasoningEffort!==undefined?{reasoningEffort:v.reasoningEffort}:{})} : undefined;
}
