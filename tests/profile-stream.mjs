// User-invoked local compatibility probe: load ONLY the specifically installed reasoning guard's pure generator.
// Never loads the profile or asks for a model. Optional --control baseline module for a before/after comparison.
import fs from 'node:fs';import path from 'node:path';import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';import assert from 'node:assert/strict';
import {evidence} from '../lib/delegate/evidence.js';
const profile=process.env.DSH_PROFILE_DIR;
if(!profile||!path.isAbsolute(profile))throw Error('Run with DSH_PROFILE_DIR pointing to the reviewed profile.');
const local=createRequire(path.join(profile,'package.json'));
const manifest=local.resolve('dsh-reasoning-only-guard/package.json'),meta=JSON.parse(fs.readFileSync(manifest,'utf8'));
const {createHash}=await import('node:crypto');const implementation=fs.readFileSync(local.resolve('dsh-reasoning-only-guard'));
if(meta.name!=='dsh-reasoning-only-guard'||createHash('sha256').update(implementation).digest('hex')!=='beb27d8e00b1c7b1aa44d01cf4c432e6d3f15d70e48d2e56f01a8e9418430f3f')throw Error('Unknown external guard implementation; review its source before running this optional probe.');
const {guardStream,DEFAULT_PLACEHOLDER}=await import(pathToFileURL(local.resolve('dsh-reasoning-only-guard')).href);
const t={parentSessionId:'session-owner',messageId:'m',prompt:'task',turn:1,startSeq:0,provider:'deepseek-official',model:'deepseek-flash'};
async function stream(blocks){const rows=[];async function* chunks(){for(const block of blocks)yield {type:'block-end',index:0,block};yield {type:'finish',reason:{kind:'stop'}};}
for await(const v of guardStream(chunks()))if(v.type==='block-end')rows.push(v.block);return rows;}
function log(last){const m={id:'m',role:'user',source:{kind:'agent-message',form:'relay',senderSessionId:t.parentSessionId},content:[{type:'text',text:t.prompt}]};const events=[['turn/start',{turn:1}],['user/message',m],['request/header',{header:{config:{provider:t.provider,model:t.model}}}],['assistant/message',{turn:1,step:1,message:{content:[{type:'text',text:'intermediate'}]}}],['assistant/message',{turn:1,step:2,message:{content:last}}],['turn/end',{turn:1,reason:{kind:'completed'}}]];return events.map(([type,data],seq)=>({type,data,seq}));}
const empty=log(await stream([{type:'reasoning',text:'internal'}])), valid=log(await stream([{type:'text',text:'verified output'}])),quoting=log(await stream([{type:'text',text:'quoted evidence: '+DEFAULT_PLACEHOLDER}]));
if(process.argv[2]==='--control'){const {evidence:prior}=await import(pathToFileURL(path.resolve(process.argv[3])).href);assert.equal(prior(t,empty).text,DEFAULT_PLACEHOLDER);console.log('CONTROL prior code credited the external placeholder as receipt text');}
const out=evidence(t,empty);assert.equal(out.text,'');assert.equal(evidence(t,valid).text,'verified output');assert.equal(evidence(t,quoting).text,'quoted evidence: '+DEFAULT_PLACEHOLDER);
console.log('profile-stream: 3/3 PASS (installed guardStream + candidate evidence; no adapter call)');
