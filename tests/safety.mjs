// Safety regression: real panel assets, SNAP sha audit, verify/accept subset, offline restore.
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'nexus-safety-'));
const HOME = join(TMP, 'home');
const PROFILE = join(HOME, 'profiles', 'desktop');
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass += 1; console.log('PASS ' + n); } else { fail += 1; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

mkdirSync(PROFILE, { recursive: true });
process.env.DSH_HOME = HOME;
process.env.DSH_PROFILE_DIR = PROFILE;
writeFileSync(join(PROFILE, 'package.json'), JSON.stringify({ name: 'probe', dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } }, dependencies: {} }, null, 2));
writeFileSync(join(PROFILE, 'cordis.patch.yml'), '[]\n');

const routes = {};
const tools = new Map();
const ctx = {
  get: (n) => (n === 'profileContext' ? { dir: PROFILE } : n === 'connection' ? { fetch: { register: (d) => { routes[d.path] = d.fetch; } } } : undefined),
  logger: { info: () => {}, warn: () => {} },
  tools: { register: (def) => { tools.set(def.name, def); return () => {}; }, guard: () => () => {} },
  inject: (deps, cb) => { cb({ connection: { fetch: { register: (d) => { routes[d.path] = d.fetch; } } } }); return () => {}; },
  effect: (fn) => { const d = fn(); return () => { try { d?.(); } catch {} }; },
  provide: () => {},
};
const { mount } = await import(pathToFileURL(join(PKG, 'lib/safety/index.js')).href);
const exec = {session:{id:'safety-fixture'}};
let timers=0;const timer=globalThis.setInterval;globalThis.setInterval=()=>{timers++;throw Error('unexpected timer')};
const out = mount(ctx, {guardMode:'block'}, {isEnabled:s=>s===exec.session}); globalThis.setInterval=timer;
ok('启动不写、不探测写权限、不启动巡检计时器',!existsSync(join(HOME,'safety-guard'))&&timers===0);
ok('safety mount 返回路由', Boolean(out && out.routes && out.routes.registered), JSON.stringify(out && out.routes));
ok('safety 注册 panel/panel.js/status 路由', ['/api/nexus/safety/status', '/api/nexus/safety/panel', '/api/nexus/safety/panel.js'].every((p) => typeof routes[p] === 'function'), JSON.stringify(Object.keys(routes)));

const panelRes = await routes['/api/nexus/safety/panel'](new Request('http://local/api/nexus/safety/panel'));
const panelHtml = await panelRes.text();
ok('safety panel 返回真实 HTML', panelHtml.includes('id="refresh"') && !panelHtml.includes('面板资源缺失'), panelHtml.slice(0, 80));
const jsRes = await routes['/api/nexus/safety/panel.js'](new Request('http://local/api/nexus/safety/panel.js'));
ok('safety panel.js 可加载', (await jsRes.text()).includes('api/nexus/safety/status'));
const statusRes = await routes['/api/nexus/safety/status'](new Request('http://local/api/nexus/safety/status'));
const status = await statusRes.json();
ok('safety status 返回 checks', status.ok === true && status.checks && typeof status.checks.total === 'number', JSON.stringify(status).slice(0, 180));

const pkgPath = join(PROFILE, 'package.json'), patchPath = join(PROFILE, 'cordis.patch.yml');
const dataDir = join(HOME, 'safety-guard', 'profiles', 'desktop');
const baselineFile = join(dataDir, 'baseline.json');
const baseline = () => JSON.parse(readFileSync(baselineFile, 'utf8'));
const byKey = (b, key) => b.files.find(f => f.key === key);
const run = (tool,args,who=exec) => tools.get('nexus_safety_'+tool).execute(args,who);
const confirmed = async (tool,args) => { const preview=await run(tool,args);return preview.needsConfirmation ? run(tool,{...args,confirm:preview.confirm}) : preview; };
ok('读取状态和自检不写盘', !existsSync(dataDir) && (await run('check',{})).checks && !existsSync(dataDir));
ok('普通会话和身份缺失拒绝写入',!(await run('snap',{},{})).ok && !(await run('baseline',{}, {session:{id:'other'}})).ok && !existsSync(dataDir));
const preview=await run('baseline',{});
ok('全量基线需再次确认；跨会话 token 无效',preview.needsConfirmation && !(await run('baseline',{confirm:preview.confirm},{})).ok && !existsSync(dataDir));
const first=await run('baseline',{confirm:preview.confirm}); ok('显式确认首份基线',first.ok,JSON.stringify(first));
const base = baseline();
const snap = await tools.get('nexus_safety_snap').execute({ label: 'pkg-B', files: ['profile.package'] }, exec);
const onlyA = await tools.get('nexus_safety_snap').execute({ label: 'patch-A', files: [patchPath] }, exec);
ok('两个真实单文件快照，分别用实际 key 与路径选择', snap.ok && onlyA.ok && snap.files.length === 1 && onlyA.files.length === 1 && snap.files[0].key === 'profile.package' && onlyA.files[0].key === 'profile.patch');
const audit = readFileSync(join(HOME, 'safety-guard', 'profiles', 'desktop', 'audit.log'), 'utf8');
ok('SNAP 审计记录 sha256', /"kind":"SNAP"/.test(audit) && /"entries":\[/.test(audit) && /"sha256":"[0-9a-f]{64}"/.test(audit), audit.split('\n').filter((l) => l.includes('SNAP')).slice(-1)[0]);

// 同时修改 A、B；接受 A 既不能抹掉 B 的旧哈希，也不能偷偷接受 B 的包信息。
const original = readFileSync(pkgPath, 'utf8');
const nextPkg = JSON.parse(original);
nextPkg.dependencies.x = '1'; nextPkg.dsh.profile.bundles.push('@deepseek-ai/fixture');
writeFileSync(pkgPath, JSON.stringify(nextPkg));
writeFileSync(patchPath, '- id: isolated-test\n  name: fixture\n');
const verify = args => args.accept ? confirmed('verify',args) : run('verify',args);
const diff = await verify({ state: onlyA.state });
ok('safety verify 只报告所选 A', diff.ok === false && diff.changed.length === 1 && diff.changed[0].key === 'profile.patch');
const accepted = await verify({ state: onlyA.state, accept: true, note: 'regression' });
const merged = baseline();
ok('接受 A 后全量表仍完整，含只监测/热文件', accepted.ok && accepted.accepted && accepted.baselineFiles === base.files.length && merged.files.length > snap.files.length && merged.files.some(f => f.hot));
ok('只有 A 的哈希更新，未选行逐字段不变', byKey(merged, 'profile.patch').sha256 === diff.items[0].after && JSON.stringify(merged.files.filter(f => f.key !== 'profile.patch')) === JSON.stringify(base.files.filter(f => f.key !== 'profile.patch')));
ok('未选包保留全部旧包信息', JSON.stringify(merged.pkg) === JSON.stringify(base.pkg));
const current = (await tools.get('nexus_safety_status').execute({}, {})).status.changes.items;
ok('全量比较 A 已一致、B 仍显示 changed 及原有 pending 证据', current.find(f => f.key === 'profile.patch').status === 'unchanged' && current.find(f => f.key === 'profile.package').status === 'changed' && current.find(f => f.key === 'profile.package').verdict === 'pending');
const declare = JSON.parse(accepted.declare.slice('DECLARE '.length));
const record = readFileSync(join(dataDir, 'audit.log'), 'utf8').trim().split(/\r?\n/).map(x => JSON.parse(x)).filter(x => x.kind === 'ACCEPT').pop();
ok('审计和 DECLARE 只声明 A，不宣称全量校验', declare.files === 1 && declare.first === patchPath && record.files.join(',') === 'profile.patch' && record.entries.length === 1 && record.entries[0].sha256 === declare.sha256);

const pkgAccepted = await verify({ state: snap.state, accept: true });
ok('显式接受 B 后才更新包信息、哈希', pkgAccepted.ok && baseline().pkg.deps.includes('x') && baseline().pkg.bundles.includes('@deepseek-ai/fixture') && byKey(baseline(), 'profile.package').sha256 !== byKey(base, 'profile.package').sha256);
const saved = readFileSync(baselineFile, 'utf8'), invalid = JSON.parse(readFileSync(onlyA.state, 'utf8'));
invalid.files[0].path = pkgPath;
writeFileSync(onlyA.state, JSON.stringify(invalid));
ok('错配 key/path 被拒，不写基线', !(await verify({ state: onlyA.state, accept: true })).ok && readFileSync(baselineFile, 'utf8') === saved);
const incomplete = JSON.parse(saved); incomplete.files = incomplete.files.filter(f => !f.hot);
writeFileSync(baselineFile, JSON.stringify(incomplete));
ok('旧基线缺行拒绝子集接受，不把未验证现状补作基线', !(await verify({ state: snap.state, accept: true })).ok && readFileSync(baselineFile, 'utf8') === JSON.stringify(incomplete));

// Offline restore: dry-run should show the diff, --apply should write the snapshot back.
const script = join(PKG, 'tools', 'restore.mjs');
const env = { ...process.env, DSH_HOME: HOME, DSH_PROFILE_DIR: PROFILE };
const dry = execFileSync(process.execPath, [script, '--home', HOME, '--profile', 'desktop', '--state', snap.state], { encoding: 'utf8', env });
ok('restore 默认只预览', /待恢复文件/.test(dry) && /--apply/.test(dry), dry.slice(0, 200));
let refused=false;try{execFileSync(process.execPath,[script,'--home',HOME,'--profile','desktop','--state',snap.state,'--apply'],{env,stdio:'pipe'})}catch(e){refused=e.status===2};ok('仅 --apply 不写配置，拒绝未确认恢复',refused&&readFileSync(pkgPath,'utf8')!==original);
const digest=dry.match(/确认摘要: ([a-f0-9]{64})/)[1];
const applied = execFileSync(process.execPath, [script, '--home', HOME, '--profile', 'desktop', '--state', snap.state, '--apply','--confirm',digest], { encoding: 'utf8', env });
ok('restore --apply 写回快照', /"ok":\s*true/.test(applied) && readFileSync(pkgPath, 'utf8') === original, applied.slice(-300));

// A stale decision must not silently adopt different bytes; a restore requiring deletion never says success.
const priorBytes=readFileSync(baselineFile), bp=await run('baseline',{label:'before-change'});
writeFileSync(patchPath,'[]\n');const changedPreview=await run('baseline',{label:'before-change',confirm:bp.confirm});
ok('基线确认不接受预览后发生的新变化',changedPreview.needsConfirmation && readFileSync(baselineFile).equals(priorBytes));
const addedFile=join(HOME,'AGENTS.md'), absent=await run('snap',{files:['global.agents'],label:'absent'});writeFileSync(addedFile,'new data');
const acmd=[script,'--home',HOME,'--profile','desktop','--state',absent.state];const adry=execFileSync(process.execPath,acmd,{encoding:'utf8',env});
let retained=false;try{execFileSync(process.execPath,[...acmd,'--apply','--confirm',adry.match(/确认摘要: ([a-f0-9]{64})/)[1]],{encoding:'utf8',env,stdio:'pipe'})}catch(e){retained=e.status===1 && /requires deletion/.test(e.stdout);}
ok('还原若要删除后来创建的文件则整体拒绝，不报伪成功',retained && readFileSync(addedFile,'utf8')==='new data');
rmSync(TMP, { recursive: true, force: true });
console.log(`\nsafety: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
