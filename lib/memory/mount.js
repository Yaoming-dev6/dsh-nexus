// 记忆层的挂载：把 runtime 接到宿主事件与工具上。
//
// pre-step 不改宿主消息；按软时限处理本会话已入队的事件。
// 铁律④：压缩只在 agent/status==='idle' 里做，且先落库。
// 铁律⑤：锚点走 systemPrompt.context，order 880（记忆类区间 800–899）。
// P3-14：本文件所有异步入口（事件监听 / 工具 execute）都自带 try/catch，绝不产生 unhandledRejection。
import { MemoryRuntime } from './index.js';
import { reservedReviewer } from '../delegate/reviewer.js';

const OUTPUT_SEARCH = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      count: { type: 'number' },
      hits: { type: 'array' },
      memoryRoot: { type: 'string' },
      reason: { type: 'string' },
    },
  },
  render: (a, o) => [{ type: 'text', text: (o?.ok === false ? `记忆检索不可用：${o.reason || '未知'}`
    : `${o?.count || 0} 条命中${o?.sharedCount ? `（其中共享库 ${o.sharedCount} 条）` : ''}${o?.shared === false ? '；共享库未启用' : ''}`) }],
};

const OUTPUT_ONE = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' }, fact: { type: 'object' }, reason: { type: 'string' }, id: { type: 'string' } } },
  render: (a, o) => [{ type: 'text', text: (o?.ok ? `${o.fact?.id || ''} ${o.fact?.kind || ''}：${String(o.fact?.what || '').slice(0, 60)}` : `取不到（${o?.reason || '未知'}）`) }],
};

const OUTPUT_STATS = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' }, facts: { type: 'number' }, sharedRoot: { type: 'string' }, sharedFacts: { type: 'number' }, anchorTokens: { type: 'number' }, budgetEnabled: { type: 'boolean' }, pressure: { type: ['object', 'null'] }, stats: { type: 'object' } } },
  render: (_a, o) => {
    const p = o?.pressure, s = o?.stats;
    const pressure = !o?.budgetEnabled ? '预算已关闭' : p ? `水位 ${p.pressure??'首步尚无采样'}/${p.window} (${p.windowSource}) · 标记 ≥ ${p.markThreshold} · 空闲压缩 ≥ ${p.compactThreshold}` : '水位未知';
    const shared = o?.sharedRoot ? ` · 共享库 ${o?.sharedFacts ?? 0} 条（只读回退）` : '';
    return [{ type: 'text', text: `事实 ${o?.facts ?? 0} 条${shared} · 锚点 ${o?.anchorTokens ?? 0} token · ${pressure} · 压缩尝试 ${s?.compactAttempts ?? 0}（成功 ${s?.compactions ?? 0}，无需 ${s?.compactNoops ?? 0}，失败 ${s?.compactFailures ?? 0}）` }];
  },
};

const sid = (agent) => {
  try { return String(agent?.session?.id || agent?.session?.header?.id || '') || ''; } catch { return ''; }
};

/**
 * @param {object} ctx cordis 上下文
 * @param {object} config 已归一化的配置
 * @param {(line:string)=>void} log 日志
 */
export function mountMemory(ctx, config, log = () => {}) {
  const runtime = new MemoryRuntime({ ctx, config, logger: log });
  const disposers = [];
  const off=ctx.get('nexusSessionMode')?.onOff?.(sid=>runtime.release(sid));if(typeof off==='function')disposers.push(off);
  const releaseAll=()=>{for(const sid of [...runtime.since.keys()])runtime.release(sid);};
  disposers.push(releaseAll);
  ctx.effect?.(()=>()=>{releaseAll();if(typeof off==='function')off();});
  ctx.on('session/disposed',session=>{try{runtime.release(session?.id);}catch(err){try{log('会话释放失败：'+String(err && err.message||err).slice(0,120));}catch{/* ignore */}}});

  // ---- 事件：只入队，不做 IO ----
  ctx.on('session/event', (session, event) => {
    try { if (!reservedReviewer(session?.id)) runtime.enqueue(session, event); } catch { /* 绝不外抛 */ }
  });

  // ---- pre-step：出队抽取 + 记压力（只打标记） ----
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload?.agent;
      const session = agent?.session;
      if (session && !reservedReviewer(session.id) && runtime.activeMode(session)) {
        const r = runtime.drain(session, config.memory.extract.maxMsPerStep);
        if (r && r.processed) runtime.stats.steps += 1;
        runtime.markPressure(session);
      }
    } catch (err) {
      try { log('pre-step 记忆处理失败：' + String(err && err.message || err).slice(0, 120)); } catch { /* ignore */ }
    }
    return next();
  }, { prepend: true });

  // ---- idle：先落库，再压缩 ----
  ctx.on('agent/status', async (payload) => {
    try {
      if (payload?.status !== 'idle') return;
      const agent = payload.agent;
      const session = agent?.session;
      const id = sid(agent);
      if (!session || !id || reservedReviewer(id)) return;
      if(!runtime.activeMode(session)){runtime.release(id);return;}
      const store = runtime.stores.get(runtime.roots.get(id));
      if (store) store.flushIndex();
      if (runtime.pendingCompact.has(id)) {
        runtime.pendingCompact.delete(id);
        await runtime.compact(agent, id);
      }
    } catch (err) {
      try { log('idle 收口失败：' + String(err && err.message || err).slice(0, 120)); } catch { /* ignore */ }
    }
  });

  // ---- 锚点动态上下文（由当前事实重建，不从宿主生成的快照里重复抽取） ----
  try {
    const sp = ctx.get('systemPrompt');
    if (sp && typeof sp.context === 'function') {
      disposers.push(sp.context({
        name: 'nexus-memory-anchors',
        order: 880,
        interpolate: false, // Stored facts may quote literal {{variables}}; never expand user text.
        text: (asm) => reservedReviewer((asm?.session || asm?.agent?.session)?.id) ? '' : runtime.anchorForAssembly(asm),
      }));
    }
  } catch (err) {
    try { log('锚点注入不可用：' + String(err && err.message || err).slice(0, 120)); } catch { /* ignore */ }
  }

  // ---- 工具 ----
  const reg = (def) => {
    try {
      const exec=def.execute,name=def.name;
      // P3-14：execute 永远解析成 {ok:false,...}，不把拒绝抛回宿主（避免 unhandledRejection）。
      const guarded={...def,execute:async (args,context)=>{
        try {
          if(!runtime.activeMode(context?.agent?.session??context?.session))return {ok:false,reason:'session-mode-off'};
          return await exec(args,context);
        } catch (err) {
          try{log(`工具 ${name} 执行失败：`+String(err && err.message||err).slice(0,120));}catch{/* ignore */}
          return {ok:false,reason:'memory-unavailable'};
        }
      }};
      const dispose = ctx.tools.register(guarded,{when:({agent})=>{try{return !!runtime.activeMode(agent?.session);}catch{return false;}}});
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (err) {
      try{log(`注册工具 ${def.name} 失败：`+String(err && err.message||err).slice(0,120));}catch{/* ignore */}
    }
  };

  const sessionOf = (exec) => exec?.agent?.session || exec?.session || null;

  reg({
    name: 'nexus_memory_search',
    description: '在当前项目的记忆库里检索事实（约定/纠错/决定/结论/偏好/待办/资料）。先查本会话库，没命中时回退到工作区共享库（memory.shared，默认开），命中带 source（session|shared）。压缩之后用它找回细节。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（纯子串匹配）' },
        kind: { type: 'string', description: '类型过滤：约定|纠错|决定|结论|偏好|待办|资料' },
        status: { type: 'string', description: '状态过滤：active|superseded|done' },
        limit: { type: 'number', description: '条数上限，默认 20' },
      },
      additionalProperties: false,
    },
    output: OUTPUT_SEARCH,
    execute: async (args, exec) => runtime.searchFacts({ ...args, __session: sessionOf(exec) }),
  });

  reg({
    name: 'nexus_fact_get',
    description: '按事实 id（锚点行里的 [f-xxxx]）取回这条事实的完整原文。压缩不等于失忆，靠它回读。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    output: OUTPUT_ONE,
    execute: async (args, exec) => runtime.getFact({ ...args, __session: sessionOf(exec) }),
  });

  // 兼容 kit 文档里的老名字（验收表按 ctx_fact_get 写）
  reg({
    name: 'ctx_fact_get',
    description: '（别名）按 id 取回事实原文。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    output: OUTPUT_ONE,
    execute: async (args, exec) => runtime.getFact({ ...args, __session: sessionOf(exec) }),
  });

  reg({
    name: 'ctx_fact_search',
    description: '（别名）检索事实。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, kind: { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' } },
      additionalProperties: false,
    },
    output: OUTPUT_SEARCH,
    execute: async (args, exec) => runtime.searchFacts({ ...args, __session: sessionOf(exec) }),
  });

  reg({
    name: 'ctx_buffer_search',
    description: '在原话层（近 14 天的逐句记录）里检索，用于确认"当时到底怎么说的"。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'number' } },
      additionalProperties: false,
    },
    output: OUTPUT_SEARCH,
    execute: async (args, exec) => runtime.searchBuffer({ ...args, __session: sessionOf(exec) }),
  });

  reg({
    name: 'nexus_memory_stats',
    description: '看记忆库与预算状态：事实数、锚点 token、上下文水位、单步耗时 P95。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT_STATS,
    execute: async (_args, exec) => runtime.statsFor(sessionOf(exec)),
  });

  const dispose = () => {
    for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
  };
  return { runtime, dispose };
}
