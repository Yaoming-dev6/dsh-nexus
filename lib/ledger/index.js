// 双账本（P5）：任务账本 + 进度账本。
//
// 位置（1.7.x 起以 per-session 为权威）：
//   权威：<工作区>/.nexus/ledger/<sha256(派单方会话)>/{tasks,progress}.jsonl
//   镜像：<工作区>/.nexus/ledger/{tasks,progress}.jsonl —— 同内容追加写，供文档路径/人工翻账本使用。
//
// P2-9 双路径约定（方案 A）：
//   · 权威账本先写，成功后再追加一份到旧路径（镜像）。镜像失败不算账本失败，只记 mirror 失败日志。
//   · 旧路径文件首次创建时首行写标识：{"v":1,"mirrorOf":"<sha256>","mirrorHeader":true,...}。
//   · 镜像行带 mirrorOf=<sha256(该会话)>，读端据此只认「自己的镜像 + 旧版未标记的历史行」，
//     不会把别的会话历史混进当前会话（failure-io 里两个 owner 不能互看是靠这条）。
//   · 读端（tasks/progress/tree）同时读权威路径与旧路径，按行去重（忽略 mirrorOf）后按 at 稳定排序，
//     同一 taskId 仍以最后一行为准，history 不会因为镜像翻倍。
//
// 纪律：
//   ① 只追加，不改历史行（状态变更 = 追加新版本）
//   ② 坏行跳过，绝不炸
//   ③ 写失败只丢这一条，不影响任务本身
//   ④ 到 64 MiB 不静默停更：记 warn/失败行 + truncated 标志，可经 ledgerStatus()/ledgerHealth() 读
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { ownedFile, appendText, recordFailure, recentFailures, APPEND_LIMIT_BYTES } from '../io.js';

const ownerId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const ownerToken = value => createHash('sha256').update(value).digest('hex');
const failureSteps = new Set(['ledger.task.append','ledger.progress.append']);
const followup = '先查派单任务与宿主回执；检查账本目录权限/空间。不要根据旧账本重发任务。';
const limitAdvice = '到 64 MiB 上限时追加会被拒绝（不会再静默停更）。归档/轮转 .nexus/ledger 后重开；期间以宿主任务回执为准。';
// 最近的 64 MiB 上限命中（按 workspace+session 记账）。跨进程只保留内存态；
// ledgerStatus() 还会按文件实际大小重算，重启后依旧能看出截断。
const truncated = new Map();
const truncKey = (root, sessionId) => `${root}\u0000${sessionId || ''}`;
const truncatedFor = (root, sessionId) => truncated.get(truncKey(root, sessionId)) || null;
// 「同一类失败只记一条 warn」：ledgerFor() 每次派单/每步都新建实例，去重必须放在模块级。
const noted = new Set();
const noteOnce = (key) => {
  if (noted.has(key)) return false;
  if (noted.size >= 64) noted.delete(noted.values().next().value);
  noted.add(key); return true;
};

const isMirrorHeader = row => row && typeof row === 'object' && (row.mirrorHeader === true || (row.v === 1 && row.mirrorOf && !row.taskId && !row.kind));

function appendJsonl(ledger, file, row) {
  const task = file === ledger.tasksFile;
  const step = task ? 'ledger.task.append' : 'ledger.progress.append';
  try {
    appendText(file, JSON.stringify(row) + '\n', { root: ledger.dir });
  } catch (error) {
    const limited = error?.code === 'APPEND_LIMIT';
    if (limited) ledger.markTruncated(error);
    const first = limited ? noteOnce('limit|' + ledger.dir) : true;   // 上限只记一条 warn，不刷屏
    if (first) recordFailure({sessionId:ledger.sessionId,step,input:row.taskId,error,
      impact: limited
        ? `${task?'任务':'进度'}账本已达 64 MiB 上限，本条及后续追加被拒（ledgerTruncated=true）；账本不是真实任务状态。`
        : `${task?'任务':'进度'}账本未写入${row.status || row.to ? ' '+String(row.status || row.to).slice(0,30) : ''}；账本可能显示旧值，不代表真实任务状态。`,
      next: limited ? limitAdvice : followup,file:join(ledger.dir,'failures.jsonl')});
    return false;
  }
  mirror(ledger, task, row);
  return true;
}

/** 旧路径镜像：文档/外部验收按 `.nexus/ledger/{tasks,progress}.jsonl` 找记录。失败只记日志，不影响权威账本。 */
function mirror(ledger, task, row) {
  if (!ledger.mirrorOf) return;                       // 无会话 = 写的就是旧路径本身，不需要镜像
  const file = join(ledger.legacyDir, task ? 'tasks.jsonl' : 'progress.jsonl');
  try {
    if (!existsSync(file) || statSync(file).size === 0) {
      appendText(file, JSON.stringify({ v: 1, mirrorOf: ledger.mirrorOf, mirrorHeader: true,
        note: 'append-only mirror of .nexus/ledger/<sha256(session)>/; readers merge both paths and dedupe by taskId' }) + '\n', { root: ledger.legacyDir });
    }
    appendText(file, JSON.stringify({ ...row, mirrorOf: ledger.mirrorOf }) + '\n', { root: ledger.legacyDir });
  } catch (error) {
    if (error?.code === 'APPEND_LIMIT') ledger.mirrorTruncated = true;
    // 镜像坏/满时同一个原因只记一条：权威账本仍在写，不要把它变成刷屏的告警。
    if (!noteOnce('mirror|' + file + '|' + (error?.code || 'MIRROR_FAILED'))) return;
    recordFailure({sessionId:ledger.sessionId,step:task?'ledger.task.mirror':'ledger.progress.mirror',input:row.taskId,error,
      impact: error?.code === 'APPEND_LIMIT'
        ? '文档路径的账本镜像到 64 MiB 上限（mirrorTruncated=true）；权威账本仍在 .nexus/ledger/<sha256(session)>/ 下继续写。'
        : '文档路径的账本镜像没写成功；权威账本已写在 .nexus/ledger/<sha256(session)>/ 下，读取端会合并两处。',
      next:'检查 .nexus/ledger 目录权限/空间（或归档旧路径）；不要据镜像缺失重发任务。',file:join(ledger.dir,'failures.jsonl')});
  }
}

/** 权威 + 旧路径合并：跳过头行/坏行，只认自己的镜像行（匿名读端看全量并集，供人工/文档核对）。 */
function mergedRows(ledger, kind) {
  const own = kind === 'tasks' ? ledger.tasksFile : ledger.progressFile;
  const legacy = ledger.mirrorOf ? join(ledger.legacyDir, kind === 'tasks' ? 'tasks.jsonl' : 'progress.jsonl') : '';
  const rows = [];
  const seen = new Set();
  for (const file of [own, legacy].filter(Boolean)) {
    for (const row of readJsonl(file)) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || isMirrorHeader(row)) continue;
      if (row.mirrorOf && ledger.mirrorOf && row.mirrorOf !== ledger.mirrorOf) continue; // 别家会话的镜像
      const { mirrorOf, mirrorHeader, ...clean } = row;
      const key = JSON.stringify(clean);
      if (!key || seen.has(key)) continue;
      seen.add(key); rows.push(clean);
    }
  }
  // 权威目录行先入（稳定排序的 tie-break），同一 taskId 的「最后一版」仍按时间推进。
  rows.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return rows;
}

// Read-only, owner-bound evidence of recent projection failures; never use it to infer session mode or actual task status.
export function ledgerHealth(sessionId, workspaceRoot) {
  const result={status:'unknown',authoritative:false,truncated:false,mirrorTruncated:false,failures:[]};
  if(!ownerId(sessionId))return result;
  const own=r=>r?.sessionId===sessionId && failureSteps.has(r.step) && ['at','input','reason','impact','next'].every(k=>typeof r[k]==='string');
  const ledger=ledgerFor(workspaceRoot,sessionId),file=ledger?.dir;
  result.truncated=Boolean(ledger && truncatedFor(ledger.root,ledger.sessionId));
  result.mirrorTruncated=Boolean(ledger?.mirrorTruncated);
  const current=recentFailures().filter(own);
  let disk=[],available=!!file;
  if(file)try {
    const p=ownedFile(file,join(file,'failures.jsonl')), st=lstatSync(p,{throwIfNoEntry:false});
    if(st){if(st.size>65536)throw Error('log limit'); disk=readFileSync(p,'utf8').trim().split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s)).filter(own);}
  } catch {available=false;}
  const rows=new Map();for(const r of [...disk,...current]){const item=Object.fromEntries(['at','sessionId','step','input','reason','detail','impact','next'].map(k=>[k,String(r[k]??'').slice(0,1024)]));rows.set(JSON.stringify(item),item);}
  result.failures=[...rows.values()].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,8);
  result.status=result.failures.length?'degraded':available?'no-recent-failure':'unknown';
  return result;
}

export function readJsonl(file) {
  try {
    ownedFile(dirname(file), file);
    if (!existsSync(file)) return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
    return out;
  } catch { return []; }
}

export const TASK_STATUS = ['queued', 'running', 'uncertain', 'done', 'failed', 'timeout', 'cancelled', 'interrupted'];
const ALLOWED = {
  queued: ['running', 'uncertain', 'done', 'cancelled', 'failed', 'timeout', 'interrupted'],
  uncertain: ['done', 'failed', 'timeout', 'cancelled', 'interrupted'],
  running: ['uncertain', 'done', 'failed', 'timeout', 'cancelled', 'interrupted', 'queued'],
  done: [], failed: ['queued'], timeout: [], cancelled: [], interrupted: ['queued'],
};

export function canTransition(from, to) {
  if (!from) return to === 'queued';
  if (!TASK_STATUS.includes(to)) return false;
  return (ALLOWED[from] || []).includes(to);
}

export class Ledger {
  /** @param {string} workspaceRoot 工作区根（cwd），账本落在 <root>/.nexus/ledger */
  constructor(workspaceRoot, sessionId) {
    if (!workspaceRoot || !isAbsolute(workspaceRoot)) throw new Error('账本需要绝对工作区根');
    this.root = resolve(workspaceRoot);
    this.sessionId = ownerId(sessionId) ? sessionId : null;
    this.legacyDir = join(this.root, '.nexus', 'ledger');
    this.mirrorOf = this.sessionId ? ownerToken(this.sessionId) : null;
    // 无会话 = 旧路径本身就是权威路径（历史行为）；有会话 = per-session 权威 + 旧路径镜像。
    this.dir = this.mirrorOf ? join(this.legacyDir, this.mirrorOf) : this.legacyDir;
    this.tasksFile = join(this.dir, 'tasks.jsonl');
    this.progressFile = join(this.dir, 'progress.jsonl');
    this.truncated = false;             // 权威账本到 64 MiB（追加被拒，不再静默）
    this.mirrorTruncated = false;       // 旧路径镜像到 64 MiB（权威仍在写）
  }

  /** 64 MiB 上限命中：置标志 + 记账（ledgerStatus()/ledgerHealth() 可读），不吞掉。 */
  markTruncated(error) {
    this.truncated = true;
    truncated.set(truncKey(this.root, this.sessionId), { at: new Date().toISOString(), dir: this.dir,
      code: error?.code || 'APPEND_LIMIT', limit: APPEND_LIMIT_BYTES, file: this.dir });
  }

  appendTask(row, opts = {}) {
    const base = {
      at: new Date().toISOString(),
      ...row,
    };
    if (!opts.force && !canTransition(opts.from || null, base.status)) {
      // 非法跳转不写，但记一条 warn 行，方便排查状态机被绕过
      appendJsonl(this, this.progressFile, { at: base.at, taskId: base.taskId, kind: 'illegal-transition', from: opts.from || null, to: base.status });
      return false;
    }
    return appendJsonl(this, this.tasksFile, base);
  }

  appendProgress(row) {
    return appendJsonl(this, this.progressFile, { at: new Date().toISOString(), ...row });
  }

  /** 任务账本的最新视图：同 taskId 以最后一行为准（权威 + 旧路径镜像去重合并）。 */
  tasks() {
    const rows = mergedRows(this, 'tasks');
    const map = new Map();
    for (const r of rows) {
      if (!r || !r.taskId) continue;
      const prev = map.get(r.taskId);
      map.set(r.taskId, { ...(prev || {}), ...r, history: (prev?.history || 0) + 1 });
    }
    return [...map.values()];
  }

  progress(taskId) {
    const rows = mergedRows(this, 'progress').filter((r) => r && r.kind !== 'illegal-transition');
    return taskId ? rows.filter((r) => r.taskId === taskId) : rows;
  }

  /**
   * 打转判定：最近 window 步里 (tool+args) 出现 ≥ repeat 次，或 moved=false 连续 ≥ repeat 步。
   * 返回 { spinning, reason, repeats }
   */
  spinning(taskId, window = 5, repeat = 3) {
    const rows = this.progress(taskId).filter((r) => r && typeof r.moved === 'boolean');
    const tail = rows.slice(-window);
    if (!tail.length) return { spinning: false, reason: 'no-progress', repeats: 0 };
    const counts = new Map();
    for (const r of tail) {
      const key = r.action || r.signal || '';
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let repeats = 0;
    let top = '';
    for (const [k, n] of counts) if (n > repeats) { repeats = n; top = k; }
    let streak = 0;
    for (let i = tail.length - 1; i >= 0 && tail[i].moved === false; i -= 1) streak += 1;
    if (repeats >= repeat) return { spinning: true, reason: `重复动作 ${repeats} 次：${top}`, repeats };
    if (streak >= repeat) return { spinning: true, reason: `连续 ${streak} 步没有进展`, repeats: streak };
    return { spinning: false, reason: '', repeats };
  }

  /** 会话树：从任务账本拼父子关系（中枢 → 子会话 → 孙）。 */
  tree(hubSessionId) {
    const tasks = this.tasks();
    const visible = tasks.filter((t) => String(t.target || '') && String(t.target) !== String(hubSessionId || ''));
    // A hub tree is never a workspace-wide fallback: no owner evidence means no child relation.
    const own = visible.filter((t) => hubSessionId && t.parent && String(t.parent) === String(hubSessionId));
    const children = own.map((t) => ({
      id: t.taskId, title: t.title || '', child: t.target || '', parent: t.parent || hubSessionId || '',
      status: t.status || 'queued', createdAt: t.createdAt || t.at || null, endedAt: t.endedAt || null,
      last: t.last || '', depth: Number(t.depth) || 1,
    }));
    return { hub: hubSessionId || null, count: children.length, children };
  }

  /** 供状态接口读取：权威目录、镜像路径、文件大小、是否已截断。 */
  status() {
    const sizes = {};
    let truncatedNow = this.truncated, mirrorTruncatedNow = this.mirrorTruncated;
    for (const [name, file] of [['tasks', this.tasksFile], ['progress', this.progressFile]]) {
      try { const st = statSync(file); sizes[name] = st.size; if (st.size >= APPEND_LIMIT_BYTES) truncatedNow = true; }
      catch { sizes[name] = 0; }
    }
    if (this.mirrorOf) {
      for (const name of ['tasks', 'progress']) {
        try { if (statSync(join(this.legacyDir, `${name}.jsonl`)).size >= APPEND_LIMIT_BYTES) mirrorTruncatedNow = true; }
        catch { /* mirror may not exist yet */ }
      }
    }
    return { ok: true, workspaceRoot: this.root, sessionId: this.sessionId, authoritative: this.dir,
      mirror: this.mirrorOf ? join(this.legacyDir, 'tasks.jsonl') : null, truncated: truncatedNow,
      mirrorTruncated: mirrorTruncatedNow, limitBytes: APPEND_LIMIT_BYTES, sizes };
  }
}

export function ledgerFor(workspaceRoot, sessionId) {
  if (!workspaceRoot || !isAbsolute(workspaceRoot) || !ownerId(sessionId)) return null;
  return new Ledger(workspaceRoot, sessionId); // path-only view, no filesystem or persistent cache
}

/**
 * 状态接口（供 lib/index.js / panel / 文档验收读取；本组不改那些文件）：
 *   ledgerStatus(root, sessionId) → { ok, authoritative, mirror, truncated, limitBytes, sizes }
 * 另有实例方法 Ledger#status() 与 Ledger#truncated。
 */
export function ledgerStatus(workspaceRoot, sessionId) {
  const ledger = ledgerFor(workspaceRoot, sessionId);
  if (!ledger) return { ok: false, reason: 'invalid-owner-or-workspace', truncated: false };
  const status = ledger.status();
  status.truncated = status.truncated || Boolean(truncatedFor(ledger.root, ledger.sessionId));
  return status;
}
