// Only the trusted mount chooses a directory. Never resolve a request's path or follow a record's receiptPath.
import fs from 'node:fs';
import path from 'node:path';

export const id = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(v);
export const taskId = v => typeof v === 'string' && /^T-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(v);
export const phases = new Set(['queued','running','uncertain','done','failed','cancelled','timeout','interrupted']);
export const clip = (v,n=160) => typeof v==='string'?v.slice(0,n):'';
export const fail = (status,code,detail) => Object.assign(new Error(code),{status,detail:clip(detail,350)});
const canonical = p => {try{return path.isAbsolute(p)&&fs.statSync(p).isDirectory()?fs.realpathSync(p):null;}catch{return null;}};
export function sameDirectory(a,b){const x=canonical(a), y=canonical(b);return x!==null&&y!==null&&(process.platform==='win32'?x.toLowerCase()===y.toLowerCase():x===y);}
export function dataDirectory(profile,cfg={},deps={}) {
  const v=deps.delegateDataDir ?? deps.config?.delegate?.dataDir ?? cfg.delegate?.dataDir ?? deps.loadConfig?.()?.value?.delegate?.dataDir ?? '';
  if(typeof v!=='string')throw new Error('invalid delegate.dataDir');
  return path.resolve(v||path.join(profile,'subagent-delegate'));
}
export function readRecord(file,max=1<<20){
  const before=fs.lstatSync(file);
  if(!before.isFile()||before.size>max)throw fail(409,'unsafe-record');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try{
    const st=fs.fstatSync(fd);if(!st.isFile()||st.ino!==before.ino||st.dev!==before.dev||st.size>max)throw fail(409,'unsafe-record');
    const bytes=Buffer.alloc(st.size+1);let used=0;
    while(used<bytes.length){const n=fs.readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
    if(used!==st.size)throw fail(409,'unsafe-record');
    return JSON.parse(bytes.subarray(0,used).toString('utf8').replace(/^\uFEFF/u,''));
  }finally{fs.closeSync(fd);}
}
export function delegateReader(profile,base=dataDirectory(profile)){
  const root=path.join(base,'tasks');
  return (owner,exact)=>{
    try{
      if(!id(owner)||!fs.lstatSync(base).isDirectory()||!fs.lstatSync(root).isDirectory())return null;
      const read=f=>{try{const t=readRecord(path.join(root,f));return t?.id+'.json'===f&&t.parentSessionId===owner&&phases.has(t.status)?t:null;}catch{return null;}};
      if(exact!==undefined&&exact!==null)return taskId(exact)?[read(exact+'.json')].filter(Boolean):[];
      const files=[], dir=fs.opendirSync(root);
      try{for(let n=0;n<4096;n++){const e=dir.readSync();if(!e)break;if(e.isFile()&&e.name.endsWith('.json')&&taskId(e.name.slice(0,-5))){try{files.push([e.name,fs.lstatSync(path.join(root,e.name)).mtimeMs]);}catch{}}}}finally{dir.closeSync();}
      return files.sort((a,b)=>b[1]-a[1]).slice(0,200).map(([f])=>read(f)).filter(Boolean).sort((a,b)=>clip(b.createdAt).localeCompare(clip(a.createdAt)));
    }catch{return null;}
  };
}
const route = r => r && typeof r.provider==='string' && r.provider && typeof r.model==='string' && r.model ? {provider:clip(r.provider,100),model:clip(r.model,150),reasoningEffort:clip(r.reasoningEffort,80)} : null;
export function shape(t){
  const request=t.request||{};
  const stopCode=id(t.stopCode)?t.stopCode:'';
  const failure=[stopCode&&'['+stopCode+']',clip(typeof t.error==='string'?t.error:t.error?.message,350)].filter(Boolean).join(' ');
  const delivery=t.targetSessionId||t.delivery==='existing'?'existing':t.delivery==='new'||t.replayVersion===1?'new':null;
  const requestedRoute=route(t), actualRoute=route(t.actualRoute);
  return {id:t.id,reviewOnly:t.reviewOnly===true,title:clip(t.title),text:t.reviewOnly===true?'':clip(request.task||t.prompt||t.task,6000),expected:t.reviewOnly===true?'':clip(request.expected,2000),status:t.status,
    child:id(t.childSessionId)?t.childSessionId:null,delivery,selectionReason:clip(t.selectionReason,240),target:id(t.targetSessionId)?t.targetSessionId:null,requestedRoute,actualRoute,
    createdAt:clip(t.createdAt,32),finishedAt:clip(t.finishedAt,32),receipt:Boolean(t.result||t.receiptSaved),failure,
    retryable:stopCode!=='context_overflow'&&t.replayVersion===1&&['failed','cancelled','timeout','interrupted'].includes(t.status)&&!!request.task&&!!requestedRoute&&!!delivery&&(delivery!=='existing'||id(t.targetSessionId)),
    cancellable:['queued','running'].includes(t.status)&&!t.stopRequested,stopRequested:!!t.stopRequested,reconcilable:t.status==='uncertain',
    failedStage:t.status==='failed'?(id(t.childSessionId)?'execution':'startup'):null};
}
