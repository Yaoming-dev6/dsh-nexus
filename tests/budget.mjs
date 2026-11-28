// P4 上下文预算的离线验收：用 stub 的 tokenMeter / compaction 驱动真实代码路径。
//   node tests/budget.mjs
//
// 验的是「顺序与次数」，不是压缩效果：
//   pre-step 只打标记 → idle 里 flush → measure 恰好 1 次 → compactNow 1 次 → 三道闸
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-budget-'));
process.env.DSH_HOME = join(TMP, 'home');
const profile = join(process.env.DSH_HOME, 'profiles', 'desktop');
process.env.DSH_PROFILE_DIR = profile;
mkdirSync(profile, { recursive: true });
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

const compactSuccess = { compactionId: 'fixture-tx', startSeq: 1, summarySeq: 2, endSeq: 4, summary: [], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 10 };
let attempt = async () => compactSuccess;

const calls = { compact: 0, measure: 0, order: [], registers: [] };
const toolDefs = new Map();
let pressure = { pressureTokens: 0, contextWindow: 1000 };

function makeCtx() {
  const handlers = new Map();
  const services = {
    profileContext: { dir: profile },
    nexusSessionMode:{get:()=>({enabled:true,sinceSeq:0})},
    tokenMeter: {
      contextPressure: () => {
        calls.order.push('readPressure');
        return { ...pressure };
      },
      measure: () => { calls.measure += 1; calls.order.push('measure'); return { totalTokens: pressure.pressureTokens }; },
    },
    compaction: {
      compactNow: async () => { calls.compact += 1; calls.order.push('compactNow'); return attempt(); },
    },
    systemPrompt: { context: () => () => {} },
    connection: { fetch: { register: (r) => { calls.registers.push(r.path); } } },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    workspaceRegistry: { list: () => [] },
    sessionQuery: { readSession: async () => null },
    sessionController: { create: async () => ({}) },
    sessionTitle: { rename: () => {} },
    workingDirectory: { get: () => ({ path: TMP }) },
    logger: { info() {}, warn() {}, error() {} },
  };
  const ctx = {
    get: (n) => services[n],
    logger: services.logger,
    tools: { register: (d) => { toolDefs.set(d.name, d); return () => {}; }, execute: async () => ({ results: [] }), guard: () => () => {} },
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
    inject: (deps, cb) => { try { const scope = { __inject_cb: true }; for (const n of deps || []) scope[n] = services[n]; cb(scope); } catch { /* ignore */ } return () => {}; },
    effect: (fn) => { const d = fn(); return () => {}; },
    provide: () => {},
    __handlers: handlers,
    __services: services,
  };
  return ctx;
}

writeFileSync(join(profile, 'nexus.config.json'), JSON.stringify({
  delegate: { enabled: false }, // 本桩只驱动 memory 的 pre-step，不模拟其他插件的瀑布链。
  memory: { budget: { enabled: true, thresholdRatio: 0.8, compactRatio: 0.92, reservedCompletionTokens: 0, headroomTokens: 0, cooldownMinutes: 30, maxPerDay: 4 } },
}), 'utf8');

const {mountMemory}=await imp('lib/memory/mount.js'),{loadConfig}=await imp('lib/config.js');
const ctx=makeCtx(),config=loadConfig(profile).value,memory=mountMemory(ctx,config);
const state={config,modules:{memory}};
const pre = ctx.__handlers.get('agent/pre-step');
const idle = ctx.__handlers.get('agent/status');
ok('P4 装配成功', Boolean(pre && idle && memory.runtime), JSON.stringify(state.warnings));

const session = { id: 'session-budget-test', seq: 10, header: { cwd: TMP }, requestContext:()=>({provider:'deepseek-official',model:'deepseek-flash'}),snapshotEvents: () => [] };
const agent = { session, status: 'running' };

async function runPre() {
  let called = false;
  await pre({ agent, messages: [], step: 1, signal: { aborted: false } }, () => { called = true; return { status: 'continue' }; });
  return called;
}

// 1) 首步空压力：不标记、不压缩（P4-3）
pressure = { };
await runPre();
await idle({ agent, status: 'idle' });
ok('P4-3 首步空压力不压也不崩', calls.compact === 0, 'compact=' + calls.compact);

// 2) 压力 85%（≥0.8 阈值、<0.92 压缩比）：只打标记，不压缩（P4-4 前半）
pressure = { pressureTokens: 850, contextWindow: 1000 };
await runPre();
ok('P4-4 pre-step 里不做压缩', calls.compact === 0, 'compact=' + calls.compact);

// idle 结算：没到 compactRatio 0.92 → 闸门 below-ratio
await idle({ agent, status: 'idle' });
ok('P4 未到 0.92 不压缩', calls.compact === 0, 'compact=' + calls.compact);

// 3) 压力 95%：这次 idle 应该真压，且 measure 恰好 1 次
pressure = { pressureTokens: 950, contextWindow: 1000 };
await runPre();
calls.order.length = 0;
await idle({ agent, status: 'idle' });
ok('P4-4 压缩发生在 idle 里', calls.compact === 1, 'compact=' + calls.compact);
ok('P4-2 measure 恰好 1 次', calls.measure === 1, 'measure=' + calls.measure);
ok('P4-5 顺序：measure → compactNow', JSON.stringify(calls.order.filter((x) => x !== 'readPressure')) === JSON.stringify(['measure', 'compactNow']), calls.order.join('>'));

// 4) 30 分钟冷却：再来一次，应被 cooldown 拦下（P4-6）
pressure = { pressureTokens: 950, contextWindow: 1000 };
await runPre();
await idle({ agent, status: 'idle' });
ok('P4-6 冷却闸生效', calls.compact === 1, 'compact=' + calls.compact);

// 5) 账本里有 before/after 与 result（P4-7/8）
const wsMem = join(memory.runtime.rootFor(session),'state','events.jsonl');
ok('P4-7 压缩账本已写', existsSync(wsMem) && readFileSync(wsMem, 'utf8').includes('"kind":"compact"'), wsMem);
if (existsSync(wsMem)) {
  const line = readFileSync(wsMem, 'utf8').split(/\r?\n/).filter((l) => l.includes('"kind":"compact"') && l.includes('"result":"ok"')).pop();
  ok('P4-8 账本有 before/after/result', Boolean(line) && /pressureBefore/.test(line) && /pressureAfter/.test(line), line || '');
}

// 6) 同一个会话动态改路由。窗口来自 meter，上限来自匹配路由的 durable header。
const rt = state.modules.memory.runtime;
const budget = state.config.memory.budget;
Object.assign(budget, { reservedCompletionTokens: 256000, headroomTokens: 65536 });
let route, call;
const switched = { ...session, id: 'switch', requestContext: () => route, requestHeader: () => ({ config: call }) };
for (const [provider, model, w, maxTokens, reserve, margin] of [
  ['deepseek-official', 'deepseek-flash', 1048576, 300000, 256000, 65536],
  ['openai-codex', 'gpt-6.2-sol', 500000, 32000, 32000, 31250],
  ['openai-codex', 'gpt-6.2-astra', 272000, 256000, 68000, 17000],
  ['openai-codex', 'gpt-6.2-astra', 272000, undefined, 68000, 17000],
]) {
  route = { provider, model, contextWindow: w }; call = { provider, model, maxTokens };
  const input = w - reserve - margin, mark = Math.ceil(input * 0.8), compact = Math.ceil(input * 0.92);
  pressure = { contextWindow: w, pressureTokens: mark - 1 };
  rt.markPressure(switched);
  const shown = rt.statsFor(switched).pressure;
  ok(`${model} 显示当前窗口、有效预留及两道绝对门槛`, shown.window === w && shown.reservedCompletionTokens === reserve && shown.headroomTokens === margin && shown.markThreshold === mark && shown.compactThreshold === compact && shown.threshold === mark);
  ok(`${model} 标记前 1 token 不打标`, !rt.pendingCompact.has(switched.id));
  pressure.pressureTokens = mark; rt.markPressure(switched);
  ok(`${model} 标记边界命中但不能压缩`, rt.pendingCompact.has(switched.id) && rt.gate(switched.id, rt.readPressure(switched)).reason === 'below-compact-threshold');
  pressure.pressureTokens = compact - 1; rt.markPressure(switched);
  ok(`${model} 压缩前 1 token 不警告不压`, !rt.anchorsFor(switched).text.includes('⚠') && !rt.gate(switched.id, rt.readPressure(switched)).ok);
  pressure.pressureTokens++; rt.markPressure(switched);
  ok(`${model} 压缩边界与锚点提示一致`, rt.anchorsFor(switched).text.includes('⚠') && rt.gate(switched.id, rt.readPressure(switched)).ok);
}
const statsTool = toolDefs.get('nexus_memory_stats');
const displayed = await statsTool.execute({}, { session: switched });
const rendered = statsTool.output.render({}, displayed)[0].text;
ok('工具文本展示运行时同一绝对标记/压缩门槛', rendered.includes(`标记 ≥ ${displayed.pressure.markThreshold}`) && rendered.includes(`空闲压缩 ≥ ${displayed.pressure.compactThreshold}`));
call = { provider: route.provider, model: 'previous-route', maxTokens: 1 };
ok('旧路由的输出 cap 不会跨模型套用', rt.readPressure(switched).outputCap === null && rt.readPressure(switched).reservedCompletionTokens === 68000);
pressure.projectedTokens = 0;
ok('已有标记后压力回落，idle 重新采样不误压', (await rt.compact({ session: switched }, switched.id)).reason === 'below-compact-threshold');
pressure = { contextWindow: NaN, pressureTokens: 50000 }; rt.markPressure(switched);
ok('窗口失效撤销标记与陈旧展示', !rt.pendingCompact.has(switched.id) && rt.statsFor(switched).pressure.estimatedWindow && rt.statsFor(switched).pressure.contextWindow===400000);

// 7) 三种结算 + 未知返回值 + 重入。控制时钟，不 sleep，独立于成功限额的短退避。
pressure = { contextWindow: 1000, pressureTokens: 999 };
const retry = { session: { ...session, id: 'retry' } };
const settle = () => rt.compact(retry, retry.session.id);
Object.assign(budget, { maxPerDay: 1, cooldownMinutes: 30 });
const clock = Date.now; let now = clock(); Date.now = () => now;
try {
  attempt = async () => null;
  const c0 = calls.compact, s0 = rt.stats.compactions;
  ok('宿主 null 单记 noop', (await settle()).result === 'noop' && rt.stats.compactNoops === 1 && rt.stats.compactions === s0);
  ok('noop 有独立退避', (await settle()).reason === 'retry-backoff' && calls.compact === c0 + 1);
  now += 60000;
  attempt = async () => { throw new Error('fixture cancelled'); };
  ok('宿主抛错只记失败', (await settle()).result === 'error' && rt.stats.compactFailures === 1 && rt.stats.compactions === s0);
  ok('失败有独立退避，不耗成功冷却/日限额', (await settle()).reason === 'retry-backoff' && rt.compactState.get('retry').count === 0 && rt.compactState.get('retry').lastAt === null);
  now += 120000;
  attempt = async () => undefined;
  ok('损坏返回值不是成功', (await settle()).result === 'error' && rt.stats.compactFailures === 2);
  now += 240000;
  let finish;
  attempt = () => new Promise(resolve => { finish = resolve; });
  const running = settle();
  ok('并发 idle 不会并发调两次宿主', (await settle()).reason === 'in-flight' && calls.compact === c0 + 4);
  finish(compactSuccess);
  ok('退避期后可成功，额度只扣一次', (await running).result === 'ok' && rt.stats.compactions === s0 + 1 && rt.compactState.get('retry').count === 1);
  ok('成功日限额与实际尝试数分别记账', (await settle()).reason === 'daily-cap' && rt.stats.compactAttempts === calls.compact);
  const results = readFileSync(join(rt.rootFor(retry.session),'state','events.jsonl'),'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(x => x.sessionId === 'retry' && x.kind === 'compact' && x.result !== 'skipped').map(x => x.result);
  ok('账本三态与宿主尝试一一对应', results.join(',') === 'noop,error,error,ok');
} finally { Date.now = clock; }

// A root service must not override a preset-local compaction selection.
{
  const original=calls.compact;const child={session:{...session,id:'scoped'},ctx:{get:()=>undefined}};
  ok('隔离 preset 无 compaction 不回退全局引擎',(await rt.compact(child,child.session.id)).result==='no-service' && calls.compact===original);
  child.ctx.get=()=>({config:{auto:true},compactNow(){throw Error('host owns auto');}});
  ok('宿主自动压缩拥有该会话时不再手动二次触发',(await rt.compact(child,child.session.id)).reason==='host-auto' && calls.compact===original);
}
{
 const r={session:{...session,id:'session-nexus-review-fixture'}};const snap={...rt.stats};const count=calls.order.length;
 ctx.__handlers.get('session/event')(r.session,{type:'user/message',seq:10,data:{role:'user'}});await pre({agent:r},()=>true);await idle({agent:r,status:'idle'});
 ok('独立审核会话不采集记忆或触发压力/压缩',rt.stats.steps===snap.steps&&rt.stats.compactAttempts===snap.compactAttempts&&calls.order.length===count);
}
// UI registration is exercised in panel-api/render and host acceptance, not this memory-only fixture.
if(dirname(TMP)!==tmpdir() || !TMP.includes('nexus-budget-'))throw Error('unexpected temp');
rmSync(TMP, { recursive: true, force: true });
console.log(`\nbudget: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
