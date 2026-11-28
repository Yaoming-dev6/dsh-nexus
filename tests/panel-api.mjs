// 面板接口的离线验收：直接驱动 lib/panel/server.js 注册出来的 fetch handler。
//   node tests/panel-api.mjs
//
// 目的：不启动宿主也能验证 panel=tree / panel=status / panel=config / op=config 四条路径。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-panel-api-'));
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

try {
mkdirSync(join(TMP, '.nexus', 'ledger'), { recursive: true });
mkdirSync(join(TMP, 'profile'), { recursive: true });

// 账本里放两单，tree 应该能读出来
const ledgerFile = join(TMP, '.nexus', 'ledger', 'tasks.jsonl');
const rows = [
  {taskId:'foreign-task',parent:'session-retired-hub',target:'old-child',status:'done'},
  {taskId:'without-owner',target:'unowned-child',status:'done'},
  { at: new Date().toISOString(), taskId: 'W-1', title: '第一单', status: 'running', target: 'session-child-1', parent: 'session-hub', createdAt: new Date().toISOString() },
  { at: new Date().toISOString(), taskId: 'W-2', title: '第二单', status: 'done', target: 'session-child-2', parent: 'session-hub', createdAt: new Date().toISOString(), endedAt: new Date().toISOString() },
];
writeFileSync(ledgerFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

const { Ledger } = await imp('lib/ledger/index.js');
const { loadConfig, saveConfig } = await imp('lib/config.js');
const panel = await imp('lib/panel/server.js');
const { VERSION } = await imp('lib/version.js');

const routes = new Map();
const services = {
  nexusSessionMode:{get:a=>({sessionId:(a.session||a).id,mode:'nexus',requested:'nexus',enabled:true,globalEnabled:true,pending:false,revision:1})},
  profileContext: { dir: join(TMP, 'profile') },
  agents: { get: (sid) => (sid === 'session-cold' ? { session: { header: { cwd: TMP } } } : undefined) },
  sessions: { get: (sid) => (sid === 'session-cold2' ? { header: { cwd: TMP } } : undefined) },
  workspaceRegistry: { list: () => [{ id: 'ws-1', title: '测试工作区', path: TMP, sessionIds: ['session-hub', 'session-child-1', 'session-child-2', 'session-cold', 'session-cold2'] }], get: () => undefined, resolveByPath: () => null },
  sessionQuery: { readSession: async () => null, readTitleSnapshots: async () => [] },
  sessionController: { create: async () => ({}) },
  sessionTitle: { rename: () => {} },
  tokenMeter: { contextPressure: () => ({}), measure: () => ({}) },
  compaction: { compactNow: async () => null },
  systemPrompt: { context: () => () => {} },
  connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
  tools: { register: () => () => {}, guard: () => () => {}, execute: async () => ({ results: [] }) },
  logger: { info() {}, warn() {}, error() {} },
};
const ctx = {
  get: (n) => services[n],
  logger: services.logger,
  tools: services.tools,
  on: () => () => {},
  inject: (deps, cb) => { const scope = {}; for (const n of deps || []) scope[n] = services[n]; try { cb(scope); } catch { /* ignore */ } return () => {}; },
  effect: (fn) => { const d = fn(); return () => {}; },
  provide: () => {},
};

const ledgerFor = (root,owner) => {if(owner!=='session-hub')throw Error('wrong ledger owner');return new Ledger(root);};
const ws = { id: 'ws-1', title: '测试工作区', path: TMP, sessionIds: ['session-hub', 'session-child-1', 'session-child-2', 'session-cold', 'session-cold2'] };
services.workspaceRegistry = { list: () => [ws], get: (id) => (id === 'ws-1' ? ws : undefined), resolveByPath: () => ws };
services.workingDirectory = { get: () => TMP, resolve: () => TMP, ensure: async () => TMP };
services.agents = { get: (sid) => (sid === 'session-cold' ? { session: { header: { cwd: TMP } } } : sid === 'session-hub' ? { session: { id: sid, header: { cwd: TMP } }, status: 'idle' } : undefined) };
services.sessions = { get: (sid) => (sid === 'session-hub' ? { header: { cwd: TMP, origin: 'user', parentSession: null } } : ['session-cold2','session-child-1'].includes(sid) ? { header: { cwd: TMP } } : undefined) };
services.nexusDelegateRole = { roleOf: (sid) => (sid === 'session-child-1' ? 'child' : ''), parentOf: (sid) => (sid === 'session-child-1' ? 'session-hub' : null) };
writeFileSync(join(TMP, 'profile', 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws-1', 'session-hub']] }), 'utf8');
const nctx = { ...ctx, get: (n) => services[n] };
const run = panel.mount(nctx, { version: VERSION }, {
  ledgerFor, version: VERSION,
  loadConfig: () => loadConfig(join(TMP, 'profile')),
  saveConfig: (patch) => saveConfig(patch, join(TMP, 'profile')),
  statusFn: () => ({ version: VERSION, modules: { memory: { enabled: true } } }),
});

ok('mount 返回 routes', Boolean(run && run.routes), JSON.stringify(run && run.routes));
const get = routes.get('/api/nexus/collab');
ok('collab GET 已注册', Boolean(get));

async function callGet(query) {
  const res = await get.fetch({ url: 'http://localhost/api/nexus/collab?' + query, method: 'GET', signal: undefined });
  return { status: res.status, body: await res.json() };
}
async function callPost(body) {
  const post = routes.get('/api/nexus/collab/action');
  const req = new Request('http://localhost/api/nexus/collab/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const res = await post.fetch(req);
  return { status: res.status, body: await res.json() };
}

// Actual UI GET route + authoritative provider reader; no profile or workspace writes to inspect mode.
{
  const {readProviderPressure}=await imp('lib/provider.js');
  let sample={projectedTokens:3000,contextWindow:16000};const a={session:{id:'session-hub',header:{cwd:TMP},requestContext:()=>({provider:'openai-codex',model:'gpt-6.2-sol',contextWindow:16000})},status:'idle'};
  const ordinary={session:{id:'fresh',header:{cwd:TMP}}},orig=services.agents,readModes=services.nexusSessionMode;
  services.agents={get:s=>s==='session-hub'?a:s==='fresh'?ordinary:orig.get(s)};services.nexusSessionMode={get:agent=>agent===ordinary?{sessionId:'fresh',mode:'normal',requested:'normal',enabled:false,globalEnabled:true,revision:0}:readModes.get(agent)};services.tokenMeter.contextPressure=()=>sample;
  const budget=(await callGet('session=session-hub&details=1')).body.pressure,expected=readProviderPressure(nctx,a.session,loadConfig(join(TMP,'profile')).value);
  ok('用户面板的 provider/窗口/百分比/压缩阈值均复用执行预算',budget.provider==='openai-codex'&&budget.windowSource==='runtime'&&budget.percent===18.8&&budget.compactThreshold===expected.compactThreshold&&budget.thresholdSource===expected.thresholdSource);
  sample={contextWindow:0};const first=(await callGet('session=session-hub&details=1')).body.pressure;ok('零窗口首步不冒充已测',first.windowSource==='provider-preset'&&first.estimatedWindow&&first.percent===null&&first.available===false);
  let probes=0;const reg=services.workspaceRegistry;services.workspaceRegistry={list(){probes++;throw Error('should not probe');}};const view=(await callGet('session=fresh')).body;const pure=(await callGet('panel=mode&session=fresh')).body;
  ok('普通查询不探测工作区、任务或绑定，不借其他会话的开状态',pure.sessionMode.mode==='normal'&&view.sessionMode.mode==='normal'&&view.workspaces.length===0&&probes===0);
  const stat=await callGet('panel=status&session=fresh');ok('普通会话不触发宿主自检',stat.status===409&&stat.body.error==='mode-not-active');
  services.workspaceRegistry=reg;services.agents=orig;services.nexusSessionMode=readModes;
}
// panel=status
{
  const r = await callGet('panel=status&session=session-hub');
  ok('panel=status 返回 200 + version', r.status === 200 && r.body.version === VERSION, JSON.stringify(r.body).slice(0, 160));
}

// panel=config
{
  const r = await callGet('panel=config&session=session-hub');
  ok('panel=config 返回 200 + config', r.status === 200 && r.body.ok === true && Boolean(r.body.config), JSON.stringify(r.body).slice(0, 160));
}

// panel=tree：session 解析 cwd
{
  const r = await callGet('panel=tree&session=session-hub');
  ok('panel=tree 按 session 解析 cwd', r.status === 200 && r.body.ok === true && r.body.cwdFrom === 'agent', JSON.stringify(r.body).slice(0, 200));
  ok('panel=tree 返回两个孩子', Array.isArray(r.body.children) && r.body.children.length === 2, JSON.stringify(r.body.children && r.body.children.length));
}

// panel=tree：显式 cwd
{
  const r = await callGet('panel=tree&session=session-hub&cwd=' + encodeURIComponent(TMP));
  ok('panel=tree 用显式 cwd', r.status === 200 && r.body.cwdFrom === 'query' && r.body.children.length === 2, JSON.stringify(r.body).slice(0, 160));
}

// panel=tree：解析不到 cwd 时给明确错误（不是 500/未捕获）
{
  const r = await callGet('panel=tree&session=session-unknown');
  ok('panel=tree 找不到 cwd 时带 reason', r.status === 200 && r.body.ok === false && r.body.error === 'missing-cwd', JSON.stringify(r.body));
}

// 两条树路由都以「已验证当前绑定」为 owner；不显示旧中枢或无主的行。
for(const endpoint of ['/api/nexus/tree?','/api/nexus/collab?panel=tree&']){
  const query=endpoint+'session=session-hub&cwd='+encodeURIComponent(TMP);
  const active=routes.get(endpoint.split('?')[0]);const r=await (await active.fetch(new Request('http://localhost'+query))).json();
  ok(endpoint+' tree 与 recent 只含明确当前中枢行',r.hub==='session-hub'&&r.children.length===2&&r.tasks.length===2&&r.tasks.every(t=>t.parent===r.hub)&&r.children.every(c=>c.parent===r.hub));
}
{
  const f=join(TMP,'profile','nexus-hubs.v1.json');writeFileSync(f,JSON.stringify({v:1,entries:[]}));
  const q=await callGet('panel=tree&cwd='+encodeURIComponent(TMP));ok('未绑定中枢不可回落所有工作区任务',q.body.ok===false&&q.body.error==='no-bound-hub'&&!q.body.tasks);
  writeFileSync(f,JSON.stringify({v:1,entries:[['ws-1','session-hub']]}));
  const saved=await callPost({op:'config',patch:{delegate:{forceDispatch:true}}});
  ok('普通 REST 不能改配置（即使带 session 参数）',saved.status===405&&saved.body.error==='use-session-command');
}

// dispatch：定向/空标题契约（用标准 Request 走真实的 body(req)）
{
  const calls = [];
  services.tools.execute = async (req) => {
    calls.push(req);
    return { results: [{ result: { isError: false, value: { ok: true, id: 'T-11111111-1111-4111-8111-111111111111', title: '测试', status: 'queued' } } }] };
  };
  const action = routes.get('/api/nexus/collab/action');
  const callAction = async (body) => {
    const req = new Request('http://localhost/api/nexus/collab/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const res = await action.fetch(req);
    return { status: res.status, body: await res.json() };
  };
  for (const op of ['dispatch','bind','cancel','retry','reconcile','mode']){const rejected=await callAction({op,hub:'session-hub',session:'session-hub',workspace:'ws-1',confirm:true});ok('REST 不可执行 '+op,rejected.status===405&&calls.length===0);}
  const alias=await routes.get('/api/nexus/config').fetch(new Request('http://fixture/api/nexus/config',{method:'POST',body:'{}'}));ok('兼容 config POST 同样只读',alias.status===405);
}

// task detail/retry text: shape() must expose the persisted prompt, not undefined t.task
{
  const taskId = 'T-22222222-2222-4222-8222-222222222222';
  const taskDir = join(TMP, 'profile', 'subagent-delegate', 'tasks');
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, taskId + '.json'), JSON.stringify({
    id: taskId, title: 'retry probe', status: 'failed', parentSessionId: 'session-hub', cwd: TMP,
    prompt: '任务：原始任务全文', request: { task: '原始任务全文' }, createdAt: new Date().toISOString(),
    error: 'probe', result: '',
  }), 'utf8');
  const r = await callGet('workspace=ws-1&hub=session-hub&task=' + taskId);
  ok('任务详情返回可重试原文', r.status === 200 && r.body.task && r.body.task.text === '原始任务全文', JSON.stringify(r.body && r.body.task && r.body.task.text));
}

// 非法 panel 名
{
  const r = await callGet('panel=nope');
  ok('未知 panel 返回 400', r.status === 400 && r.body.error === 'unknown-panel', JSON.stringify(r.body));
}

// tree 只允许已知工作区，避免 GET 在任意目录 mkdir .nexus/ledger
{
  const r = await callGet('panel=tree&cwd=' + encodeURIComponent('C:\\Windows'));
  ok('tree 拒绝工作区外 cwd', r.status === 200 && r.body.ok === false && r.body.error === 'outside-workspace', JSON.stringify(r.body));
}

} finally { rmSync(TMP, { recursive: true, force: true }); }
console.log(`\npanel-api: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
