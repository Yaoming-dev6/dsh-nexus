// Regression for P1-1 / P1-2:
//   - confirmation tickets must be multi-slot and independent of argument key order
//   - invalid / expired / changed-parameter retries must say which one happened
//   - nexus_safety_check must explain red/yellow instead of "red + 全部通过"
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-safety-slot-'));
const HOME = join(TMP, 'home');
const PROFILE = join(HOME, 'profiles', 'desktop');
const DATA = join(HOME, 'safety-guard', 'profiles', 'desktop');
const baselineFile = join(DATA, 'baseline.json');
const pkgPath = join(PROFILE, 'package.json');
const patchPath = join(PROFILE, 'cordis.patch.yml');
const workspacePath = join(HOME, 'storages', 'workspace.json');
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass += 1; console.log('PASS ' + name); } else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); } };

mkdirSync(PROFILE, { recursive: true });
mkdirSync(join(HOME, 'storages'), { recursive: true });
process.env.DSH_HOME = HOME;
process.env.DSH_PROFILE_DIR = PROFILE;

// selfCheck 在真宿主里能拿到 asar 内的 js-yaml（18 项）；独立 node 下用同形状的迷你 load 补齐这一项，
// 这样「18/18 全过」的回归在测试里是字面成立的。
const RES = join(TMP, 'resources');
mkdirSync(join(RES, 'app.asar', 'dsh', 'node_modules', 'js-yaml'), { recursive: true });
writeFileSync(join(RES, 'app.asar', 'dsh', 'node_modules', 'js-yaml', 'index.js'), [
  'exports.load = function (text) {',
  '  const t = String(text).trim();',
  "  if (!t || t === '[]') return [];",
  "  throw new Error('fixture yaml: unsupported');",
  '};',
  '',
].join('\n'));
process.resourcesPath = RES;

writeFileSync(pkgPath, JSON.stringify({
  name: 'probe',
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  dependencies: {},
}, null, 2));
writeFileSync(patchPath, '[]\n');
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 1 }, global: { workspaceIds: [] }, tables: { workspaces: {} },
}));
writeFileSync(join(HOME, 'storages', 'schedule.json'), JSON.stringify({
  unit: { name: 'schedule', version: 1 }, global: null, tables: { tasks: {} },
}));

const tools = new Map();
const routes = {};
const ctx = {
  get: (n) => (n === 'profileContext' ? { dir: PROFILE } : n === 'connection' ? { fetch: { register: (d) => { routes[d.path] = d.fetch; } } } : undefined),
  logger: { info: () => {}, warn: () => {} },
  tools: { register: (def) => { tools.set(def.name, def); return () => {}; }, guard: () => () => {} },
  inject: (deps, cb) => { cb({ connection: { fetch: { register: (d) => { routes[d.path] = d.fetch; } } } }); return () => {}; },
  effect: (fn) => { const d = fn(); return () => { try { d?.(); } catch {} }; },
  provide: () => {},
};
const { mount } = await import(pathToFileURL(join(PKG, 'lib/safety/index.js')).href);
const session = { id: 'safety-slot-fixture' };
const exec = { session };
const out = mount(ctx, { guardMode: 'block' }, { isEnabled: (s) => s === session });
const run = (tool, args, who = exec) => tools.get('nexus_safety_' + tool).execute(args, who);
const render = (tool, value) => tools.get('nexus_safety_' + tool).output.render({}, value)[0].text;
ok('safety 仍可挂载并注册工具', Boolean(out && out.routes && [...tools.keys()].includes('nexus_safety_check')), JSON.stringify(out && out.routes));

// 夹具基线：让自检项全部变成 18 项（含 bundles.regress）且全部通过。
const bootPreview = await run('baseline', { label: 'slot-baseline' });
const boot = await run('baseline', { label: 'slot-baseline', confirm: bootPreview.confirm });
ok('夹具基线建立', bootPreview.needsConfirmation === true && boot.ok === true, JSON.stringify(boot).slice(0, 240));

// ---- P1-2：全过且无其它红因 → 必须 green，且输出不出现 red / 无因红
const green = await run('check', {});
const greenText = render('check', green);
ok('18/18 全过且无红因 → green', green.level === 'green' && green.checks.total === 18 && green.checks.passed === 18 && green.checks.failed.length === 0, greenText);
ok('green 输出不含 red、不含原因行', !/red/.test(greenText) && !/原因：/.test(greenText), greenText);

// ---- P1-1a：参数键序不同仍是同一张确认票
const orderPreview = await run('baseline', { label: 'key-order', note: 'ordered' });
const orderConfirm = await run('baseline', { note: 'ordered', label: 'key-order', confirm: orderPreview.confirm });
ok('参数键序不同命中同一确认票', orderPreview.needsConfirmation === true && orderPreview.confirm && orderConfirm.ok === true, JSON.stringify(orderConfirm).slice(0, 240));

// ---- P1-1a2：重复预览同一操作不能把刚发出的确认码变成废票
const repeatPreview = await run('baseline', { label: 'repeat-preview' });
const repeatAgain = await run('baseline', { label: 'repeat-preview' });
ok('重复预览同一操作复用仍有效的确认票', Boolean(repeatPreview.confirm) && repeatPreview.confirm === repeatAgain.confirm, JSON.stringify({ a: repeatPreview.confirm, b: repeatAgain.confirm }));
const repeatConfirm = await run('baseline', { label: 'repeat-preview', confirm: repeatPreview.confirm });
ok('重复预览后原确认票仍可用', repeatConfirm.ok === true, JSON.stringify(repeatConfirm).slice(0, 240));

// ---- P1-1b：两次不同操作的预览互不作废（多槽）
const snap = await tools.get('nexus_safety_snap').execute({ label: 'slot-snap', files: ['profile.package'] }, exec);
const bumped = JSON.parse(readFileSync(pkgPath, 'utf8'));
bumped.dependencies.x = '1';
writeFileSync(pkgPath, JSON.stringify(bumped, null, 2));
const verifyPreview = await run('verify', { state: snap.state, accept: true, note: 'multi-slot' });
const interleaved = await run('baseline', { label: 'interleaved-preview' });
const verifyConfirm = await run('verify', { state: snap.state, accept: true, note: 'multi-slot', confirm: verifyPreview.confirm });
ok('两个操作同时有待确认票', verifyPreview.needsConfirmation === true && interleaved.needsConfirmation === true, JSON.stringify({ v: verifyPreview.confirm, b: interleaved.confirm }));
ok('中间另一个操作的预览不作废原确认票（多槽）', verifyConfirm.ok === true && verifyConfirm.accepted === true, JSON.stringify(verifyConfirm).slice(0, 300));

// ---- P1-1c：过期票必须明确说「过期」，不能和「无效」混为一谈
const realNow = Date.now;
try {
  const t0 = realNow();
  Date.now = () => t0;
  const expiredPreview = await run('baseline', { label: 'expired-ticket' });
  Date.now = () => t0 + 121000;
  const expired = await run('baseline', { label: 'expired-ticket', confirm: expiredPreview.confirm });
  ok('过期确认票给出「过期」提示', expired.ok === false && expired.needsConfirmation === true && /过期/.test(expired.error), JSON.stringify(expired));
} finally {
  Date.now = realNow;
}

// ---- P1-1d：参数变化 / 未知确认码分别给出不同提示，且都不写盘
const beforeFailures = readFileSync(baselineFile, 'utf8');
const mismatchPreview = await run('baseline', { label: 'mismatch-a', note: 'n' });
const mismatch = await run('baseline', { label: 'mismatch-b', note: 'n', confirm: mismatchPreview.confirm });
ok('参数已变化给出「不一致」提示', mismatch.ok === false && mismatch.needsConfirmation === true && /不一致/.test(mismatch.error), JSON.stringify(mismatch));
const unknown = await run('baseline', { label: 'mismatch-a', note: 'n', confirm: 'definitely-not-a-ticket' });
ok('未知确认码给出「无效」提示', unknown.ok === false && unknown.needsConfirmation === true && /无效/.test(unknown.error), JSON.stringify(unknown));
ok('失败的确认不写基线', readFileSync(baselineFile, 'utf8') === beforeFailures);

// ---- P1-2：18/18 全过但有未声明红因 → red 必须附一行原因，且最多 2 条
const bumped2 = JSON.parse(readFileSync(pkgPath, 'utf8'));
bumped2.dependencies.y = '2';
writeFileSync(pkgPath, JSON.stringify(bumped2, null, 2));
const red = await run('check', {});
const redText = render('check', red);
const reasonLine = redText.split('\n').find((l) => l.startsWith('原因：'));
ok('18/18 全过但有未声明红因 → red', red.level === 'red' && red.checks.total === 18 && red.checks.passed === 18 && red.checks.failed.length === 0, redText);
ok('red 输出附「原因：」行并指出未声明改动', Boolean(reasonLine) && /未声明改动/.test(reasonLine) && /package\.json（profile）/.test(reasonLine), redText);
ok('原因行最多列 2 条', Boolean(reasonLine) && (reasonLine.match(/\[(?:red|yellow)\]/g) || []).length <= 2, reasonLine || redText);

// ---- P1-2b：黄也要给原因（热文件结构完好、只是内容变化）
const reverted = JSON.parse(readFileSync(pkgPath, 'utf8'));
delete reverted.dependencies.y;
writeFileSync(pkgPath, JSON.stringify(reverted, null, 2));
writeFileSync(workspacePath, JSON.stringify({
  unit: { name: 'workspace', version: 1 },
  global: { workspaceIds: ['ws-probe'] },
  tables: { workspaces: { 'ws-probe': { id: 'ws-probe', name: 'probe' } } },
}));
const yellow = await run('check', {});
const yellowText = render('check', yellow);
const yellowReason = yellowText.split('\n').find((l) => l.startsWith('原因：'));
ok('yellow 输出附「原因：」行并指出热文件变化', yellow.level === 'yellow' && Boolean(yellowReason) && /热文件/.test(yellowReason), yellowText);

rmSync(TMP, { recursive: true, force: true });
console.log(`\nsafety-confirm-slot: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
