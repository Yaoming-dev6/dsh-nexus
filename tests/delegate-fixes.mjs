// 组 B（派单 / 回执 / 权限）回归：四个线上问题各一条 + 机器字段 / 进度语义。
//   node tests/delegate-fixes.mjs
// 覆盖：
//   1) inheritPermissionsOnTarget=true 定向派单后真的把派单方 mode 写进目标会话
//   2) false 时不写目标持久权限
//   3) 冷目标（不在内存）未决锁超时释放，未超时不误放
//   4) steer 推送拿不到入队证据不标 announced；3 次后记 receiptNoticeFailed 停止重试
//   5) deliveryKind 在 task JSON / inbox JSON / 回执 markdown 中都是 new|existing
//   6) moved = 「有实质进展」：queued→running=false、deliver=true、done=true
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { harness, suite, parentId, targetId, flash } from './delegate-fixture.mjs';
import { modeActor, modeCommand } from './session-mode-fixture.mjs';
import { apply as applyNexus } from '../lib/index.js';
import { ledgerFor } from '../lib/ledger/index.js';

const profile = mkdtempSync(join(tmpdir(), 'nexus-fixes-'));
process.env.DSH_PROFILE_DIR = profile;
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws', parentId]] }), 'utf8');

const s = suite('delegate-fixes');
const inboxOf = (h, id) => JSON.parse(readFileSync(join(h.dataDir, 'inbox', parentId, id + '.json'), 'utf8'));
const receiptOf = (h, id) => readFileSync(join(h.dataDir, 'receipts', id + '.md'), 'utf8');
/** 先落一条旧 uncertain 记录（模拟宿主重启/插件重载后留下的未决单），再挂载。 */
function staleRecord(h, ageMinutes) {
  const id = 'T-' + randomUUID();
  const at = new Date(Date.now() - ageMinutes * 60_000).toISOString();
  mkdirSync(join(h.dataDir, 'tasks'), { recursive: true });
  writeFileSync(join(h.dataDir, 'tasks', id + '.json'), JSON.stringify({
    id, title: 'stale cold lock', status: 'uncertain', parentSessionId: parentId,
    delivery: 'existing', deliveryKind: 'existing', targetSessionId: targetId, childSessionId: targetId,
    messageId: randomUUID(), startSeq: 0, cwd: h.root, createdAt: at, finishedAt: at,
  }), 'utf8');
  return id;
}
/** 真实 Nexus 装配（lib/index.js + 真账本）里跑一张定向单，用来核对生产链路的 moved 语义。 */
function nexusHarness() {
  const h = harness();
  const hubProfile = mkdtempSync(join(tmpdir(), 'nexus-fixes-nexus-'));
  writeFileSync(join(hubProfile, 'nexus.config.json'), JSON.stringify({
    enabled: true, memory: { enabled: false }, safety: { enabled: false }, panel: { enabled: false },
    ledger: { enabled: true },
    delegate: { enabled: true, notifyMode: 'off', inheritPermissions: false, dataDir: join(hubProfile, 'delegate') },
  }), 'utf8');
  writeFileSync(join(hubProfile, 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws', parentId]] }), 'utf8');
  const parent = modeActor(parentId, h.root);
  Object.assign(parent, {
    model: { current: () => h.parentRoute }, options: { ...flash }, status: 'idle',
    followup: (m) => h.notices.push(m), inject: (m) => h.notices.push(m),
  });
  h.agents.set(parentId, parent);
  h.parent = parent;
  h.target.session.isOwnSeq = (seq) => Number.isSafeInteger(seq) && seq >= 0; // 让目标也能进真实模式日志
  const commands = new Map(), tools = new Map(), listeners = new Map(), disposers = [];
  const ctx = {
    get: (n) => n === 'profileContext' ? { dir: hubProfile } : n === 'commands' ? { register: (d) => commands.set(d.name, d) } : h.services[n],
    workingDirectory: h.services.workingDirectory,
    logger: { warn() {}, info() {} },
    provide: (n, v) => { h.services[n] = v; },
    tools: { register: (d) => tools.set(d.name, d), guard: () => {} },
    on: (n, fn) => listeners.set(n, fn),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    inject: (deps, cb) => { const scope = {}; for (const n of deps || []) scope[n] = ctx.get(n); cb(scope); },
  };
  parent.ctx = ctx;
  h.target.ctx = ctx;
  h.emit = (n, ...xs) => listeners.get(n)?.(...xs);
  h.preStep = (agent, messages) => h.emit('agent/pre-step', { agent, messages, modelSelection: agent.model.current(), turn: agent.open }, () => ({ kind: 'enter', messages }));
  const state = applyNexus(ctx, {});
  return { h, hubProfile, commands, tools, state, close() { disposers.forEach((fn) => fn()); rmSync(hubProfile, { recursive: true, force: true }); h.close(); } };
}

// 1) P1-3：true = 真写目标持久权限，写后目标生效 mode 等于派单方
await s.test('P1-3 定向派单 inheritPermissionsOnTarget=true 写入目标 sandbox/mode 且等于派单方', async () => {
  const h = harness().mount({ inheritPermissionsOnTarget: true });
  try {
    h.parentMode = 'workspace-write'; h.targetMode = 'read-only';
    const t = await h.dispatch({ targetSessionId: targetId });
    assert.equal(t.status, 'done');
    assert.deepEqual(h.appends, [{ mode: 'workspace-write', source: 'delegation' }]);
    assert.equal(h.target.session.sandboxMode, 'workspace-write');
  } finally { h.close(); }
});

// 2) P1-3：false（默认）= 不写目标持久权限，仍受“不得更宽”兜底
await s.test('P1-3 inheritPermissionsOnTarget=false 不改写目标持久权限', async () => {
  const h = harness().mount();
  try {
    h.targetMode = 'read-only';
    const t = await h.dispatch({ targetSessionId: targetId });
    assert.equal(t.status, 'done');
    assert.equal(h.appends.length, 0);
    assert.equal(h.target.session.sandboxMode, undefined);
  } finally { h.close(); }
});

// 3) P2-4：冷目标（agent 不在内存）按任务时间戳释放未决锁；未超时仍锁住
await s.test('P2-4 冷目标未决锁超时释放并写回执，未超时不误放', async () => {
  const h = harness();
  const stale = staleRecord(h, 10);
  h.mount({ reconcileStaleMinutes: 5 });
  try {
    h.agents.delete(targetId); // 目标不在内存 = 冷目标
    const t = await h.dispatch({ targetSessionId: targetId });
    assert.equal(t.status, 'done');
    const released = h.record(stale);
    assert.equal(released.status, 'failed');
    assert.match(released.error, /目标会话不可再读取，锁已释放/);
    assert.ok(existsSync(join(h.dataDir, 'receipts', stale + '.md')));
  } finally { h.close(); }
  const fresh = harness();
  const kept = staleRecord(fresh, 0);
  fresh.mount({ reconcileStaleMinutes: 5 });
  try {
    fresh.agents.delete(targetId);
    const refused = await fresh.dispatch({ targetSessionId: targetId });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /未决单 .*subagent_reconcile/);
    assert.equal(fresh.record(kept).status, 'uncertain');
    assert.equal(fresh.sends.length, 0);
  } finally { fresh.close(); }
});

// 4) P2-5：steer 静默丢弃时不标 announced；3 次仍无入队证据 → receiptNoticeFailed，不再重试
await s.test('P2-5 steer 未确认不标 announced，重试 3 次封顶后记 receiptNoticeFailed', async () => {
  const h = harness().mount();
  const hub = h.parent;
  hub.status = 'running';
  const stepQueue = [];
  hub.inbox = { get nextTurn() { return []; }, get nextStep() { return stepQueue; } };
  const pushed = [];
  hub.steer = (m) => { pushed.push(m); }; // 宿主静默丢弃：不入 next-step
  hub.followup = () => { throw new Error('followup down'); };
  const stepBoundary = (turn) => h.emit('agent/pre-step', { agent: hub, messages: [], modelSelection: hub.model.current(), turn }, () => ({ kind: 'enter', messages: [] }));
  try {
    const t = await h.dispatch({});
    await new Promise((r) => setImmediate(r));
    let rec = inboxOf(h, t.id);
    assert.equal(pushed.length, 1, '首次推送');
    assert.equal(rec.announced, undefined);
    assert.equal(rec.receiptNoticeAt, undefined);
    assert.equal(rec.retryCount, 1);
    stepBoundary(2);
    rec = inboxOf(h, t.id);
    assert.equal(pushed.length, 2);
    assert.equal(rec.announced, undefined);
    assert.equal(rec.retryCount, 2);
    stepBoundary(3);
    rec = inboxOf(h, t.id);
    assert.equal(pushed.length, 3);
    assert.equal(rec.receiptNoticeFailed, true);
    assert.equal(rec.retryCount, 3);
    assert.equal(rec.announced, undefined);
    assert.equal(h.record(t.id).receiptNoticeFailed, true);
    stepBoundary(4);
    assert.equal(pushed.length, 3, '封顶后不再重试');
  } finally { h.close(); }
});

// 5) P3-15：deliveryKind 与人类可读 delivery 并存（task / inbox / 回执 markdown）
await s.test('P3-15 deliveryKind 在 task、inbox、回执 markdown 中均为 new|existing', async () => {
  const h = harness().mount();
  try {
    const fresh = await h.dispatch({});
    const freshTask = h.record(fresh.id);
    assert.equal(freshTask.delivery, 'new');
    assert.equal(freshTask.deliveryKind, 'new');
    const freshInbox = inboxOf(h, fresh.id);
    assert.equal(freshInbox.delivery, '新建对话');
    assert.equal(freshInbox.deliveryKind, 'new');
    assert.match(receiptOf(h, fresh.id), /- 投递类型：new/);
    const existing = await h.dispatch({ targetSessionId: targetId });
    const existingTask = h.record(existing.id);
    assert.equal(existingTask.delivery, 'existing');
    assert.equal(existingTask.deliveryKind, 'existing');
    const existingInbox = inboxOf(h, existing.id);
    assert.equal(existingInbox.delivery, '投递到已有对话 ' + targetId);
    assert.equal(existingInbox.deliveryKind, 'existing');
    assert.match(receiptOf(h, existing.id), /- 投递类型：existing/);
  } finally { h.close(); }
});

// 6) P3-15：moved = 「该行代表有实质进展」——生产装配（lib/index.js + 真账本）下的进度行
await s.test('P3-15 moved 语义：queued→running=false、deliver=true、done=true', async () => {
  const n = nexusHarness();
  try {
    assert.equal(n.state.modules.delegate.enabled, true, JSON.stringify(n.state.modules.delegate));
    assert.equal((await modeCommand(n.commands, n.h.parent, 'nexus', 'on')).kind, 'success');
    assert.equal((await modeCommand(n.commands, n.h.target, 'nexus', 'on')).kind, 'success');
    const tool = n.tools.get('subagent_delegate');
    assert.ok(tool, '真实装配里注册了 subagent_delegate');
    const task = await tool.execute({ task: 'probe task', waitSeconds: 1, targetSessionId: targetId }, { agent: n.h.parent, signal: new AbortController().signal });
    assert.equal(task.status, 'done', JSON.stringify(task).slice(0, 200));
    const rows = ledgerFor(n.h.root, parentId).progress(task.id);
    const status = (to) => rows.find((r) => r.kind === 'status' && r.to === to);
    assert.equal(status('running')?.moved, false, 'queued→running 不算实质进展');
    assert.equal(status('done')?.moved, true, 'done 是实质进展');
    assert.equal(rows.find((r) => r.kind === 'step' && r.action === 'deliver')?.moved, true, 'deliver 成功是实质进展');
  } finally { n.close(); }
});

s.end();
rmSync(profile, { recursive: true, force: true });
