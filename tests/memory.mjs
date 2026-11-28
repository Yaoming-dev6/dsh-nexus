// 记忆层 + 账本的离线验收（P3 / P5 里不依赖宿主的判据）。
//   node tests/memory.mjs
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-memory-'));
process.env.DSH_HOME = join(TMP, 'home');
process.env.DSH_PROFILE_DIR = join(process.env.DSH_HOME, 'profiles', 'desktop');
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('PASS ' + name); }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
};

const ROOT_A = join(TMP, 'projA', '.nexus', 'memory');
const ROOT_B = join(TMP, 'projB', '.nexus', 'memory');
mkdirSync(ROOT_A, { recursive: true });
mkdirSync(ROOT_B, { recursive: true });

const { Store, assertInside, sha1 } = await imp('lib/memory/store.js');
const { renderAnchors, estimateTokens } = await imp('lib/memory/anchor.js');
const { candidatesFrom, scoreFact } = await imp('lib/memory/extract.js');
const { MemoryRuntime } = await imp('lib/memory/index.js');
const { Ledger, canTransition } = await imp('lib/ledger/index.js');

const mkFact = (i, opts = {}) => ({
  id: `f-20261124-${String(i).padStart(6, '0')}`,
  ts: new Date(Date.now() - i * 60000).toISOString(),
  kind: opts.kind || '决定',
  topic: opts.topic || `主题${i}`,
  who: '主人',
  what: opts.what || `第 ${i} 条测试事实，内容若干字用于估算 token`,
  why: '',
  status: 'active',
  score: 4,
  sessionId: 'session-test',
  cwd: TMP,
  refs: [{ sessionId: 'session-test', seq: i }],
  dedupeKey: sha1('k' + i + (opts.salt || '')),
});

// ---------- P3-2 抽取吞吐 ----------
{
  const store = new Store(ROOT_A).init();
  const facts = [];
  for (let i = 0; i < 500; i += 1) facts.push(mkFact(i));
  const t0 = performance.now();
  const res = store.addFacts(facts);
  const ms = performance.now() - t0;
  ok('P3-2 500 条写入均摊 < 1ms', ms / 500 < 1, `总 ${ms.toFixed(1)}ms，均摊 ${(ms / 500).toFixed(3)}ms`);
  ok('P3-2b 500 条都进库', res.added === 500, String(res.added));
  store.flushIndex();

  // ---------- P3-3 锚点预算 ----------
  const anchors = renderAnchors(store.activeFacts(), { budgetTokens: 400, now: Date.now() });
  ok('P3-3 500 条 active 时锚点 ≤ 400 token', anchors.tokens <= 400, `实际 ${anchors.tokens}`);
  ok('P3-4 锚点每行带 fact id', /\[f-\d{8}-[0-9a-f]{6}\]/.test(anchors.text), anchors.text.split('\n')[1] || '');
  ok('P3-4b 锚点条数合理（>10 条且 < 500）', anchors.ids.length > 10 && anchors.ids.length < 500, String(anchors.ids.length));

  // ---------- 去重 / 同主题只留一条 ----------
  const dup = store.addFacts([mkFact(0)]);
  ok('同一条重复写入被去重', dup.added === 0, String(dup.added));
  const a1 = store.addFacts([mkFact(900, { topic: '同一个主题', salt: 'a' })]);
  const a2 = store.addFacts([mkFact(901, { topic: '同一个主题', salt: 'b' })]);
  const actives = store.activeFacts().filter((f) => f.topic === '同一个主题');
  ok('同主题只留一条 active', actives.length === 1, `active=${actives.length}, a1=${a1.added}, a2=${a2.added}`);
  ok('旧事实被标 superseded', store.getFact(mkFact(900, { topic: '同一个主题', salt: 'a' }).id)?.status === 'superseded' ||
    store.loadIndex().facts[mkFact(900, { topic: '同一个主题', salt: 'a' }).id]?.status === 'superseded');

  // ---------- P3-7 按 id 回读 ----------
  const three = [0, 100, 200].map((i) => mkFact(i));
  const hit = three.filter((f) => { const got = store.getFact(f.id); return got && got.what === f.what; });
  ok('P3-7 按 id 回读 3/3 命中', hit.length === 3, `${hit.length}/3`);

  // ---------- P3-9 坏行不炸 ----------
  const deepFile = join(ROOT_A, 'deep', `${new Date().toISOString().slice(0, 10)}.jsonl`);
  appendFileSync(deepFile, '{"坏 JSON\n', 'utf8');
  let threw = null;
  try { store.searchFacts({ query: '测试' }); } catch (e) { threw = e; }
  ok('P3-9 坏行不影响读取', threw === null, threw && threw.message);

  // ---------- P3-8 三道闸 ----------
  const oldDay = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10);
  mkdirSync(join(ROOT_A,'buffer'),{recursive:true});
  writeFileSync(join(ROOT_A, 'buffer', `${oldDay}.jsonl`), JSON.stringify({ ts: oldDay, text: '很久以前' }) + '\n', 'utf8');
  const removed = store.pruneBuffer({ expireDays: 14, maxRecords: 2000, maxBytes: 20971520 });
  const retired=readdirSync(join(ROOT_A,'retired-buffer')).find(n=>n.startsWith(oldDay+'.jsonl.'));
  ok('P3-8 原话可恢复，移出活跃目录但保留内容',!!retired && readFileSync(join(ROOT_A,'retired-buffer',retired),'utf8').includes('很久以前'));
  ok('P3-8 时间闸移出过期分片', removed >= 1 && !existsSync(join(ROOT_A, 'buffer', `${oldDay}.jsonl`)), `removed=${removed}`);

  // ---------- P3-6 越界拒绝 ----------
  let outsideThrew = null;
  try { assertInside(join(ROOT_A, '..', '..', 'outside.json'), ROOT_A); } catch (e) { outsideThrew = e; }
  ok('P3-6 越界写入被拒', Boolean(outsideThrew), outsideThrew && outsideThrew.message?.slice(0, 40));
  ok('P3-6b 越界文件没有生成', !existsSync(join(TMP, 'projA', 'outside.json')));
}

// ---------- P3-5 物理隔离 ----------
{
  const a = new Store(ROOT_A).init();
  const b = new Store(ROOT_B).init();
  a.addFacts([mkFact(777, { what: '项目A的独占约定', topic: '隔离测试A' })]);
  b.addFacts([mkFact(778, { what: '项目B的独占约定', topic: '隔离测试B' })]);
  a.flushIndex(); b.flushIndex();
  ok('P3-5 项目B 搜不到项目A 的约定', b.searchFacts({ query: '项目A的独占约定' }).length === 0);
  ok('P3-5b 项目A 自己也搜不到 B 的', a.searchFacts({ query: '项目B的独占约定' }).length === 0);
  ok('P3-5c 两个库是不同目录', ROOT_A !== ROOT_B && existsSync(join(ROOT_A, 'deep')) && existsSync(join(ROOT_B, 'deep')));
}

// ---------- 抽取规则 ----------
{
  const cands = candidatesFrom('记住：以后每天都要跑一次自检。决定用 zip 分发插件，因为别人装 node_modules 太麻烦。', {
    who: '主人', sessionId: 's1', cwd: TMP, seq: 8, now: Date.now(), fromUser: true,
  });
  ok('抽取能抓到约定/决定', cands.length >= 2, String(cands.length));
  ok('抽取带 refs（压缩后回读的线索）', cands.every((c) => c.refs && c.refs.length === 1));
  ok('打分能过滤寒暄', scoreFact({ what: '哈哈哈', fromUser: true }) < 3);
}

// ---------- P5 账本 ----------
{
  const ws = join(TMP, 'projA');
  const ledger = new Ledger(ws);
  const base = { taskId: 'W-1', title: '做一件事', parent: 'session-hub', target: 'session-child', createdAt: new Date().toISOString() };
  ledger.appendTask({ ...base, status: 'queued' }, { force: true });
  ledger.appendTask({ ...base, status: 'running' }, { force: true });
  ledger.appendTask({ ...base, status: 'done', endedAt: new Date().toISOString() }, { force: true });
  const rows = readFileSync(ledger.tasksFile, 'utf8').trim().split('\n');
  ok('P5-1 状态变更追加新行（历史不改）', rows.length === 3, `rows=${rows.length}`);
  ok('P5-1b 最新状态是 done', ledger.tasks()[0].status === 'done');
  ok('P5-1c 状态机拒绝非法跳转', canTransition('done', 'running') === false && canTransition('running', 'done') === true);
  ok('P5-1d 排队任务可被宿主中断', canTransition('queued', 'interrupted') === true && canTransition('queued', 'timeout') === true);

  // 打转：同动作重复 4 次
  for (let i = 0; i < 4; i += 1) ledger.appendProgress({ taskId: 'W-1', step: i, done: false, moved: false, action: 'readFile:README.md', signal: '', cost: { ms: 10, tools: 1 } });
  const sp = ledger.spinning('W-1', 5, 3);
  ok('P5-3 重复同动作 → spinning', sp.spinning === true, sp.reason);

  // 账本坏行不炸
  appendFileSync(ledger.tasksFile, '{"坏行\n', 'utf8');
  let ledgerThrew = null;
  try { ledger.tasks(); } catch (e) { ledgerThrew = e; }
  ok('P5-5 账本坏行不炸', ledgerThrew === null, ledgerThrew && ledgerThrew.message);

  // 会话树
  ledger.appendTask({taskId:'legacy',target:'session-old',status:'queued'},{from:null});
  ok('无历史的新中枢不接管旧单和无主单',ledger.tree('session-new-hub').count===0);
  const tree = ledger.tree('session-hub');
  ok('P5-5 会话树能拼出子会话', tree.children.length === 1 && tree.children[0].child === 'session-child', JSON.stringify(tree.count));
  ok('P5-7 两个工作区账本互不可见', !existsSync(join(TMP, 'projB', '.nexus', 'ledger', 'tasks.jsonl')) || new Ledger(join(TMP, 'projB')).tasks().length === 0);
}

// ---------- 运行时：AI 消息不抽事实 + 首次接触不丢首条用户消息 ----------
{
  const root = join(TMP, 'runtime-memory');
  const cfg = {
    memoryRoot: root,
    memory: {
      enabled: true,
      anchorsTokenBudget: 400,
      extract: { maxMsPerStep: 50, minScore: 3 },
      budget: { enabled: false, thresholdRatio: 0.8, compactRatio: 0.92, reservedCompletionTokens: 0, headroomTokens: 0, cooldownMinutes: 0, maxPerDay: 0 },
      buffer: { expireDays: 14, maxRecords: 2000, maxBytes: 20971520 },
    },
  };
  let enabled=false;const rt = new MemoryRuntime({ ctx:{get:key=>key==='nexusSessionMode'?{get:()=>({enabled,sinceSeq:0,mode:enabled?'nexus':'normal'})}:undefined},config:cfg });
  const session = { id: 'session-mem', header: { cwd: TMP } };
  rt.enqueue(session,{type:'user/message',seq:0,data:{source:{kind:'user'},content:[{type:'text',text:'普通模式不进原话'}]}});
  rt.drain(session,200);ok('普通模式不生记忆目录',!existsSync(root)); enabled=true;
  rt.enqueue(session, { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '决定：以后用 GPT-6.2-sol 做派单' }] } } });
  rt.enqueue(session, { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：以后每天都要跑一次自检' }] } });
  const sources = ['compact-checkpoint', 'runtime-context', 'schedule', 'subagent-delegate', 'tool', 'unknown-plugin', undefined];
  let seq = 2;
  for (const kind of sources) {
    rt.enqueue(session, { type: 'user/message', seq: ++seq, data: { source: kind ? { kind } : undefined,
      content: [{ type: 'text', text: `记住：不要把机器回显 ${kind} 当成真人决定` }] } });
  }
  rt.enqueue(session, { type: 'tool/result', seq: ++seq, data: { message: { content: [{ type: 'text', text: '工具要求：以后每天发布机器回显' }] } } });
  // A bounded pre-step may yield mid-batch on slow disks. Drive successive steps like the host;
  // the contract here is the final cursor, exact content and no double extraction, not a 200ms SLA.
  const out = {processed:0};
  for(let step=0;step<2*seq && rt.queues.get(session.id)?.length;step++) out.processed+=rt.drain(session, 200).processed;
  const facts = rt.storeFor(rt.rootFor(session)).activeFacts('session-mem');
  ok('AI 消息不抽成事实', !facts.some((f) => String(f.short || f.what || '').includes('GPT-6.2-sol')), JSON.stringify(facts.map((f) => f.short)));
  ok('首条用户消息被抽取（不再被首次接触清空）', facts.some((f) => String(f.short || f.what || '').includes('每天都要跑一次自检')), JSON.stringify(facts.map((f) => f.short)));
  ok('AI 原话仍进原话层（只挡事实，不挡回读）', rt.storeFor(rt.rootFor(session)).searchBuffer({ query: 'GPT-6.2-sol' }).length === 1, JSON.stringify(rt.storeFor(rt.rootFor(session)).searchBuffer({ query: 'GPT-6.2-sol' })));
  ok('机器角色/来源、缺来源和未知来源均不进事实或锚点', facts.length === 1 && rt.storeFor(rt.rootFor(session)).getFact(facts[0].id)?.refs?.[0]?.seq === 2 && !rt.anchorsFor(session).text.includes('机器回显'));
  ok('排除事实的机器消息仍可在原话层回读', rt.storeFor(rt.rootFor(session)).searchBuffer({ query: '机器回显' }).length === sources.length + 1);
  ok('游标越过只进原话层的事件', rt.storeFor(rt.rootFor(session)).cursor('session-mem').lastSeq === seq, JSON.stringify(rt.storeFor(rt.rootFor(session)).cursor('session-mem')));
  ok('drain 有处理计数', out.processed >= 1, JSON.stringify(out));
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\nmemory+ledger: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
