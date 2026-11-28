// Two fresh Cordis graphs; candidate mode service + shipped rc host, no UI, endpoint, adapter, or deployed profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mountSessionMode} from '../lib/session-mode.js';
if(!process.versions.electron||!process.env.DSH_INSTALL_DIR){console.log('SKIP mode journal restart: run packaged Electron as Node');process.exit(0);}
const req=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json')),version=req('./package.json').version,expected=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).engines.dsh;
if(version!==expected){console.log('SKIP mode journal restart: host contract differs ('+version+')');process.exit(0);}
const {Context}=req('@deepseek-ai/cordis'),host=n=>req('@deepseek-ai/dsh-'+n),{Session}=host('session');
const base=fs.realpathSync(os.tmpdir()),temp=fs.mkdtempSync(path.join(base,'nexus-mode-restart-')),profile=path.join(temp,'profile'),db=path.join(temp,'host-jsonl'),roots=[],handles=[],readers=[];
fs.mkdirSync(profile);const sid='session-'+randomUUID();let log,prior;
async function boot(){const ctx=new Context();roots.push(ctx);
 for(const n of ['session','session-projection','agent','llm','system-prompt','tools','commands'])await ctx.plugin(host(n).default??host(n));
 await ctx.plugin(host('session-persistence-jsonl'),{root:db,compression:'none'});await ctx.plugin(host('agent-loop').default);
 await ctx.plugin(inner=>{mountSessionMode(inner,{profileDir:profile,globalAllowed:()=>true});});return ctx;
}
const history=v=>(v.history||[]).map(x=>[x.revision,x.from,x.to,x.source,x.at]);
try{
 const first=await boot(),owner=await first.get('agents').create({sessionId:sid,meta:{cwd:temp}});handles.push(owner);const agent=first.get('agents').get(sid),mode=first.get('nexusSessionMode');assert.equal(mode.get(agent).enabled,false);
 const commands=first.get('commands');for(const line of ['/nexus-mode-ui on 0','/nexus off','/nexus on']){const out=await commands.execute(agent,line,[],AbortSignal.timeout(6000));assert.equal(out?.result.kind,'success',out?.result.text);}
 prior=mode.inspect(agent);assert.equal(prior.enabled,true);assert.deepEqual(history(prior).map(h=>h.slice(0,4)),[[1,'normal','nexus','ui'],[2,'nexus','normal','command'],[3,'normal','nexus','command']]);assert.ok(history(prior).every(h=>Number.isFinite(Date.parse(h[4]))));
 const fork=first.get('sessions').fork(agent.session);const copied=fork.snapshotEvents().filter(e=>e.type==='command/done');assert.ok(copied.length>=3&&copied.every(e=>!fork.isOwnSeq(e.seq)));assert.equal(mode.inspect(fork).enabled,false);assert.equal(history(mode.inspect(fork)).length,0);
 await first.get('sessions').flush(agent.session);await owner.dispose();handles.pop();await first.fiber.dispose();roots.pop();
 const second=await boot();assert.equal(second.get('sessions').get(sid),undefined);
 const reader=await second.get('sessionPersistence').open(sid,'read');readers.push(reader);log=await reader.read();const header=reader.header;
 const revived=Session.fromRestore(sid,log.events,header,reader.inheritedEventCount,log.eventState);
 const inspect=s=>second.get('nexusSessionMode').inspect(s);const actual=inspect(revived);
 assert.equal(actual.mode,'nexus',actual.warning);assert.deepEqual(history(actual),history(prior));assert.equal(actual.revision,3);assert.ok(!actual.artifacts?.modeFile);
 // A detached restore must not depend on the old Context's service caches, live registry or Nexus files.
 assert.deepEqual(fs.readdirSync(profile),[],'the mode service left separate profile state');
 const fresh=Session.create('session-'+randomUUID());assert.equal(inspect(fresh).enabled,false);
 const restored=(events)=>Session.fromRestore(sid,structuredClone(events),header,0,'detached');
 // A fresh session not seeing prior grants and invalid/missing first enable receipts must never turn on.
 const firstRun=log.events.find(e=>e.type==='command/run'),firstDone=log.events.find(e=>e.type==='command/done');assert.ok(firstRun&&firstDone);
 const prefix=log.events.slice(0,firstDone.seq);assert.equal(inspect(restored(prefix)).enabled,false,'truncated before first success');
 const damaged=structuredClone(log.events.slice(0,firstDone.seq+1));damaged[firstDone.seq].data.kind='error';assert.equal(inspect(restored(damaged)).enabled,false,'failed enable receipt');
 const incomplete={id:sid,header,seq:5,isOwnSeq:()=>true,snapshotEvents:()=>{throw Error('synthetic journal read failure');}};assert.equal(inspect(incomplete).enabled,false,'unreadable journal');
 assert.deepEqual(fs.readdirSync(profile),[]);assert.deepEqual(fs.readdirSync(temp).sort(),['host-jsonl','profile']);console.log('PASS host journal restart '+JSON.stringify({version,changes:history(actual).map(h=>h.slice(0,4)),restore:'fresh backend + read-only handle + detached Session',forkInheritedDone:copied.length,extraModeFiles:0,negativeCases:['new','truncated','failed','unreadable']}));
}finally{try{for(const h of readers)await h.close();for(const h of handles.reverse())await h.dispose();for(const c of roots.reverse())await c.fiber.dispose();}finally{if(path.dirname(temp)!==base||!path.basename(temp).startsWith('nexus-mode-restart-'))throw Error('unsafe temporary cleanup');fs.rmSync(temp,{recursive:true,force:true});}}
