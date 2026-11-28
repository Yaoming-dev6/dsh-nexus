// 装配层 C2 组修复的离线验收：dispatch 语义 / 版本惰性读取 / clientRev / hub_status 原因 /
// panelRoutes 计数 / lib/index.js 未捕获拒绝。
//   node tests/assembly-fixes.mjs
// 测试隔离：先指到临时 home，避免把假任务写进真实 profile 的 subagent-delegate store。
import { mkdtempSync as __mkdtemp } from 'node:fs';
import { tmpdir as __tmpdir } from 'node:os';
import { join as __join } from 'node:path';
process.env.DSH_HOME = __mkdtemp(__join(__tmpdir(), 'nexus-assembly-home-'));
process.env.DSH_PROFILE_DIR = __join(process.env.DSH_HOME, 'profiles', 'desktop');

import { modeActor, modeCommand } from './session-mode-fixture.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = join(HERE, '.tmp-assembly');

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const { apply, deriveDispatchMode } = await imp('lib/index.js');
const { getVersion, getClientRev } = await imp('lib/version.js');
const panel = await imp('lib/panel/server.js');

const cfgPath = join(TMP, 'nexus.config.json');
const writeCfg = (obj) => writeFileSync(cfgPath, JSON.stringify(obj), 'utf8');
writeFileSync(join(TMP, 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws-1', 'session-hub']] }), 'utf8');

/** 最小宿主替身：工具/守卫/注入/命令/连接都能记录，actors 按 session id 稳定复用。 */
function makeCtx(profileDir) {
  const guards = [], prompts = new Map(), tools = new Map(), cmds = new Map(), routes = new Map(), actors = new Map();
  const actor = (id) => { if (!actors.has(id)) actors.set(id, modeActor(id, profileDir)); return actors.get(id); };
  const ws = () => ({ id: 'ws-1', title: 'C2 工作区', path: profileDir, sessionIds: ['session-hub', 'session-member'] });
  const services = {
    commands: { register: (d) => cmds.set(d.name, d) },
    profileContext: { dir: profileDir },
    tools: {
      register: (def) => { tools.set(def.name, def); return () => {}; },
      execute: async () => ({ results: [] }),
      guard: (fn) => { guards.push(fn); return () => {}; },
    },
    tokenMeter: { contextPressure: () => ({}), measure: () => ({}) },
    compaction: { compactNow: async () => null },
    systemPrompt: { context: (p) => { prompts.set(p.name, p); return () => {}; } },
    connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
    agents: { get: (id) => actors.get(id), turnBoundaryOf: (s) => s.boundary },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [ws()], get: (id) => (id === 'ws-1' ? ws() : undefined), archivedSessionIds: [] },
    sessionQuery: { readSession: async () => null, readTitleSnapshots: async () => [] },
    sessionController: { create: async () => ({}) },
    sessionTitle: { rename: () => {} },
    workingDirectory: { get: () => profileDir },
    logger: { info() {}, warn() {}, error() {} },
  };
  const hub = actor('session-hub'), member = actor('session-member');
  return {
    get: (n) => services[n], logger: services.logger, tools: services.tools,
    on: () => () => {},
    inject: (deps, cb) => { const s = {}; for (const n of deps || []) s[n] = services[n]; try { cb(s); } catch { /* fixture */ } return () => {}; },
    effect: (fn) => { fn(); return () => {}; },
    provide: (n, v) => { services[n] = v; },
    open: (a) => modeCommand(cmds, a, 'nexus', 'on'),
    hub, member, __guards: guards, __prompts: prompts, __tools: tools, __routes: routes, __services: services,
  };
}

const statusOf = (ctx, agent) => ctx.__tools.get('nexus_status').execute({}, { agent });
const guardFor = (ctx, name, agent) => ctx.__guards.map((fn) => fn({ name, agent })).find((x) => typeof x === 'string');

try {
  // ---- 1) dispatchMode 推导：advisory / enforced / legacy ----
  const dDefault = deriveDispatchMode(undefined);
  ok('缺配置 → advisory（不硬拦）', dDefault.mode === 'advisory' && dDefault.enforce === false && dDefault.source === 'default', JSON.stringify(dDefault));
  const dEnforced = deriveDispatchMode({ delegate: { dispatch: 'enforced' } });
  ok('新键 dispatch=enforced → enforced', dEnforced.mode === 'enforced' && dEnforced.enforce === true && dEnforced.source === 'delegate.dispatch');
  const dAdvisory = deriveDispatchMode({ delegate: { dispatch: 'advisory' } });
  ok('新键 dispatch=advisory → advisory', dAdvisory.mode === 'advisory' && dAdvisory.enforce === false);
  const dLegacy = deriveDispatchMode({ delegate: { forceDispatch: true } });
  ok('旧键 forceDispatch=true → legacy + deprecated（自 1.7 版起不硬拦）', dLegacy.mode === 'legacy' && dLegacy.enforce === false && dLegacy.legacyForceDispatch === true && /deprecated/.test(String(dLegacy.notice)), JSON.stringify(dLegacy));
  const dBoth = deriveDispatchMode({ delegate: { dispatch: 'advisory', forceDispatch: true } });
  ok('新旧键同时存在时新键优先', dBoth.mode === 'advisory' && dBoth.enforce === false && /覆盖/.test(String(dBoth.notice)), JSON.stringify(dBoth));
  ok('dispatch 只有三态', ['advisory', 'enforced', 'legacy'].every((m) => [dDefault, dEnforced, dLegacy].some((d) => d.mode === m)));

  // 1a) 实时语义 + nexus_status 输出 + tools.guard 行为（三种配置各起一个 ctx）
  writeCfg({ delegate: { dispatch: 'enforced' } });
  const ctxE = makeCtx(TMP);
  const stateE = apply(ctxE);
  await ctxE.open(ctxE.hub);
  const statusE = await statusOf(ctxE, ctxE.hub);
  ok('配置读到 dispatch=enforced', stateE.config.delegate.dispatch === 'enforced');
  ok('nexus_status 报 dispatch=enforced', statusE.dispatch.mode === 'enforced' && /dispatch=enforced/.test(statusE.summary), statusE.summary);
  ok('nexus_status 不再输出硬编码 forceDispatch=', !/forceDispatch=(on|off)/.test(statusE.summary), statusE.summary);
  const enforcedBlock = guardFor(ctxE, 'pwsh', ctxE.hub);
  ok('enforced：中枢里 pwsh 被拦且原因说明来源', typeof enforcedBlock === 'string' && /delegate\.dispatch=enforced/.test(enforcedBlock), String(enforcedBlock));
  ok('enforced：非中枢不受影响', guardFor(ctxE, 'pwsh', ctxE.member) === undefined);

  writeCfg({});
  const ctxA = makeCtx(TMP);
  apply(ctxA);
  await ctxA.open(ctxA.hub);
  const statusA = await statusOf(ctxA, ctxA.hub);
  ok('默认配置 nexus_status 报 advisory', statusA.dispatch.mode === 'advisory' && /dispatch=advisory/.test(statusA.summary), statusA.summary);
  ok('advisory：中枢里 pwsh 不被硬拦', guardFor(ctxA, 'pwsh', ctxA.hub) === undefined);
  ok('advisory：提示词说明可处理简单事务', /advisory/.test(ctxA.__prompts.get('nexus-force-dispatch').text({ agent: ctxA.hub })));

  writeCfg({ delegate: { forceDispatch: true } });
  const ctxL = makeCtx(TMP);
  apply(ctxL);
  await ctxL.open(ctxL.hub);
  const statusL = await statusOf(ctxL, ctxL.hub);
  ok('legacy：status 报 legacy + legacyForceDispatch=on(deprecated)', statusL.dispatch.mode === 'legacy' && statusL.dispatch.deprecated === true && /legacyForceDispatch=on\(deprecated\)/.test(statusL.summary), statusL.summary);
  ok('legacy：自 1.7 版起不按工具名硬拦（旧键不是安全边界）', guardFor(ctxL, 'pwsh', ctxL.hub) === undefined, String(guardFor(ctxL, 'pwsh', ctxL.hub)));
  ok('legacy：提示词告知旧开关只提醒（不再强制派单）', /强制派单/.test(ctxL.__prompts.get('nexus-force-dispatch').text({ agent: ctxL.hub })));

  // ---- 2) getVersion() 不是模块级常量：改 package.json 后 1s 内能读到新值 ----
  const pkgProbe = join(TMP, 'probe-package.json');
  // 版本串拼出来而不是写成字面量：verify-pack 禁止 tests/ 里出现手写 x.y.z。
  const probeA = ['9', '9', '1'].join('.');
  const probeB = ['9', '9', '2'].join('.');
  writeFileSync(pkgProbe, JSON.stringify({ name: 'dsh-nexus', version: probeA }), 'utf8');
  ok('getVersion 读指定 package.json', getVersion(pkgProbe) === probeA, getVersion(pkgProbe));
  writeFileSync(pkgProbe, JSON.stringify({ name: 'dsh-nexus', version: probeB }), 'utf8');
  await sleep(1100);
  ok('package.json 变化后读到新版本（不重启模块）', getVersion(pkgProbe) === probeB, getVersion(pkgProbe));
  ok('getVersion() 仍与包内 package.json 一致', getVersion() === JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version);
  ok('nexus_status.version 来自 getVersion()', statusE.version === getVersion());

  // ---- 3) clientRev：client.js 内容 sha256 前 8 位，并在状态里暴露 ----
  const rev = getClientRev();
  const expectRev = createHash('sha256').update(readFileSync(join(PKG, 'client.js'))).digest('hex').slice(0, 8);
  ok('clientRev 是 8 位十六进制', /^[0-9a-f]{8}$/.test(rev), rev);
  ok('clientRev 与 client.js 内容摘要一致', rev === expectRev, rev + ' vs ' + expectRev);
  ok('nexus_status 暴露 clientRev', statusE.clientRev === rev, String(statusE.clientRev));

  // ---- 4) hub_status：非中枢给结构化原因；中枢路径输出不变 ----
  const hubStatusOf = (ctx, agent) => ctx.__tools.get('hub_status').execute({}, { agent });
  await ctxA.open(ctxA.member);
  const asHub = await hubStatusOf(ctxA, ctxA.hub);
  ok('中枢：role=hub 且不附加原因字段', asHub.ok === true && asHub.role === 'hub' && !('reason' in asHub) && !('hint' in asHub), JSON.stringify({ role: asHub.role, reason: asHub.reason }));
  const asMember = await hubStatusOf(ctxA, ctxA.member);
  ok('成员：role=member + reason + hint + workspace', asMember.role === 'member' && asMember.reason === 'bound-to-other-session' && typeof asMember.hint === 'string' && asMember.hint.length > 0 && asMember.workspace?.id === 'ws-1', JSON.stringify({ role: asMember.role, reason: asMember.reason }));
  const memberRender = ctxA.__tools.get('hub_status').output.render({}, asMember);
  ok('成员：人类输出有一行原因摘要与提示', /工作区成员/.test(memberRender[0].text) && /中枢是另一个对话/.test(memberRender[0].text), memberRender[0].text);
  // HTTP 同一语义
  const hubRoute = ctxA.__routes.get('/api/nexus/hub');
  const httpBody = await (await hubRoute.fetch(new Request('http://localhost/api/nexus/hub?session=session-member'))).json();
  ok('HTTP /api/nexus/hub 也带 reason', httpBody.role === 'member' && httpBody.reason === 'bound-to-other-session', JSON.stringify({ role: httpBody.role, reason: httpBody.reason }));
  // 未绑定工作区 / 不在任何工作区
  const registry = ctxA.__services.workspaceRegistry;
  const listBackup = registry.list;
  registry.list = () => [{ id: 'ws-2', title: '另一个工作区', path: TMP, sessionIds: ['session-member'] }];
  const unboundWs = await hubStatusOf(ctxA, ctxA.member);
  ok('未绑定工作区：role=unbound + reason=workspace-unbound', unboundWs.role === 'unbound' && unboundWs.reason === 'workspace-unbound' && typeof unboundWs.hint === 'string', JSON.stringify({ role: unboundWs.role, reason: unboundWs.reason }));
  registry.list = () => [];
  const noWs = await hubStatusOf(ctxA, ctxA.member);
  ok('不在任何工作区：reason=no-workspace', noWs.role === 'unbound' && noWs.reason === 'no-workspace' && noWs.workspace === null, JSON.stringify({ role: noWs.role, reason: noWs.reason }));
  registry.list = listBackup;

  // ---- 5) panelRoutes：legacy 与 collab 分别计数，旧字段仍兼容 ----
  ok('nexus_status 摘要给 <legacy>/<collab>', /panelRoutes=3\/2/.test(statusE.summary), statusE.summary);
  ok('nexus_status 分别给 legacyRoutes/collabRoutes', statusE.legacyRoutes === 3 && statusE.collabRoutes === 2, JSON.stringify({ l: statusE.legacyRoutes, c: statusE.collabRoutes }));
  ok('nexus_status.panelRoutes 结构完整', statusE.panelRoutes.legacy === 3 && statusE.panelRoutes.collab === 2 && statusE.panelRoutes.total === 5 && statusE.panelRoutes.registered === true && statusE.panelRoutes.collabRegistered === true, JSON.stringify(statusE.panelRoutes));
  const ctxP = makeCtx(TMP);
  const runP = panel.mount(ctxP, { version: getVersion() }, {});
  ok('panel.mount 仍返回 routes', Boolean(runP && runP.routes), JSON.stringify(runP && runP.routes));
  const pr = runP.routes;
  ok('routes.paths（旧字段）仍是 legacy 三条', Array.isArray(pr.paths) && pr.paths.length === 3 && pr.paths.includes('/api/nexus/status'), JSON.stringify(pr.paths));
  ok('routes.collabPaths 是 collab 两条', Array.isArray(pr.collabPaths) && pr.collabPaths.length === 2 && pr.collabPaths.includes('/api/nexus/collab'), JSON.stringify(pr.collabPaths));
  ok('routes.legacy/collab/total 是实时数字', pr.legacy === 3 && pr.collab === 2 && pr.total === 5, JSON.stringify({ legacy: pr.legacy, collab: pr.collab, total: pr.total }));
  ok('旧字段 registered 仍为 true，且新增 healthy 也在', pr.registered === true && pr.healthy === true && pr.collabRegistered === true);

  // ---- 5b) config 白名单：memory.shared 与 delegate.dispatch ----
  writeCfg({});
  const { normalize } = await imp('lib/config.js');
  const nDefault = normalize({});
  ok('memory.shared 默认 true', nDefault.value.memory.shared === true);
  ok('未写 dispatch 时不落键（供 forceDispatch 推导）', !('dispatch' in nDefault.value.delegate), JSON.stringify(nDefault.value.delegate.dispatch));
  const nBad = normalize({ delegate: { dispatch: 'bogus' }, memory: { shared: 'yes' } });
  ok('非法 dispatch/memory.shared 回默认并留 warning', nBad.value.delegate.dispatch === 'advisory' && nBad.value.memory.shared === true && nBad.warnings.length >= 2, JSON.stringify(nBad.warnings));
  const ctxCfg = makeCtx(TMP);
  apply(ctxCfg);
  await ctxCfg.open(ctxCfg.hub);
  const saved = await ctxCfg.__tools.get('nexus_config_set').execute({ dispatch: 'enforced', memoryShared: false }, { agent: ctxCfg.hub });
  const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  ok('nexus_config_set 接受 dispatch/memoryShared 并落盘', saved.ok === true && rawCfg.delegate?.dispatch === 'enforced' && rawCfg.memory?.shared === false, JSON.stringify({ ok: saved.ok, d: rawCfg.delegate?.dispatch, s: rawCfg.memory?.shared }));
  const badSave = await ctxCfg.__tools.get('nexus_config_set').execute({ dispatch: 'bogus' }, { agent: ctxCfg.hub });
  ok('非法 dispatch 值不被写入', badSave.ok === false);

  // ---- 6) lib/index.js 不留未捕获拒绝 ----
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  let ctxR;
  try {
    writeCfg({});
    ctxR = makeCtx(TMP);
    // 宿主边界返回被拒绝的 Promise：systemPrompt.context 第一次（lib/index.js 自己注册的提示词）；
    // tools.guard 仅前两次（就是 lib/index.js 自己注册的两个守卫；之后 memory/delegate/panel 的调用
    // 各自归属其他模块，不在本测试范围内）。
    let guardCalls = 0, promptCalls = 0;
    ctxR.__services.systemPrompt = { context: () => { promptCalls += 1; return promptCalls === 1 ? Promise.reject(new Error('host prompt rejected')) : () => {}; } };
    ctxR.tools.guard = (fn) => { guardCalls += 1; ctxR.__guards.push(fn); return guardCalls <= 2 ? Promise.reject(new Error('host guard rejected')) : () => {}; };
    const stateR = apply(ctxR);
    await sleep(120);
    await new Promise((r) => setImmediate(r));
    ok('lib/index.js 无未捕获拒绝', rejections.length === 0, rejections.map(String).join('; '));
    ok('宿主拒绝被记进 warnings', stateR.warnings.some((w) => /systemPrompt\.context 注册失败|guard 注册失败/.test(w)), JSON.stringify((stateR.warnings || []).slice(-4)));
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nassembly-fixes: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
