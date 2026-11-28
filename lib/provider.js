// Windows below are operator planning estimates, not adapter capacity claims.
// No provider lookup, model invocation, measurement replay or disk IO in this path.
import { normalizePressure } from './provider-normalize.js';
export const legacyBudget={reservedCompletionTokens:256000,headroomTokens:65536,thresholdRatio:.8,compactRatio:.92};
const fallback={windowTokens:32768,reservedCompletionTokens:8192,headroomTokens:2048,thresholdRatio:.7,compactRatio:.85};
const ds={windowTokens:1048576,...legacyBudget};
const presets=new Map([['deepseek-official',ds],['deepseek-account',ds],['deepseek',ds],['openai-codex',{windowTokens:400000,...legacyBudget}]]);
const int=n=>Number.isSafeInteger(n)&&n>=0;
export function normalizeProviders(raw,warnings) {
  const out={};if(raw===undefined)return out;
  if(!raw || typeof raw!=='object'||Array.isArray(raw)){warnings.push('providers 必须是 provider 名称→预算对象。');return out;}
  for(const [name,r] of Object.entries(raw)){
    if(!/^[a-z][a-z0-9_.-]{0,79}$/i.test(name)||['constructor','prototype','__proto__'].includes(name)||!r||typeof r!=='object'||Array.isArray(r)){warnings.push('providers: 无效名称/声明，已忽略。');continue;}
    const v={};let bad=false;
    for(const [k,n] of Object.entries(r)){
      if(['windowTokens','reservedCompletionTokens','headroomTokens'].includes(k)&&int(n)&&n<=16000000&&(k!=='windowTokens'||n>0))v[k]=n;
      else if(['thresholdRatio','compactRatio'].includes(k)&&Number.isFinite(n)&&n>0&&n<=1)v[k]=n;
      else bad=true;
    }
    if(bad || !Object.keys(v).length || (!presets.has(name) && v.windowTokens===undefined)){warnings.push(`providers.${name} 声明不完整/非法，整项忽略。`);continue;}
    out[name]=v;
  }
  return out;
}
export function budgetForWindow(window,cfg,outputCap){
  if(!int(window)||window<1)return null;
  const capKnown=int(outputCap)&&outputCap>0;
  const reservedCompletionTokens=Math.min(Math.floor(cfg.reservedCompletionTokens),Math.floor(window/4),capKnown?outputCap:Infinity);
  const headroomTokens=Math.min(Math.floor(cfg.headroomTokens),Math.floor(window/16));
  const inputBudget=window-reservedCompletionTokens-headroomTokens;
  const compactThreshold=Math.ceil(inputBudget*cfg.compactRatio);
  const markThreshold=Math.min(compactThreshold,Math.ceil(inputBudget*cfg.thresholdRatio));
  return {outputCap:capKnown?outputCap:null,reservedCompletionTokens,headroomTokens,inputBudget,markThreshold,compactThreshold};
}
function safe(fn){try{return fn();}catch{return null;}}
export function readProviderPressure(ctx,session,config={}) {
  const route=safe(()=>session.requestContext()),call=safe(()=>session.requestHeader()?.config),live=safe(()=>ctx.get('agents')?.get(session.id)?.model?.current?.());
  const valid=r=>typeof r?.provider==='string' && r.provider && typeof r.model==='string' && r.model;
  const selected=[route,call,live].find(valid);const provider=selected?.provider??'unknown',model=selected?.model??'unknown';
  const routeSource=selected===undefined?'unknown':selected===route?'request-context':selected===call?'request-header':'session-selection';
  const reg=Object.hasOwn(config.providers??{},provider)?config.providers[provider]:null;
  const known=presets.has(provider)||!!reg;
  const legacy=Object.fromEntries(Object.keys(legacyBudget).filter(k=>Number.isFinite(config.memory?.budget?.[k])).map(k=>[k,config.memory.budget[k]]));
  const budget={...(presets.get(provider)??fallback),...(known?legacy:{}),...reg};
  const cp=normalizePressure(session?safe(()=>ctx.get('tokenMeter')?.contextPressure(session)):null);
  const contextWindow=cp.window??budget.windowTokens,windowSource=cp.window!==null?'runtime':known?'provider-preset':'fallback';
  const warnings=[...cp.warnings];if(!known)warnings.push('provider:unregistered; using conservative budget');
  if(windowSource!=='runtime')warnings.push('window:estimated-'+windowSource);
  const cap=valid(route)&&cp.window!==null&&route.contextWindow===cp.window && route.provider===call?.provider && route.model===call?.model?call.maxTokens:undefined;
  const params=budgetForWindow(contextWindow,budget,cap);
  const ratio=cp.pressure===null?null:cp.pressure/contextWindow;
  const legacySource=known&&Object.keys(legacy).length?'legacy-config':known?'builtin:'+provider:'conservative-fallback';
  return {provider,model,routeSource,pressure:cp.pressure,contextWindow,windowSource,estimatedWindow:windowSource!=='runtime',
    ratio,percent:ratio===null?null:Math.round(ratio*1000)/10,available:cp.pressure!==null,reason:!session?'no-session':cp.pressure===null?'first-step-or-unreported':null,
    ...params,threshold:params.markThreshold,thresholdSource:reg?'providers.'+provider+' over '+legacySource:legacySource,warnings};
}
export function deepseekEstimate(provider) {return ['deepseek','deepseek-official','deepseek-account'].includes(provider);}
// Non-DeepSeek uses the UTF-8 byte length: a conservative upper estimate for
// byte-level tokenization of ordinary text, excluding host envelope overhead.
export function estimateTokens(text,provider='deepseek-official') {
  const s=String(text||'');if(!deepseekEstimate(provider))return Buffer.byteLength(s,'utf8');
  let cjk=0,other=0;for(const ch of s){if(ch.codePointAt(0)>0x2e7f)cjk++;else other++;}return cjk+Math.ceil(other/4);
}
export function anchorBudget(configured,p){
  if(deepseekEstimate(p.provider))return configured;
  // Preserve the configured hard cap; on smaller routes spend at most 0.1% of the window.
  return Math.min(configured,Math.floor(p.contextWindow/1000));
}
