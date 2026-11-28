// Release gate: work on a disposable copy, never mount or mutate the real profile.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {fileURLToPath} from 'node:url';import {spawnSync} from 'node:child_process';
const src=fileURLToPath(new URL('../',import.meta.url)),temp=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-qualification-')),cwd=path.join(temp,'candidate');
try {
 fs.cpSync(src,cwd,{recursive:true,filter:file=>!['.git','node_modules'].includes(path.basename(file))&&!path.basename(file).startsWith('.tmp')});
 const env={...process.env,DSH_HOME:path.join(temp,'home'),DSH_PROFILE_DIR:path.join(temp,'profile')};
 for(const [bin,entry,extra] of [[process.execPath,'tools/verify-pack.mjs',{}],[process.execPath,'tests/e2e.mjs',{}],...(env.DSH_NODE_EXECUTABLE&&env.DSH_INSTALL_DIR?['tests/host-rc5.mjs','tests/reviewer-role.mjs','tests/review-integration.mjs','tests/host-acceptance.mjs','tests/mode-retention.mjs','tests/host-mode-restart.mjs'].map(entry=>[env.DSH_NODE_EXECUTABLE,entry,{ELECTRON_RUN_AS_NODE:'1'}]):[])]){
   const r=spawnSync(bin,[entry],{cwd,env:{...env,...extra},encoding:'utf8',timeout:120000});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');if(r.error||r.status!==0)throw Error(`${entry}: ${r.error||r.status}`);
   if(extra.ELECTRON_RUN_AS_NODE==='1' && (!/\bPASS\b/.test(r.stdout)||/^SKIP/m.test(r.stdout)))throw Error(`${entry}: installed-host lane not qualified; inspect output (a SKIP is not a PASS)`);
 }
 if(!env.DSH_NODE_EXECUTABLE||!env.DSH_INSTALL_DIR)console.log('SKIP installed DSH runtime: set DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR to run optional Desktop integration.');
}finally{if(path.dirname(path.resolve(temp))!==path.resolve(os.tmpdir())||!path.basename(temp).startsWith('nexus-qualification-'))throw Error('unexpected temp path');fs.rmSync(temp,{force:true,recursive:true});}
