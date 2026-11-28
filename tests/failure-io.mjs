// All mutation and deliberate child death stay inside one disposable temp directory.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {atomicWrite,appendText,recordFailure,recentFailures} from '../lib/io.js';
import {ledgerFor,ledgerHealth} from '../lib/ledger/index.js';
import {Store} from '../lib/memory/store.js';
import {preflightPluginDir} from '../lib/safety/core.js';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-failure-')), f=path.join(root,'state.json');
let count=0;const pass=s=>{console.log('PASS '+s);count++};
try {
  atomicWrite(f,'{"old":1}');
  assert.throws(()=>atomicWrite(f,'new data',{checkpoint(stage){if(stage==='partial')throw Object.assign(new Error('quota'),{code:'ENOSPC'})}}),{code:'ENOSPC'});
  assert.equal(fs.readFileSync(f,'utf8'),'{"old":1}'); assert.deepEqual(fs.readdirSync(root),['state.json']);pass('partial write exception leaves old bytes and no stage');
  const driver=`import {atomicWrite} from ${JSON.stringify(new URL('../lib/io.js',import.meta.url).href)};atomicWrite(process.argv[1], 'x'.repeat(50000), {checkpoint(s){if(s==='partial')process.kill(process.pid,'SIGKILL')}});`;
  const died=spawnSync(process.execPath,['--input-type=module','-e',driver,f],{stdio:'ignore'});
  assert.ok(died.signal||died.status!==0);assert.deepEqual(JSON.parse(fs.readFileSync(f)),{old:1});assert.ok(fs.readdirSync(root).some(n=>n.startsWith('.nexus-tmp-')));
  atomicWrite(f,'{"new":2}');assert.deepEqual(fs.readdirSync(root),['state.json']);pass('killed writer leaves recognizable orphan; next explicit write reaps dead PID');
  assert.throws(()=>atomicWrite(path.join(root,'..','not-owned'),'bad',{root}),{code:'OUTSIDE_ROOT'});
  if(process.platform==='win32') for(const bad of ['state.json:stream','CON','ambiguous.']) assert.throws(()=>atomicWrite(path.join(root,bad),'bad',{root}),{code:'UNSAFE_PATH'});
  const ext=path.join(root,'fixture-outside'),ws=path.join(root,'workspace');fs.mkdirSync(ext);fs.mkdirSync(ws);
  fs.symlinkSync(ext,path.join(ws,'.nexus'),'junction');
  const led=ledgerFor(ws,'one');assert.equal(led.appendTask({status:'queued',taskId:'T-junction'}),false);assert.deepEqual(fs.readdirSync(ext),[]);assert.equal(recentFailures().at(-1).reason,'UNSAFE_DIRECTORY');pass('junction in ledger ancestry cannot redirect writes or diagnostics');
  const other=path.join(root,'clean-workspace'),left=ledgerFor(other,'left'),right=ledgerFor(other,'right');assert.notEqual(left.dir,right.dir);assert.equal(ledgerFor(other),null);assert.deepEqual(right.tasks(),[]);assert.ok(!fs.existsSync(other));left.appendTask({status:'queued',taskId:'left-only'});assert.deepEqual(right.tasks(),[]);pass('read/ordinary ledger does not create files; two owners cannot mix history');
  // Exercise the original divergence: authoritative owner task uncertain, ledger remains running when commit is denied.
  // Appends now call open(...,'a') instead of rename(); inject the denial on that append open.
  const prefix='s'.repeat(165), a=prefix+'A',b=prefix+'B',owner=ledgerFor(other,a),neighbor=ledgerFor(other,b),tid='T-no-replay';
  owner.appendTask({taskId:tid,status:'running'},{force:true});const originalOpen=fs.openSync;let saved;
  try {fs.openSync=(file,flags,...rest)=>{if(file===owner.tasksFile&&String(flags).includes('a'))throw Object.assign(new Error('injected filesystem access denied'),{code:'EACCES'});return originalOpen(file,flags,...rest)};
    saved=owner.appendTask({taskId:tid,status:'uncertain',parent:b},{from:'running'}); // forged row ownership must have no effect
  } finally {fs.openSync=originalOpen;}
  assert.equal(saved,false);assert.equal(owner.tasks()[0].status,'running');const health=ledgerHealth(a,other);assert.equal(health.status,'degraded');assert.equal(health.authoritative,false);
  const evidence=health.failures[0];assert.equal(evidence.sessionId,a);assert.equal(evidence.reason,'EACCES');assert.equal(evidence.input,tid);assert.equal(evidence.step,'ledger.task.append');assert.match(evidence.impact,/uncertain/);assert.match(evidence.next,/不要.*重发/);
  assert.ok(!JSON.stringify(ledgerHealth(b,other)).includes(tid));assert.deepEqual(ledgerHealth(null,other).failures,[]);pass('owner sees task-specific EACCES/stale projection; other, near-prefix and missing owners see no evidence');
  const mem=path.join(root,'mem');fs.mkdirSync(mem);fs.writeFileSync(path.join(mem,'deep'),'sentinel');const store=new Store(mem).init();assert.throws(()=>store.addFacts([{id:'f1',status:'active',kind:'约定',topic:'fixture',what:'x',sessionId:'one'}]));assert.equal(store.activeFacts('one').length,0);assert.equal(fs.readFileSync(path.join(mem,'deep'),'utf8'),'sentinel');assert.equal(store.lastFailure.step,'memory.facts');pass('failed fact body creates neither indexed ghost nor positive write result');
  const diagnostics=path.join(root,'failures.jsonl');for(let i=0;i<90;i++)recordFailure({step:'fixture',input:'T-'+i,error:Object.assign(new Error('start'+'.'.repeat(3000)+'end'),{code:'FIXTURE_QUOTA'}),impact:'unchanged',next:'retry after checking quota',file:diagnostics});const rows=fs.readFileSync(diagnostics,'utf8').trim().split('\n').map(JSON.parse);const r=rows.at(-1);assert.equal(r.reason,'FIXTURE_QUOTA');assert.equal(r.input,'T-89');assert.ok(r.detail.includes('end')&&r.detail.includes('sha256:')&&r.impact&&r.step&&r.next);assert.ok(fs.statSync(diagnostics).size<=65536&&rows.length<90&&recentFailures().length===64);pass('diagnostics rotate complete records without losing reason code, input or impact');
  assert.ok(!recentFailures().some(r=>r.sessionId===a));assert.equal(ledgerHealth(a,other).failures[0].input,tid);
  fs.mkdirSync(neighbor.dir,{recursive:true});fs.copyFileSync(path.join(owner.dir,'failures.jsonl'),path.join(neighbor.dir,'failures.jsonl'));
  assert.equal(ledgerHealth(b,other).status,'no-recent-failure');assert.deepEqual(ledgerHealth(b,other).failures,[]);pass('owner durable failure survives ring eviction; misfiled records are never shown to another owner');
  const log=path.join(root,'old.jsonl');fs.writeFileSync(log,'{"valid":1}\n{bad');appendText(log,'{"new":2}\n');assert.equal(fs.readFileSync(log,'utf8'),'{"valid":1}\n{bad\n{"new":2}\n');pass('new JSONL records never concatenate with an old partial line');
  const pkg=path.join(root,'fixture');fs.mkdirSync(pkg);fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({main:'lib.js',dsh:{client:{}}}));fs.writeFileSync(path.join(pkg,'lib.js'),'export default 1;');fs.writeFileSync(path.join(pkg,'client.js'),'export {');const syntax=preflightPluginDir(pkg);assert.ok(syntax.checks.some(x=>x.id==='client.js.syntax'&&!x.ok));assert.ok(syntax.checks.some(x=>x.id==='lib.js.syntax'&&x.ok));pass('preflight rejects invalid actual root client.js without executing it');
  // Exercise the production package mount, not a mock of its module-isolation catch.
  const profile=path.join(root,'isolated-home','profiles','fixture');fs.mkdirSync(profile,{recursive:true});
  process.env.DSH_HOME=path.dirname(path.dirname(profile));process.env.DSH_PROFILE_DIR=profile;
  fs.mkdirSync(path.join(profile,'subagent-delegate'));fs.writeFileSync(path.join(profile,'subagent-delegate','tasks'),'broken module');
  const tree=p=>Object.fromEntries(fs.readdirSync(p,{withFileTypes:true}).map(e=>[e.name,e.isDirectory()?tree(path.join(p,e.name)):fs.readFileSync(path.join(p,e.name)).toString('hex')]));
  const before=tree(process.env.DSH_HOME),tools=new Map(),svc={profileContext:{dir:profile},connection:{fetch:{register(){}}},systemPrompt:{context(){}},tokenMeter:{},workspaceRegistry:{list:()=>[]}};
  const ctx={get:k=>svc[k],provide:(k,v)=>svc[k]=v,effect:fn=>fn(),on(){},logger:{info(){},warn(){}},tools:{register:d=>tools.set(d.name,d),guard(){}},inject:(keys,cb)=>cb(svc)};
  const {apply}=await import('../lib/index.js');const mounted=apply(ctx);assert.ok(mounted.modules.delegate.error);assert.equal(mounted.modules.memory.error,undefined);assert.ok(tools.has('nexus_memory_search')&&tools.has('nexus_status'));assert.deepEqual(tree(process.env.DSH_HOME),before);pass('production mount reports failed delegate and keeps unrelated tools; no profile or store changes');
  console.log(`failure-io: ${count}/${count} PASS`);
} finally { fs.rmSync(root,{recursive:true,force:true}); }
