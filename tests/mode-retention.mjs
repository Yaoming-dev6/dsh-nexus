// Historical design counterexample: backend absence is NOT permission to delete. No live profile access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
if(!process.versions.electron||!process.env.DSH_INSTALL_DIR){console.log('SKIP real persistence visibility: run packaged Electron as Node');process.exit(0);}
const req=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json')),version=req('./package.json').version,expected=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).engines.dsh;
if(version!==expected){console.log('SKIP persistence visibility: host contract differs ('+version+')');process.exit(0);}
const {Context}=req('@deepseek-ai/cordis'),sessions=req('@deepseek-ai/dsh-session'),jsonl=req('@deepseek-ai/dsh-session-persistence-jsonl');
const base=fs.realpathSync(os.tmpdir()),temp=fs.mkdtempSync(path.join(base,'nexus-retention-'));const roots=[],handles=[];
const from=async store=>{const c=new Context();roots.push(c);await c.plugin(sessions.default);await c.plugin(jsonl,{root:path.join(temp,store),compression:'none'});assert.ok(c.get('sessionPersistence'));return c;};
try{
 const a=await from('A'),b=await from('A'),c=await from('B');const store=x=>x.get('sessionPersistence');
 const id='session-'+randomUUID(),header=sessions.Session.create(id,undefined,{...sessions.Session.create(id).header,cwd:temp}).header;const w=await store(a).create(header);handles.push(w);
 assert.equal((await store(a).stat(id)).header.createdAt,header.createdAt);assert.equal(await store(b).stat(id),undefined);assert.deepEqual(await store(b).list(),[]);
 await w.flush();assert.equal((await store(b).stat(id)).header.createdAt,header.createdAt);await w.close();
 assert.equal(await store(c).stat(id),undefined);assert.deepEqual(await store(c).list(),[]);assert.equal((await store(b).stat(id)).header.createdAt,header.createdAt);assert.equal(typeof store(b).delete,'undefined');
 console.log('PASS real '+version+' JSONL: same-root peer stat/list empty before owner flush, visible after flush; wrong-root peer empty while original remains durable. No delete operation.');
}finally{try{for(const h of handles.reverse())await h.close();for(const c of roots.reverse())await c.fiber.dispose();}finally{if(path.dirname(temp)!==base||!path.basename(temp).startsWith('nexus-retention-'))throw Error('unsafe temporary cleanup');fs.rmSync(temp,{recursive:true,force:true});}}
