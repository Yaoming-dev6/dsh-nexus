// C1 修复组的离线验收：账本双路径 / 真追加写 / 记忆共享回退 / 无未捕获拒绝。
//   node tests/data-layer-fixes.mjs
//
// 只碰临时目录；不依赖宿主、不写 profile 配置、不改既有记忆文件（只读回退）。
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, appendFileSync, existsSync, statSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-data-layer-'));
process.env.DSH_HOME = join(TMP, 'home');
process.env.DSH_PROFILE_DIR = join(process.env.DSH_HOME, 'profiles', 'desktop');
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('PASS ' + name); }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const unhandled = [];
process.on('unhandledRejection', (err) => { unhandled.push(err); });

const { appendText, recordFailure, recentFailures, appendLimitHits } = await imp('lib/io.js');
const { Ledger, ledgerFor, ledgerStatus, ledgerHealth, canTransition } = await imp('lib/ledger/index.js');
const { MemoryRuntime } = await imp('lib/memory/index.js');

// =====================================================================================
// 1) P2-9 账本双路径：per-session 权威 + 旧路径镜像；读端两处都读、去重、同 taskId 取最新
// =====================================================================================
{
  const ws = join(TMP, 'ws-ledger');
  const legacyDir = join(ws, '.nexus', 'ledger');
  mkdirSync(legacyDir, { recursive: true });
  const legacyTasks = join(legacyDir, 'tasks.jsonl');
  // 旧版（1.7.0 停写前）留下的历史行：没有 mirrorOf 标记。
  appendFileSync(legacyTasks, JSON.stringify({ at: '2026-11-28T06:45:00.000Z', taskId: 'T-legacy-1', title: '旧账本里的单', status: 'done', target: 'session-old', parent: 'session-hub', createdAt: '2026-11-28T06:40:00.000Z' }) + '\n');
  appendFileSync(legacyTasks, '{"坏行\n'); // 坏行必须跳过

  const hub = ledgerFor(ws, 'session-hub');
  const token = sha256('session-hub');
  const row = { taskId: 'T-new-1', title: '新账本里的单', target: 'session-child', parent: 'session-hub', depth: 1, createdAt: '2026-11-28T09:00:00.000Z' };
  const q = hub.appendTask({ ...row, status: 'queued' }, { from: null });
  const r = hub.appendTask({ ...row, status: 'running' }, { from: 'queued' });
  const p1 = hub.appendProgress({ taskId: 'T-new-1', step: 1, moved: false, action: 'read:a' });

  ok('P2-9 权威账本按 sha256(派单方会话) 分目录', hub.dir === join(legacyDir, token), hub.dir);
  ok('P2-9 权威路径写入成功', q === true && r === true && p1 === true, `${q}/${r}/${p1}`);

  const legacyText = readFileSync(legacyTasks, 'utf8');
  const mirrored = legacyText.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.taskId);
  ok('P2-9 旧路径仍在追加（镜像含新单，带 mirrorOf）', mirrored.some((x) => x.taskId === 'T-new-1' && x.mirrorOf === token));
  ok('P2-9 旧路径历史行未被改写', legacyText.startsWith('{"at":"2026-11-28T06:45:00.000Z"'));

  const view = hub.tasks();
  ok('P2-9 读端同时读到旧路径与 per-session', view.some((t) => t.taskId === 'T-legacy-1') && view.some((t) => t.taskId === 'T-new-1'), JSON.stringify(view.map((t) => t.taskId)));
  ok('P2-9 同一 taskId 以最后一行为准', view.find((t) => t.taskId === 'T-new-1').status === 'running');
  ok('P2-9 镜像不重复计数 history', view.find((t) => t.taskId === 'T-new-1').history === 2, String(view.find((t) => t.taskId === 'T-new-1').history));
  ok('P2-9 坏行跳过、行数正确', view.length === 2, String(view.length));
  ok('P2-9 进度账本镜像去重（1 条进度）', hub.progress('T-new-1').length === 1, String(hub.progress('T-new-1').length));
  ok('P2-9 打转判定仍读合并视图', hub.spinning('T-new-1', 5, 3).spinning === false);

  // 别的会话读端：只看自己镜像 + 旧版未标记历史，不混入 hub 的镜像行。
  const other = ledgerFor(ws, 'session-other');
  const otherView = other.tasks().map((t) => t.taskId);
  ok('P2-9 跨会话镜像不泄露给别的 owner', !otherView.includes('T-new-1') && otherView.includes('T-legacy-1'), JSON.stringify(otherView));
  // 匿名读端（文档/人工核对）看全量并集。
  const anonymous = new Ledger(ws).tasks().map((t) => t.taskId);
  ok('P2-9 匿名读端看全量并集', anonymous.includes('T-new-1') && anonymous.includes('T-legacy-1'), JSON.stringify(anonymous));

  // 全新工作区：旧路径第一次由镜像创建 → 首行就是 mirrorOf 标识。
  const wsFresh = join(TMP, 'ws-ledger-fresh');
  const fresh = ledgerFor(wsFresh, 'session-fresh-hub');
  ok('P2-9b 全新工作区首次写镜像成功', fresh.appendTask({ taskId: 'T-fresh', status: 'queued' }, { from: null }) === true);
  const freshLegacy = readFileSync(join(wsFresh, '.nexus', 'ledger', 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean);
  const header = JSON.parse(freshLegacy[0]);
  ok('P2-9b 旧路径首行是 mirrorOf 标识', header.v === 1 && header.mirrorOf === sha256('session-fresh-hub') && header.mirrorHeader === true, JSON.stringify(header));
  ok('P2-9b 标识行不会被读成任务', fresh.tasks().length === 1 && fresh.tasks()[0].taskId === 'T-fresh');

  // 状态接口：镜像路径 + 截断标志（未截断）。
  const st = ledgerStatus(ws, 'session-hub');
  ok('P2-9c 状态接口给出权威/镜像路径', st.ok === true && st.authoritative === hub.dir && /tasks\.jsonl$/.test(st.mirror) && st.truncated === false, JSON.stringify(st));

  // 镜像写失败不拖垮权威账本：把旧路径的 tasks.jsonl 换成同名目录。
  const wsBroken = join(TMP, 'ws-ledger-broken');
  const brokenDir = join(wsBroken, '.nexus', 'ledger');
  mkdirSync(join(brokenDir, 'tasks.jsonl'), { recursive: true });
  const broken = ledgerFor(wsBroken, 'session-broken');
  const saved = broken.appendTask({ taskId: 'T-mirror-fail', status: 'queued' }, { from: null });
  const mirrorFailure = recentFailures().find((x) => x.step === 'ledger.task.mirror' && x.input === 'T-mirror-fail');
  ok('P2-9d 镜像失败不影响权威写入', saved === true && broken.tasks().some((t) => t.taskId === 'T-mirror-fail'));
  ok('P2-9d 镜像失败有 warn/失败日志', Boolean(mirrorFailure) && mirrorFailure.reason === 'UNSAFE_FILE', JSON.stringify(mirrorFailure));
  ok('P2-9d 镜像失败不污染 ledgerHealth', ledgerHealth('session-broken', wsBroken).failures.length === 0);
}

// =====================================================================================
// 2) P3-13 真追加写：不读全文件 / 不重写 / inode 不变 / 旧字节保留；64 MiB 不静默
// =====================================================================================
{
  const dir = join(TMP, 'append-fixture');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rows.jsonl');
  appendText(file, JSON.stringify({ n: 1, pad: 'x'.repeat(400) }) + '\n');
  const beforeBytes = readFileSync(file);
  const inode = lstatSync(file).ino;
  const sizeBefore = statSync(file).size;

  // 断言「不是全量重写」：追加期间任何 readFileSync(目标文件) 都会让测试失败。
  const originalRead = fs.readFileSync;
  let appended = null;
  fs.readFileSync = function (target, ...rest) {
    if (String(target) === file) throw Object.assign(new Error('append must not read the whole file'), { code: 'FIXTURE_REWRITE' });
    return originalRead.call(fs, target, ...rest);
  };
  try { appended = appendText(file, JSON.stringify({ n: 2 }) + '\n'); }
  finally { fs.readFileSync = originalRead; }

  const afterBytes = readFileSync(file);
  ok('P3-13 追加成功且不读全文件', appended && appended.appended > 0 && appended.rotated === false, JSON.stringify(appended));
  ok('P3-13 文件增长 = 新记录长度', afterBytes.length === sizeBefore + appended.appended, `${sizeBefore} + ${appended.appended} -> ${afterBytes.length}`);
  ok('P3-13 文件没被替换（inode 不变）', lstatSync(file).ino === inode, `${inode} -> ${lstatSync(file).ino}`);
  ok('P3-13 旧字节逐字节保留', afterBytes.subarray(0, beforeBytes.length).equals(beforeBytes));
  ok('P3-13 没有 .nexus-tmp 暂存残留', readdirSync(dir).every((n) => !n.startsWith('.nexus-tmp-')), readdirSync(dir).join(','));
  ok('P3-13 缺尾部换行时补换行（不黏行）',
    (() => { const f2 = join(dir, 'partial.jsonl'); writeFileSync(f2, '{"stale"'); appendText(f2, '{"new":1}\n'); return readFileSync(f2, 'utf8') === '{"stale"\n{"new":1}\n'; })());

  // 64 MiB 上限：不静默停更 → 追加返回 false + truncated 标志 + warn 日志；文件保持不变。
  const wsBig = join(TMP, 'ws-big');
  const big = ledgerFor(wsBig, 'session-big');
  mkdirSync(big.dir, { recursive: true });
  writeFileSync(big.tasksFile, '');
  fs.truncateSync(big.tasksFile, 64 * 1024 * 1024 + 16);
  const bigSize = statSync(big.tasksFile).size;
  const wrote = big.appendTask({ taskId: 'T-over-limit', status: 'queued' }, { from: null });
  const hit = recentFailures().find((x) => x.step === 'ledger.task.append' && x.input === 'T-over-limit');
  ok('P3-13b 到 64 MiB 不再静默（返回 false + 记失败）', wrote === false && Boolean(hit), JSON.stringify(hit));
  ok('P3-13b 失败原因写明 APPEND_LIMIT 与上限', hit && hit.reason === 'APPEND_LIMIT' && /64 MiB/.test(hit.impact), JSON.stringify(hit));
  ok('P3-13b truncated 标志可读（实例 / ledgerStatus / ledgerHealth）',
    big.truncated === true && ledgerStatus(wsBig, 'session-big').truncated === true && ledgerHealth('session-big', wsBig).truncated === true);
  ok('P3-13b 拒绝时不写半截、文件大小不变', statSync(big.tasksFile).size === bigSize);
  ok('P3-13b io 层记录上限命中', appendLimitHits().some((x) => /tasks\.jsonl$/.test(x.file)));
}

// =====================================================================================
// 3) P2-10 记忆共享回退：本会话无命中 → 共享根；source 标注；同 id 本会话优先；锚点 ≤3 条
// =====================================================================================
{
  mkdirSync(join(TMP, 'ws-memory'), { recursive: true });
  const ws = realpathSync(join(TMP, 'ws-memory'));
  const memRoot = join(ws, '.nexus', 'memory');
  const day = new Date().toISOString().slice(0, 10);
  mkdirSync(join(memRoot, 'deep'), { recursive: true });
  const sharedFacts = [
    { id: 'f-20261124-s00001', ts: '2026-11-24T02:00:00.000Z', kind: '约定', topic: '备份', who: '主人', what: '共享约定：每周五做一次全量备份', why: '丢过数据', status: 'active', score: 4, sessionId: 'session-legacy' },
    { id: 'f-20261124-s00002', ts: '2026-11-24T03:00:00.000Z', kind: '决定', topic: '发布', who: '主人', what: '共享决定：发布走 zip 分发', why: '', status: 'active', score: 3.5, sessionId: 'session-legacy' },
    { id: 'f-20261124-s00003', ts: '2026-11-24T04:00:00.000Z', kind: '纠错', topic: '路径', who: '主人', what: '共享纠错：账本在 .nexus/ledger 下', why: '', status: 'active', score: 4.5, sessionId: 'session-legacy' },
    { id: 'f-20261124-s00004', ts: '2026-11-24T05:00:00.000Z', kind: '结论', topic: '模型', who: '主人', what: '共享结论：默认模型用 deepseek-flash', why: '', status: 'active', score: 4, sessionId: 'session-legacy' },
    { id: 'f-20261124-s00005', ts: '2026-11-24T06:00:00.000Z', kind: '偏好', topic: '汇报', who: '主人', what: '共享偏好：汇报按行给证据', why: '', status: 'active', score: 3, sessionId: 'session-legacy' },
  ];
  const deepFile = join(memRoot, 'deep', `${day}.jsonl`);
  writeFileSync(deepFile, sharedFacts.map((f) => JSON.stringify(f)).join('\n') + '\n');
  const deepBefore = readFileSync(deepFile);

  const config = () => ({
    memoryRoot: memRoot,
    memory: {
      enabled: true, anchorsTokenBudget: 400,
      extract: { maxMsPerStep: 50, minScore: 3 },
      budget: { enabled: false, cooldownMinutes: 0, maxPerDay: 0 },
      buffer: { expireDays: 14, maxRecords: 2000, maxBytes: 20971520 },
    },
  });
  const ctx = { get: (k) => (k === 'nexusSessionMode' ? { get: () => ({ enabled: true, sinceSeq: 0, mode: 'nexus' }) }
    : k === 'tokenMeter' ? { contextPressure: () => ({ pressureTokens: 100, contextWindow: 100000 }) } : undefined) };
  const rt = new MemoryRuntime({ ctx, config: config() });
  const session = { id: 'session-fresh', header: { cwd: ws }, requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) };

  const res = rt.searchFacts({ __session: session, query: '共享' });
  ok('P2-10 本会话零命中时回退共享库', res.ok === true && res.count >= 5 && res.hits.every((h) => h.source === 'shared'), JSON.stringify({ ok: res.ok, count: res.count, sources: res.hits.map((h) => h.source) }));
  ok('P2-10 结果带 source 与 sharedRoot', res.sharedRoot === memRoot && res.memoryRoot && res.memoryRoot !== memRoot, JSON.stringify({ sharedRoot: res.sharedRoot, memoryRoot: res.memoryRoot }));
  ok('P2-10 共享命中能取回原文', (() => { const got = rt.getFact({ __session: session, id: 'f-20261124-s00003' }); return got.ok === true && got.source === 'shared' && got.fact.what.includes('账本在'); })());

  // 本会话写入同 id 的事实 → 同 factId 以本会话优先，且只出现一次。
  const store = rt.storeFor(rt.rootFor(session));
  store.addFacts([{ id: 'f-20261124-s00001', ts: new Date().toISOString(), kind: '约定', topic: '备份', who: '主人', what: '共享约定：每周五做一次全量备份（本会话覆盖版）', why: '', status: 'active', score: 9, sessionId: 'session-fresh', dedupeKey: 'local-override-1' }]);
  const merged = rt.searchFacts({ __session: session, query: '共享' });
  const sameId = merged.hits.filter((h) => h.id === 'f-20261124-s00001');
  ok('P2-10 同 factId 本会话优先且去重', sameId.length === 1 && sameId[0].source === 'session' && sameId[0].what.includes('本会话覆盖版'), JSON.stringify(sameId));
  ok('P2-10 合并结果仍带本地/共享两类来源', merged.hits.some((h) => h.source === 'session') && merged.hits.some((h) => h.source === 'shared'));

  // 锚点：最多 3 条共享事实，token 仍受 anchorsTokenBudget 限制。
  const anchor = rt.anchorsFor(session);
  ok('P2-10 锚点回退共享事实（≤3 条）', anchor.sharedIds.length >= 1 && anchor.sharedIds.length <= 3, JSON.stringify(anchor.sharedIds));
  ok('P2-10 锚点 token 不超预算', anchor.tokens <= 400, String(anchor.tokens));
  ok('P2-10 锚点行仍带 fact id', /\[f-\d{8}-s0000[2-5]\]/.test(anchor.text), anchor.text.slice(0, 160));

  // 共享层只读：既有事实文件与索引一个字节都不能变。
  ok('P2-10 既有事实文件未被改写', readFileSync(deepFile).equals(deepBefore));
  ok('P2-10 不为共享库造索引/目录', !existsSync(join(memRoot, 'state', 'index.json')) && !existsSync(join(memRoot, 'sessions')));

  // 可配置关闭：memory.shared === false → 不回退。
  const offCfg = config(); offCfg.memory.shared = false;
  const rtOff = new MemoryRuntime({ ctx, config: offCfg });
  const offSession = { id: 'session-fresh-off', header: { cwd: ws }, requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) };
  const off = rtOff.searchFacts({ __session: offSession, query: '共享' });
  ok('P2-10 memory.shared=false 时关闭回退', off.ok === true && off.count === 0 && off.sharedRoot === '', JSON.stringify(off));
  ok('P2-10 memory.shared 默认开（未配置 = true）', rt.sharedEnabled() === true && offCfg.memory.shared === false);
  ok('P2-10 关闭后锚点不注入共享事实', rtOff.anchorsFor(offSession).sharedIds.length === 0);
}

// =====================================================================================
// 4) P3-14 未捕获拒绝清零：异步入口全部自带 try/catch；静态扫描本组文件无裸 void promise
// =====================================================================================
{
  const { mountMemory } = await imp('lib/memory/mount.js');
  const profile = process.env.DSH_PROFILE_DIR;
  mkdirSync(profile, { recursive: true });
  const ws = realpathSync(join(TMP, 'ws-memory'));
  const config = {
    memoryRoot: join(ws, '.nexus', 'memory'),
    memory: { enabled: true, anchorsTokenBudget: 400, extract: { maxMsPerStep: 20, minScore: 3 },
      budget: { enabled: true, cooldownMinutes: 0, maxPerDay: 10 }, buffer: { expireDays: 14, maxRecords: 2000, maxBytes: 20971520 } },
  };
  const handlers = new Map();
  const tools = new Map();
  const services = {
    profileContext: { dir: profile },
    nexusSessionMode: { get: () => ({ enabled: true, sinceSeq: 0, mode: 'nexus' }) },
    tokenMeter: { contextPressure: () => ({ pressureTokens: 999, contextWindow: 1000 }), measure: () => ({ totalTokens: 999 }) },
    compaction: { compactNow: async () => { throw new Error('fixture compact failed'); } },
    systemPrompt: { context: () => () => {} },
    workspaceRegistry: { list: () => [] },
    logger: { info() {}, warn() {} },
  };
  const ctx = {
    get: (n) => services[n],
    logger: services.logger,
    tools: { register: (def) => { tools.set(def.name, def); return () => {}; }, execute: async () => ({ results: [] }), guard: () => () => {} },
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
    effect: (fn) => { fn(); return () => {}; },
    inject: (deps, cb) => { try { cb(services); } catch { /* ignore */ } return () => {}; },
    provide: (n, v) => { services[n] = v; },
  };
  // logger 故意抛错：日志通道坏掉也不能把警告变成拒绝。
  const memory = mountMemory(ctx, config, () => { throw new Error('logger down'); });
  const rt = memory.runtime;
  const session = { id: 'session-hardening', header: { cwd: ws } };
  const agent = { session, status: 'idle' };

  // 事件 / pre-step / idle 三处异步入口：内部失败必须被吞掉，返回的 promise 不能 reject。
  let rejected = null;
  try {
    handlers.get('session/disposed')({ id: 'gone' });
    rt.drain = () => { throw new Error('fixture drain failed'); };
    await handlers.get('agent/pre-step')({ agent }, () => true);
    rt.compact = async () => { throw new Error('fixture compact rejected'); };
    rt.pendingCompact.add(session.id);
    await handlers.get('agent/status')({ agent, status: 'idle' });
    handlers.get('session/event')(session, { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] } });
  } catch (e) { rejected = e; }
  ok('P3-14 事件入口内部失败不外抛', rejected === null, rejected && rejected.message);

  // 工具 execute 失败也只回结构化结果，不把拒绝抛给宿主。
  const search = tools.get('nexus_memory_search');
  const offMode = await search.execute({ query: 'x' }, {});
  ok('P3-14 工具在会话模式关闭时返回 ok:false', offMode.ok === false && offMode.reason === 'session-mode-off');
  const noRoot = await search.execute({ query: 'x' }, { agent: { session: { id: 'session-no-root', header: { cwd: join(TMP, 'does-not-exist') } } } });
  ok('P3-14 不可用记忆根时工具不 reject', noRoot.ok === false && noRoot.reason === 'no-memory-root', JSON.stringify(noRoot));
  rt.storeFor = () => ({ searchFacts() { throw new Error('fixture store failed'); }, root: ws });
  const broken = await search.execute({ query: '共享' }, { agent });
  ok('P3-14 存储读失败时工具降级而不 reject', broken && typeof broken.ok === 'boolean' && Array.isArray(broken.hits), JSON.stringify(broken));

  // 运行时方法自身也必须吞掉存储异常（直接调用，不经工具层）。
  const direct = new MemoryRuntime({ ctx, config });
  direct.storeFor = () => ({ searchFacts() { throw new Error('boom'); }, getFact() { throw new Error('boom'); }, root: ws });
  direct.rootFor = () => join(ws, '.nexus', 'memory', 'by-session', 'fixture');
  const d1 = direct.searchFacts({ __session: session, query: '共享' });
  const d2 = direct.getFact({ __session: session, id: 'f-20261124-s00002' });
  ok('P3-14 searchFacts/getFact 内部异常不外抛', d1.ok === true && d2.ok === true && d2.fact.source === 'shared', JSON.stringify({ d1: d1.ok, d2: d2.source }));

  // 账本/IO 失败路径同样不应产生未处理拒绝（同步抛错也要被调用方接住）。
  const wsBig = join(TMP, 'ws-big');
  const big = ledgerFor(wsBig, 'session-big');
  let ioThrew = null;
  try { big.appendTask({ taskId: 'T-over-limit-2', status: 'queued' }, { from: null }); appendText(join(TMP, '..', 'outside.jsonl'), 'x', { root: TMP }); } catch (e) { ioThrew = e; }
  ok('P3-14 非法 io 目标仍是同步抛错（由调用方接住）', ioThrew !== null && ioThrew.code === 'OUTSIDE_ROOT', ioThrew && ioThrew.code);

  await new Promise((r) => setTimeout(r, 60));
  await new Promise((r) => setImmediate(r));
  ok('P3-14 全程零未捕获拒绝', unhandled.length === 0, unhandled.map((e) => String(e && e.message || e)).join(' | '));

  // 静态：本组改动文件里不许出现 `void <promise>` 这种裸起跑写法。
  const files = ['lib/io.js', 'lib/ledger/index.js', 'lib/memory/index.js', 'lib/memory/mount.js', 'lib/memory/store.js', 'lib/memory/anchor.js', 'lib/memory/extract.js'];
  const offenders = files.filter((rel) => /\bvoid\s+[A-Za-z_$]/.test(readFileSync(join(PKG, rel), 'utf8')));
  ok('P3-14 本组文件无 void <promise> 裸起跑', offenders.length === 0, offenders.join(','));
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\ndata-layer-fixes: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
