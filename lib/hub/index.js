// dsh-nexus-hub —— 中枢控制台（MVP）
// 定位：把「中枢 → 拆分 → 派单 → 汇总」这条链路做成一个可安装的 bundle。
// 它不实现派单（那由 dsh-subagent-delegate 1.0.4 提供），只负责：
//   1) 读中枢绑定（profile\nexus-hubs.v1.json）
//   2) 列出工作区里可派的对话
//   3) 汇总本中枢派出的任务与回执
// 所有数据只读；写操作仍走原生 subagent_* 工具。
import fs from 'node:fs';
import path from 'node:path';

export const name = 'dsh-nexus-hub';
export const inject = ['tools'];
import { getVersion } from '../version.js';
import {sessionView} from '../panel/session.js';
import {id as idOk, delegateReader, dataDirectory, sameDirectory, shape as panelShape} from '../panel/tasks.js';
const clip = (v, n = 160) => (typeof v === 'string' ? v.slice(0, n) : '');

function profileDir(ctx) {
  let dir = '';
  try { dir = ctx?.get?.('profileContext')?.dir || ''; } catch { dir = ''; }
  if (!dir) dir = process.env.DSH_PROFILE_DIR || '';
  return dir && path.isAbsolute(dir) ? dir : null;
}

function readJson(file, max = 1 << 20) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > max) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  } catch { return null; }
}

function hubBindings(profile) {
  const rec = readJson(path.join(profile, 'nexus-hubs.v1.json'), 65536);
  if (!rec || rec.v !== 1 || !Array.isArray(rec.entries)) return new Map();
  const out = new Map();
  // entries: [workspaceId, sessionId] —— 工作区 id 不是 session- 前缀，不能套用 idOk
  for (const pair of rec.entries) if (Array.isArray(pair) && pair.length === 2 && idOk(pair[0]) && idOk(pair[1])) out.set(pair[0], pair[1]);
  return out;
}

const shape = t => ({ ...panelShape(t), text:t.reviewOnly===true?'':clip(t.request?.task||t.task||t.prompt,300), receipt:clip(t.result,240) });

function counts(rows) {
  const by = { queued: 0, running: 0, uncertain: 0, done: 0, failed: 0, cancelled: 0, timeout: 0, interrupted: 0 };
  for (const t of rows) if (by[t.status] !== undefined) by[t.status] += 1;
  return { total: rows.length, ...by };
}

/** 非中枢的结构化原因（P2-11）：人类看 hint，机器看 reason。 */
const REASON_TEXT = {
  'no-workspace': '本对话不在任何已知工作区',
  'workspace-unbound': '这个工作区还没有中枢',
  'bound-to-other-session': '本工作区的中枢是另一个对话',
  'bound-hub-archived': '中枢绑定指向已归档的对话',
};

function notHubReason(ctx, c) {
  const ws = c.workspace ? { id: c.workspace.id, title: c.workspace.title, path: c.workspace.path } : null;
  if (!ws) return { role: 'unbound', reason: 'no-workspace', workspace: null, hint: '本对话不在任何工作区里；请在工作区根目录的对话中打开 Nexus，或先在面板里指定工作区。' };
  if (!c.hub) return { role: 'unbound', reason: 'workspace-unbound', workspace: ws, hint: '这个工作区还没有中枢；在面板概览里把本对话设为中枢后再派单。' };
  let archived = false;
  try { archived = ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(c.hub) === true; } catch { archived = false; }
  return archived
    ? { role: 'member', reason: 'bound-hub-archived', workspace: ws, hub: c.hub, hint: '本工作区的中枢绑定指向已归档的对话；请在面板概览里重新指定中枢。' }
    : { role: 'member', reason: 'bound-to-other-session', workspace: ws, hub: c.hub, hint: '本工作区的中枢是另一个对话（' + String(c.hub).slice(0, 12) + '…）；请在那个对话里派单，用 hub_children 可以列同工作区的可派对话。' };
}

export function apply(ctx,cfg={},deps={}) {
  const profile = profileDir(ctx);
  const log = (m) => { try { ctx.logger?.info?.('[hub] ' + m); } catch { /* ignore */ } };
  if (!profile) { log('没有 DSH_PROFILE_DIR，中枢控制台不启用'); return; }

  function context(owner) {
    const registry = (() => { try { return ctx.get('workspaceRegistry'); } catch { return undefined; } })();
    const bindings = hubBindings(profile);
    const workspaces = registry && typeof registry.list === 'function' ? registry.list() : [];
    const ws = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(owner)) || null;
    const hub = ws ? (bindings.get(ws.id) || null) : null;
    return { workspace: ws ? { id: ws.id, title: clip(ws.title, 80), path: ws.path } : null, hub, isHub: hub === owner, bindings, workspaces };
  }

  const readOwned=delegateReader(profile,dataDirectory(profile,cfg,deps));
  function readTasks(owner){
    if(!sessionView(ctx,owner).enabled)return null;
    const c=context(owner),w=c.workspace;
    if(!w||!c.isHub||ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(owner))return null;
    const live=ctx.get('agents')?.get?.(owner)?.session||ctx.get('sessions')?.get?.(owner);
    if(live?.id!==owner||live?.header?.origin==='subagent'||live?.header?.parentSession||ctx.get('nexusDelegateRole')?.roleOf?.(owner)||!sameDirectory(live?.header?.cwd,w.path)||!sameDirectory(ctx.get('workingDirectory')?.get?.(live),w.path))return null;
    return readOwned(owner)?.filter(t=>sameDirectory(t.cwd,w.path))??null;
  }

  // ---------- 工具 ----------
  const text = (s) => [{ type: 'text', text: String(s) }];
  const defs = [
    {
      name: 'hub_status',
      description: '中枢控制台状态：本对话是不是中枢、绑在哪个工作区、工作区里有多少可派对话、本中枢派出的任务计数。只看不发，不改任何状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: (_args, exec) => {
        const owner = exec?.agent?.session?.id;
        if (!idOk(owner)) return { ok: false, error: '没有会话上下文' };
        const c = context(owner);
        const owned=readTasks(owner), rows=owned||[];
        const children = c.workspace
          ? (c.workspaces.find((w) => w.id === c.workspace.id)?.sessionIds || []).filter((s) => s !== owner).length
          : 0;
        // 非中枢不再只说「不可核对」：给出 role/reason/workspace/hint（P2-11）；中枢路径输出不变。
        const notHub = c.isHub ? null : notHubReason(ctx, c);
        return {
          ok: true,
          version: getVersion(),
          session: owner,
          workspace: c.workspace,
          hub: c.hub,
          role: c.isHub ? 'hub' : notHub.role,
          ...(notHub ? { reason: notHub.reason, hint: notHub.hint } : {}),
          children,
          available:owned!==null,
          tasks: counts(rows),
          recent: rows.slice(0, 5).map(shape),
        };
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => text(v?.ok === false ? ('中枢状态读不到：' + v.error) : [
        '中枢控制台 v' + v.version,
        `工作区：${v.workspace ? v.workspace.title + ' （' + v.children + ' 个可派对话）' : '未识别'}`,
        `角色：${v.role === 'hub' ? '中枢' : v.role === 'member' ? '工作区成员' : '未绑定'}${v.reason ? ' · ' + (REASON_TEXT[v.reason] || v.reason) : ''}`,
        v.available ? `任务：共 ${v.tasks.total}｜在跑 ${v.tasks.running}｜待核对 ${v.tasks.uncertain}｜排队 ${v.tasks.queued}｜完成 ${v.tasks.done}｜失败 ${v.tasks.failed}` : (v.role === 'hub' ? '任务存储或工作区归属不可核对。' : (v.hint || '不是中枢，本对话没有可汇总的任务。')),
      ].join('\n')) },
    },
    {
      name: 'hub_summary',
      description: '中枢汇总：按任务号、标题、状态、投递形态（新建/定向已有对话）、回执摘要列出本对话派出的任务，按完成时间倒序。只读。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '条数上限（默认 10，最大 50）' },
          status: { type: 'string', description: '只列这个状态' },
        },
        additionalProperties: false,
      },
      execute: (args, exec) => {
        const owner = exec?.agent?.session?.id;
        if (!idOk(owner)) return { ok: false, error: '没有会话上下文' };
        const limit = Math.min(50, Math.max(1, Number(args?.limit) || 10));
        const all=readTasks(owner);if(all===null)return {ok:false,error:'无法核对任务存储或工作区归属。'};
        const rows = all.filter((t) => !args?.status || t.status === args.status);
        return {
          ok: true,
          total: rows.length,
          tasks: rows.slice(0, limit).map(shape),
        };
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => text(v?.ok === false ? ('读不到任务：' + v.error) : (v.tasks.length
        ? v.tasks.map((t) => `- [${t.status}] ${t.title}（${t.delivery === 'existing' ? '定向 ' + (t.target || '').slice(0, 16) : '新建'}）${t.failure ? ' · ' + t.failure : ''}`).join('\n')
        : '本中枢还没有派出过任务')) },
    },
    {
      name: 'hub_children',
      description: '列出本工作区里可以被定向派单的已有对话（id/标题/最近活动/是否有在跑任务），用于把后续任务派回同一个子对话。只读。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number', description: '条数上限（默认 15，最大 40）' } },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const owner = exec?.agent?.session?.id;
        if (!idOk(owner)) return { ok: false, error: '没有会话上下文' };
        const limit = Math.min(40, Math.max(1, Number(args?.limit) || 15));
        const c = context(owner);
        if (!c.workspace) return { ok: false, error: '本对话不在任何已知工作区里' };
        const ids = (c.workspaces.find((w) => w.id === c.workspace.id)?.sessionIds || []).filter((s) => s !== owner);
        const titles = new Map();
        try {
          const q = ctx.get('sessionQuery');
          if (q && typeof q.readTitleSnapshots === 'function') {
            const results = await q.readTitleSnapshots(ids, undefined);
            results.forEach((result, index) => {
              if (result?.status !== 'fulfilled') return;
              const value = result.value;
              const title = typeof value === 'string' ? value : (value?.title?.title || value?.title);
              if (typeof title === 'string' && title.trim()) titles.set(ids[index], clip(title.trim(), 60));
            });
          }
        } catch { /* 读不到标题就回落 id */ }
        const titleOf = (sid) => titles.get(sid) || (() => {
          try { return clip(ctx.get('sessions')?.get?.(sid)?.title || '', 60); } catch { return ''; }
        })();
        const rows = readTasks(owner) || [];
        const children = [];
        for (const sid of ids.slice(0, limit * 2)) {
          let live = null;
          try { live = ctx.get('agents')?.get?.(sid) || null; } catch { live = null; }
          const active = rows.filter(t => (t.childSessionId===sid||t.targetSessionId===sid)&&['queued','running','uncertain'].includes(t.status)).length;
          children.push({ id: sid, title: titleOf(sid) || sid, status: live ? (active ? 'busy' : 'idle') : 'inactive', activeTasks: active });
        }
        children.sort((a, b) => (a.status === 'idle' ? -1 : 1) - (b.status === 'idle' ? -1 : 1));
        return { ok: true, workspace: c.workspace, total: children.length, sessions: children.slice(0, limit) };
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => text(v?.ok === false ? ('读不到：' + v.error) : (v.sessions.length
        ? v.sessions.map((s) => `- [${s.status}] ${s.title}（${s.id.slice(0, 20)}…）${s.activeTasks ? ' 在跑 ' + s.activeTasks : ''}`).join('\n')
        : '工作区里没有其它对话')) },
    },
  ];

  for (const def of defs) {
    try {
      ctx.effect(() => ctx.tools.register({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: def.output,
        execute: async (args, exec) => {
          try { if(!sessionView(ctx,exec?.agent?.session?.id,exec.agent).enabled)return {ok:false,error:'本会话未开启 Nexus。'};return await def.execute(args || {}, exec); } catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
        },
      }));
    } catch (error) { log('注册 ' + def.name + ' 失败：' + String((error && error.message) || error)); }
  }

  // ---------- 只读 HTTP（给面板用） ----------
  try {
    ctx.inject(['connection'], (inner) => {
      const register = inner.connection?.fetch?.register;
      if (typeof register !== 'function') { log('connection.fetch 不可用，跳过 HTTP'); return; }
      try {
        register.call(inner.connection.fetch, {
          path: '/api/nexus/hub',
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: (request) => {
            const url = new URL(request.url);
            const sid = url.searchParams.get('session');
            if (!idOk(sid)) return Response.json({ error: 'invalid-session' }, { status: 400, headers: { 'cache-control': 'no-store' } });
            if(!sessionView(ctx,sid).enabled)return Response.json({error:'mode-not-active'},{status:409,headers:{'cache-control':'no-store'}});
            const c = context(sid);
            const owned=readTasks(sid), rows=owned||[];
            const notHub = c.isHub ? null : notHubReason(ctx, c);
            return Response.json({
              version: getVersion(), available:owned!==null,
              session: sid,
              workspace: c.workspace,
              hub: c.hub,
              role: c.isHub ? 'hub' : notHub.role,
              ...(notHub ? { reason: notHub.reason, hint: notHub.hint } : {}),
              tasks: counts(rows),
              recent: rows.slice(0, 8).map(shape),
            }, { headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
          },
        });
      } catch (error) { log('HTTP 挂载失败：' + String((error && error.message) || error)); }
    });
  } catch { /* ignore */ }

  log('中枢控制台 v' + getVersion() + ' 就绪（profile=' + profile + '）');
}


/** 合并包入口。hub 只读，不需要额外依赖。 */
export function mount(ctx, cfg = {}, deps = {}) {
  return apply(ctx, cfg, deps);
}
