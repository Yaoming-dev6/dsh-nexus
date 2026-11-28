// 配置白名单验收：delegate.receiptMidTurn（回合内即时投递开关）以及更早引入的
// notifyHub / receiptMode / reconcileStaleMinutes 必须能写进 nexus.config.json、
// 不被 normalize 丢弃，并且能通过 nexus_config_set 保存。
//   node tests/receipt-midturn-config.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 测试隔离：先指到临时 home，避免把假配置/假任务写进真实 profile
const HOME = mkdtempSync(join(tmpdir(), 'nexus-config-iso-'));
process.env.DSH_HOME = HOME;
process.env.DSH_PROFILE_DIR = join(HOME, 'profiles', 'desktop');

import { modeActor, modeCommand } from './session-mode-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'nexus-config-'));

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const dir = (name) => { const p = join(ROOT, name); mkdirSync(p, { recursive: true }); return p; };
const writeCfg = (p, obj) => writeFileSync(join(p, 'nexus.config.json'), JSON.stringify(obj), 'utf8');
const readCfg = (p) => JSON.parse(readFileSync(join(p, 'nexus.config.json'), 'utf8'));

const cfg = await import(pathToFileURL(join(PKG, 'lib/config.js')).href);
const { apply } = await import(pathToFileURL(join(PKG, 'lib/index.js')).href);
const D = cfg.DEFAULTS.delegate;

// ---- 1) 默认值：四个键都在默认段，且 receiptMidTurn 默认 true ----
ok('默认段 receiptMidTurn === true', D.receiptMidTurn === true, String(D.receiptMidTurn));
ok('默认段含既有三键（notifyHub/receiptMode/reconcileStaleMinutes）',
  D.notifyHub === true && D.receiptMode === 'task' && D.reconcileStaleMinutes === 30,
  JSON.stringify({ notifyHub: D.notifyHub, receiptMode: D.receiptMode, reconcileStaleMinutes: D.reconcileStaleMinutes }));
const empty = dir('empty');
const emptyLoaded = cfg.loadConfig(empty);
ok('空 profile 读出 receiptMidTurn === true', emptyLoaded.value.delegate.receiptMidTurn === true, JSON.stringify(emptyLoaded.value.delegate.receiptMidTurn));
ok('空 profile 不产生 receiptMidTurn 相关 warning', !emptyLoaded.warnings.some((w) => w.includes('receiptMidTurn')), JSON.stringify(emptyLoaded.warnings));

// ---- 2) 写 false 不被丢弃 ----
const off = dir('off');
writeCfg(off, { delegate: { receiptMidTurn: false } });
const offLoaded = cfg.loadConfig(off);
ok('receiptMidTurn:false 归一化后仍是 false（白名单命中）', offLoaded.value.delegate.receiptMidTurn === false, JSON.stringify(offLoaded.value.delegate.receiptMidTurn));
ok('显式 false 不报 warning', !offLoaded.warnings.some((w) => w.includes('receiptMidTurn')), JSON.stringify(offLoaded.warnings));

// ---- 3) 四个键一起写都能保住 ----
const all = dir('all');
writeCfg(all, { delegate: { receiptMidTurn: false, notifyHub: false, receiptMode: 'message', reconcileStaleMinutes: 5 } });
const allLoaded = cfg.loadConfig(all);
ok('四键同时生效',
  allLoaded.value.delegate.receiptMidTurn === false && allLoaded.value.delegate.notifyHub === false
  && allLoaded.value.delegate.receiptMode === 'message' && allLoaded.value.delegate.reconcileStaleMinutes === 5,
  JSON.stringify({ ...allLoaded.value.delegate, dataDir: undefined }));

// ---- 4) 非法值回落默认值（true），并留下 warning ----
const bad = dir('bad');
writeCfg(bad, { delegate: { receiptMidTurn: 'nope', notifyHub: 1, receiptMode: 'bogus', reconcileStaleMinutes: 'abc' } });
const badLoaded = cfg.loadConfig(bad);
ok('字符串 receiptMidTurn 回落 true', badLoaded.value.delegate.receiptMidTurn === true, JSON.stringify(badLoaded.value.delegate.receiptMidTurn));
ok('非法 receiptMidTurn 有 warning', badLoaded.warnings.some((w) => w.includes('delegate.receiptMidTurn')), JSON.stringify(badLoaded.warnings));
ok('非法 notifyHub 回落 true', badLoaded.value.delegate.notifyHub === true, JSON.stringify(badLoaded.value.delegate.notifyHub));
ok('非法 receiptMode 回落 task', badLoaded.value.delegate.receiptMode === 'task', JSON.stringify(badLoaded.value.delegate.receiptMode));
ok('非法 reconcileStaleMinutes 回落 30', badLoaded.value.delegate.reconcileStaleMinutes === 30, JSON.stringify(badLoaded.value.delegate.reconcileStaleMinutes));

// ---- 5) nexus_config_set：schema 声明四键，保存成功并可回读 ----
function makeCtx(profileDir) {
  const tools = new Map(), guards = [], handlers = new Map();
  const actor = modeActor('session-config-' + Math.random().toString(36).slice(2), profileDir), cmds = new Map();
  const services = {
    commands: { register: (d) => cmds.set(d.name, d) },
    profileContext: { dir: profileDir },
    tokenMeter: { contextPressure: () => ({}), measure: () => ({ totalTokens: 0 }) },
    compaction: { compactNow: async () => null },
    systemPrompt: { context: () => () => {} },
    connection: { fetch: { register: () => {} } },
    agents: { get: (id) => (id === actor.session.id ? actor : undefined), turnBoundaryOf: (s) => s.boundary },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [] },
    sessionQuery: { readSession: async () => null },
    sessionController: { create: async () => ({}) },
    sessionTitle: { rename: () => {} },
    workingDirectory: { get: () => ({ path: process.cwd() }), ensure: async () => profileDir },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };
  return {
    get: (n) => services[n],
    logger: services.logger,
    tools: { register: (d) => { tools.set(d.name, d); return () => {}; }, guard: (fn) => { guards.push(fn); return () => {}; } },
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
    inject: (deps, cb) => { try { const s = {}; for (const n of deps || []) s[n] = services[n]; cb(s); } catch { /* ignore */ } return () => {}; },
    effect: (fn) => { const d = fn(); return () => { try { d?.(); } catch { /* ignore */ } }; },
    provide: (n, v) => { services[n] = v; },
    actor,
    open: () => modeCommand(cmds, actor, 'nexus', 'on'),
    __tools: tools,
  };
}
const toolDir = dir('tool');
const ctx = makeCtx(toolDir);
apply(ctx);
const tool = ctx.__tools.get('nexus_config_set');
ok('注册了 nexus_config_set', Boolean(tool));
const props = tool?.parameters?.properties || {};
ok('schema 声明 receiptMidTurn', props.receiptMidTurn?.type === 'boolean', JSON.stringify(props.receiptMidTurn));
ok('schema 声明既有三键',
  props.notifyHub?.type === 'boolean' && props.receiptMode?.type === 'string' && props.reconcileStaleMinutes?.type === 'number',
  JSON.stringify({ notifyHub: props.notifyHub, receiptMode: props.receiptMode, reconcileStaleMinutes: props.reconcileStaleMinutes }));
ok('schema 仍以 additionalProperties:false 收口', tool?.parameters?.additionalProperties === false);

await ctx.open();
const r = await tool.execute({ receiptMidTurn: false, notifyHub: false, receiptMode: 'off', reconcileStaleMinutes: 5 }, { agent: ctx.actor });
ok('nexus_config_set 返回 ok', r && r.ok === true, JSON.stringify(r));
ok('配置文件已落盘且是合法 JSON', existsSync(join(toolDir, 'nexus.config.json')) && (() => { try { return Boolean(readCfg(toolDir).delegate); } catch { return false; } })());
const saved = readCfg(toolDir);
ok('落盘文件里 receiptMidTurn === false',
  saved.delegate?.receiptMidTurn === false && saved.delegate?.notifyHub === false && saved.delegate?.receiptMode === 'off' && saved.delegate?.reconcileStaleMinutes === 5,
  JSON.stringify({ receiptMidTurn: saved.delegate?.receiptMidTurn, notifyHub: saved.delegate?.notifyHub, receiptMode: saved.delegate?.receiptMode, reconcileStaleMinutes: saved.delegate?.reconcileStaleMinutes }));
const back = cfg.loadConfig(toolDir);
ok('保存后又读回来 receiptMidTurn === false', back.value.delegate.receiptMidTurn === false, JSON.stringify(back.value.delegate.receiptMidTurn));
const r2 = await tool.execute({ receiptMidTurn: true }, { agent: ctx.actor });
ok('再改回 true 也 ok 且回读为 true', r2?.ok === true && cfg.loadConfig(toolDir).value.delegate.receiptMidTurn === true, JSON.stringify(r2));
ok('没有遗留 .tmp- 半截文件', readdirSync(toolDir).every((n) => !n.includes('.tmp-')), readdirSync(toolDir).join(','));

// ---- 6) 归一化后的值确实进到 index.js 挂载 delegate 用的那份 config ----
// lib/index.js 用 {...config.delegate, dataDir} 交给 delegate；delegate 再读 raw.receiptMidTurn !== false。
const bridgeDir = dir('bridge');
writeCfg(bridgeDir, { delegate: { receiptMidTurn: false } });
const state2 = apply(makeCtx(bridgeDir));
ok('挂载时 config.delegate.receiptMidTurn === false（delegate 从这里取值）',
  state2?.config?.delegate?.receiptMidTurn === false, JSON.stringify(state2?.config?.delegate?.receiptMidTurn));
ok('receiptMidTurn:false 不影响 delegate 挂载', state2?.modules?.delegate?.enabled === true && !state2?.modules?.delegate?.error,
  JSON.stringify(state2?.modules?.delegate));
const bridgeDefault = apply(makeCtx(dir('bridge-default')));
ok('未配置时挂载用的仍是默认 true', bridgeDefault?.config?.delegate?.receiptMidTurn === true, JSON.stringify(bridgeDefault?.config?.delegate?.receiptMidTurn));

rmSync(ROOT, { recursive: true, force: true });
rmSync(HOME, { recursive: true, force: true });
console.log(`\nreceipt-midturn-config: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
