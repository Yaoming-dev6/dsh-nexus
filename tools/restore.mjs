// Offline restore helper for Nexus safety snapshots.
// Run only while DSH is stopped. Default is a dry-run; pass --apply to write.
import path from 'node:path';
import os from 'node:os';
import * as core from '../lib/safety/core.js';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const home = arg('--home', process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
const profileArg = arg('--profile', process.env.DSH_PROFILE_DIR || '');
const profileDir = profileArg && path.isAbsolute(profileArg) ? profileArg : core.profileDirOf(home, profileArg || 'desktop');
const profileName = path.basename(profileDir);
const state = arg('--state', '') || (core.latestState(home, profileName) || {}).statePath;
const apply = process.argv.includes('--apply');
if (!state) {
  console.error('没有可用的 state：先运行 nexus_safety_snap，或传 --state <state.json>');
  process.exit(1);
}
if (!core.samePath(profileDir,core.profileDirOf(path.resolve(home),core.profileId(profileName)))) throw new Error('拒绝不属于给定 home/profiles 的目录。');
const files = core.criticalFiles({ home, profile: profileDir });
const opts = { home, profile: profileName, files };
const preview = core.verifyState(state, opts);
if (preview.error) {
  console.error('校验失败：' + preview.error);
  process.exit(1);
}
if (preview.ok) {
  console.log('当前内容与快照一致，不需要恢复：' + state);
  process.exit(0);
}
console.log('待恢复文件：');
for (const item of preview.changed || []) console.log('  - ' + item.path + '（' + item.status + '，' + item.delta + ' B）');
const digest = core.sha256(JSON.stringify([path.resolve(home),profileName,path.resolve(state),preview.items]));
console.log('确认摘要: '+digest+'。将写回上述存在于快照的配置；先退出 DSH。现有内容另存 .rollback-bad-*，多文件非事务。已生效的外部影响这一步退不回去。');
if (!apply || !arg('--state') || arg('--confirm') !== digest) {
  console.log('只预览，不写回。核对后显式指定 --state、--apply 和 --confirm '+digest);
  process.exit(apply ? 2 : 0);
}
const result = core.restoreState(state, {...opts, expectedItems:preview.items});
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
