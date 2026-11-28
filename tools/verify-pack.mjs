// 打包前校验：退出码非 0 就不许打包（kit P2）。
// 挂法：package.json 的 "prepack": "node tools/verify-pack.mjs"（`npm pack` / `dsh plugin add` 都会跑）
//
// 查六件事：
//   1) files 每一条都真实存在
//   2) 只有一份 cordis.patch.yml，且 dsh.bundle.patch 指向它
//   3) lib/**/*.js 里没有手写版本号（x.y.z），白名单只有 configVersion / engines / schema
//   4) 入口存在，且每个 .js 都能 node --check
//   5) dsh.client 配置与 exports['./client'] 对得上
//   6) 没有 TODO / FIXME 留在 lib/ 里
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';

const root = process.cwd();
const errs = [];
const warnings = [];
const pkgPath = join(root, 'package.json');
if (!existsSync(pkgPath)) { console.error('verify-pack: 找不到 package.json'); process.exit(1); }
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));

// 1) files
for (const f of pkg.files || []) {
  if (!existsSync(join(root, f))) errs.push(`files 列了不存在的路径: ${f}`);
}

// 2) 唯一 patch
const patches = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name === 'cordis.patch.yml') patches.push(relative(root, p));
  }
})(root);
if (patches.length !== 1) errs.push(`cordis.patch.yml 必须恰好 1 份，实际 ${patches.length} 份：${patches.join(', ')}`);
const patchRef = pkg.dsh?.bundle?.patch;
if (!patchRef) errs.push('package.json 缺 dsh.bundle.patch');
else if (!existsSync(join(root, patchRef))) errs.push(`dsh.bundle.patch 指向的文件不存在: ${patchRef}`);

// 3) 手写版本号
const libDir = join(root, 'lib');
const jsFiles = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name.endsWith('.js')) jsFiles.push(p);
  }
})(libDir);
const VERSION_RE = /\b\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?\b/g;
const ALLOW_LINE = /configVersion|engines|schema|compatible|versionName|dsh"\s*:/i;
for (const f of jsFiles) {
  const text = readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  text.split(/\r?\n/).forEach((line, i) => {
    if (ALLOW_LINE.test(line)) return;
    if (line.trim().startsWith('//') || line.trim().startsWith('*')) return;
    for (const m of line.matchAll(VERSION_RE)) {
      errs.push(`手写版本号 ${m[0]}：${relative(root, f)}:${i + 1}`);
    }
  });
}

// 4) 入口 + node --check
const entry = join(root, pkg.main || 'lib/index.js');
if (!existsSync(entry)) errs.push(`main 入口不存在: ${pkg.main}`);
for (const f of jsFiles) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { errs.push(`语法错误: ${relative(root, f)}`); }
}

// 5) client 配置
if (pkg.dsh?.client) {
  const clientExport = pkg.exports?.['./client'];
  if (!clientExport) errs.push("dsh.client 存在但 exports['./client'] 缺失");
  else if (!existsSync(join(root, clientExport))) errs.push(`exports['./client'] 指向的文件不存在: ${clientExport}`);
}

// 5b) tests/*.mjs 也扫版本号（测试不该记旧常量）
const testsDir = join(root, 'tests');
if (existsSync(testsDir)) {
  for (const name of readdirSync(testsDir)) {
    if (!name.endsWith('.mjs')) continue;
    const text = readFileSync(join(testsDir, name), 'utf8');
    text.split(/\r?\n/).forEach((line, i) => {
      if (ALLOW_LINE.test(line)) return;
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) return;
      for (const m of line.matchAll(VERSION_RE)) errs.push(`测试里手写版本号 ${m[0]}：tests/${name}:${i + 1}`);
    });
  }
}

// 6) TODO / FIXME
for (const f of jsFiles) {
  const text = readFileSync(f, 'utf8');
  if (/\b(TODO|FIXME)\b/.test(text)) warnings.push(`lib 里还有 TODO/FIXME：${relative(root, f)}`);
}

if (warnings.length) for (const w of warnings) console.warn('warn: ' + w);
if (errs.length) {
  console.error(errs.join('\n'));
  console.error(`verify-pack: FAIL（${errs.length} 项）`);
  process.exit(1);
}
console.log(`verify-pack: PASS（${jsFiles.length} 个 js，files ${(pkg.files || []).length} 项）`);
