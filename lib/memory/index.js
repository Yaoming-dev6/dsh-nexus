// 记忆层运行时：抽取 → 打分 → 状态机 → 落库 → 锚点 → 检索。
//
// Mutation is scoped to a positively enabled session. Queue only current events
// at/after its enable boundary; never replay a workspace's shared legacy memory.
// Drain uses a soft per-event time budget (durable I/O can exceed it). Idle-only
// compaction samples the same pressure/threshold view as the panel.
//
// P2-10 读回退：写入仍然只落本会话 by-session 库（不迁移、不改写既有一行），
// 检索/回读/锚点在本会话无命中时回退到共享根（<ws>/.nexus/memory 等既有库），
// 命中标 source:'session'|'shared'。开关 memory.shared 默认 true。
import { join } from 'node:path';
import { lstatSync } from 'node:fs';
import { resolveMemoryRoot } from '../config.js';
import { safeDirectory, recordFailure } from '../io.js';
import { reservedReviewer } from '../delegate/reviewer.js';
import { readProviderPressure, anchorBudget } from '../provider.js';
import { normalizeMessage } from '../provider-normalize.js';
export { budgetForWindow } from '../provider.js';
import { createHash } from 'node:crypto';
import { Store, assertInside, clip } from './store.js';
import { extractFromEvent, scoreFact, isNoise, normText } from './extract.js';
import { renderAnchors, estimateTokens, anchorLine, priorityOf, ANCHOR_TITLE } from './anchor.js';

const MAX_QUEUE = 400;
// 原话层保留三类角色。只有明确来自用户的事件可生成事实，来源判断集中在 extractFromEvent。
const BUFFER_TYPES = new Set(['user/message', 'assistant/message', 'tool/result']);
const hex = (s) => createHash('sha1').update(String(s)).digest('hex');
const dayKey = (ts = Date.now()) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};
const factId = (cand) => `f-${dayKey(Date.parse(cand.ts) || Date.now())}-${hex((cand.dedupeKey || cand.what) + '|' + (cand.topic || '')).slice(0, 6)}`;

function sessionIdOf(session) {
  try {
    return String(session?.id || session?.header?.id || session?.header?.sessionId || '') || '';
  } catch { return ''; }
}
function cwdOf(session) {
  try { return String(session?.header?.cwd || '') || ''; } catch { return ''; }
}

export class MemoryRuntime {
  /**
   * @param {object} deps { ctx, config, logger, resolveRoot }
   */
  constructor({ ctx, config, logger = null }) {
    this.ctx = ctx;
    this.config = config;
    this.log = logger || (() => {});
    this.stores = new Map();        // root -> Store
    this.queues = new Map();        // sid -> [{event, seq}]
    this.pendingCompact = new Set();// sid
    this.pressure = new Map();      // sid -> {pressure, window, ratio, at}
    this.compactState = new Map();  // 每会话：成功额度、失败/无操作退避、正在进行的尝试
    this.pruned = new Map(); this.roots = new Map(); this.since = new Map(); this.controllers = new Map();
    this.bySession = new Map(); this.noted = new Set();
    // P2-10 共享层回退：既有事实库（<ws>/.nexus/memory）只读回退，不迁移、不改写。
    this.sharedRoots = new Map();   // sid -> sharedRoot（'' = 无共享库）
    this.sharedStores = new Map();  // sharedRoot -> Store（只读，永不 flush）
    this.stats = { queued: 0, extracted: 0, facts: 0, steps: 0, stepMs: [], compactions: 0, compactAttempts: 0, compactNoops: 0, compactFailures: 0, errors: [] };
  }

  // ---------- 根目录 / Store ----------
  activeMode(session) {
    try {
      const sid=sessionIdOf(session);if(!sid || reservedReviewer(sid) || this.config.enabled===false || !this.config.memory?.enabled)return null;
      const m=this.ctx.get('nexusSessionMode')?.get(session);
      if(m?.enabled!==true || !Number.isSafeInteger(m.sinceSeq) || m.sinceSeq<0)return null;
      if(this.since.has(sid) && this.since.get(sid)!==m.sinceSeq)this.release(sid);
      this.since.set(sid,m.sinceSeq);return m;
    }catch{return null;}
  }
  release(sid) {
    this.controllers.get(sid)?.abort();this.controllers.delete(sid);this.pendingCompact.delete(sid);
    this.queues.delete(sid);this.compactState.delete(sid);this.pressure.delete(sid);this.since.delete(sid);this.bySession.delete(sid);
    this.sharedRoots.delete(sid);
    const root=this.roots.get(sid);if(root){try{this.stores.get(root)?.flushIndex();}catch(e){this.warn(sid,'memory-release',e.code||'flush-failed');}this.stores.delete(root);this.pruned.delete(root);this.roots.delete(sid);}
  }
  warn(sid,step,code){
    const key=JSON.stringify([sid,step,code]);if(this.noted.has(key))return;
    if(this.noted.size>=64)this.noted.delete(this.noted.values().next().value);this.noted.add(key);
    try{this.log(step+': '+code);}catch{/* a broken logger must never turn a warning into a rejection */}
    recordFailure({step,input:sid,sessionId:sid,error:Object.assign(new Error(code),{code}),impact:'Session memory or provider information incomplete',next:'Check this session, its working directory and provider metadata.'});
  }
  counts(sid){let v=this.bySession.get(sid);if(!v){v={extracted:0,compactions:0,compactAttempts:0,compactNoops:0,compactFailures:0,stepMs:[]};this.bySession.set(sid,v);}return v;}
  // Read-only location discovery for mode diagnostics, including after opt-out.
  // No Store construction, IO writes, mode check or global fallback.
  locationFor(session,diagnose=false) {
    const sid=sessionIdOf(session);if(!sid || reservedReviewer(sid))return '';
    const v=resolveMemoryRoot(this.config,cwdOf(session));
    if(!v.root){if(diagnose)this.warn(sid,'memory-root',v.reason);return '';}
    const root=join(v.root,'by-session',createHash('sha256').update(sid).digest('hex'));
    try {safeDirectory(root);}catch{if(diagnose)this.warn(sid,'memory-root','unsafe-session-store');return '';}
    return root;
  }
  rootFor(session) {
    if(!this.activeMode(session))return '';
    const root=this.locationFor(session,true);
    if(root)this.roots.set(sessionIdOf(session),root);
    return root;
  }

  storeFor(root) {
    if (!root) return null;
    let s = this.stores.get(root);
    if (!s) {
      s = new Store(root).init();
      this.stores.set(root, s);
    }
    return s;
  }

  // ---------- 共享层（P2-10 跨会话可见，只读回退） ----------
  // 开关：memory.shared。1.8.0 起已在 config.js 归一化白名单 / DEFAULTS 里，默认 true；
  // 未配置 = 开，配置里写 false = 关（按重启生效）。
  // 立即生效的运维开关：环境变量 NEXUS_MEMORY_SHARED=0|false|off|no 关闭回退（无需重启）。
  sharedEnabled() {
    try {
      if (this.config?.memory?.shared === false) return false;
      const env = process.env.NEXUS_MEMORY_SHARED;
      if (typeof env === 'string' && /^(?:0|false|off|no)$/i.test(env.trim())) return false;
      return true;
    } catch { return true; }
  }

  /** 共享根 = 解析出的记忆根（<ws>/.nexus/memory），也就是既有事实库所在；per-session 目录是它的子目录。 */
  sharedRootFor(session) {
    if (!this.sharedEnabled()) return '';
    const sid = sessionIdOf(session);
    if (!sid || reservedReviewer(sid)) return '';
    if (this.sharedRoots.has(sid)) return this.sharedRoots.get(sid);
    let root = '';
    try {
      const v = resolveMemoryRoot(this.config, cwdOf(session));
      if (v.root) {
        const st = lstatSync(v.root, { throwIfNoEntry: false });
        if (st && st.isDirectory() && !st.isSymbolicLink()) root = v.root;
      }
    } catch { root = ''; }
    this.sharedRoots.set(sid, root);
    return root;
  }

  /** 只读 Store：不做 init 写、不进 this.stores，因此永远不会被 flushIndex/release 写盘。 */
  sharedStoreFor(session) {
    const root = this.sharedRootFor(session);
    if (!root) return null;
    const cached = this.sharedStores.get(root);
    if (cached) return cached;
    let store = null;
    try { store = new Store(root).init(); } catch (e) { this.warn(sessionIdOf(session), 'memory-shared', e?.code || 'shared-store-failed'); }
    if (store) this.sharedStores.set(root, store);   // 失败不缓存，库建好后下一次检索仍能回退
    return store;
  }

  sharedActiveFacts(session) {
    const store = this.sharedStoreFor(session);
    if (!store) return [];
    try { return store.activeFacts(); } catch { return []; }
  }

  /** 最多 3 条共享事实进锚点；token 计入现有锚点预算（与本地锚点共用同一 cap）。 */
  sharedAnchorLines(session, { budgetTokens = 0, provider, now = Date.now(), reserve = 0, exclude = new Set() } = {}) {
    const out = { lines: [], ids: [], tokens: 0, dropped: 0 };
    const facts = this.sharedActiveFacts(session);
    if (!facts.length || budgetTokens <= 0) return out;
    const estimate = (s) => estimateTokens(s, provider);
    const titleCost = estimate(ANCHOR_TITLE + '\n');
    const pool = facts
      .filter((f) => f && f.id && (f.what || f.short) && f.status === 'active' && !exclude.has(f.id))
      .map((f) => ({ ...f, _p: priorityOf(f, now) }))
      .sort((a, b) => b._p - a._p)
      .slice(0, 3);
    let used = reserve, titleCounted = reserve > 0;
    for (const f of pool) {
      const line = anchorLine(f);
      const t = estimate(line + '\n');
      const extra = titleCounted ? 0 : titleCost;
      if (used + extra + t > budgetTokens) { out.dropped += 1; continue; }
      used += extra + t; titleCounted = true;
      out.lines.push(line); out.ids.push(f.id);
    }
    out.tokens = Math.max(0, used - reserve);
    return out;
  }

  event(root, row) {
    const s = this.storeFor(root);
    if (!s) return;
    try { s.event(row); } catch { /* ignore */ }
  }

  // ---------- 队列（session/event 只入队，不做 IO） ----------
  enqueue(session, event) {
    if (!event || !BUFFER_TYPES.has(event.type)) return;
    const mode=this.activeMode(session);
    if (!mode || !Number.isSafeInteger(event.seq) || event.seq < mode.sinceSeq || session.isOwnSeq?.(event.seq)===false) return;
    const sid = sessionIdOf(session);
    if (!sid) return;
    let q = this.queues.get(sid);
    if (!q) { q = []; this.queues.set(sid, q); }
    if (q.length >= MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE + 100);
    q.push({ session, event, seq: Number(event.seq) || 0, at: Date.now() });
    this.stats.queued += 1;
  }

  // ---------- 抽取（pre-step 里跑，带 deadline） ----------
  drain(session, budgetMs) {
    const sid = sessionIdOf(session);
    const mode=this.activeMode(session);if(!mode){this.release(sid);return {processed:0,ms:0};}
    const q = this.queues.get(sid);
    if (!q || !q.length) return { processed: 0, ms: 0 };
    const t0 = performance.now();
    const root = this.rootFor(session);
    const store = this.storeFor(root);
    if (!store) return { processed: 0, ms: performance.now() - t0 };
    const cwd = cwdOf(session);
    let processed = 0;
    let added = 0;
    let buffer = 0;
    let lastSeq = store.cursor(sid).lastSeq ?? -1;

    const facts = [];
    while (q.length) {
      if (performance.now() - t0 > budgetMs) break;
      const item = q.shift();
      if(item.seq < mode.sinceSeq || item.seq<=lastSeq)continue;
      processed += 1;
      if (Number(item.seq) > lastSeq) lastSeq = Number(item.seq);
      const ev = item.event;
      try {
        const message=normalizeMessage(ev.type==='user/message'?ev.data:ev.data?.message);
        if(message.warnings.length)this.warn(sid,'memory-normalize',message.warnings.join(','));
        for (const cand of extractFromEvent(ev, { message,sessionId: sid, cwd, seq: item.seq, now: Date.now() })) {
          if (isNoise(cand.what)) continue;
          const score = scoreFact(cand, 1);
          if (score < (this.config.memory.extract.minScore || 3)) continue;
          facts.push({ ...cand, id: factId(cand), score, status: 'active' });
        }
        const text = normText(message.text);
        if (text && text.length >= 8) {
          buffer += store.addBuffer([{ ts: new Date().toISOString(), sessionId: sid, seq: item.seq, role: roleOf(ev), text: clip(text, 1200) }]);
        }
      } catch(e) {this.warn(sid,'memory-drain',e.code||'event-failed');throw e;}
    }

    if (facts.length) {
      const res = store.addFacts(facts);
      added = res.added;
      this.stats.facts += added;
    }
    if (processed) store.setCursor(sid, { lastSeq, extracted: (store.cursor(sid).extracted || 0) + processed });
    this.stats.extracted += added;this.counts(sid).extracted+=added;
    const ms = performance.now() - t0;
    this.counts(sid).stepMs.push(ms);if(this.counts(sid).stepMs.length>500)this.counts(sid).stepMs.shift();
    this.stats.stepMs.push(ms);
    if (this.stats.stepMs.length > 500) this.stats.stepMs.shift();
    store.event({ kind: 'step-ms', sessionId: sid, ms: Math.round(ms * 100) / 100, processed, added, buffer });
    this.maybePrune(store);
    return { processed, added, ms };
  }

  maybePrune(store) {
    const now = Date.now();
    if (now - (this.pruned.get(store.root)||0) < 3600_000) return;
    this.pruned.set(store.root,now);
    try {
      const b = this.config.memory.buffer;
      const removed = store.pruneBuffer({ expireDays: b.expireDays, maxRecords: b.maxRecords, maxBytes: b.maxBytes });
      if (removed) store.event({ kind: 'prune', removed });
    } catch { /* ignore */ }
  }

  // ---------- 压力 / 阈值 (P4) ----------
  readPressure(session) {
    return readProviderPressure(this.ctx,session,this.config);
  }

  samplePressure(session) {
    const sid = sessionIdOf(session);
    const p = this.readPressure(session);
    this.pressure.set(sid,{...p,at:Date.now()});
    return p;
  }

  /** pre-step 用：只打标记，不压缩。下一个样本可以撤销过期标记。 */
  markPressure(session) {
    const sid = sessionIdOf(session);
    if(!this.activeMode(session)){this.release(sid);return null;}
    const p = this.samplePressure(session);
    if (this.config.memory.budget.enabled && p.available && p.pressure >= p.markThreshold) this.pendingCompact.add(sid);
    else this.pendingCompact.delete(sid);
    return p;
  }

  gate(sid, p) {
    const cfg = this.config.memory.budget;
    const now = Date.now(), today = dayKey(now);
    const st = this.compactState.get(sid) || { day: today, count: 0, lastAt: null, misses: 0, retryAt: 0, busy: false };
    if (st.day !== today) { st.day = today; st.count = 0; }
    if (p.pressure < p.compactThreshold) return { ok: false, reason: 'below-compact-threshold' };
    if (st.busy) return { ok: false, reason: 'in-flight' };
    if (cfg.maxPerDay > 0 && st.count >= cfg.maxPerDay) return { ok: false, reason: 'daily-cap' };
    if (st.lastAt !== null && now - st.lastAt < cfg.cooldownMinutes * 60000) return { ok: false, reason: 'cooldown' };
    if (now < st.retryAt) return { ok: false, reason: 'retry-backoff' };
    return { ok: true, state: st };
  }

  /** idle 里调：先落库，再裸调 compactNow。 */
  async compact(agent, sid) {
    const cfg = this.config.memory.budget;
    if (!cfg.enabled) return { result: 'disabled' };
    const session = agent?.session;
    if(sid!==sessionIdOf(session) || !this.activeMode(session))return {result:'disabled'};
    const root = this.rootFor(session, agent);
    const store = this.storeFor(root);
    if(!store)return {result:'no-memory-root'};
    const p = this.samplePressure(session); // 结算时路由/窗口或压力可能已经改变。
    if (!p.available) return { result: 'no-pressure' };
    const g = this.gate(sid, p);
    if (!g.ok) {
      this.event(root, { kind: 'compact', sessionId: sid, reason: g.reason, result: 'skipped' });
      return { result: 'skipped', reason: g.reason };
    }
    // Compaction may be isolated to an agent preset. Never borrow a different scope's engine.
    const compaction = (agent?.ctx || this.ctx).get('compaction');
    if (compaction?.config?.auto === true) {
      this.event(root, {kind:'compact',sessionId:sid,reason:'host-auto',result:'skipped'});
      return {result:'skipped',reason:'host-auto'};
    }
    if (!compaction || typeof compaction.compactNow !== 'function') {
      this.event(root, { kind: 'compact', sessionId: sid, reason: 'no-service', result: 'no-service' });
      return { result: 'no-service' };
    }
    // 压缩不可逆：落库必须在前
    try { store.flushIndex();if(store.lastFailure)throw Error('store-flush-failed'); }
    catch(e){this.warn(sid,'memory-compact','store-flush-failed');return {result:'store-failed'};}
    if(!this.activeMode(session))return {result:'disabled'};
    const before = p.pressure;
    let measureMs = 0;
    try {
      const tm = this.ctx.get('tokenMeter');
      if (tm && typeof tm.measure === 'function') {
        const m0 = performance.now();
        tm.measure(session);             // 唯一允许调 measure 的地方
        measureMs = Math.round(performance.now() - m0);
      }
    } catch { /* measure 失败不阻塞压缩 */ }
    const ctl = new AbortController();
    this.controllers.set(sid,ctl);
    const counters=this.counts(sid);
    const timer = setTimeout(() => ctl.abort(), 120_000);
    timer.unref?.();
    const t0 = performance.now();
    const st = g.state;
    st.busy = true;
    this.compactState.set(sid, st); // 在宿主进入 runMaintenance 前占位，防 idle 回调重入。
    this.stats.compactAttempts += 1;counters.compactAttempts++;
    let result;
    try {
      const out = await compaction.compactNow(agent, ctl.signal, 'nexus');
      if (out === null) { result = 'noop'; this.stats.compactNoops += 1;counters.compactNoops++; }
      else if (typeof out?.compactionId === 'string' && out.compactionId) {
        result = 'ok';
        const now = Date.now();
        if (st.day !== dayKey(now)) { st.day = dayKey(now); st.count = 0; }
        st.count += 1;
        st.lastAt = now;
        st.retryAt = st.misses = 0;
        this.stats.compactions += 1;counters.compactions++;
      } else throw new Error('invalid compactNow result');
    } catch (err) {
      result = 'error';
      this.stats.compactFailures += 1;counters.compactFailures++;
      this.stats.errors.push('compact: ' + String(err && err.message || err).slice(0, 120));
      if (this.stats.errors.length > 50) this.stats.errors.shift();
    } finally {
      clearTimeout(timer);
      if (result !== 'ok') {
        // 不占成功配额/冷却，但空操作或故障不能导致每次 idle 重试。1/2/4/8/15 分钟。
        st.misses = Math.min(5, st.misses + 1);
        st.retryAt = Date.now() + Math.min(15, 2 ** (st.misses - 1)) * 60000;
      }
      st.busy = false;
    }
    const ms = Math.round(performance.now() - t0);
    if(this.controllers.get(sid)!==ctl || !this.activeMode(session))return {result:'stopped',ms,before,after:null};
    this.controllers.delete(sid);
    const after = this.samplePressure(session);
    this.event(root, {
      kind: 'compact', sessionId: sid, reason: 'idle', result,
      pressureBefore: before, pressureAfter: after.available ? after.pressure : null,
      threshold: p.markThreshold, markThreshold: p.markThreshold, compactThreshold: p.compactThreshold, ms, measureMs,
    });
    return { result, ms, before, after: after.available ? after.pressure : null };
  }

  // ---------- 锚点 ----------
  anchorsFor(session) {
    const store = this.storeFor(this.rootFor(session));
    const p = this.readPressure(session);
    const cap=anchorBudget(this.config.memory.anchorsTokenBudget,p),est=s=>estimateTokens(s,p.provider);
    let warning = this.config.memory.budget.enabled && p.available && p.pressure >= p.compactThreshold
      ? `⚠ 上下文已用 ${Math.round(p.ratio * 100)}%（${p.pressure}/${p.contextWindow}），久远细节可能已被压缩；需要时先 nexus_memory_search。`
      : '';
    if(warning && est(warning)>cap)warning='';
    const budget = Math.max(0,cap-(warning?est(warning)+1:0));
    let local = { text: '', tokens: 0, ids: [], dropped: 0 };
    try { if (store) local = renderAnchors(store.activeFacts(), { budgetTokens: budget, provider: p.provider, now: Date.now() }); }
    catch { local = { text: '', tokens: 0, ids: [], dropped: 0 }; }
    // 共享层回退：本会话不足时最多补 3 条既有事实，token 仍算在同一个 budget 里（超预算就整段让位给本地）。
    let shared = { lines: [], ids: [], tokens: 0, dropped: 0 };
    try {
      shared = this.sharedAnchorLines(session, { budgetTokens: budget, provider: p.provider, now: Date.now(),
        reserve: local.text ? local.tokens : 0, exclude: new Set(local.ids) });
    } catch { shared = { lines: [], ids: [], tokens: 0, dropped: 0 }; }
    let body = '';
    if (local.text || shared.lines.length) {
      body = [ANCHOR_TITLE, ...(local.text ? local.text.split('\n').slice(1) : []), ...shared.lines].join('\n');
      if (est(body) > budget) body = local.text || '';   // hard budget: shared 行整段让位
    }
    const keepShared = shared.lines.length > 0 && body !== local.text;
    if (!body) return { text: warning, tokens: warning ? est(warning) : 0, ids: [], sharedIds: [] };
    const text = warning ? body + '\n' + warning : body;
    return { text, tokens: est(text), ids: keepShared ? local.ids.concat(shared.ids) : local.ids,
      sharedIds: keepShared ? shared.ids : [], dropped: local.dropped, sharedDropped: shared.dropped };
  }

  // ---------- 工具 ----------
  /**
   * 检索顺序（P2-10）：本会话 → 共享根 → 合并去重（同 factId 本会话优先）。
   * 每条命中标 source: 'session' | 'shared'；共享层只读，不动既有事实文件。
   */
  searchFacts(args = {}) {
    const session = args.__session;
    const root = this.rootFor(session);
    const store = this.storeFor(root);
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const query = { query: args.query, kind: args.kind, status: args.status, from: args.from, to: args.to, limit };
    let localHits = [];
    try { if (store) localHits = store.searchFacts(query); }
    catch (e) { this.warn(sessionIdOf(session), 'memory-search', e?.code || 'search-failed'); }
    const shared = this.sharedStoreFor(session);
    let sharedHits = [];
    try { if (shared) sharedHits = shared.searchFacts(query); }
    catch (e) { this.warn(sessionIdOf(session), 'memory-search-shared', e?.code || 'shared-search-failed'); }
    const hits = localHits.map((h) => ({ ...h, source: 'session' }));
    const seen = new Set(hits.map((h) => h.id));
    for (const h of sharedHits) {
      if (!h || seen.has(h.id)) continue;   // 同 factId：本会话优先，共享层只补空位
      seen.add(h.id); hits.push({ ...h, source: 'shared' });
    }
    if (!store && !shared) return { ok: false, reason: 'no-memory-root', hits: [], count: 0 };
    const out = hits.slice(0, limit);
    return { ok: true, count: out.length, hits: out, memoryRoot: root || '',
      sharedRoot: shared ? shared.root : '', shared: Boolean(shared), sharedCount: out.filter((h) => h.source === 'shared').length };
  }

  getFact(args = {}) {
    const session = args.__session;
    const id = String(args.id || '');
    const store = this.storeFor(this.rootFor(session));
    try {
      const fact = store ? store.getFact(id) : null;
      if (fact) return { ok: true, fact: { ...fact, source: 'session' }, source: 'session' };
    } catch (e) { this.warn(sessionIdOf(session), 'memory-fact', e?.code || 'fact-read-failed'); }
    try {
      const fact = this.sharedStoreFor(session)?.getFact(id);
      if (fact) return { ok: true, fact: { ...fact, source: 'shared' }, source: 'shared' };
    } catch (e) { this.warn(sessionIdOf(session), 'memory-fact-shared', e?.code || 'shared-fact-read-failed'); }
    return { ok: false, reason: 'not-found', id };
  }

  searchBuffer(args = {}) {
    const store = this.storeFor(this.rootFor(args.__session));
    if (!store) return { ok: false, reason: 'no-memory-root', hits: [], count: 0 };
    try {
      const hits = store.searchBuffer({ query: args.query, from: args.from, to: args.to, limit: args.limit });
      return { ok: true, count: hits.length, hits };
    } catch (e) {
      this.warn(sessionIdOf(args.__session), 'memory-buffer', e?.code || 'buffer-search-failed');
      return { ok: false, reason: 'buffer-unavailable', hits: [], count: 0 };
    }
  }

  statsFor(session) {
    const root = this.rootFor(session);
    const store = this.storeFor(root);
    const sid = sessionIdOf(session);
    if(!root)return {ok:false,reason:'session-disabled-or-unavailable-root'};
    const local=this.counts(sid),p=this.readPressure(session);
    const anchor = this.anchorsFor(session);
    const sharedRoot = this.sharedRootFor(session);
    let localFacts = 0, sharedFacts = 0;
    try { localFacts = store ? store.activeFacts().length : 0; } catch { localFacts = 0; }
    try { sharedFacts = sharedRoot ? this.sharedActiveFacts(session).length : 0; } catch { sharedFacts = 0; }
    return {
      ok: true,
      memoryRoot: root,
      rootSource: this.config.memoryRoot ? 'config' : (root ? 'cwd' : 'none'),
      facts: localFacts,
      sharedRoot,
      sharedFacts,
      sharedIds: anchor.sharedIds || [],
      anchorTokens: anchor.tokens,
      anchorIds: anchor.ids.length,
      budgetEnabled: this.config.memory.budget.enabled,
      pressure: {...p,window:p.contextWindow},
      stats: {
        queued: this.queues.get(sid)?.length??0,
        extracted: local.extracted,
        compactions: local.compactions,
        compactAttempts: local.compactAttempts,
        compactNoops: local.compactNoops,
        compactFailures: local.compactFailures,
        p95StepMs: this.stepP95(local.stepMs),
      },
    };
  }

  stepP95(samples=this.stats.stepMs) {
    const arr = samples.slice().sort((a, b) => a - b);
    if (!arr.length) return 0;
    const i = Math.min(arr.length - 1, Math.floor(arr.length * 0.95));
    return Math.round(arr[i] * 100) / 100;
  }

  anchorForAssembly(asm) {
    try {
      const session = asm?.session || asm?.agent?.session;
      if (!session) return '';
      return this.anchorsFor(session).text;
    } catch { return ''; }
  }
}

function roleOf(ev) {
  if (ev.type === 'user/message') return 'user';
  if (ev.type === 'assistant/message') return 'assistant';
  return 'tool';
}

export { ANCHOR_TITLE, assertInside };
