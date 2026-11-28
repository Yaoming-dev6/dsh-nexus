// 配置：一份 nexus.config.json 管四块开关与参数。
//
// 三条配置纪律（kit P0-④）：
//   ① 文件不存在 = 用默认值照常工作（装完就能跑，不用先写配置）
//   ② 坏 JSON   = 不崩，记 error，用默认值，并在状态里明说
//   ③ 坏字段   = 逐字段降级到默认值 + warning，不拒绝加载
//
// 一个配置插件不该把别人的 DSH 搞挂。所以这里没有任何 throw。
import { existsSync, readFileSync, realpathSync, readdirSync, lstatSync } from 'node:fs';
import { isAbsolute, join, resolve, relative, sep, dirname } from 'node:path';
import { legacyBudget, normalizeProviders } from './provider.js';
import { atomicWrite, ownedFile, safeDirectory, recordFailure } from './io.js';
import { homedir } from 'node:os';

export const DEFAULTS = {
  configVersion: 1,
  enabled: true,
  providers: {},
  memoryRoot: '',                       // 空 = 自动落到 <会话cwd>/.nexus/memory
  memory: {
    enabled: true,
    shared: true,                         // 记忆是否跨会话共享（C1 组要求；默认 true）
    anchorsTokenBudget: 400,
    extract: { maxMsPerStep: 10, minScore: 3 },
    budget: {
      // Provider defaults live in provider.js; old budget fields are optional overrides.
      cooldownMinutes: 30,
      maxPerDay: 4,
      enabled: true,
    },
    buffer: { expireDays: 14, maxRecords: 2000, maxBytes: 20971520 },
  },
  delegate: {
    enabled: true,
    maxConcurrent: 3,
    queueLimit: 20,
    timeoutMinutes: 15,
    autoRetry: 0,
    autoRetryDelayMs: 3000,
    notifyMode: 'off',
    notifyHub: true,
    receiptMode: 'task',          // task = 回执落成任务卡（入 inbox + 推给中枢）；message = 只推一句话；off = 只落盘             // true = 派单方是中枢时，回执默认推回中枢（普通闲聊不推）
    reconcileStaleMinutes: 30,   // 未决任务目标会话空闲超过该时长 → 定向派单时可自动释放目标锁
    receiptMidTurn: true,        // true = 中枢正在跑回合时回执卡按 next-step 即时投递；false = 回到等回合结束的 followup
    dispatch: 'advisory',        // 有效默认值：配置文件不写这个键时由 deriveDispatchMode 推导（否则无法区分「没设」与「显式 advisory」）
    forceDispatch: false,        // 旧键，已 deprecated：true 时派单语义降级为 legacy（仍强制，但状态里标 deprecated）
    inheritPermissions: true,   // true = 新建子对话继承中枢的 sandbox 模式（读取/写入权限）
    inheritPermissionsOnTarget: false, // 定向到既有对话时默认不改它的持久权限；需要时显式开启
    allowNativeOnHub: false,    // false = 中枢只能用 subagent_delegate；true 才允许原生 subagent/workflow
    resultChars: 6000,
    dataDir: '',                // 空 = <profile>/subagent-delegate
    // 当前 GPT 模型适配：不填则继承派单会话自己的模型。
    // 例：openai-codex / gpt-6.2-sol 或 gpt-6.2-astra，reasoningEffort 可为 high/max 等。
    defaultProvider: '',
    defaultModel: '',
    defaultReasoningEffort: '',
  },
  safety: { enabled: true, guardMode: 'warn' },
  panel: { enabled: true },
  ledger: { enabled: true, spinningWindow: 5, spinningRepeat: 3 },
};

const NUM = (v, fb, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(min, Math.min(max, n));
};
const BOOL = (v, fb) => (typeof v === 'boolean' ? v : fb);
const pickNum = (v, fb, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : fb; };
const STR = (v, fb) => (typeof v === 'string' ? v : fb);

function routeError(d={}) {
  const p=String(d.defaultProvider??'').trim(), m=String(d.defaultModel??'').trim(), e=String(d.defaultReasoningEffort??'').trim();
  if(p==='deepseek-account')return '禁止将私人 deepseek-account 设为默认路由。';
  if(Boolean(p)!==Boolean(m) || (e && !m))return '默认 provider/model 必须成对填写；默认 effort 需要完整路由。';
  return null;
}

function pickEnum(v, fb, allowed) {
  return allowed.includes(v) ? v : fb;
}

/** 枚举字段：非法值回默认值，并留一条 warning（pickEnum 的告警版）。 */
function enumWithWarning(v, fb, allowed, path, warnings) {
  if (v === undefined) return fb;
  if (allowed.includes(v)) return v;
  warnings.push(`${path} 只能是 ${allowed.join('|')}，已回默认值 ${fb}`);
  return fb;
}

/** 逐字段降级：坏值回默认，并记 warning；绝不抛。 */
export function normalize(raw) {
  const warnings = [];
  const d = DEFAULTS;
  const src = raw && typeof raw === 'object' ? raw : {};
  if (raw !== undefined && (raw === null || typeof raw !== 'object')) warnings.push('配置根不是对象，已用默认值');

  const str = (v, fb, path) => {
    if (v === undefined) return fb;
    const out = STR(v, fb);
    if (out === fb && v !== fb) warnings.push(`${path} 类型不对，已回默认值`);
    return out;
  };
  const num = (v, fb, min, max, path) => {
    if (v === undefined) return fb;
    const out = NUM(v, fb, min, max);
    if (out !== Number(v)) warnings.push(`${path} 越界或非法，已收敛到 ${out}`);
    return out;
  };
  const bool = (v, fb, path) => {
    if (v === undefined) return fb;
    if (typeof v !== 'boolean') warnings.push(`${path} 不是布尔，已回默认值`);
    return BOOL(v, fb);
  };

  const memory = src.memory && typeof src.memory === 'object' ? src.memory : {};
  const budget = memory.budget && typeof memory.budget === 'object' ? memory.budget : {};
  const buffer = memory.buffer && typeof memory.buffer === 'object' ? memory.buffer : {};
  const extract = memory.extract && typeof memory.extract === 'object' ? memory.extract : {};
  const delegate = src.delegate && typeof src.delegate === 'object' ? src.delegate : {};
  const safety = src.safety && typeof src.safety === 'object' ? src.safety : {};
  const panel = src.panel && typeof src.panel === 'object' ? src.panel : {};
  const ledger = src.ledger && typeof src.ledger === 'object' ? src.ledger : {};

  return {
    value: {
      enabled: src.enabled === undefined ? true : bool(src.enabled,false,'enabled'),
      providers: normalizeProviders(src.providers,warnings),
      configVersion: num(src.configVersion, d.configVersion, 1, 999, 'configVersion'),
      memoryRoot: str(src.memoryRoot, d.memoryRoot, 'memoryRoot'),
      memory: {
        enabled: bool(memory.enabled, d.memory.enabled, 'memory.enabled'),
        shared: bool(memory.shared, d.memory.shared, 'memory.shared'),
        anchorsTokenBudget: num(memory.anchorsTokenBudget, d.memory.anchorsTokenBudget, 100, 4000, 'memory.anchorsTokenBudget'),
        extract: {
          maxMsPerStep: num(extract.maxMsPerStep, d.memory.extract.maxMsPerStep, 1, 100, 'memory.extract.maxMsPerStep'),
          minScore: num(extract.minScore, d.memory.extract.minScore, 0, 10, 'memory.extract.minScore'),
        },
        budget: {
          enabled: bool(budget.enabled, d.memory.budget.enabled, 'memory.budget.enabled'),
          ...(budget.thresholdRatio === undefined ? {} : {thresholdRatio: num(budget.thresholdRatio, legacyBudget.thresholdRatio, 0.1, 0.99, 'memory.budget.thresholdRatio')}),
          ...(budget.compactRatio === undefined ? {} : {compactRatio: num(budget.compactRatio, legacyBudget.compactRatio, 0.2, 0.99, 'memory.budget.compactRatio')}),
          ...(budget.reservedCompletionTokens === undefined ? {} : {reservedCompletionTokens: num(budget.reservedCompletionTokens, legacyBudget.reservedCompletionTokens, 0, 2_000_000, 'memory.budget.reservedCompletionTokens')}),
          ...(budget.headroomTokens === undefined ? {} : {headroomTokens: num(budget.headroomTokens, legacyBudget.headroomTokens, 0, 2_000_000, 'memory.budget.headroomTokens')}),
          cooldownMinutes: num(budget.cooldownMinutes, d.memory.budget.cooldownMinutes, 0, 1440, 'memory.budget.cooldownMinutes'),
          maxPerDay: num(budget.maxPerDay, d.memory.budget.maxPerDay, 0, 100, 'memory.budget.maxPerDay'),
        },
        buffer: {
          expireDays: num(buffer.expireDays, d.memory.buffer.expireDays, 1, 365, 'memory.buffer.expireDays'),
          maxRecords: num(buffer.maxRecords, d.memory.buffer.maxRecords, 100, 100000, 'memory.buffer.maxRecords'),
          maxBytes: num(buffer.maxBytes, d.memory.buffer.maxBytes, 1048576, 1 << 30, 'memory.buffer.maxBytes'),
        },
      },
      delegate: {
        enabled: bool(delegate.enabled, d.delegate.enabled, 'delegate.enabled'),
        maxConcurrent: num(delegate.maxConcurrent, d.delegate.maxConcurrent, 1, 8, 'delegate.maxConcurrent'),
        queueLimit: num(delegate.queueLimit, d.delegate.queueLimit, 1, 200, 'delegate.queueLimit'),
        timeoutMinutes: num(delegate.timeoutMinutes, d.delegate.timeoutMinutes, 1, 240, 'delegate.timeoutMinutes'),
        autoRetry: num(delegate.autoRetry, d.delegate.autoRetry, 0, 3, 'delegate.autoRetry'),
        autoRetryDelayMs: num(delegate.autoRetryDelayMs, d.delegate.autoRetryDelayMs, 500, 60000, 'delegate.autoRetryDelayMs'),
        notifyMode: pickEnum(delegate.notifyMode, d.delegate.notifyMode, ['off', 'inject', 'failures', 'followup']),
        notifyHub: bool(delegate.notifyHub, d.delegate.notifyHub, 'delegate.notifyHub'),
        receiptMode: pickEnum(delegate.receiptMode, d.delegate.receiptMode, ['task', 'message', 'off']),
        reconcileStaleMinutes: pickNum(delegate.reconcileStaleMinutes, d.delegate.reconcileStaleMinutes, 1, 1440),
        receiptMidTurn: bool(delegate.receiptMidTurn, d.delegate.receiptMidTurn, 'delegate.receiptMidTurn'),
        // 只回写用户显式写过的值：缺省时不落键，deriveDispatchMode 才能看出「没设」而按 forceDispatch 推导。
        ...(delegate.dispatch === undefined ? {} : { dispatch: enumWithWarning(delegate.dispatch, d.delegate.dispatch, ['advisory', 'enforced'], 'delegate.dispatch', warnings) }),
        forceDispatch: bool(delegate.forceDispatch, d.delegate.forceDispatch, 'delegate.forceDispatch'),
        inheritPermissions: bool(delegate.inheritPermissions, d.delegate.inheritPermissions, 'delegate.inheritPermissions'),
        inheritPermissionsOnTarget: bool(delegate.inheritPermissionsOnTarget, d.delegate.inheritPermissionsOnTarget, 'delegate.inheritPermissionsOnTarget'),
        allowNativeOnHub: bool(delegate.allowNativeOnHub, d.delegate.allowNativeOnHub, 'delegate.allowNativeOnHub'),
        resultChars: num(delegate.resultChars, d.delegate.resultChars, 100, 40000, 'delegate.resultChars'),
        dataDir: str(delegate.dataDir, d.delegate.dataDir, 'delegate.dataDir'),
        defaultProvider: str(delegate.defaultProvider, d.delegate.defaultProvider, 'delegate.defaultProvider'),
        defaultModel: str(delegate.defaultModel, d.delegate.defaultModel, 'delegate.defaultModel'),
        defaultReasoningEffort: str(delegate.defaultReasoningEffort, d.delegate.defaultReasoningEffort, 'delegate.defaultReasoningEffort'),
      },
      safety: {
        enabled: bool(safety.enabled, d.safety.enabled, 'safety.enabled'),
        guardMode: pickEnum(safety.guardMode, d.safety.guardMode, ['warn', 'block']),
      },
      panel: { enabled: bool(panel.enabled, d.panel.enabled, 'panel.enabled') },
      ledger: {
        enabled: bool(ledger.enabled, d.ledger.enabled, 'ledger.enabled'),
        spinningWindow: num(ledger.spinningWindow, d.ledger.spinningWindow, 3, 20, 'ledger.spinningWindow'),
        spinningRepeat: num(ledger.spinningRepeat, d.ledger.spinningRepeat, 1, 10, 'ledger.spinningRepeat'),
      },
    },
    warnings,
  };
}

const profileRoot = dir => resolve(dir || process.env.DSH_PROFILE_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop'));
// Custom locations are installation/admin settings, not paths supplied by a session.
const reservedPath=/^(?:\.|node_modules$|local-plugin-packages$|(?:package(?:-lock)?|settings?|config|workspace[s]?|session[s]?|schedule[s]?|credentials?|secrets?|auth|state|manifest|tsconfig)(?:[.-]|$)|cordis(?:[.-]|$)|nexus-(?:hubs|plans|session-modes|ledger|safety|memory)(?:[.-]|$)|safety-guard$)/i;
function descendants(base,file) {
  const rel=relative(base,file);if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw new Error('自定义路径须位于本 profile 的独立位置；不会读取外部旧目录。');
  const parts=rel.split(sep);
  if(parts.some(p=>reservedPath.test(p)||/[:<>|?*\x00-\x1f]|[. ]$/.test(p)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))throw new Error('不能把宿主系统目录或文件用作 Nexus 数据位置。');
  return parts;
}
export function configPath(profileDir, configFile = '') {
  const base=profileRoot(profileDir), file=resolve(base, configFile?.trim() || 'nexus.config.json');
  const parts=descendants(base,file);
  if(!/\.json$/i.test(file) || parts.some(p=>p.toLowerCase()==='subagent-delegate'))throw new Error('configFile 须为 profile 内独立的 Nexus JSON 配置。');
  return ownedFile(base,file);
}
function dataRoot(profileDir,custom) {
  const base=profileRoot(profileDir),dir=resolve(base,custom||'subagent-delegate');descendants(base,dir);safeDirectory(dir);
  if(custom && existsSync(dir)){
    const items=readdirSync(dir,{withFileTypes:true});
    if(items.some(e=>!['tasks','receipts'].includes(e.name)||!e.isDirectory()||e.isSymbolicLink()))throw new Error('delegate.dataDir 不是独立的 Nexus 委派目录；不会混用已有数据。');
    for(const e of items)safeDirectory(join(dir,e.name));
  }
  return custom?dir:'';
}
function readObject(path,custom=false){
  if(lstatSync(path).size>1048576)throw new Error('配置文件过大。');
  const raw=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  if(!raw || typeof raw!=='object' || Array.isArray(raw))throw new Error('配置根不是对象。');
  if(custom && !['configVersion','memory','delegate','safety','panel','ledger','memoryRoot','providers'].some(k=>Object.hasOwn(raw,k)))throw new Error('现有自定义 JSON 无可识别的 Nexus 配置字段；不会覆盖其它数据。');
  return raw;
}

/**
 * 读配置：文件缺失/坏 JSON 都退回默认值，并带上 error 说明给状态工具显示。
 * @returns {{ value: object, warnings: string[], error: string|null, exists: boolean, path: string }}
 */
export function loadConfig(profileDir, configFile = '') {
  let path, exists=false;
  try {
    path=configPath(profileDir,configFile);exists=existsSync(path);
    const raw=exists?readObject(path,!!configFile && relative(profileRoot(profileDir),path)!=='nexus.config.json'):undefined;
    const {value,warnings}=normalize(raw);
    value.delegate.dataDir=dataRoot(profileDir,value.delegate.dataDir);
    return {value,warnings,error:null,exists,path,...(!exists?{note:'配置文件不存在，使用默认值'}:{})};
  } catch(err) {
    const {value,warnings}=normalize(undefined);value.enabled=false;value.delegate.enabled=false;
    // Preserve the old registered diagnostics on a parse error only. Mode remains
    // closed; a rejected location never falls through to a different task store.
    if(err instanceof SyntaxError)try{dataRoot(profileDir,'');value.delegate.enabled=true;}catch{}
    const why=err instanceof SyntaxError?'配置解析失败':'配置读取/路径验证失败';
    return {value,warnings,error:`${why}（${String(err.message||err).slice(0,160)}）；本次按普通模式，原配置未改动。`,exists,path:path||join(profileRoot(profileDir),'nexus.config.json')};
  }
}

/** 原子写配置（面板⑤区保存用）：临时文件 + rename，不留半截 JSON。 */
export { routeError };
export function saveConfig(patch, profileDir, configFile = '') {
  try {return saveCheckedConfig(patch,profileDir,configFile);}
  catch(e){recordFailure({step:'config.save',input:'profile Nexus configuration',error:e instanceof SyntaxError?'Invalid JSON (original retained)':e,impact:'配置未更新；原字节未覆盖。',next:'核对 profile、自定义存储根、JSON、权限和可用空间后再保存。'});throw e;}
}
function saveCheckedConfig(patch, profileDir, configFile) {
  const path = configPath(profileDir, configFile);
  const base=existsSync(path)?readObject(path,!!configFile && relative(profileRoot(profileDir),path)!=='nexus.config.json'):{};
  if (Object.hasOwn(patch??{},'memoryRoot') && patch.memoryRoot!==(base.memoryRoot??'') || Object.hasOwn(patch?.delegate??{},'dataDir') && patch.delegate.dataDir!==(base.delegate?.dataDir??''))throw new Error('会话不能更改存储根：须由 profile 管理员离线预配。');
  dataRoot(profileDir,base.delegate?.dataDir);
  const merged = mergeDeep(base, patch || {});
  const { value } = normalize(merged);
  const invalid=routeError(value.delegate);
  if(invalid)throw new Error(invalid);
  // 保留用户自己的扩展字段：known 字段用 normalize 后的值覆盖，未知字段原样留下。
  const out = mergeDeep(merged, value);
  atomicWrite(path,JSON.stringify(out,null,2),{root:dirname(path)});
  return { path, value: out };
}

function mergeDeep(base, patch) {
  const out = { ...(base && typeof base === 'object' ? base : {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (['__proto__','constructor','prototype'].includes(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = mergeDeep(out[k], v);
    else out[k] = v;
  }
  return out;
}

/** No cwd means no write, never an implicit profile-wide shared store. */
export function resolveMemoryRoot(config, sessionCwd) {
  const fail=reason=>({root:'',source:'none',reason});
  if(typeof sessionCwd!=='string' || !isAbsolute(sessionCwd))return fail('no-absolute-session-cwd');
  try {
    const cwd=realpathSync(sessionCwd);if(!lstatSync(cwd).isDirectory())return fail('invalid-session-cwd');
    const custom=config?.memoryRoot?.trim(),root=resolve(cwd,custom||'.nexus/memory'),rel=relative(cwd,root);
    if(!rel || rel==='..' || rel.startsWith('..'+sep) || isAbsolute(rel))return fail('memory-root-outside-session-cwd');
    let cur=cwd;for(const part of rel.split(sep)){cur=join(cur,part);const st=lstatSync(cur,{throwIfNoEntry:false});if(!st)break;if(st.isSymbolicLink() || !st.isDirectory())return fail('unsafe-memory-root');}
    return {root,source:custom?'config':'cwd'};
  } catch {return fail('unverifiable-session-cwd');}
}
