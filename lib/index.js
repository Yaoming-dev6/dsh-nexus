// dsh-nexus 1.3.0 —— 四合一中枢（记忆 / 派活 / 守卫 / 面板）。
//
// 这个文件只做装配，不写业务：
//   每块 mount 外面包 try/catch，一块启不来只记 warning，不阻断其他块（kit P0 失败退路）。
import { join, resolve } from 'node:path';
import { mountPlan } from './plan.js';
import { mountSessionMode } from './session-mode.js';
import { recentFailures } from './io.js';
import { verifyHostPolicy } from './delegate/host-policy.js';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { VERSION, getVersion, getClientRev } from './version.js';
import { loadConfig, saveConfig, routeError, resolveMemoryRoot, DEFAULTS } from './config.js';
import { mountMemory } from './memory/mount.js';
import { mount as mountDelegate } from './delegate/index.js';
import { mount as mountSafety } from './safety/index.js';
import { mount as mountHub } from './hub/index.js';
import { mount as mountPanel } from './panel/server.js';
import { ledgerFor,ledgerHealth } from './ledger/index.js';

export { VERSION, getVersion, getClientRev };

// 宿主契约：声明了 tools 才能直取 ctx.tools（kit 04-1）。
// 不声明时 ctx.tools 会抛 cannot get property "tools" without inject，工具一个都注册不上。
export const inject = ['tools', 'workingDirectory'];

/** 派单语义枚举（P2-6）。 */
export const DISPATCH_MODES = Object.freeze(['advisory', 'enforced', 'legacy']);

/**
 * 从配置推导派单语义，别再在提示词/守卫里硬编码 advisory（P2-6）。
 *   delegate.dispatch = 'enforced'  → 中枢里硬拦工作工具；
 *   delegate.dispatch = 'advisory'  → 只提示不拦；
 *   delegate.forceDispatch = true   → legacy（旧键，deprecated）：1.7.1 起只作委派提醒、
 *                                     不按工具名禁止中枢（旧键不是安全边界），状态里标 deprecated；
 *   都没设                          → advisory（默认）。
 * 新键优先：同时设 dispatch 与 forceDispatch 时以 dispatch 为准，旧键只留一条迁移提示。
 * allowNativeOnHub 不改变派单强度，只放宽原生派单工具，随结果返回给状态展示。
 */
export function deriveDispatchMode(config) {
  const delegate = (config && typeof config === 'object' && config.delegate) || {};
  const explicit = delegate.dispatch === 'enforced' || delegate.dispatch === 'advisory' ? delegate.dispatch : null;
  const legacyForceDispatch = delegate.forceDispatch === true;
  const allowNativeOnHub = delegate.allowNativeOnHub === true;
  let mode, source, notice = null;
  if (explicit) {
    mode = explicit;
    source = 'delegate.dispatch';
    if (legacyForceDispatch) notice = '旧键 delegate.forceDispatch 已 deprecated，被 delegate.dispatch=' + explicit + ' 覆盖；请删除旧键。';
  } else if (legacyForceDispatch) {
    mode = 'legacy';
    source = 'delegate.forceDispatch';
    notice = 'delegate.forceDispatch 已 deprecated：自 1.7 版起只作委派提醒、不按工具名禁止中枢；请改用 delegate.dispatch（缺省 advisory，要硬拦写 enforced）。';
  } else {
    mode = 'advisory';
    source = 'default';
  }
  // 只有显式 enforced 才真拦。legacy 保留 mode/source/notice 供状态与提示词区分，但 enforce=false。
  return { mode, source, enforce: mode === 'enforced', legacyForceDispatch, deprecated: legacyForceDispatch, allowNativeOnHub, notice };
}


function profileDirOf(ctx) {
  try {
    const pc = ctx.get('profileContext');
    if (pc && typeof pc.dir === 'string' && pc.dir) return pc.dir;
  } catch { /* ignore */ }
  return process.env.DSH_PROFILE_DIR
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop');
}

export function apply(ctx, raw = {}) {
  const warnings = [];
  const modules = {};
  const log = (m) => { try { ctx.logger?.warn?.(String(m).slice(0, 200)); } catch { /* ignore */ } };
  // P3-14：宿主 API（register / guard / systemPrompt.context / feed）在某些版本或未来版本里可能
  // 返回 Promise。拒绝必须进 warnings，不能变成进程级 unhandledRejection；这里不新增 process.on 兜底。
  const reminder = (err) => String((err && err.message) || err).slice(0, 160);
  const swallow = (value, label) => {
    try {
      if (value && typeof value.then === 'function') {
        value.then(undefined, (err) => { try { warnings.push(label + '：' + reminder(err)); } catch { /* ignore */ } });
      }
    } catch (err) { try { warnings.push(label + '：' + reminder(err)); } catch { /* ignore */ } }
    return value;
  };
  const plain = (value) => (value && typeof value === 'object' && typeof value.then !== 'function' ? value : null);
  const profileDir = profileDirOf(ctx);
  const pluginConfig = raw && typeof raw === 'object' ? raw : {};
  const configFile = typeof pluginConfig.configFile === 'string' ? pluginConfig.configFile.trim() : '';

  // ---- 配置：不存在/坏 JSON 都不崩（P0-7 / P0-8）----
  const loadCfg = () => loadConfig(profileDir, configFile);
  const loaded = loadCfg();
  const config = loaded.value;
  if (loaded.error) warnings.push(loaded.error);
  if (!loaded.exists) warnings.push(loaded.note || '配置文件不存在，使用默认值');
  for (const w of loaded.warnings.slice(0, 8)) warnings.push(w);

  const state = { version: getVersion(), profileDir, configFile: configFile || undefined, config, configError: loaded.error, configExists: loaded.exists, warnings, modules, startedAt: new Date().toISOString() };

  // ---- 派单语义（P2-6：由配置推导，不再硬编码 advisory）----
  const delegateDataDir = resolve(config.delegate.dataDir || join(profileDir, 'subagent-delegate'));
  // Stat-keyed config reads, not a TTL during which an old 'on' can admit work.
  let globalKey, globalValue;
  const globalAllowed = () => {
    if (pluginConfig.enabled === false) return false;
    const st=statSync(loaded.path,{bigint:true,throwIfNoEntry:false});
    const key=st?[st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':'):'missing';
    if(key!==globalKey){const c=loadCfg();globalValue=!c.error && c.value.enabled===true;globalKey=key;}
    return globalValue===true;
  };
  if(loaded.exists)warnings.push('升级说明：全局允许不等于会话开启；既有会话不会自动启用。使用 /nexus on 单独启用。');
  const modes=mountSessionMode(ctx,{profileDir,configPath:loaded.path,globalAllowed,artifacts:s=>{
    const feed = swallow(ctx.get('nexusDelegateFeed')?.artifacts?.(s.id), 'nexusDelegateFeed.artifacts');
    const a = plain(feed) || {};
    // Only probe already existing paths; status must not construct a Store or Ledger.
    const m=modules.memory?.runtime?.locationFor?.(s), l=ledgerFor(s.header.cwd,s.id)?.dir;
    const existing=p=>typeof p==='string' && statSync(p,{throwIfNoEntry:false})?.isDirectory()?p:null;
    return {...a,memoryDirectory:existing(m),ledgerDirectory:existing(l),ledgerHealth:ledgerHealth(s.id,s.header.cwd)};
  }});
  const enabled = a => modes.get(a).enabled === true;
  const isChild = (agent) => Boolean(agent?.session?.header?.origin === 'subagent' || agent?.session?.header?.parentSession || ctx.get('nexusDelegateRole')?.roleOf?.(agent?.session?.id));
  let hubCache = { key: '', ids: new Set() };
  const hubIds = (strict = false) => {
    try {
      const p = join(profileDir, 'nexus-hubs.v1.json'), st = statSync(p, { bigint:true, throwIfNoEntry:false });
      if (!st) return new Set();
      if (!st.isFile() || st.size > 65536n) throw new Error('中枢绑定表不可验证。');
      const key = [st.ino,st.mtimeNs,st.ctimeNs,st.size].join(':');
      if (key === hubCache.key) return hubCache.ids;
      const j = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      if (j.v!==1 || !Array.isArray(j.entries)) throw new Error('中枢绑定表格式错误。');
      const ids = new Map(j.entries.filter(pair=>Array.isArray(pair)&&typeof pair[0]==='string'&&typeof pair[1]==='string').map(([workspace,session])=>[session,workspace]));
      hubCache = { key, ids }; return ids;
    } catch(err) { if(strict)throw err;return new Set(); }
  };
  // 开关即时生效：每次判定前按 1.5s 缓存重读配置，改完不用重启（旧键与新键都算）
  let dmCache = { at: 0, value: deriveDispatchMode(config) };
  const liveDispatch = () => {
    const now = Date.now();
    if (now - dmCache.at < 1500) return dmCache.value;
    try {
      dmCache = { at: now, value: deriveDispatchMode(loadCfg()?.value) };
    } catch { dmCache = { at: now, value: deriveDispatchMode(undefined) }; }
    return dmCache.value;
  };
  const WORK_TOOL = /^(pwsh$|bash$|read$|write$|edit$|grep$|glob$|apply_patch$|read_image$|web_fetch$|web_search$|office_|terminal_(open|send|signal)|browser_|imagegen$)/;
  const ORCH_TOOL = /^(subagent_|nexus_|hub_|ctx_|cnv_)/;
  // 原生 subagent / workflow / team 工具会绕过 Nexus 的任务账本和面板，中枢只能用 subagent_delegate。
  const NATIVE_DELEGATION = /^(subagent|subagent_(fork|spawn|codex|claude_code)|agent_spawn|ralph|workflow(?:_.*)?|team_.*)$/;
  let validateTicket, readPlanStatus;
  const ready = () => modules.delegate?.enabled === true && !modules.delegate?.error;
  const boundHub = (agent) => {
    try {
      const sid=agent?.session?.id, wsId=hubIds().get?.(sid);
      // Keep the existing hub restrictions during an in-flight idempotent ON;
      // the separate admission check still refuses *new* Nexus operations.
      if (!modes.continues(agent) || !ready() || !wsId || isChild(agent)) return false;
      const registry=ctx.get('workspaceRegistry'), w=registry?.get?.(wsId) ?? registry?.list?.().find(row=>row.id===wsId);
      if (!w?.sessionIds?.includes(sid) || registry.archivedSessionIds?.includes(sid)) return false;
      const root=realpathSync(w.path);
      return realpathSync(agent.session.header.cwd)===root && realpathSync(ctx.get('workingDirectory').get(agent.session))===root;
    } catch {return false;}
  };
  const incompatibleMode = agent => {try {verifyHostPolicy(ctx,agent);return '';}catch(e){return String(e?.message||'无法核实宿主权限/计划状态');}};
  // A forced handoff must not trap the hub in 'delegate is required / delegate is denied'.
  // Keep dispatch and writes closed. Permit the host's own nonmutating inspection and status.
  const readDuringHold = new Set(['read','glob','grep']);
  const dispatchGuard = (exec) => {
    try {
      // Exact Nexus-owned capabilities only: unrelated native subagent/workflow
      // and the user's ordinary chat remain untouched when Nexus is off.
      const name = String(exec?.name || '');
      const owned=/^(?:nexus_(?:memory_|fact_|safety_|config_set$)|hub_(?:summary|children|status|plan)$|ctx_(?:fact_get|fact_search|buffer_search)$)/u;
      const dispatchOwned=ready() && /^subagent_(?:delegate|retry|reconcile|digest|sessions|status|result|inbox|cancel)$/u.test(name);
      if((dispatchOwned||owned.test(name)) && !enabled(exec?.agent))return '当前会话为普通模式或全局总闸已关闭。用 /nexus status 核对；不会执行 Nexus 操作。';
      if (name==='hub_plan' && exec.arguments?.op!=='status' && boundHub(exec.agent)) {
        const denied=incompatibleMode(exec.agent);if(denied)return 'Nexus 计划写入暂停：Host 策略限制（'+denied+'）。';
      }
      const dm = liveDispatch();
      // 只有旧键（legacy）或新键 enforced 才进入派单守卫；纯 advisory 一律不拦。
      if (!dm.enforce && !dm.legacyForceDispatch) return undefined;
      const sid = String(exec?.agent?.session?.id || '');
      if (!sid) return undefined;
      if (!boundHub(exec.agent)) return undefined;
      if (ORCH_TOOL.test(name) || !WORK_TOOL.test(name)) return undefined;
      // 1.7.1 起旧键 forceDispatch 只作委派提醒，不再是安全边界；真正硬拦只有显式的
      // delegate.dispatch=enforced。宿主受限（权限/计划）时仍保留只读核对，绝不把工作
      // 转派来绕过宿主策略——这一点与旧键无关，所以不能按 dm.enforce 早退。
      const hold = incompatibleMode(exec.agent);
      if (readDuringHold.has(name) && hold) return undefined;
      if (!dm.enforce && !hold) return undefined;
      // 例外：中枢自己的任务条（progress 插件约定写在 <DSH_HOME>/dsh-progress/<sid>.json）
      const argPath = String(exec?.arguments?.file_path || exec?.arguments?.path || exec?.arguments?.cwd || '');
      if (['read','write','edit'].includes(name) && argPath && resolve(argPath) === resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-progress', sid + '.json')) return undefined;
      // 受限模式（权限/计划）下确实要拦时，原因必须点明是 Host 策略限制，别让模型误以为是派单规则。
      if (hold) return 'Nexus 中枢受限：Host 策略限制（'+hold+'）。本回合只做获准的只读核对与状态查询；恢复权限后再用 subagent_delegate 派单。';
      return '中枢强制派单（delegate.dispatch=enforced）：这个对话是中枢，工作必须派给子对话。请用 subagent_delegate（必要时 targetSessionId 定向），不要自己调用 ' + name + '。';
    } catch { return undefined; }
  };
  try { swallow(ctx.tools.guard(dispatchGuard), '派单语义 guard 注册失败'); } catch { warnings.push('派单语义 guard 注册失败'); }

  // 无论 forceDispatch 开关如何，中枢都不能用原生 subagent/workflow 绕开 Nexus 的账本与同一目标锁。
  const allowNativeHub = config.delegate.allowNativeOnHub === true;
  const hubNativeGuard = (exec) => {
    try {
      if (allowNativeHub) return undefined;
      const sid = String(exec?.agent?.session?.id || '');
      if (!sid || !boundHub(exec.agent)) return undefined;
      const name = String(exec?.name || '');
      if (!NATIVE_DELEGATION.test(name)) return undefined;
      return '这是 Nexus 中枢；请用 subagent_delegate 派单（定向请带 targetSessionId），不要用原生 ' + name + ' 绕过任务账本。';
    } catch { return undefined; }
  };
  try { swallow(ctx.tools.guard(hubNativeGuard), 'hub native guard 注册失败'); } catch { warnings.push('hub native guard 注册失败'); }

  // 给模型的软提醒（order 890，避开记忆锚点的 880）
  try {
    const sp = ctx.get('systemPrompt');
    if (sp && typeof sp.context === 'function') {
      swallow(sp.context({
        name: 'nexus-force-dispatch',
        order: 890,
        required: true,
        text: (asm) => {
          try {
            const agent = asm?.agent || {session: asm?.session};
            if (!boundHub(agent)) return '';
            const hold=incompatibleMode(agent);if(hold)return 'Nexus 中枢派单暂停：Host 策略限制（'+hold+'）。遵守当前宿主模式；仅做获准的只读核对或查询状态，不反复派单、不降低权限。';
            const dm = liveDispatch();
            // 1.7.1 起旧键 forceDispatch 只作提醒；只有 delegate.dispatch=enforced 才真拦。
            const mode = dm.mode === 'enforced'
              ? '中枢模式（强制派单 · delegate.dispatch=enforced）：执行工作必须交给子对话。'
              : dm.mode === 'legacy'
                ? '中枢模式（旧强制开关现仅提醒，不再强制派单）：'
                : '中枢模式（delegate.dispatch=advisory）：';
            return mode + '宿主许可的普通工具可直接使用；按预计步骤与新增上下文决定本地或派单，不按工具名派单。不确定时调用 subagent_advice；普通任务默认复用合适执行者，务必把不可丢的约束、证据、产物、未决及验收写入 handoff，已交接资料可用 fromTaskId 引用。独立任务可并行；为并行写任务分配不同文件或目录。实现、设计、正式报告和结论性调研用 hub_plan：取得产出后 prepare_review，为独立只读审查单提供变更、测试、限制；按审查回执逐条处置才验收。GPT 和公司 DeepSeek 互审，Sol 与 Astra 同属 GPT；不可用应声明，不要换私人路由。无风险机械阶段可在建计划时明示原因。普通派单不自动获得审核标记；任务号不等于完成，暂停不取消在跑任务。';
          } catch { return ''; }
        },
      }), 'systemPrompt.context 注册失败');
    }
  } catch { /* 注入失败不影响主流程 */ }

  // ---- 记忆层 ----
  if (config.memory.enabled) {
    try {
      const m = swallow(mountMemory(ctx, config, log), 'memory.mount');
      modules.memory = { enabled: true, runtime: m.runtime, dispose: m.dispose };
    } catch (err) {
      modules.memory = { enabled: true, error: String(err && err.message || err).slice(0, 200) };
      warnings.push('memory 启动失败：' + modules.memory.error);
    }
  } else modules.memory = { enabled: false };

  // ---- 派活 ----
  if (config.delegate.enabled) {
    try {
      const invalid = routeError(config.delegate);
      if (invalid) throw new Error(invalid);
      const delegateRun = mountDelegate(ctx, { ...config.delegate, dataDir: delegateDataDir }, {
        isBoundHub: sid => hubIds(true).has(sid),
        validatePlanTicket: (agent,args,original) => typeof validateTicket==='function' && validateTicket(agent,args,original),
        sessionMode:modes,
        onStep: (step) => { try { const ws = step && step.cwd ? step.cwd : ''; if (!ws || !config.ledger.enabled || !step.parentSessionId || !enabled(ctx.get('agents')?.get?.(step.parentSessionId))) return; const lg = ledgerFor(ws,step.parentSessionId); if (lg) lg.appendProgress({ ...step }); } catch { /* ignore */ } },
        // 账本落在任务自己的工作区，不落 profile（P0-⑤ / P5）
        onTask: (task) => {
          try {
            const ws = task.cwd || '';
            if (!ws) return;
            if (!config.ledger.enabled) return;
            const ledger = ledgerFor(ws,task.parentSessionId);
            if (!ledger) return;
            const TERMINAL = ['done', 'failed', 'timeout', 'cancelled', 'interrupted'];
            const prev = ledger.tasks().find((x) => x.taskId === task.id) || null;
            if (!enabled(ctx.get('agents')?.get?.(task.parentSessionId)) &&
                (!prev || prev.parent!==task.parentSessionId || ![...TERMINAL,'uncertain'].includes(task.status))) return;
            if (prev && prev.status === task.status) return;   // 幂等：替代 force
            let from = prev ? prev.status : null;
            if (!prev && task.status !== 'queued') {
              // 首次见到这单且已过 queued：先补一条 queued，状态机才有合法起点
              ledger.appendTask({
                taskId: task.id, title: task.title, status: 'queued',
                target: task.childSessionId || task.targetSessionId || '',
                parent: task.parentSessionId || '', depth: 1,
                createdAt: task.createdAt, endedAt: null, retry: task.retries || 0, error: null,
              }, { from: null });
              from = 'queued';
            }
            ledger.appendTask({
              taskId: task.id, title: task.title, status: task.status,
              target: task.childSessionId || task.targetSessionId || '',
              parent: task.parentSessionId || '', depth: 1,
              createdAt: task.createdAt, endedAt: task.finishedAt || null,
              retry: task.retries || 0, error: task.error || null,
            }, { from });
            ledger.appendProgress({
              taskId: task.id, kind: 'status', from, to: task.status,
              action: 'task:' + task.status, moved: TERMINAL.includes(task.status),
              signal: task.title || '',
            });
            if (TERMINAL.includes(task.status)) {
              const s = ledger.spinning(task.id, config.ledger.spinningWindow, config.ledger.spinningRepeat);
              task.spinning = s.spinning ? s.reason : null;
            }
          } catch (err) { log('ledger 写入失败：' + String(err && err.message || err).slice(0, 120)); }
        },
      });
      swallow(delegateRun, 'delegate.mount');
      modules.delegate = { enabled: true };
    } catch (err) {
      modules.delegate = { enabled: true, error: String(err && err.message || err).slice(0, 200) };
      warnings.push('delegate 启动失败：' + modules.delegate.error);
    }
  } else modules.delegate = { enabled: false };

  // ---- 守卫 ----
  if (config.safety.enabled) {
    try {
      const s = swallow(mountSafety(ctx, { ...config.safety, profileDir }, {isEnabled:enabled}), 'safety.mount');
      modules.safety = { enabled: true, routes: s && s.routes ? s.routes : null, selfCheck: s && typeof s.selfCheck === 'function' ? s.selfCheck : null };
    } catch (err) {
      modules.safety = { enabled: true, error: String(err && err.message || err).slice(0, 200) };
      warnings.push('safety 启动失败：' + modules.safety.error);
    }
  } else modules.safety = { enabled: false };

  const safetySelfCheck = (() => { try { const s = modules.safety; return s && s.selfCheck ? s.selfCheck : null; } catch { return null; } })();

  // ---- 中枢只读控制台（hub 工具）----
  try {
    swallow(mountHub(ctx, {}, { ledgerFor, delegateDataDir }), 'hub.mount');
    if (ready()) swallow(mountPlan(ctx, {profileDir, delegateDataDir, isChild, boundHub,onValidator:fn=>{validateTicket=fn;},onStatus:fn=>{readPlanStatus=fn;}}), 'plan.mount');
    modules.hub = { enabled: true };
  } catch (err) {
    modules.hub = { enabled: true, error: String(err && err.message || err).slice(0, 200) };
    warnings.push('hub 启动失败：' + modules.hub.error);
  }

  // ---- 面板服务端（只读接口 + 动作）----
  if (config.panel.enabled) {
    try {
      const panelRun = swallow(mountPanel(ctx, { version: getVersion() }, {
        delegateDataDir,
        config,readPressure:session=>modules.memory?.runtime?.readPressure?.(session),
        planStatus:agent=>readPlanStatus?.(agent),
        ledgerFor,
        version: getVersion(),
        loadConfig: () => loadCfg(),
        saveConfig: (patch) => saveConfig(patch, profileDir, configFile),
        statusFn: () => ({
          version: getVersion(),
          clientRev: getClientRev(),
          dispatch: liveDispatch(),
          profileDir,
          configPath: loaded.path,
          configFile: configFile || null,
          configExists: loaded.exists,
          configError: loaded.error,
          warnings,
          switches: { memory: config.memory.enabled, delegate: config.delegate.enabled, safety: config.safety.enabled, panel: config.panel.enabled },
          modules: {
            memory: { enabled: Boolean(modules.memory?.enabled), error: modules.memory?.error || null },
            delegate: { enabled: Boolean(modules.delegate?.enabled), error: modules.delegate?.error || null },
            safety: { enabled: Boolean(modules.safety?.enabled), routes: modules.safety?.routes || null, error: modules.safety?.error || null },
            hub: { enabled: Boolean(modules.hub?.enabled), error: modules.hub?.error || null },
            panel: { enabled: Boolean(modules.panel?.enabled), error: modules.panel?.error || null },
          },
          memory: modules.memory?.runtime ? swallow(modules.memory.runtime.statsFor(null), 'memory.stats') : null,
          checks: (() => { try { const r = safetySelfCheck ? swallow(safetySelfCheck(), 'safety.selfCheck') : null; return r ? { passed: r.passed || 0, total: r.total || 0, failed: (r.failed || []).map((x) => ({ id: x.id, title: x.title, severity: x.severity })), checkedAt: r.at || null } : null; } catch { return null; } })(),
        }),
      }), 'panel.mount');
      modules.panel = { enabled: true, routes: (panelRun && panelRun.routes) || null };
    } catch (err) {
      modules.panel = { enabled: true, error: String(err && err.message || err).slice(0, 200) };
      warnings.push('panel 启动失败：' + modules.panel.error);
    }
  } else modules.panel = { enabled: false };

  // ---- 统一的编排状态工具（版本/配置/开关/记忆/账本/守卫 一处可查）----
  try {
    swallow(ctx.tools.register({
      name: 'nexus_status',
      description: '中枢编排状态：版本、配置来源与错误、四块开关、记忆库位置与事实数、账本统计、守卫路由状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, version: { type: 'string' }, modules: { type: 'object' }, warnings: { type: 'array' } } },
        render: (a, o) => [{ type: 'text', text: String(o?.summary || ('nexus ' + (o?.version || '?'))) }],
      },
      execute: async (_args,exec) => {
        const sessionMode=modes.inspect(exec?.agent);
        const mem = modules.memory;
        const dm = liveDispatch();
        const pr = (modules.panel && modules.panel.routes) || null;
        // P3-12：panelRoutes 不再只数 3 条 legacy 别名；legacy 与 collab 分别计数。
        const legacyRoutes = pr ? (Array.isArray(pr.paths) ? pr.paths.length : Number(pr.legacy) || 0) : 0;
        const collabRoutes = pr ? (Array.isArray(pr.collabPaths) ? pr.collabPaths.length : Number(pr.collab) || 0) : 0;
        const routeReason = pr && (pr.reason || pr.collabReason) ? ' (' + (pr.reason || pr.collabReason) + ')' : '';
        const summary = 'nexus ' + getVersion() + ' · ' + Object.entries(modules).map(([k, m]) => k + ':' + (m && m.enabled ? 'on' : 'off')).join(' ')
          + ' · dispatch=' + dm.mode + (dm.legacyForceDispatch ? ' · legacyForceDispatch=on(deprecated)' : '')
          + ' · panelRoutes=' + legacyRoutes + '/' + collabRoutes + routeReason;
        return {
          ok: true,
          summary, sessionMode, failures:recentFailures().filter(x=>x.sessionId===sessionMode.sessionId),
          version: getVersion(),
          clientRev: getClientRev(),
          dispatch: dm,
          legacyRoutes, collabRoutes,
          panelRoutes: { legacy: legacyRoutes, collab: collabRoutes, total: legacyRoutes + collabRoutes, registered: Boolean(pr && pr.registered), collabRegistered: Boolean(pr && pr.collabRegistered), reason: (pr && pr.reason) || null },
          profileDir,
          configPath: loaded.path,
          configExists: loaded.exists,
          configError: loaded.error,
          modules: {
            memory: { enabled: Boolean(mem?.enabled), error: mem?.error || null },
            delegate: { enabled: Boolean(modules.delegate?.enabled), error: modules.delegate?.error || null },
            safety: { enabled: Boolean(modules.safety?.enabled), routes: modules.safety?.routes || null, error: modules.safety?.error || null },
            hub: { enabled: Boolean(modules.hub?.enabled), error: modules.hub?.error || null },
            panel: { enabled: Boolean(modules.panel?.enabled), error: modules.panel?.error || null },
          },
          warnings,
          switches: { memory: config.memory.enabled, delegate: config.delegate.enabled, safety: config.safety.enabled, panel: config.panel.enabled },
        };
      },
    }), 'nexus_status 注册结果');

    swallow(ctx.tools.register({
      name: 'nexus_config_set',
      description: '改 nexus.config.json 的开关/参数（原子写；不存在则创建）。只接受白名单字段。',
      parameters: {
        type: 'object',
        properties: {
          delegateEnabled: { type: 'boolean' },
          memoryEnabled: { type: 'boolean' },
          safetyEnabled: { type: 'boolean' },
          panelEnabled: { type: 'boolean' },
          notifyMode: { type: 'string', description: 'off|inject|failures|followup' },
          notifyHub: { type: 'boolean', description: '派单方是中枢时必推回执（默认 true）' },
          receiptMode: { type: 'string', description: 'task|message|off（默认 task）' },
          reconcileStaleMinutes: { type: 'number', description: '未决锁自动释放阈值（分钟，1-1440，默认 30）' },
          receiptMidTurn: { type: 'boolean', description: '中枢正在跑回合时回执卡按 next-step 即时投递（默认 true；false 回到等回合结束）' },
          autoRetry: { type: 'number' },
          dispatch: { type: 'string', description: "派单语义 advisory|enforced（默认 advisory；取代已 deprecated 的 forceDispatch）" },
          forceDispatch: { type: 'boolean', description: '旧键，已 deprecated：自 1.7 版起仅作委派提醒，不再按工具名禁止中枢；要硬拦请写 dispatch:"enforced"' },
          memoryShared: { type: 'boolean', description: '记忆是否跨会话共享（默认 true）' },
          inheritPermissions: { type: 'boolean' },
          inheritPermissionsOnTarget: { type: 'boolean' },
          allowNativeOnHub: { type: 'boolean', description: '中枢是否允许原生 subagent/workflow（默认 false）' },

          defaultProvider: { type: 'string', description: '默认子对话 provider（如 openai-codex / deepseek-official）' },
          defaultModel: { type: 'string', description: '默认子对话模型（如 gpt-6.2-sol / gpt-6.2-astra / deepseek-flash）' },
          defaultReasoningEffort: { type: 'string', description: '默认推理等级（如 high / max）' },

          resultChars: { type: 'number', description: '回执正文默认截断长度' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, note: { type: 'string' } } },
        render: (a, o) => [{ type: 'text', text: (o?.ok ? '已保存' : '保存失败') }],
      },
      execute: async (args = {},exec) => {
        if(!enabled(exec?.agent) || isChild(exec?.agent))return {ok:false,note:'全局配置只允许已启用 Nexus 的非子会话显式修改。'};
        const patch = {};
        if (typeof args.delegateEnabled === 'boolean') patch.delegate = { enabled: args.delegateEnabled };
        if (typeof args.memoryEnabled === 'boolean') patch.memory = { enabled: args.memoryEnabled };
        if (typeof args.safetyEnabled === 'boolean') patch.safety = { enabled: args.safetyEnabled };
        if (typeof args.panelEnabled === 'boolean') patch.panel = { enabled: args.panelEnabled };
        if (typeof args.notifyMode === 'string') patch.delegate = { ...(patch.delegate || {}), notifyMode: args.notifyMode };
        if (typeof args.notifyHub === 'boolean') patch.delegate = { ...(patch.delegate || {}), notifyHub: args.notifyHub };
        if (typeof args.receiptMode === 'string') patch.delegate = { ...(patch.delegate || {}), receiptMode: args.receiptMode };
        if (typeof args.reconcileStaleMinutes === 'number') patch.delegate = { ...(patch.delegate || {}), reconcileStaleMinutes: args.reconcileStaleMinutes };
        if (typeof args.receiptMidTurn === 'boolean') patch.delegate = { ...(patch.delegate || {}), receiptMidTurn: args.receiptMidTurn };
        if (typeof args.autoRetry === 'number') patch.delegate = { ...(patch.delegate || {}), autoRetry: args.autoRetry };
        if (typeof args.forceDispatch === 'boolean') patch.delegate = { ...(patch.delegate || {}), forceDispatch: args.forceDispatch };
        if (typeof args.dispatch === 'string') {
          if (!['advisory', 'enforced'].includes(args.dispatch)) return { ok: false, path: loaded.path, note: 'dispatch 只能是 advisory 或 enforced。' };
          patch.delegate = { ...(patch.delegate || {}), dispatch: args.dispatch };
        }
        if (typeof args.memoryShared === 'boolean') patch.memory = { ...(patch.memory || {}), shared: args.memoryShared };
        if (typeof args.inheritPermissions === 'boolean') patch.delegate = { ...(patch.delegate || {}), inheritPermissions: args.inheritPermissions };
        if (typeof args.inheritPermissionsOnTarget === 'boolean') patch.delegate = { ...(patch.delegate || {}), inheritPermissionsOnTarget: args.inheritPermissionsOnTarget };
        if (typeof args.allowNativeOnHub === 'boolean') patch.delegate = { ...(patch.delegate || {}), allowNativeOnHub: args.allowNativeOnHub };
        if (typeof args.defaultProvider === 'string') patch.delegate = { ...(patch.delegate || {}), defaultProvider: args.defaultProvider };
        if (typeof args.defaultModel === 'string') patch.delegate = { ...(patch.delegate || {}), defaultModel: args.defaultModel };
        if (typeof args.defaultReasoningEffort === 'string') patch.delegate = { ...(patch.delegate || {}), defaultReasoningEffort: args.defaultReasoningEffort };
        if ('dataDir' in args || 'memoryRoot' in args)return {ok:false,note:'只有管理员可在安装配置中设置数据目录。'};
        if (typeof args.resultChars === 'number') patch.delegate = { ...(patch.delegate || {}), resultChars: args.resultChars };

        try {
          const r = saveConfig(patch, profileDir, configFile);
          return { ok: true, path: r.path, note: '重启 DSH 后生效' };
        } catch (err) {
          return { ok: false, path: loaded.path, note: String(err && err.message || err).slice(0, 200) };
        }
      },
    }), 'nexus_config_set 注册结果');
  } catch (err) {
    warnings.push('状态工具注册失败：' + String(err && err.message || err).slice(0, 160));
  }

  return state;
}

export { apply as mountAll, DEFAULTS, resolveMemoryRoot, loadConfig, saveConfig };
