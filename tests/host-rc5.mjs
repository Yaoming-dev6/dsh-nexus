// Optional: use the shipped rc.5 Cordis / Native executor in a fresh process and temporary profile.
// No deployment, remote credentials, adapter stream, or desktop connection. Run with the host Electron in Node mode.
import {createRequire} from 'node:module';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
if(!process.versions.electron||!process.env.DSH_INSTALL_DIR){console.log('host-rc5: SKIP (launch inside installed Electron using ELECTRON_RUN_AS_NODE=1 and DSH_INSTALL_DIR)');process.exit(0);}
const req=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json'));
const {Context}=req('@deepseek-ai/cordis'),{SystemPrompt}=req('@deepseek-ai/dsh-system-prompt'),{ToolsService,assertObjectJsonSchema}=req('@deepseek-ai/dsh-tools'),native=req('@deepseek-ai/dsh-tool-executor-native');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-host-'));process.env.DSH_HOME=temp;process.env.DSH_PROFILE_DIR=path.join(temp,'profiles','qa');fs.mkdirSync(process.env.DSH_PROFILE_DIR,{recursive:true});
const {apply,inject}=await import('../lib/index.js');const root=new Context();const profile=process.env.DSH_PROFILE_DIR;let n=0;
const ok=(cond,label)=>{assert.ok(cond,label);console.log('PASS',label);n++;};
try{
 // Use the shipped DeepSeek adapter's capability resolver and the real rc.5 LLM validator.
 // Configuration is local test data. No credentials, discovery or streaming are performed.
 const {DeepSeekAdapter}=req('@deepseek-ai/dsh-llm-deepseek');const {LlmRuntime}=req('@deepseek-ai/dsh-llm');
 const {preflight}=await import('../lib/delegate/routing.js');const route={provider:'deepseek-official',model:'deepseek-flash'};
 let thinking='enabled';const adapter=new DeepSeekAdapter({options:()=>({models:[{id:route.model}],maxTokens:8192,defaultContextWindow:131072,defaults:{thinking}}),resolveAuth:()=>{throw Error('no credentials in this test');}});
 const realLocal={ctx:{get:()=>({resolveCallConfig:async r=>LlmRuntime.prototype.resolveCallWithInfo.call({},r,await adapter.resolveModel(r.provider,r.model)).config})}};
 await preflight(realLocal,route);await preflight(realLocal,{...route,reasoningEffort:'off'});ok(true,'DeepSeek official/Flash Auto and Off pass actual local adapter metadata');
 await assert.rejects(()=>preflight(realLocal,{...route,reasoningEffort:'invalid-effort'}));thinking='disabled';await assert.rejects(()=>preflight(realLocal,{...route,reasoningEffort:'max'}));ok(true,'actual DeepSeek validator rejects invalid effort and thinking-disabled max');
 const h='session-'+randomUUID(),member='session-'+randomUUID(),wid='workspace-'+randomUUID();const workspace={id:wid,path:temp,sessionIds:[h,member]};fs.writeFileSync(path.join(profile,'nexus-hubs.v1.json'),JSON.stringify({v:1,entries:[[wid,h]]}));
 const {CommandRuntime}=req('@deepseek-ai/dsh-commands'),{Session,SESSION_FORMAT_VERSION}=req('@deepseek-ai/dsh-session');
 const newAgent=id=>({ctx:root,session:Session.create(id,[],{id,version:SESSION_FORMAT_VERSION,createdAt:Date.now(),cwd:temp,isSeeded:false},0),status:'idle'});
 const hub=newAgent(h),normal=newAgent(member),live=new Map([[h,hub],[member,normal]]);
 await root.plugin(ctx=>{ctx.provide('workingDirectory',{get:()=>temp,ensure:async()=>temp});ctx.provide('profileContext',{dir:profile});ctx.provide('workspaceRegistry',{list:()=>[workspace],get:()=>workspace,archivedSessionIds:[]});ctx.provide('agents',{get:id=>live.get(id),turnBoundaryOf:()=>({lastTurn:0,openTurnStartSeq:null})});ctx.provide('sessions',{get:id=>live.get(id)?.session,flush:async()=>{}});});
 await root.plugin(CommandRuntime);await root.plugin(SystemPrompt);await root.plugin(ToolsService);await root.plugin(native);let state;
 const fiber=root.plugin(Object.assign(ctx=>{state=apply(ctx);},{inject}));await fiber;
 ok(Boolean(state?.modules.delegate?.enabled)&&!state.modules.delegate.error,'delegate mounted');for(const k of ['memory','hub','panel','safety'])ok(state?.modules[k]?.enabled&&!state.modules[k].error,k+' mounted');
 const tools=root.get('tools');const defs=tools.definitions();ok(defs.some(t=>t.name==='subagent_delegate')&&defs.some(t=>t.name==='subagent_result'),'real tool registry contains dispatch and result');for(const t of defs)assertObjectJsonSchema(t.parameters);ok(defs.length>15,`rc.5 schema check (${defs.length} tools)`);
 const signal=new AbortController().signal;const cmd=(a,line)=>root.get('commands').execute(a,line,[],signal);const modes=root.get('nexusSessionMode');
 const before=fs.readdirSync(profile).sort();const original=await cmd(hub,'/nexus status');ok(original?.result.kind==='success'&&!modes.get(hub).enabled&&!modes.get(normal).enabled,'real command reads ordinary mode for two separate sessions');
 const mismatch=await cmd(normal,'/nexus on '+h);ok(mismatch?.result.kind==='error'&&!modes.get(hub).enabled,'real command rejects a foreign session argument');assert.deepEqual(fs.readdirSync(profile).sort(),before);ok(!fs.existsSync(path.join(temp,'.nexus')),'initial ordinary status does not create workspace artifacts');
 const enable=await cmd(hub,'/nexus on');ok(enable?.result.kind==='success'&&modes.get(hub).enabled&&!modes.get(normal).enabled,'ordinary hub opts in with its own native slash command');
 ok(hub.session.snapshotEvents().some(e=>e.type==='command/done')&&!hub.session.snapshotEvents().some(e=>e.type==='user/message'),'native command leaves host audit but no model prompt');
 const run=async(name,args={},agent,toolSet)=>{const r=await tools.execute({calls:[{type:'tool-call',id:'qa-'+randomUUID(),name,arguments:JSON.stringify(args)}],signal,agent,toolSet});return r.results[0].result;};
 const view=await run('nexus_status');ok(!view.isError&&view.value?.version===state.version,'native executor runs real nexus_status');
 const ctxFor=agent=>({agent,signal,modelSelection:{provider:'deepseek-official',model:'deepseek-flash'}});
 const admitted=await tools.resolve(ctxFor(hub));try {const start=await run('hub_plan',{op:'status'},hub,admitted);ok(!start.isError&&start.value?.ok&&start.value?.revision===0,'bound hub can use actual conditional tool');}finally{admitted.dispose();}
 const denied=await tools.resolve(ctxFor(normal));try{const v=await run('hub_plan',{op:'status'},normal,denied);ok(v.isError===true&&(v.error?.info?.code==='UNKNOWN_TOOL'||v.error?.message?.includes('普通模式'))&&!v.value?.ok,'ordinary chat cannot execute plan tool; rejects with an explicit reason');}finally{denied.dispose();}
 await fiber.dispose();ok(!tools.definitions().some(t=>t.name==='subagent_delegate'||t.name==='hub_plan'),'fiber disposal removes tools');
 console.log(`host-rc5: ${n}/${n} PASS`);
}finally{await root.fiber.dispose();if(path.dirname(path.resolve(temp))!==path.resolve(os.tmpdir())||!path.basename(temp).startsWith('nexus-host-'))throw Error('unexpected temp path');fs.rmSync(temp,{force:true,recursive:true});}
