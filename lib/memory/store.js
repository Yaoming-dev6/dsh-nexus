// Session-store persistence. Reads and init() do not create directories. Required body/cursor
// writes report errors to the runtime; advisory event/index failures have local diagnostics.
// See docs/SAFETY.md for local single-file replacement and cross-file recovery limits.
import { statSync, existsSync, readFileSync, renameSync, readdirSync } from 'node:fs';
import { atomicWrite, appendText, ownedFile, safeDirectory, recordFailure } from '../io.js';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';

export const SCHEMA = 1;
export const nowIso = () => new Date().toISOString();
export const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex');
export const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));

export function dayKey(value = Date.now()) {
  const d = value instanceof Date ? value : new Date(value);
  const t = Number.isFinite(d.getTime()) ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}


function readJson(p, fb = null) { try { ownedFile(dirname(p),p); if (!existsSync(p)) return fb; return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fb; } }
function writeJsonAtomic(p, obj) {
  if (existsSync(p)) {
    const prev=readJson(p);
    if (!prev || Array.isArray(prev) || typeof prev!=='object') throw Object.assign(new Error('Existing JSON is unreadable or malformed; original left intact'),{code:'INVALID_STATE'});
  }
  atomicWrite(p, JSON.stringify(obj, null, 2));
  return true;
}
function readJsonl(p) {
  try {
    ownedFile(dirname(p),p); if (!existsSync(p)) return [];
    const lines = readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) { try { out.push(JSON.parse(line)); } catch { /* 坏行跳过，不炸插件 */ } }
    return out;
  } catch { return []; }
}
function appendJsonl(p, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return 0;
  appendText(p, list.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return list.length;
}
function dayDirs(dir) {
  try { safeDirectory(dir); return readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort(); } catch { return []; }
}

export function pathsFor(root) {
  return {
    root,
    buffer: join(root, 'buffer'),
    deep: join(root, 'deep'),
    sessions: join(root, 'sessions'),
    state: join(root, 'state'),
    anchors: join(root, 'anchors'),
    index: join(root, 'state', 'index.json'),
    events: join(root, 'state', 'events.jsonl'),
  };
}

/**
 * 写盘路径断言 —— 这不是防御性编程，这是防"配错一个相对路径把 A 项目的记忆写进 B 项目"。
 * 所有写盘入口都必须过它。
 */
export function assertInside(target, memoryRoot) {
  return ownedFile(memoryRoot, target);
}

/** 事实状态机：同主题只留一条 active（否则锚点越注越长）。 */
export function planTransition(activeFacts, fact) {
  const supersedes = [];
  if (!fact || fact.status !== 'active') return { supersedes };
  for (const old of activeFacts || []) {
    if (!old || old.status !== 'active' || old.id === fact.id) continue;
    if (fact.topic && old.topic && old.topic === fact.topic) supersedes.push(old.id);
  }
  return { supersedes };
}

const DONE_TEXT = /已完成|已办妥|已结束|已取消|不用了|搞定了|作废|不做了|已上线/;
const DONE_PREFIX = /^(已完成|已办妥|已结束|已取消|不用了|搞定了|作废)/;
export function isDoneText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (DONE_PREFIX.test(t)) return true;
  return DONE_TEXT.test(t) && t.length < 120;
}

const INDEX_CAP = 800;
const SEEN_CAP = 4000;

export class Store {
  constructor(memoryRoot) {
    if (!isAbsolute(memoryRoot)) throw new Error('Memory root must be absolute');
    this.root = memoryRoot;
    this.paths = pathsFor(memoryRoot);
    this._index = null;
    this._stampKey = '';
    this._cursorCache = new Map();
    this._dirty = false;
    this._lastSave = 0;
    this._flushMs = 1500;      // write-behind 间隔
    this._healed = false;
    this._pruneAt = 0;
  }

  init() {
    // Reads and initialization do not create or repair any disk state.
    return this;
  }

  failure(step, input, error) {
    this.lastFailure = recordFailure({ step:'memory.'+step,input,error,impact:this.root,file:join(this.paths.state,'failures.jsonl') });
    return error;
  }

  // ---------------- 索引 ----------------
  _stamp() { try { const st = statSync(this.paths.index); return `${st.mtimeMs}:${st.size}`; } catch { return ''; } }

  loadIndex() {
    const stamp = this._stamp();
    if (this._index && this._stampKey === stamp) return this._index;
    const raw = readJson(this.paths.index, null);
    const index = raw && typeof raw === 'object' && raw.schema === 1
      ? { schema: 1, updatedAt: raw.updatedAt || nowIso(), facts: raw.facts || {}, seen: raw.seen || {} }
      : { schema: 1, updatedAt: nowIso(), facts: {}, seen: {} };
    this._index = index;
    this._stampKey = stamp;
    if (!this._healed) { this._healed = true; this._heal(index); }
    return index;
  }

  /** 崩溃/断电后自愈：把今天分片里"索引没见过"的补进来（否则会重复抽取）。 */
  _heal(index) {
    try {
      const file = join(this.paths.deep, `${dayKey()}.jsonl`);
      let healed = 0;
      for (const row of readJsonl(file)) {
        if (!row || !row.id || index.facts[row.id]) continue;
        index.facts[row.id] = {
          id: row.id, topic: row.topic || '', kind: row.kind || '', ts: row.ts || nowIso(),
          score: row.score || 0, status: row.status || 'active', sessionId: row.sessionId || '',
          short: clip(row.what || '', 70),
        };
        if (row.dedupeKey) index.seen[row.dedupeKey] = Date.now();
        healed += 1;
      }
      if (healed) this._dirty = true; // Only the next explicit writer flushes recovered rows.
    } catch { /* ignore */ }
  }

  saveIndex(opts = {}) {
    const index = this._index || this.loadIndex();
    index.updatedAt = nowIso();
    this._dirty = true;
    const force = opts && opts.force === true;
    if (!force && Date.now() - this._lastSave < this._flushMs) return index;   // write-behind
    this._capIndex(index);
    try {
      writeJsonAtomic(assertInside(this.paths.index, this.root), index);
      this._stampKey = this._stamp();
      this._dirty = false;
      this._lastSave = Date.now();
    } catch (e) { this.failure('index',this.paths.index,e); }
    return index;
  }

  flushIndex() {
    if (!this._dirty) return false;
    try { this.saveIndex({ force: true }); return !this._dirty; } catch { return false; }
  }

  _capIndex(index) {
    const entries = Object.values(index.facts);
    if (entries.length > INDEX_CAP) {
      entries.sort((a, b) => {
        const wa = a.status === 'active' ? 1 : 0;
        const wb = b.status === 'active' ? 1 : 0;
        if (wa !== wb) return wb - wa;
        return (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0);
      });
      const kept = {};
      for (const e of entries.slice(0, INDEX_CAP)) kept[e.id] = e;
      index.facts = kept;
    }
    const seenKeys = Object.keys(index.seen);
    if (seenKeys.length > SEEN_CAP) {
      seenKeys.sort((a, b) => (index.seen[b] || 0) - (index.seen[a] || 0));
      const kept = {};
      for (const k of seenKeys.slice(0, SEEN_CAP)) kept[k] = index.seen[k];
      index.seen = kept;
    }
    return index;
  }

  isSeen(key) { return key ? Boolean(this.loadIndex().seen[key]) : false; }

  // ---------------- 事实 ----------------
  addFacts(facts, now = Date.now()) {
    const index = structuredClone(this.loadIndex()); // stage index changes; publish only after all bodies have committed
    const list = [];
    const activated = [];
    const superseded = [];
    const activesBySession = new Map();
    const activesOf = (sid) => {
      if (!activesBySession.has(sid)) activesBySession.set(sid, Object.values(index.facts).filter((x) => x.status === 'active' && x.sessionId === sid));
      return activesBySession.get(sid);
    };

    for (const f of Array.isArray(facts) ? facts : []) {
      if (!f || !f.id) continue;
      const key = f.dedupeKey || sha1(f.kind + '|' + f.what);
      if (index.seen[key] || index.facts[f.id]) continue;
      const plan = planTransition(activesOf(f.sessionId), f);
      for (const id of plan.supersedes) {
        if (index.facts[id] && index.facts[id].status === 'active') {
          index.facts[id].status = 'superseded';
          superseded.push(id);
        }
      }
      index.facts[f.id] = {
        id: f.id, topic: f.topic, kind: f.kind, ts: f.ts, score: f.score,
        status: 'active', sessionId: f.sessionId, short: clip(f.what, 70),
      };
      index.seen[key] = now;
      activesOf(f.sessionId).push(index.facts[f.id]);
      list.push(f);
      activated.push(f.id);
    }

    if (list.length) {
      const byDay = new Map();
      for (const f of list) {
        const d = dayKey(Date.parse(f.ts) || now);
        if (!byDay.has(d)) byDay.set(d, []);
        byDay.get(d).push(f);
      }
      for (const [d, rows] of byDay) {
        try { appendJsonl(assertInside(join(this.paths.deep, `${d}.jsonl`), this.root), rows); } catch (e) { throw this.failure('facts',d,e); }
      }
      this._index = index; this.saveIndex();
    } else if (superseded.length) {
      this.saveIndex();
    }
    return { added: list.length, ids: activated, superseded };
  }

  setStatus(id, status) {
    const index = this.loadIndex();
    if (!index.facts[id]) return false;
    index.facts[id].status = status;
    this.saveIndex();
    return true;
  }

  activeFacts(sessionId) {
    return Object.values(this.loadIndex().facts).filter((f) => f.status === 'active' && (!sessionId || f.sessionId === sessionId));
  }

  /** 按 id 取完整事实：索引只有摘要，正文回 deep 分片翻。 */
  getFact(id) {
    const index = this.loadIndex();
    const meta = index.facts[id] || null;
    for (const name of dayDirs(this.paths.deep).reverse()) {
      for (const r of readJsonl(join(this.paths.deep, name))) {
        if (r && r.id === id) return { ...r, indexMeta: meta };
      }
    }
    return meta ? { ...meta, indexMeta: meta, missingBody: true } : null;
  }

  searchFacts({ query = '', from = '', to = '', kind = '', status = '', sessionId = '', limit = 20 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const max = Math.max(1, Math.min(100, Number(limit) || 20));
    const index = this.loadIndex();
    const hits = [];
    for (const name of dayDirs(this.paths.deep).reverse()) {
      const day = name.slice(0, 10);
      if (from && day < from) continue;
      if (to && day > to) continue;
      for (const r of readJsonl(join(this.paths.deep, name)).reverse()) {
        if (!r || !r.id) continue;
        const meta = index.facts[r.id];
        const st = (meta && meta.status) || r.status || 'active';
        if (status && st !== status) continue;
        if (kind && r.kind !== kind) continue;
        if (sessionId && r.sessionId !== sessionId) continue;
        if (q) {
          // 注意：纯子串匹配，中文近义词搜不到（已知短板，见 README §5.2）
          const hay = `${r.what} ${r.why || ''} ${r.topic || ''} ${r.kind}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        hits.push({ id: r.id, ts: r.ts, kind: r.kind, topic: r.topic, who: r.who, what: r.what, why: r.why, status: st, refs: r.refs, score: r.score });
        if (hits.length >= max) return hits;
      }
    }
    return hits;
  }

  // ---------------- 原话层 ----------------
  addBuffer(records, now = Date.now()) {
    const list = (Array.isArray(records) ? records : []).filter((r) => r && r.text);
    if (!list.length) return 0;
    try { appendJsonl(assertInside(join(this.paths.buffer, `${dayKey(now)}.jsonl`), this.root), list); } catch (e) { throw this.failure('buffer',dayKey(now),e); }
    return list.length;
  }

  searchBuffer({ query = '', from = '', to = '', limit = 20 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const max = Math.max(1, Math.min(100, Number(limit) || 20));
    const hits = [];
    for (const name of dayDirs(this.paths.buffer).reverse()) {
      const day = name.slice(0, 10);
      if (from && day < from) continue;
      if (to && day > to) continue;
      for (const r of readJsonl(join(this.paths.buffer, name)).reverse()) {
        if (!r || !r.text) continue;
        if (q && !String(r.text).toLowerCase().includes(q)) continue;
        hits.push({ ts: r.ts, role: r.role, sessionId: r.sessionId, seq: r.seq, text: clip(r.text, 600) });
        if (hits.length >= max) return hits;
      }
    }
    return hits;
  }

  /**
   * 三道闸（原话分片移到 retired-buffer，不删除内容）：
   *   时间闸 14 天 / 条数闸 2000 / 体积闸 20MB
   * 只移整天分片；保留原字节，回收区不自动清除。
   * 调用方决定何时触发；这里不安装定时器。
   */
  pruneBuffer({ expireDays = 14, maxRecords = 2000, maxBytes = 20971520 } = {}, now = Date.now()) {
    const cutoff = dayKey(now - expireDays * 86400000);
    let removed = 0;
    const names = dayDirs(this.paths.buffer);
    const retire = name => {
      const src = assertInside(join(this.paths.buffer, name), this.root);
      const dir = safeDirectory(join(this.root, 'retired-buffer'), true);
      const dst = assertInside(join(dir, name + '.' + randomUUID()), this.root);
      renameSync(src, dst); // Reversible retention: move the complete shard aside; never delete user text.
    };

    // 时间闸
    const kept = [];
    for (const name of names) {
      if (name.slice(0, 10) >= cutoff) { kept.push(name); continue; }
      try { retire(name); removed += 1; } catch (e) { this.failure('retention',name,e); }
    }

    // 条数闸 / 体积闸：从最旧开始归档到阈值下
    const stat = [];
    for (const name of kept) {
      const p = join(this.paths.buffer, name);
      try {
        const st = statSync(p);
        stat.push({ name, bytes: st.size, lines: readJsonl(p).length });
      } catch { /* ignore */ }
    }
    let totalLines = stat.reduce((a, b) => a + b.lines, 0);
    let totalBytes = stat.reduce((a, b) => a + b.bytes, 0);
    for (const s of stat) {
      if (totalLines <= maxRecords && totalBytes <= maxBytes) break;
      try { retire(s.name); removed += 1; totalLines -= s.lines; totalBytes -= s.bytes; } catch (e) { this.failure('retention',s.name,e); }
    }
    return removed;
  }

  // ---------------- 游标 ----------------
  cursor(sessionId) {
    const cached = this._cursorCache.get(sessionId);
    if (cached) return cached;
    const c = readJson(join(this.paths.sessions, `${safeName(sessionId)}.json`), null);
    const value = c && typeof c === 'object' ? c : { sessionId, lastSeq: 0, extracted: 0, updatedAt: nowIso() };
    this._cursorCache.set(sessionId, value);
    return value;
  }

  setCursor(sessionId, patch) {
    const cur = { ...this.cursor(sessionId), ...patch, sessionId, updatedAt: nowIso() };
    try { writeJsonAtomic(assertInside(join(this.paths.sessions, `${safeName(sessionId)}.json`), this.root), cur); } catch (e) { throw this.failure('cursor',sessionId,e); }
    this._cursorCache.set(sessionId, cur);
    return cur;
  }

  // ---------------- 事件 ----------------
  event(row) {
    try { appendJsonl(assertInside(this.paths.events, this.root), { ts: nowIso(), ...row }); } catch (e) { this.failure('event',row.kind,e); }
  }

  // ---------------- 锚点快照 ----------------
  saveAnchor(sessionId, snapshot) {
    const row = { ts: nowIso(), ...snapshot };
    try { writeJsonAtomic(assertInside(join(this.paths.anchors, `${safeName(sessionId)}.json`), this.root), row); } catch (e) { throw this.failure('anchor',sessionId,e); }
    try { appendJsonl(assertInside(join(this.paths.anchors, `${safeName(sessionId)}.history.jsonl`), this.root), row); } catch (e) { throw this.failure('anchor-history',sessionId,e); }
    return row;
  }

  lastAnchor(sessionId) { return readJson(join(this.paths.anchors, `${safeName(sessionId)}.json`), null); }
}

function safeName(s) { return String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120); }

