// 中枢「强制派单」开关的离线验收（delegate.forceDispatch）
//   node tests/force-dispatch.mjs
// 测试隔离：先指到临时 home，避免把假任务写进真实 profile 的 subagent-delegate store
import { mkdtempSync as __mkdtemp } from 'node:fs';
import { tmpdir as __tmpdir } from 'node:os';
import { join as __join } from 'node:path';
process.env.DSH_HOME = __mkdtemp(__join(__tmpdir(), 'nexus-isolated-'));
process.env.DSH_PROFILE_DIR = __join(process.env.DSH_HOME, 'profiles', 'desktop');

import {modeActor,modeCommand} from './session-mode-fixture.mjs';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = join(HERE, '.tmp-force');
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const { apply } = await import(pathToFileURL(join(PKG, 'lib', 'index.js')).href);

function makeCtx(profileDir) {
  const guards = [], prompts = new Map();
  const tools = new Map();
  const cmds=new Map();const services = {
    commands:{register:d=>cmds.set(d.name,d)},
    profileContext: { dir: profileDir },
    tools: { register: (def) => { tools.set(def.name, def); return () => {}; }, execute: async () => ({ results: [] }), guard: (fn) => { guards.push(fn); return () => {}; } },
    tokenMeter: { contextPressure: () => ({}), measure: () => ({}) },
    compaction: { compactNow: async () => null },
    systemPrompt: { context: p => {prompts.set(p.name,p); return () => {}; } },
    connection: { fetch: { register: () => {} } },
    agents: { get: id=>id===hub.session.id?hub:undefined,turnBoundaryOf:s=>s.boundary },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: TMP, sessionIds: ['session-hub', 'session-other'] }], get: (id) => (id === 'ws-1' ? { id: 'ws-1', path: TMP, sessionIds: ['session-hub', 'session-other'] } : undefined) },
    sessionQuery: { readSession: async () => null, readTitleSnapshots: async () => [] },
    sessionController: { create: async () => ({}) },
    sessionTitle: { rename: () => {} },
    workingDirectory: { get: () => TMP },
    logger: { info() {}, warn() {}, error() {} },
  };
  return {
    get: (n) => services[n], logger: services.logger, tools: services.tools,
    on: () => () => {}, inject: (deps, cb) => { const s = {}; for (const n of deps || []) s[n] = services[n]; try { cb(s); } catch { /* ignore */ } return () => {}; },
    effect: (fn) => { const d = fn(); return () => {}; }, provide:(n,v)=>{services[n]=v;},open:()=>modeCommand(cmds,hub,'nexus','on'),
    __guards: guards, __prompts:prompts,
  };
}

const cfgPath = join(TMP, 'nexus.config.json');
const hubsPath = join(TMP, 'nexus-hubs.v1.json');
const writeCfg = (forceDispatch) => writeFileSync(cfgPath, JSON.stringify({ delegate: { forceDispatch } }), 'utf8');
const hub=modeActor('session-hub',TMP);
const other = { session: { id: 'session-other', header: { cwd: TMP } } };

writeFileSync(hubsPath, JSON.stringify({ v: 1, entries: [['ws-1', 'session-hub']] }), 'utf8');

// 1) 打开时的拦截矩阵
writeCfg(true);
{
  const ctx = makeCtx(TMP);
  const state = apply(ctx);await ctx.open();
  ok('配置读到 forceDispatch=true', Boolean(state && state.config && state.config.delegate.forceDispatch === true));
  const prompt = ctx.__prompts.get('nexus-force-dispatch');
  ok('强制模式只告知真实中枢',prompt.required && /subagent_advice/.test(prompt.text({agent:hub})) && prompt.text({agent:other})==='');
  ok('原生子会话优先执行者身份，即使绑定表陈旧',prompt.text({agent:{session:{...hub.session,header:{...hub.session.header,origin:'subagent'}}}})==='');
  ok('无会话上下文不注入',prompt.text({})==='');
  const g = ctx.__guards[0];
  ok('注册了 tools.guard', typeof g === 'function');
  if (typeof g === 'function') {
    ok('普通中枢 pwsh 不受旧强制键拦截', g({ name: 'pwsh', agent: hub }) === undefined);
    ok('普通中枢 write 不受旧强制键拦截', g({ name: 'write', agent: hub }) === undefined);
    ok('普通中枢 read 不受旧强制键拦截', g({ name: 'read', agent: hub }) === undefined);
    ok('中枢里 subagent_delegate 放行', g({ name: 'subagent_delegate', agent: hub }) === undefined);
    ok('中枢里 nexus_memory_search 放行', g({ name: 'nexus_memory_search', agent: hub }) === undefined);
    ok('中枢里 hub_status 放行', g({ name: 'hub_status', agent: hub }) === undefined);
    ok('非中枢里 pwsh 不受影响', g({ name: 'pwsh', agent: other }) === undefined);
  }
  const guardFor = (name, agent = hub) => ctx.__guards.map((fn) => fn({ name, agent })).find((x) => typeof x === 'string');
  for (const name of ['subagent_codex','subagent_claude_code','ralph','team_create']) ok('中枢拒绝未记账的 '+name,Boolean(guardFor(name)));
  ok('中枢原生 subagent 被拦（改走 subagent_delegate）', Boolean(guardFor('subagent')), String(guardFor('subagent')));
  ok('中枢原生 subagent_fork 被拦', Boolean(guardFor('subagent_fork')), String(guardFor('subagent_fork')));
  ok('中枢 workflow 被拦', Boolean(guardFor('workflow')), String(guardFor('workflow')));
  ok('中枢 subagent_delegate 不被原生 guard 误拦', !guardFor('subagent_delegate'), String(guardFor('subagent_delegate')));
  ok('非中枢原生 subagent 放行', !guardFor('subagent', other), String(guardFor('subagent', other)));
}

for (const kind of ['not-member','cwd-changed','archived']) {
  const ctx=makeCtx(TMP), registry=ctx.get('workspaceRegistry');
  if(kind==='archived')registry.archivedSessionIds=[hub.session.id];
  if(kind==='cwd-changed')ctx.get('workingDirectory').get=()=>HERE;
  if(kind==='not-member'){registry.list=()=>[];registry.get=()=>null;}
  apply(ctx);await ctx.open();ok('失效绑定不限制普通会话：'+kind,ctx.__prompts.get('nexus-force-dispatch').text({agent:hub})===''&&!ctx.__guards[0]({name:'read',agent:hub}));
}

for (const [kind,data] of [['permission/preset',{preset:'auto'}],['plan/mode',{active:true}]]) {
 const ctx=makeCtx(TMP);apply(ctx);await ctx.open();hub.session.append(kind,data);const a=hub;const check=(name,args={})=>ctx.__guards.some(g=>g({name,agent:a,arguments:args}));
 ok('宿主暂停派单不反复提示，保留只读核实 '+kind,ctx.__prompts.get('nexus-force-dispatch').text({agent:a}).includes('派单暂停')&&!check('read')&&!check('hub_plan',{op:'status'}));
 ok('暂停期间不写计划或项目、不用原生派单 '+kind,check('hub_plan',{op:'accept'})&&check('write')&&check('workflow'));
}
hub.session.append('permission/preset',{preset:'normal'});hub.session.append('plan/mode',{active:false});
// 1b) 显式允许原生工具时放行（可配置，不是硬编码死路）
{
  writeFileSync(cfgPath, JSON.stringify({ delegate: { forceDispatch: true, allowNativeOnHub: true } }), 'utf8');
  const ctx = makeCtx(TMP);
  apply(ctx);await ctx.open();
  const guardFor = (name) => ctx.__guards.map((fn) => fn({ name, agent: hub })).find((x) => typeof x === 'string');
  ok('allowNativeOnHub=true 放行原生 subagent', !guardFor('subagent'), String(guardFor('subagent')));
}

// 2) 即时生效：不重新 apply，只改配置文件
{
  writeCfg(false);
  const ctx = makeCtx(TMP);
  apply(ctx);await ctx.open();
  const g = ctx.__guards[0];
  ok('初始（false）不拦', g({ name: 'pwsh', agent: hub }) === undefined);

  writeCfg(true);
  await new Promise((r) => setTimeout(r, 1700));
  ok('改为旧 true 仍不按工具名硬拦', g({ name: 'pwsh', agent: hub }) === undefined);

  writeCfg(false);
  await new Promise((r) => setTimeout(r, 1700));
  ok('关掉后立刻放行（无需重载）', g({ name: 'pwsh', agent: hub }) === undefined);
}

// 禁用派单时不能继续锁住用户。
{
  writeFileSync(cfgPath,JSON.stringify({delegate:{enabled:false,forceDispatch:true}})); const ctx=makeCtx(TMP);apply(ctx);await ctx.open();
  ok('禁用 delegate 时中枢不再被强制拦截',!ctx.__guards[0]({name:'pwsh',agent:hub}) && !ctx.__prompts.get('nexus-force-dispatch').text({agent:hub}));
}
// 3) 没有绑定表：任何会话都不拦
{
  rmSync(hubsPath, { force: true });
  writeCfg(true);
  const ctx = makeCtx(TMP);
  apply(ctx);await ctx.open();
  const g = ctx.__guards[0];
  ok('没有中枢绑定时不拦任何人', !g || g({ name: 'pwsh', agent: hub }) === undefined);
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\nforce-dispatch: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
