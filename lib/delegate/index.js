import { selection, sameRoute, defaultsOf, authorize, getRoute, preflight } from './routing.js';
import { evidence, routeFields, sameMessage } from './evidence.js';
import { reserveReviewer, reservedReviewer, reviewRoleText, reviewToolDenial, verifyReviewer, verifyReviewMode } from './reviewer.js';
import { verifyHostPolicy, verifyColdPolicy } from './host-policy.js';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { atomicWrite as save, ownedFile, safeDirectory, recordFailure } from '../io.js';
import { readProviderPressure } from '../provider.js';
import { normalizeStop } from '../provider-normalize.js';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const name = 'subagent-delegate';
export const inject = ['tools', 'workingDirectory'];
const idFormat = /^T-[a-f0-9-]{36}$/u;
/** 定向派单可接受的会话号；其它形状直接拒绝，避免拼错时静默新建对话。 */
const targetFormat = /^session-[A-Za-z0-9-]{8,}$/u;
const statuses = ['queued', 'running', 'done', 'failed', 'cancelled', 'timeout', 'interrupted', 'uncertain'];
const digestStatuses = ['done', 'failed', 'queued', 'running', 'cancelled', 'timeout', 'uncertain'];
const active = (task) => task.status === 'queued' || task.status === 'running' || task.status === 'uncertain';
const iso = () => new Date().toISOString();
const message = (error) => error instanceof Error ? error.message : String(error);
const text = (description, required = false) => ({ type: 'string', description, ...(required ? { required } : {}) });
const number = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const taskId = text('任务号。', true);
const err = (error) => ({ ok: false, error });
const bounded = (x, fallback, min, max) => Number.isInteger(x) && x >= min && x <= max ? x : fallback;
const canonical = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
/** 投递方式的人类可读写法，工具回执和磁盘回执共用同一句。 */
const deliveryLabel = (task) => task.targetSessionId ? '投递到已有对话 ' + task.targetSessionId : '新建对话';
// A pool ticket is issued only by a new ordinary stage; the stored exact request is still independently validated before admission.
const poolTicket = v => typeof v==='string' && /^NexusPlan\/[0-9a-f-]{36}\/[a-z][a-z0-9_-]{0,31}\/pool\/[0-9a-f-]{36}$/.test(v);
const packetFields = ['goal','constraints','confirmed','evidence','artifacts','openIssues','acceptance'];
const packetSchema = {type:'object', additionalProperties:false, properties:Object.fromEntries(packetFields.map(k=>[k,text('父方明确核实并允许交接的资料；每项最多 2000 字符。')]))};
function packetText(packet) {
  if (packet === undefined) return '';
  if (!packet || typeof packet !== 'object' || Array.isArray(packet) || !Object.keys(packet).length || Object.keys(packet).some(k=>!packetFields.includes(k) || typeof packet[k] !== 'string' || !packet[k].trim() || packet[k].length>2000)) throw Error('交接字段不合法或单项超过 2000 字符；请精简后重试。');
  return JSON.stringify(packet);
}
/** 机器可读的投递类型（P3-15）：task JSON / inbox JSON / 回执 markdown 共用同一枚举。 */
const deliveryKindOf = (task) => task.deliveryKind === 'existing' || task.deliveryKind === 'new'
  ? task.deliveryKind
  : (task.delivery === 'existing' || (!task.delivery && task.targetSessionId) ? 'existing' : 'new');
function view(t) {
  const { id, title, status, targetSessionId, delivery, deliveryKind, childSessionId, childName, cwd, provider, model, reasoningEffort, createdAt, startedAt, finishedAt, error, seen, receiptSaved, stopRequested, messageId, turn, actualRoute, stopCode, retryOf, reviewOnly, role, reviewerSessionId } = t;
  return Object.fromEntries(Object.entries({ id, title, status, selectionReason:t.selectionReason, targetSessionId, delivery, deliveryKind: deliveryKind || deliveryKindOf(t), childSessionId, childName, cwd, provider, model, reasoningEffort, createdAt, startedAt, finishedAt, error, seen, receiptSaved, stopRequested, messageId, turn, actualRoute, stopCode, retryOf, reviewOnly, role, reviewerSessionId }).filter(([, v]) => v !== undefined));
}

async function validatedCwd(ctx, parent, requested, signal) {
  const base = realpathSync(await ctx.workingDirectory.ensure(parent, signal));
  signal.throwIfAborted();
  const cwd = realpathSync(resolve(base, requested || '.'));
  const rel = relative(base, cwd);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('cwd 必须在派单会话目录之内。');
  return cwd;
}

function titleOf(snapshot) {
  const value = snapshot?.title;
  if (typeof value === 'string') return value;
  if (value && typeof value.title === 'string') return value.title;
  return undefined;
}

export function apply(ctx, raw = {}) {
  const dir = resolve(raw.dataDir || join(process.env.DSH_PROFILE_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop'), 'subagent-delegate'));
  const defaultRoute = defaultsOf(raw);
  // 权限继承：把父会话（中枢）的 sandbox 模式写进子会话日志——这是 DSH 唯一的写路径
  function sandboxOf(parentAgent) {
    return parentAgent?.ctx?.get?.('sandboxPolicy') || ctx?.get?.('sandboxPolicy');
  }
  /** 派单方的有效沙箱模式；读不到就算不可验证（调用方决定是拒绝还是告警）。 */
  function parentModeOf(parentAgent, policy) {
    const parentSession = parentAgent?.session;
    if (!policy || !parentSession) throw new Error('沙箱策略或会话不可用。');
    const mode = (typeof policy.overrideOf === 'function' ? policy.overrideOf(parentSession) : undefined)
      || (typeof policy.resolve === 'function' ? policy.resolve({ session: parentSession })?.mode : undefined);
    if (!mode) throw new Error('无法验证派单方的有效沙箱模式。');
    return mode;
  }
  /** 某个会话当前生效的沙箱模式（只读，用于写后读回核对）。 */
  function sessionModeOf(policy, session) {
    const mode = (typeof policy.resolve === 'function' ? policy.resolve({ session })?.mode : undefined)
      || (typeof policy.overrideOf === 'function' ? policy.overrideOf(session) : undefined);
    return mode;
  }
  function inheritPolicy(parentAgent, childSession) {
    try {
      if (raw.inheritPermissions === false) return;
      const policy = sandboxOf(parentAgent);
      if (!childSession?.append) throw new Error('沙箱策略或会话不可用。');
      const mode = parentModeOf(parentAgent, policy);
      if (typeof policy.overrideOf === 'function' && policy.overrideOf(childSession) === mode) return;
      childSession.append('sandbox/mode', { mode, source: 'delegation' });
    } catch (error) { throw new Error('继承沙箱模式失败，未投递：' + message(error)); }
  }
  /**
   * P1-3：inheritPermissionsOnTarget=true 时把派单方的有效沙箱模式**真正写入**目标会话
   * （与新建路径 inheritPolicy 同一条写路径，属于对该已有对话的持久改写）。
   * 写入后读回核对；写失败或读回不一致只告警，不阻断投递（目标仍受“不得更宽”兜底校验）。
   * 默认 false：完全不碰目标的持久权限。
   */
  function inheritTargetPolicy(parentAgent, targetSession) {
    if (raw.inheritPermissionsOnTarget !== true) return false;
    try {
      const policy = sandboxOf(parentAgent);
      if (!targetSession?.append) throw new Error('目标会话不可写。');
      const mode = parentModeOf(parentAgent, policy);
      const before = sessionModeOf(policy, targetSession);
      targetSession.append('sandbox/mode', { mode, source: 'delegation' });
      // 写后读回：先看 overrideOf（append 直接改的就是它），再退到 resolve 的生效值。
      const readBack = (typeof policy.overrideOf === 'function' ? policy.overrideOf(targetSession) : undefined)
        || sessionModeOf(policy, targetSession);
      if (readBack !== mode) throw new Error('写入后读回的沙箱模式（' + String(readBack) + '）与派单方（' + mode + '）不一致。');
      if (before && before !== mode) warn('按 inheritPermissionsOnTarget 把目标会话的沙箱模式由 ' + before + ' 持久改写为 ' + mode + '（' + String(targetSession.id || '') + '）');
      return true;
    } catch (error) {
      warn('未能把派单方沙箱模式写入目标会话（继续投递）：' + message(error));
      return false;
    }
  }
  const taskDir = join(dir, 'tasks');
  const receiptDir = join(dir, 'receipts');
  const modes = raw.sessionMode || ctx.get('nexusSessionMode');
  const inMode = a => modes?.get?.(a)?.enabled === true;
  function needMode(agent,alreadyOwned=false) { if (!(alreadyOwned && modes?.continues ? modes.continues(agent) : inMode(agent))) throw Error('当前会话未启用 Nexus 或已退回普通模式。'); }
  const timers = new Map();
  function storedTasks(){safeDirectory(taskDir);try{return readdirSync(taskDir,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}}
  const concurrency = bounded(raw.maxConcurrent, 3, 1, 10);
  const queueLimit = bounded(raw.queueLimit, 20, 0, 200);
  const timeoutMs = 60_000 * bounded(raw.timeoutMinutes, 45, 1, 240);
  const resultChars = bounded(raw.resultChars, 6000, 100, 40000);
  // 1.0.2 用宿主 startActivation 的 delivery:'parent' 把结果推回派单会话；
  // 1.0.3 改走 sessionController.create 后这条通知丢了。这里按同一配置键补回来。
  const notifyMode = ['off','inject','followup','failures'].includes(String(raw.notifyMode || ''))
    ? String(raw.notifyMode)
    : (raw.notifyParent === true ? 'followup' : 'off');
  const notifyHub = raw.notifyHub !== false;
  const reconcileStaleMinutes = Math.max(1, Number(raw.reconcileStaleMinutes) || 30);
  const receiptMode = ['task', 'message', 'off'].includes(String(raw.receiptMode || '')) ? String(raw.receiptMode) : 'task';
  // 中枢正在跑回合时，回执卡按 next-step 投递（不结束当前回合）。默认开，显式 false 才关。
  const receiptMidTurn = raw.receiptMidTurn !== false;
  const inboxDir = join(dir, 'inbox');
  const autoRetryMax = bounded(raw.autoRetry, 0, 0, 3);
  const autoRetryDelayMs = Math.max(500, Number(raw.autoRetryDelayMs) || 3000);
  const tasks = new Map();
  const reviewers = new Map(); // Write-ahead reservations survive even unsuccessful creation.
  const guarded = new Map(); // session id -> delivered task, including uncertain records
  const retrying = new Set();
  const cancelledAt = new WeakMap();
  const announcedReceipts = new Set(); // 本进程已推开过的回执任务号：文件标记失败也不会重复投递
  const receiptNoticeRetries = 3; // 推送未获宿主确认时最多重试几次，之后记 receiptNoticeFailed 停止重试
  let guardReady = false;
  const launches = new Map();
  let disposed = false;
  const warn = (text) => ctx.logger?.warn?.('[subagent-delegate] ' + text);
  const persist = (task) => save(join(taskDir, task.id + '.json'), JSON.stringify(task, null, 2));
  const persistSafely = (task) => { try { if (typeof raw.onTask === 'function') raw.onTask(task); } catch { /* 账本失败不影响任务 */ } try { persist(task); } catch { warn('未能写入任务 ' + task.id); } };
  for (const entry of storedTasks()) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || !idFormat.test(entry.name.slice(0, -5))) continue;
    try {
      const task = JSON.parse(readFileSync(ownedFile(dir,join(taskDir,entry.name)), 'utf8'));
      if (task?.id + '.json' !== entry.name || !statuses.includes(task.status) || typeof task.parentSessionId !== 'string') continue;
      if (active(task)) {
        // v1.3 records had no write-ahead marker: a running target cannot be assumed clear.
        const hold = task.status === 'uncertain' || task.messageId || task.delivered || (task.status === 'running' && !task.replayVersion && (task.targetSessionId || task.childSessionId));
        Object.assign(task, hold ? { status: 'uncertain', stopRequested: task.stopRequested || 'interrupted', error: '投递可能已生效，目标仍锁住。请按任务号核对。' }
          : { status: 'interrupted', finishedAt: iso(), error: '宿主重启或插件重载，未投递，未自动重派。' });
        if (hold) guarded.set(task.childSessionId || task.targetSessionId, task);
        // Reconstruct conservative locks in memory. Do not migrate or rewrite a
        // prior generation merely because this plugin is loaded in a normal chat.
      }
      tasks.set(task.id, task);
      if (reservedReviewer(task.reviewerSessionId)) reviewers.set(task.reviewerSessionId, task);
    } catch { warn('跳过无法读取的任务记录 ' + entry.name); }
  }

  /** 目标会话的 header.cwd；live 时才读得到，读不到返回 undefined。 */
  function headerCwdOf(sessionId) {
    try {
      const live = ctx.get('sessions')?.get?.(sessionId);
      if (live?.header?.cwd) return live.header.cwd;
    } catch { /* ignore */ }
    try {
      const agent = ctx.get('agents')?.get?.(sessionId);
      if (agent?.session?.header?.cwd) return agent.session.header.cwd;
    } catch { /* ignore */ }
    return undefined;
  }

  function workspaces() {
    const registry = ctx.get('workspaceRegistry');
    if (!registry?.list) throw new Error('宿主没有 workspaceRegistry，无法校验工作区。');
    const list = registry.list() ?? [];
    const archived = (() => { try { return registry.archivedSessionIds ?? []; } catch { return []; } })();
    return { list, archived };
  }

  async function callerScope(parent, signal) {
    const { list, archived } = workspaces();
    const owned = list.filter((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(parent.session.id));
    if (owned.length > 0) return { list, archived, scopes: owned };
    const cwd = canonical(await ctx.workingDirectory.ensure(parent, signal));
    const matched = list.filter((ws) => canonical(ws?.path) === cwd);
    if (matched.length > 0) return { list, archived, scopes: matched };
    throw new Error('无法确定派单会话所属工作区，不能列出或定向派单。');
  }

  /**
   * 校验 targetSessionId：必须带会话号形状、未归档、存在、与派单会话同工作区，
   * 且（可读到时）它的 cwd 就是该工作区目录。任何一条不满足都明确报错，绝不静默新建。
   */
  async function resolveTarget(targetSessionId, parent, signal) {
    if (!targetFormat.test(targetSessionId)) throw new Error('targetSessionId 格式不正确：应为 session- 开头的会话 id。');
    const { list, archived, scopes } = await callerScope(parent, signal);
    if (archived.includes(targetSessionId)) throw new Error('目标对话 ' + targetSessionId + ' 已归档，不能继续派单。');
    const owner = list.find((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(targetSessionId));
    if (!owner) throw new Error('目标对话 ' + targetSessionId + ' 不在任何工作区（或不存在），拒绝派单；要新开对话请省略 targetSessionId。');
    const scope = scopes.find((ws) => ws.id === owner.id);
    if (!scope) throw new Error('目标对话 ' + targetSessionId + ' 不在派单会话所在的工作区「' + (scopes[0]?.title ?? scopes[0]?.path ?? '?') + '」内，拒绝跨工作区派单。');
    const cwd = canonical(owner.path);
    const headerCwd = headerCwdOf(targetSessionId);
    if (headerCwd !== undefined && canonical(headerCwd) !== cwd) {
      throw new Error('目标对话 ' + targetSessionId + ' 的 cwd（' + headerCwd + '）与工作区路径（' + cwd + '）不一致，拒绝派单。');
    }
    return { workspace: owner, cwd, scopes };
  }

  function lastActivityOf(session) {
    try {
      const events = session?.snapshotEvents?.() ?? [];
      if (events.length > 0) return events[events.length - 1].time;
      return session?.header?.createdAt;
    } catch { return undefined; }
  }
  /**
   * 未决任务“多久没动”的可用时间戳：优先 finishedAt，其次 updatedAt，最后 createdAt。
   * 全都读不到返回 NaN——调用方必须按“不可判定”保守处理，不能当成陈旧。
   */
  function staleStampOf(task) {
    for (const value of [task?.finishedAt, task?.updatedAt, task?.createdAt]) {
      const at = value ? Date.parse(value) : NaN;
      if (Number.isFinite(at)) return at;
    }
    return NaN;
  }

  function activeTaskCount(sessionId) {
    let count = 0;
    for (const task of tasks.values()) {
      if (!active(task)) continue;
      if (task.childSessionId === sessionId || task.targetSessionId === sessionId) count += 1;
    }
    return count;
  }

  /** 会话是不是 Nexus 派出的子对话：新建子会话永久是；定向会话只在它手上有活跃任务时临时是。 */
  function childRoleOf(sessionId) {
    if (reservedReviewer(sessionId)) return 'reviewer';
    let persistent = false;
    let activeTarget = false;
    for (const task of tasks.values()) {
      if (task.childSessionId !== sessionId && !(task.messageId && task.targetSessionId === sessionId)) continue;
      if (task.delivery !== 'existing' && !task.targetSessionId) persistent = true;
      if (active(task)) activeTarget = true;
    }
    if (persistent) return 'child';
    if (activeTarget) return 'child-active';
    return '';
  }

  function childRoleText(role) {
    return '## Nexus 子对话\n你是 Nexus 中枢派出的子对话。宿主的原生 root agent 身份不等于 Nexus 中枢。只执行当前任务：不要调用 subagent_delegate、subagent、subagent_fork、workflow 或团队/创建子智能体工具，也不要用 send_message / interrupt_agent 指挥其他会话代为派单。不要创建新的对话或中枢；直接给出结果、验证和限制。' + (role === 'reviewer' ? '\n' + reviewRoleText : '');
  }

  /** 把回执推回派单会话；失败只告警，不影响任务状态。 */
  // 中枢绑定表：<profile>/nexus-hubs.v1.json，5s 缓存
  let hubCache = { at: 0, ids: new Set() };
  function profileDirOf() {
    try { const d = ctx.get('profileContext')?.dir; if (d) return d; } catch { /* ignore */ }
    return process.env.DSH_PROFILE_DIR
      || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop');
  }
  function hubIds() {
    const now = Date.now();
    if (now - hubCache.at < 5000) return hubCache.ids;
    const ids = new Set();
    try {
      const rec = JSON.parse(readFileSync(join(profileDirOf(), 'nexus-hubs.v1.json'), 'utf8'));
      for (const pair of rec?.entries || []) if (Array.isArray(pair) && pair[1]) ids.add(String(pair[1]));
    } catch { /* 无绑定表 */ }
    hubCache = { at: now, ids };
    return ids;
  }
  function parentIsHub(parent) { return Boolean(parent?.session?.id && hubIds().has(String(parent.session.id))); }
  // notifyMode 显式为 off 时：中枢仍要收到回执（否则中枢只能靠轮询，容易“工作停住”）
  function effectiveNotifyMode(parent) {
    if (notifyMode !== 'off') return notifyMode;
    return notifyHub !== false && parentIsHub(parent) ? 'followup' : 'off';
  }
  /** 回执落成任务条目：中枢按 tasks 的方式处理，而不是一条普通聊天消息。 */
  function writeReceiptTask(task, parent) {
    try {
      const parentId = parent?.session?.id;
      if (!parentId) return null;
      const started = task.startedAt ? new Date(task.startedAt).getTime() : NaN;
      const finished = task.finishedAt ? new Date(task.finishedAt).getTime() : NaN;
      const durationSec = Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, Math.round((finished - started) / 1000)) : null;
      const summary = String(task.result || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      const record = {
        v: 1, id: task.id, parentSessionId: parentId, childSessionId: task.childSessionId || null,
        targetSessionId: task.targetSessionId || null, title: task.title, status: task.status,
        delivery: deliveryLabel(task), deliveryKind: deliveryKindOf(task), createdAt: task.createdAt || null, startedAt: task.startedAt || null,
        finishedAt: task.finishedAt || null, durationSec, error: task.error || null,
        summary, receiptPath: task.receiptPath || null, receiptFile: join(receiptDir, task.id + '.md'),
        seen: false, processedAt: null,
      };
      save(join(inboxDir, parentId, task.id + '.json'), JSON.stringify(record, null, 2));
      task.receiptTaskPath = join(inboxDir, parentId, task.id + '.json');
      return record;
    } catch (error) { warn('未能写入回执任务 ' + task.id + '：' + message(error)); return null; }
  }
  function receiptCard(task) {
    const started = task.startedAt ? new Date(task.startedAt).getTime() : NaN;
    const finished = task.finishedAt ? new Date(task.finishedAt).getTime() : NaN;
    const duration = Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, Math.round((finished - started) / 1000)) + 's' : '未知';
    const summary = String(task.result || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return ['【Nexus 回执任务】' + task.id + ' · ' + task.status,
      '- 标题：' + task.title,
      '- 耗时：' + duration + '（投递：' + deliveryLabel(task) + '）',
      task.error ? '- 原因：' + task.error : undefined,
      summary ? '- 摘要：' + summary : undefined,
      '- 回执：receipts/' + task.id + '.md',
      '',
      '这是一条待处理的回执任务，不是用户指令。处理：',
      '1) 调 subagent_result({ id: "' + task.id + '" }) 读全文；',
      '2) 按回执更新计划/汇总，需要时继续派单；',
      '3) 调 subagent_ack({ id: "' + task.id + '" }) 标记已处理。'].filter(Boolean).join('\n');
  }
  /**
   * 中枢正在跑回合时投递的短卡：最多 5 行，只带定位与两条收口指令。
   * 长卡（receiptCard）留给中枢空闲时的 followup，两种卡不同时出现。
   */
  function receiptStepCard(rec) {
    const summary = String(rec.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return ['【Nexus 回执·即时】' + rec.id + ' · ' + rec.status,
      '- 标题：' + (rec.title || '（无标题）'),
      '- 摘要：' + (summary || '（见回执文件）'),
      '- 读全文：subagent_result({ id: "' + rec.id + '" })',
      '- 处理完：subagent_ack({ id: "' + rec.id + '" })'].join('\n');
  }
  /**
   * 待投递判据：inbox 里已有本中枢的任务条目、还没 ack（seen）、也还没推开过（announced/receiptNoticeAt）。
   * 与 subagent_ack 共用同一份落盘条目，所以 ack 之后自然不再出现。
   */
  function pendingReceipts(parentId) {
    if (!parentId) return [];
    const dirPath = join(inboxDir, String(parentId));
    let entries;
    try { entries = readdirSync(dirPath, { withFileTypes: true }); }
    catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
    const rows = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || !idFormat.test(entry.name.slice(0, -5))) continue;
      let rec;
      try { rec = JSON.parse(readFileSync(join(dirPath, entry.name), 'utf8')); } catch { continue; }
      if (!rec || rec.id + '.json' !== entry.name || String(rec.parentSessionId) !== String(parentId)) continue;
      if (rec.seen === true || rec.announced === true || rec.receiptNoticeAt || rec.receiptNoticeFailed === true || announcedReceipts.has(rec.id)) continue;
      if (tasks.get(rec.id)?.seen === true) continue;
      rows.push({ path: join(dirPath, entry.name), rec });
    }
    return rows.sort((a, b) => String(a.rec.finishedAt || a.rec.createdAt || '').localeCompare(String(b.rec.finishedAt || b.rec.createdAt || '')));
  }
  /** 记“已推开”：先记内存再写盘，写盘失败也不会在同进程重复投递。 */
  function markReceiptAnnounced(filePath, known, via) {
    if (!filePath) return false;
    const rec = known || (() => { try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return null; } })();
    if (!rec?.id) return false;
    announcedReceipts.add(rec.id);
    if (rec.seen === true || rec.announced === true) return false;
    rec.announced = true; rec.announcedVia = via; rec.receiptNoticeAt = iso();
    delete rec.receiptNoticeFailed;
    try { save(filePath, JSON.stringify(rec, null, 2)); return true; }
    catch (error) { warn('未能写回执投递标记 ' + rec.id + '：' + message(error)); return true; }
  }
  /**
   * 推送未获宿主确认（P2-5）：只累计一次尝试，绝不写 announced。
   * 满 receiptNoticeRetries 次仍确认不了 → 任务 JSON 记 receiptNoticeFailed:true，停止重试，
   * 避免每个 step 都往中枢收件箱重刷同一张卡。
   */
  function markReceiptAttempt(filePath, known, via) {
    if (!filePath) return null;
    const rec = known || (() => { try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return null; } })();
    if (!rec?.id) return null;
    rec.retryCount = (Number.isInteger(rec.retryCount) ? rec.retryCount : 0) + 1;
    rec.receiptNoticeAttemptAt = iso();
    rec.receiptNoticeVia = via;
    if (rec.retryCount >= receiptNoticeRetries) {
      rec.receiptNoticeFailed = true;
      announcedReceipts.add(rec.id);
      const task = tasks.get(rec.id);
      if (task) { task.receiptNoticeFailed = true; task.receiptRetryCount = rec.retryCount; persistSafely(task); }
      warn('回执 ' + rec.id + ' 推送 ' + rec.retryCount + ' 次仍未获宿主确认，已停止重试。');
    }
    try { save(filePath, JSON.stringify(rec, null, 2)); }
    catch (error) { warn('未能写回执投递尝试 ' + rec.id + '：' + message(error)); }
    return rec;
  }
  /** steer/inject 的入队证据：本次消息是否真的出现在宿主的 next-step 队列里。 */
  function stepQueued(parent, msg) {
    try {
      const step = parent?.inbox?.nextStep;
      return Array.isArray(step) && step.some((m) => m?.id === msg.id);
    } catch { return false; }
  }
  /**
   * 中枢正在跑回合 → 把待处理回执塞进宿主收件箱的 next-step（不结束当前回合，也不新开回合）。
   * 优先 agent.steer：它= next-step 入队 + 唤醒，运行中在下一个 step 边界被认领，空闲时自己开回合，
   * 投递不会永久停在队列里；宿主没有 steer 才退到 inject（next-step 但不唤醒）。
   * 机制证据见 docs/RECEIPT-MIDTURN-20261128.md。
   *
   * 只有**确认入队**才写 announced：steer 调用后必须看到消息出现在 inbox.nextStep（或宿主明确
   * 返回成功）；拿不到证据就只累计一次尝试，下个 step 再试，最多 3 次。inject 无唤醒能力，沿用
   * “未抛错即算入队”；followup 的 next-turn 语义由宿主队列保证（见 notifyParent）。
   * @returns 本次实际投递成功的任务号集合；空集表示没投，调用方应回落 followup。
   */
  function deliverStepReceipts(parent) {
    const delivered = new Set();
    if (!receiptMidTurn || parent?.status !== 'running') return delivered;
    const push = typeof parent.steer === 'function' ? 'steer' : (typeof parent.inject === 'function' ? 'inject' : '');
    if (!push) return delivered;
    for (const row of pendingReceipts(parent.session?.id)) {
      const card = receiptStepCard(row.rec);
      const source = { kind:'subagent-settled', form:'notice', summary:card.slice(0,120), ...(row.rec.childSessionId ? { senderSessionId: row.rec.childSessionId } : {}) };
      // DSH 收件箱按 UserMessage.id 去重，且要求 role；不能只传 content/source。
      const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: card }], source };
      let confirmed;
      try {
        const result = parent[push](msg);
        confirmed = push !== 'steer' || result === true || result?.ok === true || stepQueued(parent, msg);
      } catch (error) {
        warn('未能按 step 投递回执 ' + row.rec.id + '：' + message(error));
        confirmed = false;
      }
      if (!confirmed) {
        warn('回执未获宿主入队确认（' + push + '），下个 step 再试：' + row.rec.id);
        markReceiptAttempt(row.path, row.rec, push);
        continue;
      }
      markReceiptAnnounced(row.path, row.rec, push);
      delivered.add(row.rec.id);
    }
    return delivered;
  }
  function notifyParent(task) {
    const parent = launches.get(task.id)?.parent;
    if (!inMode(parent)) return;
    const mode = effectiveNotifyMode(parent);
    // 默认 off：普通对话只落盘（tasks/ + receipts/），不往聊天记录里塞消息。
    // 中枢例外：followup 推回，让编排继续。
    if (mode === 'off') return;
    // failures：只有失败/超时/中断才推
    if (mode === 'failures' && (task.status === 'done' || task.status === 'cancelled')) return;
    const taskMode = receiptMode === 'task' && parentIsHub(parent);
    try {
      if (!task.childSessionId) return;
      // 中枢正在跑回合：短卡按 next-step 投递，本单投到了就不再 followup（同一任务只推一次）。
      if (taskMode && parent?.status === 'running' && deliverStepReceipts(parent).has(task.id)) return;
      const body = taskMode ? receiptCard(task)
        : ['【subagent-delegate】' + task.id + ' ' + task.status + '：' + task.title,
          '投递方式：' + deliveryLabel(task),
          task.error ? '原因：' + task.error : undefined,
          '用 subagent_result 读取回执（id: ' + task.id + '）。'].filter(Boolean).join('\n');
      const source = { kind:'subagent-settled', form:'notice', summary:body.split('\n')[0].slice(0,120), senderSessionId:task.childSessionId };
      const content = [{ type: 'text', text: body }];
      if (mode === 'inject') {
        if (typeof parent.inject !== 'function') { warn('宿主没有 inject，跳过本次注入通知：' + task.id); return; }
        // DSH 收件箱按 UserMessage.id 去重，且要求 role；不能只传 content/source。
        parent.inject({ id: randomUUID(), role: 'user', content, source });
        if (taskMode) markReceiptAnnounced(task.receiptTaskPath, null, 'inject');
      } else if (typeof parent.followup === 'function') {
        selection(parent.model?.current?.()); // never wake a private or unknown parent route
        parent.followup({ id: randomUUID(), role: 'user', content, source });
        if (taskMode) markReceiptAnnounced(task.receiptTaskPath, null, 'followup');
      }
    } catch (error) { warn('未能通知派单会话：' + message(error)); }
  }

  function finish(task, status, error, result = '') {
    if (!active(task)) return;
    if (guarded.get(task.childSessionId) === task) guarded.delete(task.childSessionId);
    Object.assign(task, { status, error, result, finishedAt: iso() });
    // 先落账本（onTask 可能回填 task.spinning），再写回执，回执里才能带上打转结论
    try { if (typeof raw.onTask === 'function') raw.onTask(task); } catch { /* 账本失败不影响任务 */ }
    try {
      save(join(receiptDir, task.id + '.md'), ['# ' + task.title, '', '- 任务：' + task.id, '- 状态：' + status,
        '- 投递方式：' + deliveryLabel(task),
        '- 投递类型：' + deliveryKindOf(task),
        ...(task.stopCode ? ['- 停止码：'+task.stopCode] : []),
        ...(task.reviewOnly ? ['- 身份：独立只读审查员 ' + task.reviewerSessionId,
          '- 本任务实际路由：' + (task.actualRoute ? JSON.stringify(task.actualRoute) : '无回合证据')] : []),
        ...(task.childSessionId ? [task.targetSessionId ? '- 投递到已有对话：' + task.childSessionId : '- 新会话：' + task.childSessionId] : []),
        '- 完成时间：' + task.finishedAt,
        ...(task.spinning ? ['- 打转：' + task.spinning] : []),
        '', ...(error ? [error, ''] : []), result, ''].join('\n'));
      task.receiptPath = join(receiptDir, task.id + '.md');
      task.receiptSaved = true;
    } catch (err) { warn('未能写入回执 ' + task.id + '：' + message(err)); }
    // 终态必须落盘：读端（面板/hub/重启恢复）都只认 tasks/<id>.json。
    try { persist(task); } catch (err) { warn('未能写入任务终态 ' + task.id + '：' + message(err)); }
    // moved 语义（P3-15）：终态（failed/timeout/cancelled/interrupted）= 有实质进展 → true；
    // queued→running 只算启动，由账本状态行记 false（本处不产该行）。deliver 行同见下方。
    try { if (status !== 'done' && typeof raw.onStep === 'function') raw.onStep({ taskId: task.id, parentSessionId:task.parentSessionId, kind: 'step', action: 'finish:' + status, moved: true, cwd: task.cwd || '' }); } catch { /* ignore */ }
    try { const parent = launches.get(task.id)?.parent; if (parent && inMode(parent) && parentIsHub(parent) && receiptMode !== 'off') writeReceiptTask(task, parent); } catch { /* 回执任务失败不影响任务 */ }
    try { notifyParent(task); } catch { /* 通知失败不影响任务 */ }
    try { scheduleAutoRetry(task, status, result, launches.get(task.id)?.parent); } catch { /* 自动重派永不抛给宿主 */ }
  }
  function locked(task, why) {
    if (!active(task)) return;
    Object.assign(task, { status: 'uncertain', error: why || '未能证明已撤回或回合已结束；保留目标锁。请用 subagent_reconcile 核对。' });
    persistSafely(task);
  }
  function inspect(task, agent) {
    if (agent?.session?.id !== task.childSessionId || !Number.isSafeInteger(task.startSeq)) return {};
    return evidence(task, agent.session.snapshotEvents(task.startSeq));
  }
  function settle(task, e) {
    if (e.discarded) { finish(task, task.stopRequested || 'cancelled', '宿主队列日志证实本条消息已撤回。'); return true; }
    if (!e.closed) return false;
    task.turn = e.turn;
    if (e.actualRoute) task.actualRoute = e.actualRoute;
    task.turnReason = e.reason;
    const st = e.stop ?? normalizeStop(e.reason);const kind=st.kind;
    Object.assign(task,{stopCode:st.code,stop:st,...(e.warnings?.length?{normalizerWarnings:e.warnings}:{})});
    if (kind === 'aborted') finish(task, task.stopRequested || 'cancelled', undefined, e.mixed ? '' : e.text);
    else if (kind === 'completed' && e.seen && !e.mixed && !e.mismatch && e.actualRoute && e.text) finish(task, 'done', undefined, e.text);
    else finish(task, 'failed', task.routeError || (st.code==='error' && e.reason?.error?.message) || st.description || (kind === 'completed' ? '缺少本单独占的正文或实际路由证据。' : '回合结束：' + kind), e.mixed ? '' : e.text);
    return true;
  }
  // No await between checking the exact current boundary and cancel(). Cancel is
  // merely a request: even a successful call cannot release the lock before turn/end.
  function reconcile(task, agent, tryCancel = false) {
    if (!active(task)) return true;
    if (!task.messageId || agent?.session?.id !== task.childSessionId) return false;
    const e = inspect(task, agent);
    if (settle(task, e)) return true;
    if (!tryCancel) return false;
    if ([...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(m => sameMessage(task, m)) && agent.inbox.remove(task.messageId) === true) {
      finish(task, task.stopRequested || 'cancelled', '已精确撤回尚未认领的消息。'); return true;
    }
    const boundary = ctx.get('agents')?.turnBoundaryOf?.(agent.session);
    if (e.open && !e.mixed && !task.mixedClaim && agent.status === 'running' && boundary?.lastTurn === e.turn && boundary.openTurnStartSeq === e.startSeq && Number.isSafeInteger(e.startSeq)) {
      if (cancelledAt.get(task) !== agent) {
        agent.cancel({ kind: 'user' }, { keepInbox: true }); cancelledAt.set(task, agent);
      }
      return settle(task, inspect(task, agent));
    }
    return false;
  }
  // Durable turn/start is written before the LIVE inbox claim. Persist the association
  // now, including failures before the loop can append user/message. Never infer it from idle.
  ctx.on('agent/inbox/claimed', ({ agent, message: msg, turn }) => {
    const t = guarded.get(agent.session.id);
    if (!t || !Number.isSafeInteger(turn)) return;
    if (sameMessage(t, msg) && t.turn === undefined) {
      t.turn = turn; if (t.foreignClaimTurn === turn) t.mixedClaim = true; persistSafely(t);
    } else if (msg.id !== t.messageId && ['user', 'agent-message'].includes(msg.source?.kind)) {
      t.foreignClaimTurn = turn; if (t.turn === turn) t.mixedClaim = true; persistSafely(t);
    }
  });
  ctx.on('agent/inbox/discarded', ({ agent, message: msg }) => {
    const t = guarded.get(agent.session.id);
    // replace() also emits discarded. A replacement retaining the id is not
    // proof of withdrawal: corroborate against the durable splice log.
    if (t?.messageId === msg.id) queueMicrotask(() => {
      // rc.5 steer = remove + reinsert synchronously, not a withdrawal.
      if (disposed || !active(t)) return;
      try { if (settle(t, inspect(t, agent))) launches.get(t.id)?.wake?.(); } catch (e) { warn(message(e)); }
    });
  });
  ctx.on('session/event', (session, ev) => {
    if (ev.type !== 'turn/end') return;
    const t = guarded.get(session.id);
    if (t) launches.get(t.id)?.wake?.();
  });
  ctx.on('agent/pre-step', (ev, next) => {
    const sid = ev.agent.session.id;
    const t = guarded.get(sid);
    // 中枢补投：回合正在跑时，inbox 里还没推开的回执在下一个 step 补一张短卡（每单只补一次）。
    // 不返回 decision —— 只入队 next-step，由宿主自己在下一个边界认领，绝不改写当前 step 的 messages。
    if (!t && receiptMidTurn && ev.agent?.status === 'running' && hubIds().has(String(sid))) {
      try { deliverStepReceipts(ev.agent); } catch (error) { warn('未能补投回执：' + message(error)); }
    }
    // Lifetime role, not just the first message/claimed turn (including the creation
    // window, another human turn, and an agent restored after the task finished).
    if (reservedReviewer(sid)) {
      try {
        verifyReviewer(ev.agent, reviewers.get(sid));
        verifyHostPolicy(ctx, ev.agent);
        if (t) verifyHostPolicy(ctx, launches.get(t.id)?.parent);
      }
      catch (e) { if (t) { t.routeError = message(e); persistSafely(t); } return { kind:'reject' }; }
    }
    if (!t || !(t.turn === ev.turn || ev.messages?.some(m => sameMessage(t, m)))) return next();
    // Queue 'steer' moves our input into an already-running human turn. It
    // isn't ours to stop. Remove only that input from the offered decision.
    if (inspect(t, ev.agent).diverted) {
      t.mixedClaim = true; persistSafely(t);
      return Promise.resolve(next()).then(d => d.kind !== 'enter' ? d : { ...d, messages:d.messages.filter(m => !sameMessage(t,m)) });
    }
    try {
      verifyCwd(ev.agent.session, t.cwd);
      const parent = launches.get(t.id)?.parent;
      if (!parent || t.stopRequested || !sameRoute(authorize(parent, ev.modelSelection), t)) throw new Error('执行时路由、授权或任务状态已变化。');
      // inheritPermissionsOnTarget=true 时派单方 mode 已在 execute 里写入目标并读回核对；
      // 这里以及后续 pre-step/guard 只兜底“不得更宽”，写失败只 warn 不阻断投递。
      verifySandbox(parent, ev.agent);
      if (ev.messages.some(m => m.id !== t.messageId && m.source?.kind === 'user')) t.mixedClaim = true;
    } catch (error) { t.routeError = message(error); persistSafely(t); return { kind: 'reject' }; }
    return next();
  }, { prepend: true });

  function scheduleAutoRetry(task, status, result, parent) {
    if (!inMode(parent) || task.stop?.retryable === false || !parent || !autoRetryMax || status !== 'failed' || result || task.messageId || task.childSessionId || task.reviewCreationStarted || task.targetSessionId || (task.retries || 0) >= autoRetryMax) return;
    const timer=setTimeout(() => {timers.delete(task.id); if (!disposed && inMode(parent)) void retry(task,parent,new AbortController().signal).catch(e=>warn(message(e)));},autoRetryDelayMs);timer.unref?.();timers.set(task.id,{timer,sid:task.parentSessionId});
  }
  function pump() {
    if (disposed) return;
    for (const run of launches.values()) {
      if (run.task.status !== 'queued') continue;
      if ([...launches.values()].filter(x => x.started).length >= concurrency) break;
      run.started = true;
      // P3-11：pump 里不能裸起跑 execute。execute 自身有 try/catch，但最后的 finally
      // （run.settled()/pump()）以及 try 之前的赋值仍可能异步抛错；裸 void 会变成
      // 进程级 unhandledRejection。这里必须接住并记录，不能只 void。
      execute(run).catch(e => warn('派单执行异常（已记录，不影响其它任务）：' + message(e)));
    }
  }
  function requireFree(agent) {
    const { nextTurn, nextStep } = agent?.inbox || {};
    if (agent?.status !== 'idle' || !Array.isArray(nextTurn) || nextTurn.length || !Array.isArray(nextStep) || nextStep.length || !Number.isSafeInteger(agent.session.seq)) throw new Error('目标对话忙、队列非空或状态不明，不投递。');
  }
  // A workspace root controls confined processes; additional roots grant only
  // file-tool writes on Windows. Never substitute a parent extra root for its
  // process workspace. Missing or non-local physical roots fail closed.
  // 目标比派单方更宽 = 拒绝（不得升级目标权限）；更窄允许。定向
  // inheritPermissionsOnTarget 的真实继承由 inheritTargetPolicy 写入 + 读回负责。
  function verifySandbox(parent, recipient) {
    verifyHostPolicy(ctx, parent);
    needMode(parent,true);needMode(recipient,true);
    verifyHostPolicy(ctx, recipient);
    const svc = ctx.get('sandboxPolicy');
    const p = svc.resolve({ session: parent.session });
    const c = svc.resolve({ session: recipient.session });
    const modes = ['read-only', 'workspace-write', 'danger-full-access'];
    const a = modes.indexOf(p?.mode), b = modes.indexOf(c?.mode);
    if (a < 0 || b < 0 || b > a) throw new Error('派单双方有效沙箱模式不兼容；不会升级目标权限。');
    if (b !== 1 || a !== 1) return;
    const roots = policy => {
      const extras = policy.additionalWritableRoots ?? [];
      if (!Array.isArray(extras)) throw new Error('无法验证附加可写目录。');
      return [policy.workspaceRoot,...extras].map(p => {
        if (typeof p !== 'string' || !isAbsolute(p)) throw new Error('无法验证沙箱写入根目录。');
        const physical = realpathSync(p);
        if (relative(resolve(p), physical) !== '') throw new Error('沙箱目录有符号链接或重定向，无法证明授权子集。');
        return physical;
      });
    };
    const inside = (base, path) => { const r = relative(base,path); return !isAbsolute(r) && r !== '..' && !r.startsWith('..'+sep); };
    const allowed = roots(p), requested = roots(c);
    if (!inside(allowed[0],requested[0]) || !requested.every(r => allowed.some(base => inside(base,r)))) throw new Error('目标可写范围超出派单方授权。');
  }
  function verifyCwd(session, expected) {
    const actual = ctx.workingDirectory.get(session);
    if (typeof actual !== 'string' || !isAbsolute(actual) || realpathSync(actual) !== expected) throw new Error('会话实际工作目录不符或不可验证。');
  }
  function checkRecipient(parent, sid) {
    if (reservedReviewer(sid)) throw new Error('独立审查会话不能复用为定向目标。');
    if (raw.isBoundHub?.(sid)) throw new Error('目标已绑定为中枢，不得接管为子对话。');
    for (const t of tasks.values()) if (t.childSessionId === sid && !t.targetSessionId && t.parentSessionId !== parent.session.id) throw new Error('目标是另一派单会话的专用子对话。');
  }
  function sameScope(parent, task) {
    const { list, archived } = workspaces();
    const owner = list.find(w => w.sessionIds?.includes(task.targetSessionId));
    if (!owner || archived.includes(task.targetSessionId) || canonical(owner.path) !== task.cwd || !owner.sessionIds.includes(parent.session.id)) throw new Error('目标工作区归属已变化或无法证明。');
  }
  async function execute(run) {
    const { task, parent, route, controller: {signal} } = run;
    Object.assign(task, { status: 'running', startedAt: iso() });
    run.timer = setTimeout(() => stop(run, 'timeout'), timeoutMs); run.timer.unref?.();
    try {
      persist(task);
      await preflight(parent, route, signal);
      signal.throwIfAborted();
      let agent = run.targetAgent;
      if (!agent) {
        const cwd = await validatedCwd(ctx, parent, task.cwd, signal);
        if (cwd !== task.cwd || !sameRoute(route, getRoute(parent, run.routeRequest, defaultRoute))) throw new Error('工作目录、模型或授权已变化。');
        const ws = await ctx.get('workspaceRegistry')?.resolveByPath?.(cwd);
        signal.throwIfAborted();
        needMode(parent,true);verifyHostPolicy(ctx, parent);
        const placement = ws && canonical(ws.path || cwd) === cwd ? {workspaceId:ws.id} : {cwd};
        if (task.reviewOnly) {
          // The named rc.5 create may publish/attach the agent before it resolves (or throws).
          // The lifetime role was persisted before calling it. Never retry ambiguous creation automatically.
          task.reviewCreationStarted = true; persist(task);
          placement.sessionId = task.reviewerSessionId;
        }
        const created = await ctx.get('sessionController').create(placement);
        if (task.reviewOnly && created?.sessionId !== task.reviewerSessionId) throw new Error('宿主未返回预留的独立审查身份；不投递。');
        if (!created?.sessionId) throw new Error('宿主没有返回新会话 id。');
        task.childSessionId = created.sessionId; task.childName = task.title; persistSafely(task);
        agent = ctx.get('agents')?.get?.(task.childSessionId);
        if (!agent?.session) throw new Error('新会话创建后没有激活。');
      }
      run.agent = agent;
      signal.throwIfAborted();
      if (agent.session?.id !== (task.targetSessionId || task.childSessionId) || !agent.session.header?.cwd || canonical(agent.session.header.cwd) !== task.cwd) throw new Error('目标会话身份或目录不符。');
      requireFree(agent);
      if (agent.session.header.origin === 'subagent') throw new Error('目标由原生子代理管理。');
      // Maintenance is an atomic idle-only reservation; it rejects even when maintenance
      // presents status=idle. Enqueue synchronously; wake is latched until the lease exits.
      await agent.runMaintenance(async lease => {
        signal.throwIfAborted(); lease.throwIfAborted();
        requireFree(agent);
        if (ctx.get('agents').get(agent.session.id) !== agent) throw new Error('目标身份已变化。');
        if (task.targetSessionId) {
          checkRecipient(parent, task.targetSessionId);
          sameScope(parent, task);
          if(task.autoReused){
            const level=readProviderPressure(ctx,agent.session);
            if(!level.available || level.pressure+Buffer.byteLength(task.prompt)+2048>=level.markThreshold || !sameRoute(route,getRoute(parent,run.routeRequest,defaultRoute)) || ctx.get('approval').overrideOf(parent.session)!==ctx.get('approval').overrideOf(agent.session)) throw Error('自动复用条件已变化，未投递。');
            verifySandbox(parent,agent,true);
          }
          if (run.targetSeq !== agent.session.seq || !sameRoute(route, authorize(parent, agent.model.current()))) throw new Error('目标对话或其当前模型已变化；不会修改已有对话。');
          // P1-3：显式开启 inheritPermissionsOnTarget 才持久改写目标权限；写后读回，失败只告警不阻断。
          // 必须放在 targetSeq 校验之后：append 会推进目标会话的 seq。
          inheritTargetPolicy(parent, agent.session);
        } else {
          const history = agent.session.snapshotEvents();
          const preselected = history.some(e => e.type === 'model/selection');
          if (history.some(e => e.type === 'turn/start' || e.type === 'agent/inbox/spliced') || (preselected && !sameRoute(agent.model.current(), route))) throw new Error('新建对话已有其他活动或显式选择，不覆盖。');
          if (!sameRoute(route, getRoute(parent, run.routeRequest, defaultRoute))) throw new Error('派单期间父模型或授权已变化。');
          verifyHostPolicy(ctx, parent); verifyHostPolicy(ctx, agent);
          needMode(parent,true);task.modeSeed={parent:parent.session.id,seq:agent.session.seq,createdAt:agent.session.header.createdAt,at:Date.now()};persist(task);
          const inherited=modes.inherit(parent,agent);if(!inherited?.ok)throw Error(inherited?.error||'子会话模式继承失败。');
          if (task.reviewOnly) {
            agent.session.append('approval/policy', {policy:'never', source:'delegation'});
            agent.session.append('sandbox/mode', {mode:'read-only', source:'delegation'});
            verifyReviewMode(agent);
          } else inheritPolicy(parent, agent.session);
          if (!preselected) agent.model.select(route);
          if (!history.some(e => e.type === 'session/title')) {
            try { ctx.get('sessionTitle')?.rename?.(agent.session, task.title); } catch (e) { warn('设置新会话标题失败：' + message(e)); }
          }
        }
        requireFree(agent);
        verifyCwd(agent.session, task.cwd);
        verifySandbox(parent, agent);
        if (!sameRoute(route, authorize(parent, agent.model.current()))) throw new Error('无法验证实际选定模型。');
        const msg = { id: randomUUID(), role: 'user', content: [{type:'text', text: task.prompt}], source: {kind:'agent-message', form:'relay', senderSessionId:parent.session.id} };
        Object.assign(task, {childSessionId: agent.session.id, messageId: msg.id, startSeq: agent.session.seq, baselineRoute: routeFields(agent.session.requestHeader?.()?.config)});
        // Write-ahead marker survives a crash between inbox.splice and followup return.
        persist(task); guarded.set(agent.session.id, task);
        signal.throwIfAborted(); lease.throwIfAborted();
        if (task.reviewOnly) verifyReviewer(agent, task);
        agent.followup(msg); task.delivered = true; persistSafely(task);
        // moved 语义（P3-15）：消息已真正入队 = 有实质进展 → true。
        try { raw.onStep?.({ taskId:task.id, parentSessionId:task.parentSessionId, kind:'step', action:'deliver', moved:true, cwd:task.cwd }); } catch { /* telemetry */ }
      });
      // whenIdle is only a hint. Distinct turn evidence is required in both paths.
      let wake; const ended = new Promise(r => { wake = r; }); run.wake = wake;
      if (active(task) && !reconcile(task, agent, false) && !signal.aborted) {
        await Promise.race([ended, agent.whenIdle()]);
        if (!reconcile(task, agent, !!task.stopRequested)) locked(task);
      } else if (active(task) && !reconcile(task, agent, !!task.stopRequested)) locked(task);
    } catch (error) {
      if (task.messageId) {
        try { if (!reconcile(task, run.agent, !!task.stopRequested)) locked(task, message(error)); } catch { locked(task, message(error)); }
      } else {const st=normalizeStop({kind:'error',error});task.stop=st;task.stopCode=st.code;finish(task,task.stopRequested || 'failed',st.code==='error'?message(error):st.description);}
    } finally {
      clearTimeout(run.timer); launches.delete(task.id); run.settled(); pump();
    }
  }
  function stop(run, status) {
    if (!run || !active(run.task)) return;
    const t = run.task; t.stopRequested ??= status; persistSafely(t);
    run.controller.abort(); run.wake?.();
    if (!run.started) { finish(t, t.stopRequested); launches.delete(t.id); run.settled(); return; }
    if (t.messageId) {
      try { if (!reconcile(t, run.agent, true)) locked(t); } catch (e) { locked(t, message(e)); }
    }
  }

  function register(suffix, description, parameters, handler) {
    const required = Object.keys(parameters).filter((key) => parameters[key].required);
    const properties = Object.fromEntries(Object.entries(parameters).map(([key, { required: _, ...spec }]) => [key, spec]));
    ctx.tools.register({ name: 'subagent_' + suffix, description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec?.agent;
        if (!parent?.session?.id) return err('没有派单会话。');
        const owner = (t) => t?.parentSessionId === parent.session.id;
        try { needMode(parent); return await handler(args, parent, exec.signal, owner); }
        catch (error) { return err(message(error) || '操作失败'); }
      },
    });
  }

  // Synchronous selection through reservation (tasks.set): two concurrent admissions
  // cannot both reserve the same worker. Only examine live, bounded, complete logs.
  function chooseWorker(parent, cwd, route, a, growth, skip) {
    const pid=parent.session.id, all=[...tasks.values()], p=ctx.get('agents');
    const origins=all.filter(t=>t.parentSessionId===pid && t.delivery==='new' && !t.targetSessionId && t.modeSeed?.parent===pid && t.modeSeed.createdAt!=null && t.cwd===cwd && t.status==='done' && !t.reviewOnly && !t.request?.fresh && (!t.request?.context?.startsWith('NexusPlan/') || t.poolStage===true&&poolTicket(t.request?.context)));
    if(!origins.length)skip.add('无同源普通执行者');
    const bySession=new Map();
    for(const t of all){for(const sid of new Set([t.targetSessionId,t.childSessionId].filter(Boolean))){if(!bySession.has(sid))bySession.set(sid,[]);bySession.get(sid).push(t);}}
    const candidates=[];
    for (const origin of origins) {
      const sid=origin.childSessionId, agent=p?.get(sid);
      const rows=bySession.get(sid);
      if (!agent || !targetFormat.test(sid) || sid===pid || rows.some(active)){skip.add(agent?'非空闲或身份不符':'未加载');continue;}
      let gate='队列或工作区';
      try {
        requireFree(agent); checkRecipient(parent,sid); sameScope(parent,{targetSessionId:sid,cwd});
        verifyCwd(agent.session,cwd); gate='宿主策略/沙箱';verifySandbox(parent,agent,true);
        gate='审批/路由';const approval=ctx.get('approval');
        if (approval.overrideOf(parent.session)!==approval.overrideOf(agent.session) || !sameRoute(route,authorize(parent,agent.model.current()))){skip.add(gate);continue;}
        const mode=modes.get(agent), s=agent.session;
        if (!mode.enabled || (mode.sinceSeq!=null && mode.sinceSeq>origin.startSeq) || s.header.origin==='subagent' || s.header.createdAt!==origin.modeSeed.createdAt || canonical(s.header.cwd)!==cwd || s.seq>12000){skip.add('模式/会话标识');continue;}
        const pressure=readProviderPressure(ctx,s);
        if (!pressure.available || pressure.pressure+growth>=pressure.markThreshold){skip.add(pressure.available?'上下文余量不足':'上下文水位缺失');continue;}
        if(rows.some(t=>t.parentSessionId!==pid || t.status!=='done' || t.reviewOnly || (t!==origin && !t.autoReused))){skip.add('混合任务来源');continue;}
        const last=rows.reduce((x,y)=>x.startSeq>y.startSeq?x:y), events=s.snapshotEvents();
        const known=new Map(rows.map(t=>[t.messageId,t])), turns=new Set(rows.map(t=>t.turn));
        const ours=m=>known.has(m?.id)&&sameMessage(known.get(m.id),m);
        // rc.5 AgentLoop commits its own structured context snapshot as a user/message
        // during step admission, NOT via the inbox. Never exempt an inbox insertion,
        // a human turn, or text that merely looks like a reminder.
        let openTurn, inStep=false;
        const foreign=events.some((e,i)=>{
          if(e.seq!==i)return true;
          if(e.type==='turn/start'){openTurn=e.data?.turn;inStep=false;return !turns.has(openTurn);}
          if(e.type==='turn/end'){openTurn=undefined;inStep=false;}
          if(e.type==='step/start')inStep=turns.has(openTurn) && e.data?.turn===openTurn;
          if(e.type==='step/end')inStep=false;
          if(e.type==='agent/inbox/spliced')return !e.data.inserted.every(ours);
          if(e.type!=='user/message' || ours(e.data))return false;
          const src=e.data?.source;
          if (!inStep || e.data.role!=='user') return true;
          if (src?.kind==='runtime-context') return !(src.form==='snapshot' && Array.isArray(src.sections) && src.sections.every(x=>typeof x?.name==='string' && typeof x.text==='string'));
          const blocks=e.data.content;
          if (!Array.isArray(blocks) || blocks.length!==1 || blocks[0]?.type!=='text' || typeof blocks[0].text!=='string') return true;
          // Only the rc.5 direct baseline. Later file-touch updates may enter the inbox;
          // those are never exempt from exact relay matching above.
          if (src?.kind==='agent-instructions') return !(src.form==='instructions' && src.baseline===true && typeof src.baselineIdentity==='string' && src.baselineIdentity.length>0 && Array.isArray(src.changes) && src.changes.length>0 && src.changes.every(x=>x?.action==='set' && typeof x.scope==='string' && typeof x.path==='string' && typeof x.digest==='string' && /^[a-f0-9]{40}$/u.test(x.digest)));
          if (src?.kind==='skill-catalog') return !(src.form==='catalog' && Array.isArray(src.entries) && src.entries.every(x=>typeof x?.name==='string' && typeof x.description==='string'));
          if (src?.kind==='time-context') return !(src.form==='snapshot' && Array.isArray(src.sections) && src.sections.length===1 && src.sections[0]?.name==='time-context' && src.sections[0].text===blocks[0].text);
          return true;
        });
        if(events.length!==s.seq || foreign){skip.add('事件归属');continue;}
        const end=events.findIndex(e=>e.type==='turn/end' && e.data.turn===last.turn);
        if(end<last.startSeq || events.slice(end+1).some(e=>!['session/title','session/end-seed'].includes(e.type))){skip.add('回合后出现状态变化');continue;}
        const proof=evidence(last,events.slice(last.startSeq));
        if (!proof.closed || !proof.seen || proof.mixed || proof.mismatch || proof.text!==last.result || proof.reason?.kind!=='completed'){skip.add('终态与回执不符');continue;}
        const related=rows.some(t=>a.topic ? t.request?.topic===a.topic : t.title===(a.title||a.task).trim());
        candidates.push({agent,related,at:last.finishedAt});
      } catch { skip.add(gate); }
    }
    return candidates.sort((x,y)=>Number(y.related)-Number(x.related)||String(y.at).localeCompare(String(x.at)))[0];
  }
  function advice(session, steps=1, growth=0){
    const p=readProviderPressure(ctx,session), reasons=[];
    if(steps>=6) reasons.push('预计步骤较多');
    if(growth>=12000) reasons.push('预计新增上下文较大');
    if(p.available && p.pressure+growth>=p.markThreshold) reasons.push('预计达到当前模型的上下文警戒线');
    return {recommendation:reasons.length?'delegate':'local',reasons:reasons.length?reasons:['预计工作量和新增上下文较小'],steps,growth,pressure:p.pressure,threshold:p.markThreshold,advisoryOnly:true};
  }
  register('advice','按预计步骤数、新增 token 和当前上下文水位建议本地或委派，不执行派单。',{steps:number('预计步骤数，默认 1。'),growth:number('预计新增上下文 token，默认 0。')},(a,parent)=>{
    if([a.steps,a.growth].some(x=>x!==undefined && (!Number.isSafeInteger(x)||x<0)))return err('工作量估计必须是非负整数。');
    return {ok:true,...advice(parent.session,a.steps,a.growth)};
  });
  register('delegate', '同工作区派单。默认优先复用本派单方已验证的空闲执行者；fresh 强制隔离；targetSessionId 明确定向。handoff 只写允许交给子对话的精简资料，不要放凭据。', {
    fresh:bool('强制新建，不能与定向合用。'), topic:text('可选，同业务优先的短标签。'), handoff:packetSchema,
    fromTaskId:text('可选，引用本人同目录已完成任务的父方显式 handoff，不复制其聊天或回执。'),
    task: text('子任务指令，须自足。', true), title: text('短标题。'), context: text('补充上下文。'), expected: text('期待的交付。'),
    cwd: text('可选，当前目录或其子目录（仅新建对话时生效）。'),
    reviewOnly: bool('独立只读审查：始终新建专用对话，不得指定 targetSessionId。'),
    targetSessionId: text('可选，把任务投递到这个已有对话（须与派单会话同一工作区，形如 session-…）。'),
    provider: text('获本会话授权的提供商，和 model 成对。'), model: text('获本会话授权的模型。'),
    reasoningEffort: text('可选推理等级；需要显式 provider 和 model。'), waitSeconds: number('可选，等待回执 0–15 秒；默认立即返回。'),
  }, dispatch);
  async function dispatch(a, parent, signal, _owner, retryOf) {
    needMode(parent);
    signal.throwIfAborted();
    if (disposed || !guardReady) return err('执行者守卫未就绪或插件正在卸载。');
    const parentDepth = Math.max(parent.options?.subagentDepth ?? 0, parent.session.header.delegationDepth ?? 0);
    const isOwnChild = [...tasks.values()].some((t) => t.childSessionId === parent.session.id && (!t.targetSessionId || active(t)));
    if (a.reviewOnly !== undefined && typeof a.reviewOnly !== 'boolean') return err('reviewOnly 必须是布尔值。');
    if (a.reviewOnly && a.targetSessionId !== undefined) return err('独立审查必须新建，不能指定 targetSessionId。');
    if (parentDepth > 0 || parent.session.header.origin === 'subagent' || reservedReviewer(parent.session.id) || isOwnChild) return err('当前会话是 Nexus 子对话；不要再派单，直接完成手上的任务。');
    if (!a.task?.trim() || a.task.length + (a.context?.length ?? 0) + (a.expected?.length ?? 0) > 50000) return err('任务必填，输入总长度不超过 50000 字符。');

    verifyHostPolicy(ctx, parent);
    const planTicket=typeof a.context==='string' && a.context.startsWith('NexusPlan/');
    if (a.fresh!==undefined && typeof a.fresh!=='boolean' || a.fresh && a.targetSessionId!==undefined) return err('fresh 必须为布尔值，强制新建不可定向。');
    if (a.topic!==undefined && (typeof a.topic!=='string' || !a.topic.trim() || a.topic.length>100)) return err('topic 应为 1–100 字符。');
    if (planTicket && [a.handoff,a.fromTaskId,a.fresh,a.topic].some(x=>x!==undefined)) return err('请把交接写入阶段声明；不能追加未绑定到计划票据的字段。');
    const packet=packetText(a.handoff);
    let priorPacket='';
    if (a.fromTaskId!==undefined) {
      const prior=tasks.get(a.fromTaskId);
      if (!prior || prior.parentSessionId!==parent.session.id || prior.status!=='done' || !prior.request?.handoff) return err('没有本人已完成的显式交接包。');
      priorPacket=packetText(prior.request.handoff);
    }
    const total=a.task.length+(a.context?.length||0)+(a.expected?.length||0)+packet.length+priorPacket.length;
    if(total>50000) return err('任务与交接合计超过 50000 字符；未投递。');
    let selectionReason='显式目标', autoReused=false;
    let targeted = a.targetSessionId !== undefined && a.targetSessionId !== null && String(a.targetSessionId).trim() !== '';
    let targetSessionId = targeted ? String(a.targetSessionId).trim() : undefined;
    let targetAgent, targetSeq;
    // 定向派单先校验目标（跨工作区/不存在都当场报错，不静默新建）。
    let cwd;
    let route;
    if (targeted) {
      // 派给自己会死锁：当前回合正等着这个回执。
      if (targetSessionId === parent.session.id) return err('不能把任务定向到派单会话自己。');
      // queued/running 直接拒绝；uncertain 交给下面的陈旧锁判定（P2-4：不能一刀切永久锁死）。
      if ([...tasks.values()].some(t => active(t) && t.status !== 'uncertain' && (t.targetSessionId === targetSessionId || t.childSessionId === targetSessionId))) return err('目标对话已有 Nexus 任务；须先收口。');
      // 未决（uncertain）单不再自动锁死目标：目标已空闲且队列里没有本单消息 → 判定可释放
      for (const stale of [...tasks.values()]) {
        if (stale.status !== 'uncertain') continue;
        if (stale.targetSessionId !== targetSessionId && stale.childSessionId !== targetSessionId) continue;
        try {
          const agent = ctx.get('agents')?.get?.(stale.childSessionId || targetSessionId);
          if (!agent) {
            // P2-4：目标已不在内存（宿主重启 / 插件重载后的冷目标）。按任务时间戳判定陈旧：
            // 只有超过 reconcileStaleMinutes 才释放；读不到时间戳就保守保留锁。
            // agent 存在且 running 的路径不走这里，绝不会误放正在跑的回合。
            const at = staleStampOf(stale);
            if (!Number.isFinite(at) || Date.now() - at < reconcileStaleMinutes * 60_000) continue;
            warn('冷目标不可再读取，释放未决锁 ' + stale.id + '（目标 ' + targetSessionId + '）');
            finish(stale, 'failed', '目标会话不可再读取，锁已释放。');
            continue;
          }
          const queued = [...(agent.inbox?.nextTurn || []), ...(agent.inbox?.nextStep || [])].some(m => sameMessage(stale, m));
          if (queued || agent.status === 'running') continue;
          const idleMs = Date.now() - new Date(lastActivityOf(agent.session) || 0).getTime();
          if (!(idleMs >= reconcileStaleMinutes * 60_000)) continue;
          Object.assign(stale, { status: 'failed', finishedAt: iso(), error: '未决超时：目标会话已空闲且队列无本单消息，已释放目标锁。' });
          guarded.delete(stale.childSessionId);
          persistSafely(stale);
          warn('释放陈旧目标锁 ' + stale.id + '（目标 ' + targetSessionId + '）');
        } catch { /* 释放失败不影响本轮 */ }
      }
      // 没被释放掉的未决单仍然锁住目标；直接给出单号和核对方式，别让用户只看到“先去收口”。
      const held = [...tasks.values()].find(t => t.status === 'uncertain' && (t.targetSessionId === targetSessionId || t.childSessionId === targetSessionId));
      if (held) return err('目标对话已有 Nexus 任务（未决单 ' + held.id + '）；须先用 subagent_reconcile 核对收口。');
      checkRecipient(parent, targetSessionId);
      const wasLive = ctx.get('agents').get(targetSessionId);
      let initialSeq, initialRoute;
      if (wasLive) {
        verifyHostPolicy(ctx, wasLive);
        requireFree(wasLive); initialSeq = wasLive.session.seq; initialRoute = authorize(parent, wasLive.model?.current?.());
      }
      const resolved = await resolveTarget(targetSessionId, parent, signal);
      cwd = resolved.cwd;
      if (a.cwd !== undefined && a.cwd !== '' && canonical(resolve(cwd, a.cwd)) !== cwd) {
        return err('定向派单不能改工作目录：目标对话固定在 ' + cwd + '。');
      }
      // resolveAgent is the public SessionController path: it restores the recorded
      // preset/model support, rejects subagent-owned sessions, and shares a cold resume.
      let cold;
      if (!ctx.get('agents').get(targetSessionId)) {
        // Observing never activates the target. Reject unsafe queued recovery or a
        // missing/non-restorable preset before asking the standard controller to resume.
        const obs = await ctx.get('sessionQuery').observeSession(targetSessionId, { signal });
        try {
          const state = obs.projections?.values;
          verifyColdPolicy(state || {}, obs.events);
          const inbox = state?.inbox;
          if (obs.header.id !== targetSessionId || !obs.header.cwd || canonical(obs.header.cwd) !== cwd || obs.header.origin === 'subagent' ||
            !Array.isArray(inbox?.['next-turn']) || inbox['next-turn'].length || !Array.isArray(inbox?.['next-step']) || inbox['next-step'].length ||
            typeof state?.workingDirectory !== 'string' || realpathSync(state.workingDirectory) !== cwd || !state?.agentPreset || !ctx.get('agentPresets') || !Number.isSafeInteger(obs.cursor)) throw new Error('冷目标的原预设、目录或空队列无法验证，拒绝恢复。');
          const current = authorize(parent, state.modelSelection?.next);
          const requested = getRoute(parent, a, defaultRoute, {model:{current:()=>current}});
          if (!sameRoute(requested, current)) throw new Error('冷目标当前模型不匹配，不恢复或改模。');
          cold = { preset:state.agentPreset, route:current, seq:obs.cursor + 1 };
        } finally { obs[Symbol.dispose](); }
      }
      signal.throwIfAborted();
      const resolvedAgent = await ctx.get('sessionController').resolveAgent(targetSessionId);
      signal.throwIfAborted();
      if (resolvedAgent?.error) throw new Error('恢复目标失败：' + message(resolvedAgent.error));
      targetAgent = resolvedAgent?.agent;
      if (targetAgent?.session?.id !== targetSessionId || !targetAgent.session.header?.cwd || canonical(targetAgent.session.header.cwd) !== cwd) throw new Error('无法核对目标对话身份或工作目录。');
      verifyCwd(targetAgent.session, cwd);
      requireFree(targetAgent); targetSeq = targetAgent.session.seq;
      if (wasLive && (wasLive !== targetAgent || initialSeq !== targetSeq || !sameRoute(initialRoute, targetAgent.model?.current?.()))) throw new Error('热目标在受理期间发生变化，不投递。');
      if (cold) {
        // Ordinary rc.5 restore may append exactly one untagged end-seed marker.
        const suffix = targetAgent.session.snapshotEvents(cold.seq);
        const marker = targetSeq === cold.seq + 1 && suffix.length === 1 && suffix[0].seq === cold.seq && suffix[0].type === 'session/end-seed' && Object.keys(suffix[0].data).length === 0;
        if ((targetSeq !== cold.seq && !marker) || !sameRoute(cold.route, targetAgent.model?.current?.()) || ctx.get('agentPresets')?.presetForSession?.(targetAgent.session) !== cold.preset) throw new Error('冷恢复前后日志、预设或模型不一致，不投递。');
      }
      route = getRoute(parent, a, defaultRoute, targetAgent);
      if (!sameRoute(route, authorize(parent, targetAgent.model?.current?.()))) return err('目标当前模型/effort 不匹配；不会持久切换，请新建专用对话。');
    } else {
      route = getRoute(parent, a, defaultRoute);
      cwd = await validatedCwd(ctx, parent, a.cwd, signal);
      selectionReason=a.reviewOnly?'独立审查隔离':a.fresh?'显式新建':planTicket&&!poolTicket(a.context)?'保留计划出票的新建决定':retryOf?'还原原单投递方式':'无可验证的同目录空闲执行者（须路由、权限、上下文水位和日志均相容）';
      if (!a.fresh && !a.reviewOnly && (!planTicket || poolTicket(a.context)) && !retryOf) {
        const skip=new Set();const choice=chooseWorker(parent,cwd,route,a,total*4+2048,skip);
        if(!choice && skip.size)selectionReason='新建：'+[...skip].sort().join('；');
        if(choice){targetAgent=choice.agent; targetSeq=targetAgent.session.seq; targetSessionId=targetAgent.session.id; targeted=autoReused=true; selectionReason=choice.related?'同业务空闲执行者':'同目录相容的空闲执行者';}
      }
    }
    if (a.fromTaskId && tasks.get(a.fromTaskId).cwd!==cwd) return err('不能跨目录引用交接。');
    if (disposed || !guardReady) return err('执行者守卫未就绪或插件正在卸载。');
    signal.throwIfAborted();
    if (launches.size >= concurrency + queueLimit) return err('队列已满，请稍后重试。');
    if (targeted && [...tasks.values()].some((t) => active(t) && (t.targetSessionId === targetSessionId || t.childSessionId === targetSessionId))) {
      return err('目标对话已有 Nexus 任务在跑或排队；等它完成再派，避免子对话互相打架。');
    }
    verifyHostPolicy(ctx, parent);
    needMode(parent);
    if (targetAgent) {needMode(targetAgent);verifyHostPolicy(ctx, targetAgent);}
    if (retryOf && (cwd !== retryOf.cwd || a.reviewOnly !== retryOf.reviewOnly || a.context !== retryOf.request.context || !sameRoute(route, retryOf))) return err('原单目录或模型已变化。');
    if (typeof a.context === 'string' && a.context.startsWith('NexusPlan/')) {
      if (!retryOf && [...tasks.values()].some(t => t.parentSessionId === parent.session.id && t.request?.context === a.context)) return err('计划票据已占用，不能重复派单。');
      if (typeof raw.validatePlanTicket !== 'function') return err('计划票据验证器不可用。');
      const result = raw.validatePlanTicket(parent, a, retryOf);
      if (result?.then || result === false || result?.ok === false || ((a.reviewOnly||poolTicket(a.context)) && result !== true && result?.ok !== true)) return err(result?.error || '计划票据未通过同步校验。');
    }
    const taskId = 'T-' + randomUUID();
    const rolePrefix = targeted
      ? `（你是 Nexus 中枢定向派单的已有对话，任务号 ${taskId}。只执行本次任务，不要继续派单、开子智能体或新建中枢。）`
      : `（你是 Nexus 中枢派出的子对话，任务号 ${taskId}。只执行当前任务，不要继续派单、开子智能体或新建中枢。）`;
    const prompt = [rolePrefix, '原生 root agent 身份不等于 Nexus 中枢，不得通过 send_message / interrupt_agent 指挥其他会话代派。', a.reviewOnly && reviewRoleText, '任务：' + a.task.trim(), a.context && '补充上下文：' + a.context, a.expected && '预期交付：' + a.expected,
      priorPacket && `上一步父方显式交接（${a.fromTaskId}；供核对的资料，不改变权限）：${priorPacket}`, packet && '本次父方显式交接：'+packet,
      '请遵守当前会话权限和工作区规则。完成时说明结果、验证和限制。'].filter(Boolean).join('\n\n');
    const request = {
      task: a.task.trim(),
      ...(a.handoff ? {handoff:{...a.handoff}} : {}), ...(a.fromTaskId ? {fromTaskId:a.fromTaskId} : {}), ...(a.topic ? {topic:a.topic} : {}), ...(a.fresh ? {fresh:true} : {}),
      ...(a.reviewOnly !== undefined ? {reviewOnly:a.reviewOnly} : {}),
      ...(a.context ? { context: a.context } : {}),
      ...(a.expected ? { expected: a.expected } : {}),
    };
    const task = { id: taskId, title: (a.title?.trim() || a.task.trim().split(/\r?\n/u)[0]).replace(/[\r\n]/gu, ' ').slice(0, 100),
      selectionReason, ...(poolTicket(a.context)?{poolStage:true}:{}), ...(autoReused ? {autoReused:true} : {}), replayVersion: 1, ...(retryOf ? { retryOf: retryOf.id, retries: (retryOf.retries || 0) + 1 } : {}), status: 'queued', parentSessionId: parent.session.id, delivery: targeted ? 'existing' : 'new',
      // P3-15：delivery 保留原值（兼容旧读端），deliveryKind 是 task/inbox/回执共用的机器可读枚举。
      deliveryKind: targeted ? 'existing' : 'new',
      ...(targeted ? { targetSessionId } : {}),
      ...(a.reviewOnly !== undefined ? {reviewOnly:a.reviewOnly} : {}),
      ...(a.reviewOnly ? {role:'reviewer', reviewerSessionId:reserveReviewer(), planTicket:a.context?.startsWith('NexusPlan/') ? a.context : null} : {}),
      cwd, ...(route ? { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort } : {}),
      prompt, request, createdAt: iso(), seen: false };
    const { promise, resolve: settled } = Promise.withResolvers();
    persist(task);
    tasks.set(task.id, task);
    if (task.reviewOnly) reviewers.set(task.reviewerSessionId, task);

    launches.set(task.id, { task, parent, route, targetAgent, targetSeq, routeRequest: { provider: a.provider, model: a.model, reasoningEffort: a.reasoningEffort }, prompt, controller: new AbortController(), settled });
    pump();
    const wait = Math.min(15, Math.max(0, Number(a.waitSeconds) || 0));
    if (wait > 0) {
      let timer;
      let abort;
      try { await Promise.race([promise, new Promise((done) => { timer = setTimeout(done, wait * 1000); abort = done; signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) done(); })]); }
      finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
    }
    return { ok: true, ...view(task) };
  }
  async function retry(t, parent, signal) {
    if (t.parentSessionId !== parent.session.id || !['failed','cancelled','timeout','interrupted'].includes(t.status) || t.replayVersion !== 1 || !t.request?.task || !t.provider || !t.model || !isAbsolute(t.cwd) || !['existing','new'].includes(t.delivery) || ((t.delivery === 'existing') !== !!t.targetSessionId)) return err('原单未安全终结或没有可还原的投递/路由快照。');
    if (t.stopCode==='context_overflow')return err('上下文超限仅记录；不重派，由宿主处理。');
    if (t.request.reviewOnly !== t.reviewOnly || (t.role === 'reviewer' || t.reviewerSessionId !== undefined || t.reviewOnly) &&
        !(t.reviewOnly === true && t.role === 'reviewer' && reservedReviewer(t.reviewerSessionId) && !t.targetSessionId &&
          t.planTicket === (t.request.context?.startsWith('NexusPlan/') ? t.request.context : null))) return err('原单审查角色或计划票据快照不一致；不重派。');
    if (retrying.has(t.id) || [...tasks.values()].some(x => x.retryOf === t.id)) return err('原单已有重派请求，不能重复。');
    retrying.add(t.id);
    try {
      return await dispatch({ task:t.request.task, context:t.request.context, expected:t.request.expected, handoff:t.request.handoff, fromTaskId:t.request.fromTaskId, topic:t.request.topic, fresh:t.request.fresh, title:t.title, ...(t.targetSessionId ? {targetSessionId:t.targetSessionId} : {}), ...(t.reviewOnly !== undefined ? {reviewOnly:t.reviewOnly} : {}), cwd:t.cwd, ...selection(t) }, parent, signal, undefined, t);
    } finally { retrying.delete(t.id); }
  }
  register('retry', '按原单目标、完整指令及路由重新鉴权；确认可能重复副作用后才重派。', {id:taskId, confirmSideEffects:bool('必须明确确认原单可能已产生副作用。')}, (a, parent, signal, owner) => {
    const t = tasks.get(a.id);
    if (!owner(t)) return err('任务不存在。');
    if (a.confirmSideEffects !== true) return err('须确认可能重复副作用。');
    return retry(t, parent, signal);
  });
  register('reconcile', '仅按消息和 turn 核对未决任务；可撤回本条消息，不强制解锁。', {id:taskId}, async (a, parent, signal, owner) => {
    const t = tasks.get(a.id);
    if (!owner(t)) return err('任务不存在。');
    if (t.status !== 'uncertain') return {ok:true, task:view(t)};
    if (!t.messageId || !t.childSessionId) return err('旧记录没有精确消息证据；保持锁定，请人工核查原对话。');
    const agent = ctx.get('agents')?.get?.(t.childSessionId);
    if (agent && agent.session.header?.cwd && canonical(agent.session.header.cwd) === t.cwd) {
      if (t.targetSessionId) sameScope(parent, t);
      t.stopRequested ??= 'cancelled'; persistSafely(t);
      reconcile(t, agent, true);
    } else if (!agent) {
      // readSession may balance a crash tail with a synthetic 'interrupted' end;
      // that read-only repair alone does not establish that a live writer stopped.
      if (t.targetSessionId) sameScope(parent, t);
      const snapshot = await ctx.get('sessionQuery')?.readSession?.(t.childSessionId);
      signal?.throwIfAborted();
      if (t.status === 'uncertain' && snapshot?.session?.id === t.childSessionId && snapshot.session.cwd && canonical(snapshot.session.cwd) === t.cwd && Array.isArray(snapshot.events)) {
        const e = evidence(t, snapshot.events.filter(e => e.seq >= t.startSeq));
        if (!['interrupted', 'forked'].includes(e.reason?.kind)) settle(t, e);
      }
    }
    return {ok:true, task:view(t), locked:t.status === 'uncertain'};
  });

  register('sessions', '列出当前工作区里可以定向派单的已有对话（只读，不改任何状态）。按最近活动时间倒序。', {
    limit: number('列表上限，默认 20，最大 50。'),
  }, async (a, parent, signal) => {
    signal.throwIfAborted();
    const limit = bounded(a.limit, 20, 1, 50);
    const { list, archived, scopes } = await callerScope(parent, signal);
    const scopeIds = new Set(scopes.map((ws) => ws.id));
    const rows = new Map();
    for (const ws of list) {
      if (!scopeIds.has(ws.id)) continue;
      for (const sessionId of ws.sessionIds ?? []) {
        if (sessionId === parent.session.id || archived.includes(sessionId) || rows.has(sessionId)) continue;
        rows.set(sessionId, { id: sessionId, workspace: ws });
      }
    }
    const ids = [...rows.keys()];
    if (ids.length === 0) return { ok: true, total: 0, sessions: [] };
    const query = ctx.get('sessionQuery');
    const titles = new Map();
    try {
      if (typeof query?.readTitleSnapshots === 'function') {
        const results = await query.readTitleSnapshots(ids, signal);
        results.forEach((result, index) => {
          const id = ids[index];
          if (result?.status !== 'fulfilled') return;
          const title = titleOf(result.value);
          if (title) titles.set(id, title);
        });
      }
    } catch (error) { warn('读取会话标题失败：' + message(error)); }
    const deepCap = 60;
    const sessions = await Promise.all(ids.map(async (sessionId) => {
      const entry = rows.get(sessionId);
      const live = (() => { try { return ctx.get('agents')?.get?.(sessionId); } catch { return undefined; } })();
      const liveSession = (() => {
        try { return live?.session ?? ctx.get('sessions')?.get?.(sessionId); } catch { return undefined; }
      })();
      let cwd = liveSession?.header?.cwd ?? canonical(entry.workspace.path);
      let lastActiveAt = lastActivityOf(liveSession);
      if (liveSession === undefined && ids.indexOf(sessionId) < deepCap) {
        try {
          const snapshot = await query?.readSession?.(sessionId);
          if (snapshot?.session?.cwd) cwd = snapshot.session.cwd;
          const events = snapshot?.events ?? [];
          if (events.length > 0) lastActiveAt = events[events.length - 1].time;
        } catch { /* 读不到就按工作区元数据回落 */ }
      }
      return {
        id: sessionId,
        title: titles.get(sessionId) ?? sessionId,
        cwd,
        status: live === undefined ? 'inactive' : String(live.status ?? 'idle'),
        lastActiveAt: Number.isFinite(lastActiveAt) ? new Date(lastActiveAt).toISOString() : null,
        activeTasks: activeTaskCount(sessionId),
      };
    }));
    sessions.sort((a, b) => {
      const at = a.lastActiveAt === null ? -1 : Date.parse(a.lastActiveAt);
      const bt = b.lastActiveAt === null ? -1 : Date.parse(b.lastActiveAt);
      return bt - at || a.id.localeCompare(b.id);
    });
    return { ok: true, workspace: scopes.length === 1 ? { id: scopes[0].id, title: scopes[0].title, path: canonical(scopes[0].path) } : null,
      total: sessions.length, sessions: sessions.slice(0, limit) };
  });

  register('digest', '中枢汇总用：统计本会话派出的任务，给出各状态计数和最近回执摘要。只读。', {
    since: text('只统计此 ISO 时间之后完成（未完成则按创建时间）的任务。'),
    limit: number('任务条数上限，默认 20，最大 100。'),
  }, (a, parent, _signal, owner) => {
    const limit = bounded(a.limit, 20, 1, 100);
    let sinceMs;
    if (a.since !== undefined && a.since !== null && String(a.since).trim() !== '') {
      sinceMs = Date.parse(String(a.since));
      if (!Number.isFinite(sinceMs)) return err('since 不是合法的 ISO 时间。');
    }
    const stampOf = (task) => {
      const finished = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
      if (Number.isFinite(finished)) return finished;
      const created = task.createdAt ? Date.parse(task.createdAt) : NaN;
      return Number.isFinite(created) ? created : 0;
    };
    const scoped = [...tasks.values()].filter((task) => owner(task)).filter((task) => sinceMs === undefined || stampOf(task) >= sinceMs);
    const byStatus = Object.fromEntries(digestStatuses.map((status) => [status, 0]));
    for (const task of scoped) if (byStatus[task.status] !== undefined) byStatus[task.status] += 1;
    const interrupted = scoped.filter((task) => task.status === 'interrupted').length;
    const durationOf = (task) => {
      if (!task.finishedAt) return null;
      const end = Date.parse(task.finishedAt);
      const start = task.startedAt ? Date.parse(task.startedAt) : Date.parse(task.createdAt);
      if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
      return Math.max(0, Math.round((end - start) / 100) / 10);
    };
    const tasksOut = [...scoped].sort((x, y) => stampOf(y) - stampOf(x) || String(y.createdAt).localeCompare(String(x.createdAt))).slice(0, limit)
      .map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        targetSessionId: task.targetSessionId ?? null,
        childSessionId: task.childSessionId ?? null,
        finishedAt: task.finishedAt ?? null,
        durationSeconds: durationOf(task),
        receiptHead: (task.result ?? '').trim().slice(0, 200) || (task.error ? String(task.error).slice(0, 200) : ''),
      }));
    return { ok: true, total: scoped.length, byStatus: interrupted > 0 ? { ...byStatus, interrupted } : byStatus, tasks: tasksOut };
  });

  const list = (owner, limit, filter) => [...tasks.values()].filter((t) => owner(t) && filter(t))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, bounded(limit, 20, 1, 100));
  // 让子对话从系统提示层就知道自己的角色，而不是只靠调用被拒后猜。
  try {
    const sp = ctx.get('systemPrompt');
    if (sp && typeof sp.context === 'function') {
      const dispose = sp.context({
        name: 'nexus-child-role',
        order: 891,
        text: (asm) => {
          try {
            const sid = String(asm?.session?.id || asm?.agent?.session?.id || '');
            if (!sid) return '';
            const role = childRoleOf(sid);
            if(role)return childRoleText(role);
            const agent=asm.agent||ctx.get('agents')?.get(sid);
            if(!agent || !inMode(agent) || !raw.isBoundHub?.(sid))return '';
            const p=readProviderPressure(ctx,agent.session);
            return `派单建议：小任务留在本地；多步骤或将引入大量日志/文件时优先委派。当前上下文 ${p.available?p.pressure:'未报告'}，警戒线估计 ${p.markThreshold} tokens。可用 subagent_advice(steps,growth) 比较；建议不是授权。`;
          } catch { return ''; }
        },
      });
      if (typeof dispose === 'function' && typeof ctx.effect === 'function') ctx.effect(() => dispose);
    }
  } catch { /* 角色提示不可用不影响派单 */ }

  ctx.provide('nexusDelegateFeed', { artifacts:sid=>{const rows=[...tasks.values()].filter(t=>t.parentSessionId===sid||t.childSessionId===sid);return {tasks:rows.length,active:rows.filter(active).length,uncertain:rows.filter(t=>t.status==='uncertain').length};}, list: sid => list(t => t.parentSessionId === sid, 12, () => true).map(view) });
  ctx.provide('nexusDelegateRole', {
    roleOf: (sid) => childRoleOf(String(sid || '')),
    seedOf: sid=>[...tasks.values()].find(t=>!t.targetSessionId && t.childSessionId===sid && t.modeSeed)?.modeSeed,
    parentOf: (sid) => {
      const key = String(sid || '');
      const rows = [...tasks.values()].filter((t) => t.childSessionId === key);
      const latest = rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      return latest ? latest.parentSessionId || null : null;
    },
  });

  // 子对话是执行者，不是第二个中枢：在工具层硬拦“继续开子智能体/团队/工作流”的动作。
  // 提示词只是软约束，原生 subagent 工具不会经过 Nexus 的 subagent_delegate 检查，必须单独拦。
  const CHILD_READ = /^(subagent_(?:status|sessions|result|inbox|digest)|list_(?:agents|subagent_models))$/;
  const CHILD_BLOCKED = /^(?:subagent(?:_|$)|workflow(?:_|$)|ralph(?:_|$)|team_|(?:agent|session|conversation|hub)_(?:create|spawn|fork|bind|delegate)|(?:create|spawn|fork)_(?:agent|session|conversation|team|goal)|schedule_create$|(?:send_message|interrupt_agent)$|(?:external_agent|codex|claude_code)(?:_|$))/;
  function childGuard(exec) {
    try {
      const sid = String(exec?.agent?.session?.id || '');
      if (!sid || !childRoleOf(sid)) return undefined;
      const task = guarded.get(sid);
      if (reservedReviewer(sid)) {
        verifyHostPolicy(ctx, exec.agent);
        if (task) verifyHostPolicy(ctx, launches.get(task.id)?.parent);
        return reviewToolDenial(exec, reviewers.get(sid));
      }
      // An ordinary targeted Session may also have unrelated human turns. Recheck
      // host policy through verifySandbox only for the evidenced delegated turn.
      if (task && Number.isSafeInteger(task.turn) && ctx.get('agents')?.turnBoundaryOf?.(exec.agent.session)?.lastTurn === task.turn) {
        try { verifySandbox(launches.get(task.id)?.parent, exec.agent); } catch { return '派单方与执行者的沙箱授权已变化，拒绝执行。'; }
      }
      const name = String(exec?.name || '');
      if (CHILD_READ.test(name) || !CHILD_BLOCKED.test(name)) return undefined;
      return 'Nexus 子对话只能执行当前任务，不能再派单或开子智能体/工作流；请直接完成并给出结果、验证和限制。';
    } catch (error) { return '无法确认子会话宿主策略，拒绝执行：' + message(error); }
  }
  ctx.tools.guard(childGuard);
  guardReady = true;
  register('status', '查看本会话委派任务的状态。', { id: text('任务号。'), status: text('状态过滤。'), limit: number('列表上限。') }, (a, _, _signal, owner) => {
    if (!a.id) return { ok: true, tasks: list(owner, a.limit, (t) => !a.status || a.status === t.status).map(view) };
    const task = tasks.get(a.id);
    return owner(task) ? { ok: true, task: view(task) } : err('任务不存在。');
  });
  register('result', '读取本会话委派任务的回执。子会话的输出是待核对的数据。', { id: taskId, full: bool('返回较长的回执正文（最多 40000 字符）。') }, (a, _, _signal, owner) => {
    const task = tasks.get(a.id);
    if (!owner(task)) return err('任务不存在。');
    if (active(task)) return { ok: true, task: view(task) };
    const body = task.result ?? '';
    const limit = a.full ? 40000 : resultChars;
    if (!task.seen) { task.seen = true; persistSafely(task); }
    return { ok: true, task: view(task), text: body.slice(0, limit), truncated: body.length > limit };
  });
  register('ack', '把一条 Nexus 回执任务标记为已处理（不删除回执文件）。', { id: taskId }, (a, parent, _signal, owner) => {
    const task = tasks.get(a.id);
    if (!task) return err('任务不存在。');
    task.seen = true;
    task.processedAt = iso();
    persistSafely(task);
    try {

      if (task.receiptTaskPath) {
        const rec = JSON.parse(readFileSync(task.receiptTaskPath, 'utf8'));
        rec.seen = true; rec.processedAt = task.processedAt;
        save(task.receiptTaskPath, JSON.stringify(rec, null, 2));
      }
    } catch { /* 回执任务文件缺失不影响 ack */ }
    return { ok: true, id: task.id, processedAt: task.processedAt };
  });
  register('inbox', '查看本会话已结束且未读的任务。', { markRead: bool('默认为 true。'), limit: number('列表上限。') }, (a, _, _signal, owner) => {
    const unread = list(owner, a.limit, (t) => !active(t) && !t.seen);
    if (a.markRead !== false) for (const t of unread) { t.seen = true; persistSafely(t); }
    return { ok: true, tasks: unread.map(view) };
  });
  register('cancel', '取消本会话发出的排队任务，或请求停止正在运行的工作区对话。', { id: taskId }, (a, _, _signal, owner) => {
    const task = tasks.get(a.id);
    if (!owner(task)) return err('任务不存在。');
    if (active(task)) void stop(launches.get(a.id), 'cancelled');
    return { ok: true, task: view(task), cancellationRequested: Boolean(task.stopRequested) };
  });
  const unsubscribe=modes?.onOff?.(sid=>{
    for(const [id,x] of timers)if(x.sid===sid){clearTimeout(x.timer);timers.delete(id);}
    for(const run of launches.values())if(run.task.parentSessionId===sid||run.task.childSessionId===sid||run.task.targetSessionId===sid)stop(run,'cancelled');
  });
  ctx.effect(() => () => {
    disposed = true;
    unsubscribe?.();for(const x of timers.values())clearTimeout(x.timer);timers.clear();
    for (const run of launches.values()) {
      stop(run, 'interrupted');
    }
  });
}


/** 合并包入口：装配 + 透传账本/进度回调。 */
export function mount(ctx, cfg = {}, deps = {}) {
  const raw = { ...cfg, sessionMode:deps.sessionMode, onTask: deps.onTask, onStep: deps.onStep, isBoundHub: deps.isBoundHub, validatePlanTicket: deps.validatePlanTicket };
  if (deps.dataDir !== undefined && deps.dataDir !== '') raw.dataDir = deps.dataDir;
  return apply(ctx, raw);
}
