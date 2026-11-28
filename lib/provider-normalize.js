// rc.5's durable Session/LLM shapes and named wire aliases. Unknown is data,
// not zero/success. Never log raw prompts, reasoning or tool arguments.
const count = v => Number.isSafeInteger(v) && v >= 0;
const tag = v => typeof v === 'string' ? v.replace(/[^\w.-]/g,'?').slice(0,48) : 'missing';
export function normalizeUsage(v) {
  if (!v) return {input:null,output:null,warnings:['usage:not-reported']};
  const canonical = v.inputTokens !== undefined;
  const input = canonical && [v.inputTokens,v.cacheReadTokens??0,v.cacheWriteTokens??0].every(count) ? v.inputTokens+(v.cacheReadTokens??0)+(v.cacheWriteTokens??0) : canonical ? null : v.prompt_tokens;
  const output = canonical ? v.outputTokens : v.completion_tokens;
  return {input:count(input)?input:null,output:count(output)?output:null,warnings:[...(!count(input)?['usage:unknown-input']:[]),...(!count(output)?['usage:unknown-output']:[])]};
}
export function normalizePressure(cp) {
  const n=cp?.projectedTokens??cp?.pressureTokens;
  const usage=cp?.usage!==undefined?normalizeUsage(cp.usage):null;
  const pressure=n===undefined?usage?.input:n;
  return {pressure:count(pressure)?pressure:null,window:count(cp?.contextWindow)&&cp.contextWindow>0?cp.contextWindow:null,warnings:[...(usage?.warnings??[]),...(!count(pressure)?['pressure:not-reported-or-invalid']:[])]};
}
// Non-visible material is counted/classified, never promoted into a receipt or fact.
export function normalizeMessage(msg) {
  const warnings=new Set(),texts=[];let reasoning=0,tools=0;
  if (Array.isArray(msg?.content)) for (const b of msg.content) {
    if(b?.type==='text' && typeof b.text==='string')texts.push(b.text);
    else if(b?.type==='reasoning')reasoning++;
    else if(b?.type==='tool-call')tools++;
    else if(!['image','file','tool-result'].includes(b?.type))warnings.add('content:unknown-'+tag(b?.type));
  } else if(typeof msg?.content==='string')texts.push(msg.content);
  else if(msg?.content!=null || (msg?.reasoning_content===undefined && msg?.tool_calls===undefined))warnings.add('content:not-reported-or-invalid');
  if(msg?.reasoning_content!=null){if(typeof msg.reasoning_content==='string')reasoning++;else warnings.add('reasoning:unknown');}
  if(msg?.tool_calls!=null){if(Array.isArray(msg.tool_calls))tools+=msg.tool_calls.length;else warnings.add('tool-calls:unknown');}
  return {text:texts.join('\n'),reasoningBlocks:reasoning,toolCalls:tools,warnings:[...warnings].slice(0,8)};
}
const outcome=(kind,code,description,retryable=false)=>({kind,code,description,retryable});
const truncated=()=>outcome('failed','length','输出达到长度限制，回执可能截断；不算成功。');
const refused=()=>outcome('failed','content_filter','提供方内容策略阻止输出；这不是调用方的操作错误。');
const overflow=()=>outcome('failed','context_overflow','请求超过上下文窗口；只记录，插件不重试。');
export function normalizeStop(reason) {
  const obj=typeof reason==='string'?{kind:reason}:reason??{};
  const k=obj.kind??obj.finish_reason??obj.stop_reason;
  const failure=obj.error??obj.failure??obj;
  const codes=[k,failure.code,failure.info?.code,failure.cause?.code].filter(x=>typeof x==='string').map(x=>x.toLowerCase());
  if(codes.some(x=>['context_window_exceeded','context_length_exceeded','context_overflow'].includes(x)))return overflow();
  if(codes.some(x=>['content_filter','content_refused','refusal'].includes(x)))return refused();
  if(codes.some(x=>['length','max-tokens','max_tokens','max_output_tokens'].includes(x)))return truncated();
  if(k==='error' && /context[ _-](?:length|window)[ _-](?:exceeded|overflow)|maximum context length|exceeds (?:the )?context window/i.test(String(failure.message||'').slice(0,1000)))return overflow();
  if(['completed','stop','end_turn','stop_sequence'].includes(k))return outcome('completed',null,null);
  if(k==='aborted')return outcome('aborted','aborted','回合已中止。');
  if(['error','blocked','max-steps','interrupted'].includes(k))return outcome('failed',k,k==='error'?'提供方或宿主执行失败。':'宿主结束回合：'+k,k==='error');
  return outcome('unknown','unknown_stop','未识别的终态：'+tag(k));
}
// Only the last attempt of the *owned* turn is relevant. A failed/retried
// attempt must not poison the receipt of the later successful attempt.
export function attemptData(data={}) {
  let finish=data.finish_reason??data.stop_reason, usage=data.usage;
  if(Array.isArray(data.stream))for(const record of data.stream){
    const c=record?.type==='chunk'?record.chunk:null;
    if(c?.type==='finish')finish=c.reason;
    if(c?.type==='usage' && data.usage===undefined)usage=c.usage;
  }
  const normalized=finish==null || ['tool-calls','tool_calls','tool_use'].includes(finish?.kind??finish)?null:normalizeStop(finish);
  return {stop:normalized,usage:usage===undefined?null:normalizeUsage(usage)};
}
export function finalStop(reason,attemptStop) {
  const end=normalizeStop(reason);
  if(end.kind==='aborted')return end;
  if(attemptStop && ['failed','unknown','aborted'].includes(attemptStop.kind) && !['context_overflow','length','content_filter'].includes(end.code))return attemptStop;
  return end;
}
