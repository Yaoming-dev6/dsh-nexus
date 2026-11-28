// 装配冒烟测试：不需要宿主，验 P0 的八条判据里能在本地验的部分。
//   node tests/smoke.mjs
// 测试隔离：先指到临时 home，避免把假任务写进真实 profile 的 subagent-delegate store
import { mkdtempSync as __mkdtemp } from 'node:fs';
import { tmpdir as __tmpdir } from 'node:os';
import { join as __join } from 'node:path';
process.env.DSH_HOME = __mkdtemp(__join(__tmpdir(), 'nexus-isolated-'));
process.env.DSH_PROFILE_DIR = __join(process.env.DSH_HOME, 'profiles', 'desktop');

import {modeActor,modeCommand} from './session-mode-fixture.mjs';
import { readdirSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = join(HERE, 'tmp-smoke-profile');

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('PASS ' + name); }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
};

function makeCtx(profileDir) {
  const tools = new Map();
  const guards = [];
  const handlers = new Map();
  const actor=modeActor('session-smoke-'+Math.random().toString(36).slice(2),profileDir),cmds=new Map();
  const services = {
    commands:{register:d=>cmds.set(d.name,d)},
    profileContext: { dir: profileDir },
    tokenMeter: { contextPressure: () => ({}), measure: () => ({ totalTokens: 0 }) },
    compaction: { compactNow: async () => null },
    systemPrompt: { context: (c) => { (services.__anchors ||= []).push(c); if (c && c.order === 880) services.__anchor = c; return () => {}; } },
    connection: { fetch: { register: () => {} } },
    agents: { get: id=>id===actor.session.id?actor:undefined,turnBoundaryOf:s=>s.boundary },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [] },
    sessionQuery: { readSession: async () => null },
    sessionController: { create: async () => ({}) },
    sessionTitle: { rename: () => {} },
    workingDirectory: { get: () => ({ path: process.cwd() }) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };
  return {
    get: (n) => services[n],
    logger: services.logger,
    tools: {
      register: (def) => { tools.set(def.name, def); return () => {}; },
      execute: async () => ({ results: [] }),
      guard: (fn) => { guards.push(fn); return () => {}; },
    },
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
    inject: (deps, cb) => { try { const scope = { __inject_cb: true }; for (const n of deps || []) scope[n] = services[n]; cb(scope); } catch { /* ignore */ } return () => {}; },
    effect: (fn) => { const d = fn(); return () => { try { d?.(); } catch { /* ignore */ } }; },
    provide:(n,v)=>{services[n]=v;},
    actor,open:()=>modeCommand(cmds,actor,'nexus','on'),
    __tools: tools,
    __guards: guards,
    __handlers: handlers,
    __services: services,
  };
}

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const { apply, VERSION } = await import(pathToFileURL(join(PKG, 'lib/index.js')).href);

// 1) 配置文件不存在 → 用默认值照跑
{
  const ctx = makeCtx(TMP);
  const state = apply(ctx);
  ok('零意图挂载未创建配置、状态、任务目录',readdirSync(TMP).length===0,readdirSync(TMP).join(','));
  ok('版本来自 package.json', VERSION === JSON.parse((await import('node:fs')).readFileSync(join(PKG, 'package.json'), 'utf8')).version);
  ok('缺配置文件也能装起来', state && state.version === VERSION, JSON.stringify(state?.warnings || []));
  ok('状态里说明配置不存在', (state.warnings || []).some((w) => /不存在/.test(w)));
  ok('注册了 nexus_status', ctx.__tools.has('nexus_status'));
  ok('注册了 nexus_config_set', ctx.__tools.has('nexus_config_set'));
  ok('注册了记忆工具', ctx.__tools.has('nexus_memory_search') && ctx.__tools.has('nexus_fact_get'));
  ok('注册了派活工具', ctx.__tools.has('subagent_delegate'));
  ok('注册了守卫工具（带前缀）', [...ctx.__tools.keys()].some((n) => n.startsWith('nexus_safety_')),JSON.stringify(state.modules.safety));
  ok('每个工具都有 output', [...ctx.__tools.values()].every((t) => t.output && t.output.schema && typeof t.output.render === 'function'));
  ok('挂了 pre-step 且 prepend', ctx.__handlers.has('agent/pre-step'));
  ok('挂了 idle 收口', ctx.__handlers.has('agent/status'));
  ok('锚点注入了 systemPrompt.context', Boolean(ctx.__services.__anchor) && ctx.__services.__anchor.order === 880);
  const status = await ctx.__tools.get('nexus_status').execute({}, {});
  ok('nexus_status 报的版本 = package.json', status.version === VERSION);
}

// 2) 坏 JSON → 不崩，状态报 error
{
  writeFileSync(join(TMP, 'nexus.config.json'), '{ 坏掉', 'utf8');
  const ctx = makeCtx(TMP);
  let state;
  let threw = null;
  try { state = apply(ctx); } catch (e) { threw = e; }
  ok('坏 JSON 不抛异常', threw === null, threw && threw.message);
  ok('坏 JSON 用默认值继续', state && state.modules.delegate.enabled === true);
  const status = await ctx.__tools.get('nexus_status').execute({}, {});
  ok('状态里显示配置解析失败', /解析失败/.test(String(status.configError || '')));
}

// 3) 关掉 delegate → 派活工具消失，记忆工具仍在
{
  writeFileSync(join(TMP, 'nexus.config.json'), JSON.stringify({ delegate: { enabled: false } }), 'utf8');
  const ctx = makeCtx(TMP);
  apply(ctx);
  ok('关 delegate 后没有 subagent_delegate', !ctx.__tools.has('subagent_delegate'));
  ok('关 delegate 后记忆工具仍在', ctx.__tools.has('nexus_memory_search'));
}

// 4) 写配置：原子写 + 合法 JSON
{
  const ctx = makeCtx(TMP);
  apply(ctx);
  await ctx.open();const r = await ctx.__tools.get('nexus_config_set').execute({ memoryEnabled: false, notifyMode: 'failures' }, {agent:ctx.actor});
  ok('nexus_config_set 返回 ok', r.ok === true, JSON.stringify(r));
  const raw = JSON.parse((await import('node:fs')).readFileSync(join(TMP, 'nexus.config.json'), 'utf8'));
  ok('配置写回是合法 JSON', raw.memory.enabled === false);
  ok('没有 .tmp 残留', !existsSync(join(TMP, `nexus.config.json.tmp-${process.pid}`)));
}

// 5) 面板关闭 → panel 模块禁用，但其他模块照常
{
  writeFileSync(join(TMP, 'nexus.config.json'), JSON.stringify({ panel: { enabled: false } }), 'utf8');
  const ctx = makeCtx(TMP);
  const state = apply(ctx);
  ok('关面板不影响派活', state.modules.delegate.enabled === true && ctx.__tools.has('subagent_delegate'));
}

// 6) configFile 覆盖路径 + 保存时保留未知字段
{
  const custom = join(TMP, 'custom-config.json');
  writeFileSync(custom, JSON.stringify({ customTop: 'keep-me', delegate: { enabled: true, customField: 42 } }), 'utf8');
  const ctx = makeCtx(TMP);
  apply(ctx, { configFile: 'custom-config.json' });
  const status = await ctx.__tools.get('nexus_status').execute({}, {});
  ok('configFile 覆盖配置路径', status.configPath === custom, String(status.configPath));
  await ctx.open();const r = await ctx.__tools.get('nexus_config_set').execute({ memoryEnabled: false }, {agent:ctx.actor});
  ok('configFile 写回成功', r.ok === true, JSON.stringify(r));
  const raw = JSON.parse((await import('node:fs')).readFileSync(custom, 'utf8'));
  ok('保存保留未知顶层字段', raw.customTop === 'keep-me', JSON.stringify(raw.customTop));
  ok('保存保留未知 delegate 字段', raw.delegate && raw.delegate.customField === 42, JSON.stringify(raw.delegate));
  ok('保存仍写入已知字段', raw.memory && raw.memory.enabled === false, JSON.stringify(raw.memory));
}

// Invalid default pairs/billing fail visibly, without mounting a broken dispatcher or corrupting saved settings.
{
  writeFileSync(join(TMP,'nexus.config.json'),JSON.stringify({delegate:{defaultModel:'only-model'}}));const ctx=makeCtx(TMP);const st=apply(ctx);
  ok('故意破坏 delegate，不扩散到 memory/普通会话/状态',st.modules.memory.enabled&&!st.modules.memory.error&&!ctx.get('nexusSessionMode').get(ctx.actor).enabled&&(await ctx.__tools.get('nexus_status').execute({},{agent:ctx.actor})).ok);
  ok('残缺默认路由禁止静默继承',Boolean(st.modules.delegate.error) && !ctx.__tools.has('subagent_delegate'));
  await ctx.open();const cfg=ctx.__tools.get('nexus_config_set');const bad=await cfg.execute({defaultProvider:'deepseek-account',defaultModel:'deepseek-flash'},{agent:ctx.actor});ok('配置拒绝私人默认路由',bad.ok===false);
  const good=await cfg.execute({defaultProvider:'deepseek-official',defaultModel:'deepseek-flash',defaultReasoningEffort:''},{agent:ctx.actor});ok('允许保存成对的公司模型路由',good.ok===true);
}
rmSync(TMP, { recursive: true, force: true });
console.log(`\nsmoke: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
