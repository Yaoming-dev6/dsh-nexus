// 端到端回归（P7）：一条命令跑完。
//   node tests/e2e.mjs
//
// 说明：11 步里能在「不启动宿主」前提下验的，这里全跑；
// 需要真宿主的（安装、面板渲染、压缩时机）用 tests/smoke.mjs + 真机验收表覆盖，
// 本脚本会明确标注 SKIP 而不是假装 PASS。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = join(HERE, '.tmp-e2e');
const imp = (rel) => import(pathToFileURL(join(PKG, rel)).href);

let pass = 0, fail = 0, skip = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const sk = (n, why) => { skip++; console.log('SKIP ' + n + ' :: ' + why); };

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'));

// [1] 包结构
{
  const patches = [];
  (function walk(d) {
    for (const n of readdirSync(d)) {
      if (n === 'node_modules' || n === '.git') continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p); else if (n === 'cordis.patch.yml') patches.push(p);
    }
  })(PKG);
  ok('[1] 只有 1 份 cordis.patch.yml', patches.length === 1, String(patches.length));
  ok('[2] 版本单一来源', /^\d+\.\d+\.\d+/.test(pkg.version) && !readdirSync(join(PKG, 'lib')).some((f) => f === 'version.js' && !readFileSync(join(PKG, 'lib', 'version.js'), 'utf8').includes('package.json')));
  ok('[3] files 全部存在', (pkg.files || []).every((f) => existsSync(join(PKG, f))));
}

// [4] 装配冒烟
{
  const out = execFileSync(process.execPath, [join(HERE, 'smoke.mjs')], { encoding: 'utf8' });
  const m = out.match(/smoke: (\d+)\/(\d+) PASS/);
  ok('[4] 装配冒烟全过', m && m[1] === m[2], m ? m[0] : out.slice(-200));
}

// [5] 记忆层 + 账本
{
  const out = execFileSync(process.execPath, [join(HERE, 'memory.mjs')], { encoding: 'utf8' });
  const m = out.match(/memory\+ledger: (\d+)\/(\d+) PASS/);
  ok('[5] 记忆与账本全过', m && m[1] === m[2], m ? m[0] : out.slice(-200));
}

// [5b] 预算闸门与路由
{
  const out = execFileSync(process.execPath, [join(HERE, 'budget.mjs')], { encoding: 'utf8' });
  const m = out.match(/budget: (\d+)\/(\d+) PASS/);
  ok('[5b] 预算闸门与路由全过', m && m[1] === m[2], m ? m[0] : out.slice(-200));
}

// [5c..5f] 新增回归：任务生命周期、GPT 路由、safety、面板契约
for (const [file, label, re] of [
  ['session-mode.mjs','按会话切换、继承、关停与坏状态负例', /session-mode: (\d+)\/(\d+) PASS/],
  ['continuity.mjs','产物连续性、交接、竞争与回执归属', /continuity: (\d+)\/(\d+) PASS/],
  ...['provider.mjs','provider-memory.mjs'].map(f=>[f,'提供方兼容、失败分类及会话隔离',/(?:ℹ|#) tests (\d+)[\s\S]*?(?:ℹ|#) pass (\d+)[\s\S]*?(?:ℹ|#) fail 0\b/]),
  ['failure-io.mjs','故障注入、回滚、目录归属及重启恢复', /failure-io: (\d+)\/(\d+) PASS/],
  ['surface.mjs','Host 源码网络/凭据/系统设置/子进程静态核对', /surface: (\d+)\/(\d+) PASS/],
  ['distribution.mjs','交付清单篡改、缺失、额外文件与版本负例', /distribution: (\d+)\/(\d+) PASS/],
  ['review-integration.mjs','跨家族审查单、原单与验收全链', /review-integration: (\d+)\/(\d+) PASS/],
  ['reviewer-role.mjs','只读审查身份与工具约束', /reviewer-role: (\d+)\/(\d+) PASS/],
  ['cross-review.mjs','跨家族审核与逐条处置', /(?:ℹ|#) tests (\d+)[\s\S]*?(?:ℹ|#) pass (\d+)[\s\S]*?(?:ℹ|#) fail 0\b/],
  ['plan-delegate.mjs','计划票据与真实任务存储联调', /plan-delegate: (\d+)\/(\d+) PASS/],
  ['hub-plan.mjs','中枢计划/依赖/验收/恢复', /hub-plan: (\d+)\/(\d+) PASS/],
  ['lifecycle.mjs', '任务生命周期/回执/重派', /lifecycle: (\d+)\/(\d+) PASS/],
  ['model-routing.mjs', 'GPT 与公司 DeepSeek 路由', /model-routing: (\d+)\/(\d+) PASS/],
  ['safety.mjs', 'safety 面板/快照/恢复', /safety: (\d+)\/(\d+) PASS/],
  ['safety-confirm-slot.mjs', '安全确认多槽/键序与自检红因', /safety-confirm-slot: (\d+)\/(\d+) PASS/],
  ['panel-controls.mjs','面板动作授权和存储根', /panel-controls: (\d+)\/(\d+) PASS/],
  ['panel-api.mjs', '面板接口/定向/重试契约', /panel-api: (\d+)\/(\d+) PASS/],
  ['target-lock.mjs', '同一子对话并发锁', /target-lock: (\d+)\/(\d+) PASS/],
  ['client-stub.mjs', '客户端 bundle 桩加载', /client-stub: (\d+)\/(\d+) PASS/],
  ['permission-inherit.mjs', '子对话权限继承', /permission-inherit: (\d+)\/(\d+) PASS/],
  ['worker-reuse.mjs','空闲执行者复用、交接和工作量建议', /worker-reuse: (\d+)\/(\d+) PASS/],
  ['force-dispatch.mjs', '中枢工作量建议与原生权限边界', /force-dispatch: (\d+)\/(\d+) PASS/],
]) {
  const out = execFileSync(process.execPath, [join(HERE, file)], { encoding: 'utf8' });
  const m = out.match(re);
  ok(`[${file}] ${label}`, m && m[1] === m[2], m ? m[0] : out.slice(-300));
}

// [6] 物理隔离：两库互不可见（用临时目录复验一次）
{
  const { Store, sha1 } = await imp('lib/memory/store.js');
  const A = join(TMP, 'a', '.nexus', 'memory');
  const B = join(TMP, 'b', '.nexus', 'memory');
  mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true });
  const mk = (i, what) => ({ id: 'f-20261124-00000' + i, ts: new Date().toISOString(), kind: '决定', topic: 't' + i, who: 'x', what, why: '', status: 'active', score: 4, sessionId: 's', cwd: TMP, refs: [], dedupeKey: sha1(what) });
  new Store(A).init().addFacts([mk(1, 'A 项目专属约定')]);
  new Store(B).init().addFacts([mk(2, 'B 项目专属约定')]);
  ok('[6] 项目 B 搜不到 A 的约定', new Store(B).init().searchFacts({ query: 'A 项目专属约定' }).length === 0);
}

// [7] 面板接口契约：源码里注册了四个路由
{
  const src = readFileSync(join(PKG, 'lib', 'panel', 'server.js'), 'utf8');
  const paths = ['/api/nexus/config', '/api/nexus/tree', '/api/nexus/status'];
  ok('[7] 面板注册了 config/tree/status 路由', paths.every((p) => src.includes(p)), paths.filter((p) => !src.includes(p)).join(','));
}

// [8] 六区存在
{
  const cli = readFileSync(join(PKG, 'client.js'), 'utf8');
  const zones = ['① 项目', '② 会话树', '③ 派活', '④ 回执', '⑤ 开关', '⑥ 状态'];
  ok('[8] 面板六区都在', zones.every((z) => cli.includes(z)), zones.filter((z) => !cli.includes(z)).join(','));
  ok('[8b] 每区都有错误边界', cli.includes('class Boundary') && cli.includes('getDerivedStateFromError'));
}

// [N3] 重复文件必须不存在（测试盯生产件）
{
  ok('[N3a] lib/panel/client.js 不存在（生产件在根）', !existsSync(join(PKG, 'lib', 'panel', 'client.js')));
  ok('[N3b] lib/panel/server.v2.js 不存在（生产件是 server.js）', !existsSync(join(PKG, 'lib', 'panel', 'server.v2.js')));
  const idx = readFileSync(join(PKG, 'lib', 'index.js'), 'utf8');
  ok('[N3c] index.js 指向 ./panel/server.js', idx.includes("from './panel/server.js'"));
}

// [9] 开关贯通由 smoke.mjs 自己的「关 delegate 后没有 subagent_delegate」覆盖；
// e2e 不再写一份读不到的配置冒充 PASS。

// [10] 卸载不删用户数据：本仓库里没有删除 .nexus 的代码
{
  const files = [];
  (function walk(d) {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p); else if (n.endsWith('.js')) files.push(p);
    }
  })(join(PKG, 'lib'));
  const offenders = files.filter((f) => /rmSync\([^)]*\.nexus|unlinkSync\([^)]*\.nexus/.test(readFileSync(f, 'utf8')));
  ok('[10] Host 源码未命中直接删除 .nexus 字面路径模式（非任意删除证明）', offenders.length === 0, offenders.join(','));
}

// [11] 需要真宿主的部分，明确 SKIP
sk('[11a] 真装一次只出现 1 个插件', '本套件不安装候选包，不把旧版安装当成本版通过');
sk('[11b] 实装桌面页面渲染与点击', '隔离浏览器的真实客户端验证另见 panel-render；不是真桌面');
sk('[11c] 线上模型长会话的压缩与 measure', '离线真实 AgentLoop/compaction 另见 host-acceptance；未调用线上模型');
sk('[11d] 实装桌面页面经真实付费模型派单', '隔离真实宿主组件派单与计划另验；需授权后实装、现场留证');

rmSync(TMP, { recursive: true, force: true });
console.log(`\ne2e: ${pass}/${pass + fail} PASS（SKIP ${skip} 项，原因见上）`);
if (fail) process.exitCode = 1;
