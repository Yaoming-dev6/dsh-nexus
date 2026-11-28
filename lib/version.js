// 版本号唯一来源：只读 package.json，别的地方一律 import 这里。
// （kit P0-3：lib/**/*.js 里 0 处手写版本号）
//
// P2-7：VERSION 曾是模块级常量 —— 升级包后不重启 DSH 就永远显示旧版本。
// 现在 getVersion() 每次（最多 1s 缓存）重读 package.json；VERSION 只是首次值，
// 为老调用点保留，状态展示一律用 getVersion()。
//
// P2-8：client.js 的产物身份无法写进宿主契约（__ModuleLoader__.load({id}) 只有 id，
// 浏览器按 id 复用已加载工厂），所以这里给出 getClientRev()：client.js 内容 sha256 前 8 位。
// 它对「服务端已升级、页面还是旧 bundle」这种不一致是可核对的指纹。
// 改 client.js 后必须重启 DSH 才会生效（面板「关于」里的 client 版本可对照 nexus_status）。
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const packageFile = join(here, '..', 'package.json');
export const clientFile = join(here, '..', 'client.js');
const CACHE_MS = 1000;

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

const versions = new Map();
/** 读 package.json 的 version；同一文件 1s 内复用。升级后不重启也能读到新版本。 */
export function getVersion(file = packageFile) {
  const now = Date.now();
  const hit = versions.get(file);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const pkg = readJson(file);
  const value = String(pkg?.version || 'unknown-version');
  versions.set(file, { at: now, value });
  return value;
}

const revs = new Map();
/**
 * 客户端产物版本：client.js 内容 sha256 前 8 位。读不到（文件缺失/不可读）返回 ''。
 * 按 (size, mtime) 缓存；改文件后立即变化，不需要等 1s。
 */
export function getClientRev(file = clientFile) {
  let key;
  try {
    const st = statSync(file);
    if (!st.isFile()) return '';
    key = st.size + ':' + st.mtimeMs;
  } catch {
    return '';
  }
  const hit = revs.get(file);
  if (hit && hit.key === key) return hit.rev;
  try {
    const rev = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 8);
    revs.set(file, { key, rev });
    return rev;
  } catch {
    return '';
  }
}

/** 首次加载时的版本；运行期要新值请用 getVersion()。 */
export const VERSION = getVersion();
export const NAME = String(readJson(packageFile)?.name || 'dsh-nexus');
