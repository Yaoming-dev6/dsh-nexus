// On-demand safety tools: no startup baseline, probes, timers or profile mutations.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { recordFailure } from '../io.js'
import * as core from './core.js'

export const name = 'dsh-safety-guard'
export const inject = ['tools']
export { core }

const PLUGIN_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULTS = {

  profileName: 'auto', // 自动探测当前 profile；也可显式写 profiles 下的目录名
  guardMode: 'off', // non-ordinary sessions only; warn | block | off
}
const textBlock = (s) => [{ type: 'text', text: String(s) }]

export function apply(ctx, config) {
  try { return mountSafety(ctx, config) } catch (err) {
    try { ctx.logger?.warn('[safety] 插件未启动：' + String(err.message || err)) } catch {}
  }
}

function mountSafety(ctx, config) {
  const cfg = Object.assign({}, DEFAULTS, config || {})
  if (!['warn','off','block'].includes(cfg.guardMode)) cfg.guardMode = 'off'
  const home = path.resolve(core.dshHome())
  const currentProfile = ctx.get?.('profileContext')?.dir || process.env.DSH_PROFILE_DIR
  const profileName = core.profileId(!cfg.profileName || cfg.profileName === 'auto' ? (currentProfile && path.isAbsolute(currentProfile) ? path.basename(currentProfile) : core.detectProfileName(home)) : cfg.profileName)
  const profileDir = core.profileDirOf(home, profileName)
  const dataDir = core.dataDir(home, profileName)
  const baselinePath = path.join(dataDir, 'baseline.json')
  const intentPath = path.join(dataDir, 'intent.json')
  const gateDir = path.join(home, 'patch-guard', 'gate')

  const sessionOf = exec => exec?.agent?.session || exec?.session
  const enabled = session => { try { return !!session?.id && (cfg.isEnabled ? cfg.isEnabled(session) === true : ctx.get('nexusSessionMode')?.get(session)?.enabled === true) } catch { return false } }
  // 确认票：按 session → { `action:digest` → ticket } 多槽存放，不互相覆盖。
  // 参数做稳定序列化（键排序），避免 {label,note} 与 {note,label} 被判成两次不同预览。
  const tickets = new WeakMap()
  const orphanTickets = new Map() // 极少数拿不到 session 对象的调用；写入路径本身已要求可核实会话
  const TICKET_TTL_MS = 120000
  const MAX_TICKETS = 32
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonical(value[key])
      return out
    }
    return value
  }
  function canonicalTargets(targets) {
    // targets 是「要覆盖哪些文件」的集合，顺序不参与语义；排序后顺序变化也不会失配。
    return (Array.isArray(targets) ? targets : []).map(canonical).sort((a, b) => {
      const x = JSON.stringify(a), y = JSON.stringify(b)
      return x < y ? -1 : x > y ? 1 : 0
    })
  }
  function ticketMap(session) {
    if (!session || (typeof session !== 'object' && typeof session !== 'function')) return orphanTickets
    let map = tickets.get(session)
    if (!map) { map = new Map(); tickets.set(session, map) }
    return map
  }
  function pruneTickets(map) {
    const now = Date.now()
    for (const [key, t] of map) if (!(t.expires >= now)) map.delete(key)
    if (map.size > MAX_TICKETS) {
      const oldest = [...map.entries()].sort((a, b) => a[1].expires - b[1].expires)
      for (const [key] of oldest.slice(0, map.size - MAX_TICKETS)) map.delete(key)
    }
  }
  const stale = (error, targets) => ({ ok: false, needsConfirmation: true, error, confirm: '', targets: Array.isArray(targets) ? targets : [] })
  function confirm(session, action, args, targets, baselineDigest) {
    const {confirm: supplied, ...params} = args
    const digest = core.sha256(JSON.stringify([action, canonical(params), canonicalTargets(targets), baselineDigest]))
    const key = action + ':' + digest
    const map = ticketMap(session)
    if (supplied) {
      let hit = null
      for (const [k, t] of map) if (t.token === supplied) { hit = { key: k, ticket: t }; break }
      if (!hit) return stale('确认码无效或已被使用，请重新预览获取新确认码。', targets)
      if (!(hit.ticket.expires >= Date.now())) { map.delete(hit.key); return stale('确认已过期，请重新预览后再确认（确认码 2 分钟内有效）。', targets) }
      if (hit.key !== key) return stale('参数与预览时不一致（可能改了参数或受保护配置已变化），请重新预览后再确认。', targets)
      map.delete(hit.key) // 一次性票：成功即消费
      return null
    }
    pruneTickets(map)
    const error = `尚未写入。确认将更新 ${baselinePath}；不改宿主配置。原基线若存在会备份为 .previous（仅保留上一版；滚动审计删去的旧条目这一步退不回去）。请核对所列文件，2 分钟内带 confirm 重试。`
    // 同一 action + digest 重复预览时复用仍有效的票：刷新预览不能把刚发出的确认码变成废票。
    const prior = map.get(key)
    if (prior && prior.expires >= Date.now()) return {ok:false,needsConfirmation:true,error,confirm:prior.token,targets}
    const token = randomUUID()
    map.set(key, { token, digest, action, expires: Date.now() + TICKET_TTL_MS, at: Date.now() })
    pruneTickets(map)
    return {ok:false,needsConfirmation:true,error,confirm:token,targets}
  }
  function baselineDigest() { return fs.existsSync(baselinePath) ? core.fileFacts(baselinePath).sha256 : null }
  const st = {
    startedAt: Date.now(),
    lastError: null,
    lastStatus: null,
    lastSig: '',
    lastDriftSig: '',
    baseline: null,
    checkCache: { key: '', value: null },
    timer: null,
    guardBlocked: 0,
    guardWarned: 0,
    actions: 0,
    ticks: 0,
  }

  const files = () => core.criticalFiles({ home, profile: profileDir })
  const snapshotOpts = () => ({ home, profile: profileName, files: files() })
  const log = (msg) => { try { ctx.logger && ctx.logger.info && ctx.logger.info('[safety] ' + msg) } catch { /* ignore */ } }
  const audit = rec => core.appendAudit(home, rec, profileName)

  // ---------------- 基线
  function loadBaseline() {
    try {
      const r = core.readTextFile(baselinePath)
      if (!r.ok) return null
      const j = core.safeJson(r.text)
      if (!j.ok || !j.value || !Array.isArray(j.value.files)) return null
      return j.value
    } catch { return null }
  }

  function pkgBundles(verifiedSha) {
    const r = core.readTextFile(path.join(profileDir, 'package.json'))
    if (verifiedSha !== undefined && (!r.ok || core.sha256(Buffer.from(r.text)) !== verifiedSha)) throw new Error('校验后 package.json 已变化，请重新校验')
    const pkg = r.ok ? core.safeJson(r.text).value : null
    const b = pkg?.dsh?.profile?.bundles
    return { bundles: Array.isArray(b) ? b.map(String) : [], deps: Object.keys(pkg?.dependencies || {}), at: core.nowIso() }
  }

  function writeBaseline(label, note) {
    const manifest = core.buildManifest(files(), { reason: String(label || 'baseline'), note: String(note || '') })
    manifest.pkg = pkgBundles()
    return persistBaseline(manifest)
  }

  function persistBaseline(manifest) {
    if (fs.existsSync(baselinePath)) { const old = core.readTextFile(baselinePath); if (!old.ok) throw new Error('不能备份原基线'); core.atomicWrite(baselinePath+'.previous',old.text) }
    core.atomicWrite(baselinePath, JSON.stringify(manifest, null, 2))
    st.baseline = manifest
    return manifest
  }

  function ensureBaseline() {
    return loadBaseline() // missing is unknown; never adopt the disk silently
  }

  // ---------------- 状态计算
  function cacheKey() {
    const parts = []
    for (const f of files()) {
      try { const s = fs.statSync(f.path); parts.push(f.key + ':' + s.size + ':' + Math.round(s.mtimeMs)) } catch { parts.push(f.key + ':-') }
    }
    // Nexus 三件套各自发版：它们的 package.json 变了，自检缓存也得失效，否则面板一直报旧版本
    for (const spec of core.NEXUS_STACK) {
      try {
        const s = fs.statSync(path.join(profileDir, 'node_modules', spec.id, 'package.json'))
        parts.push(spec.id + ':' + s.size + ':' + Math.round(s.mtimeMs))
      } catch { parts.push(spec.id + ':-') }
    }
    return parts.join('|')
  }

  function checksFor(baseline) {
    const key = cacheKey()
    if (st.checkCache.key === key && st.checkCache.value) return st.checkCache.value
    const value = core.selfCheck({
      home, profile: profileDir, pluginDir: PLUGIN_DIR,
      requiredBundles: cfg.requiredBundles,
      baselinePkg: baseline && baseline.pkg ? baseline.pkg : null,
    })
    st.checkCache = { key, value }
    return value
  }

  function computeStatus(opts) {
    const baseline = ensureBaseline()
    const current = core.buildManifest(files(), {})
    const gate = core.readGateLog(home)
    const records = gate.records.concat(core.ownGateRecords(home, profileName))
    const changes = core.assessChanges({ baseline, current, records, pendingMs: core.PENDING_GRACE_MS })
    const checks = checksFor(baseline)
    const health = core.healthOf({ checks: checks.checks, changes, hasBaseline: !!baseline, lastError: st.lastError })
    const lastBackup = core.latestState(home, profileName) || core.latestGateBackup(gateDir)
    const lastGate = gate.records.length ? gate.records.reduce((a, b) => (b.atMs > (a && a.atMs || 0) ? b : a), null) : null
    st.lastStatus = {
      v: 1,
      tool: core.TOOL,
      version: core.VERSION,
      at: core.nowIso(),
      pid: process.pid,
      startedAt: st.startedAt,
      uptimeMs: Date.now() - st.startedAt,
      profileDir,
      dataDir,
      watchMs: null,
      health: { level: health.level, reasons: health.reasons },
      checks: { total: checks.total, passed: checks.passed, ok: checks.ok, failed: checks.failed },
      changes: {
        counts: changes.counts,
        hasUndeclared: changes.hasUndeclared,
        worstUndeclared: changes.worstUndeclared,
        undeclared: changes.undeclared.map((i) => ({ key: i.key, label: i.label, path: i.path, status: i.status, severity: i.severity, at: i.at, sha256: i.sha256, evidence: i.evidence })),
        pending: changes.pending.map((i) => ({ key: i.key, label: i.label, path: i.path, status: i.status, at: i.at, evidence: i.evidence })),
        declared: changes.declared.map((i) => ({ key: i.key, label: i.label, path: i.path, status: i.status, at: i.at, evidence: i.evidence })),
        drifted: changes.drifted.map((i) => ({ key: i.key, label: i.label, path: i.path, status: i.status, grade: i.grade, gradeDetail: i.gradeDetail, at: i.at, sha256: i.sha256, hotStats: i.hotStats })),
        items: changes.items,
      },
      gate: lastGate ? { at: lastGate.at, file: lastGate.file, verdict: lastGate.verdict, label: lastGate.label, kind: lastGate.kind, ageMs: Date.now() - lastGate.atMs } : null,
      gateLog: { file: gate.file, ok: gate.ok, records: gate.records.length, error: gate.error },
      backup: lastBackup ? { at: lastBackup.at, label: lastBackup.label, statePath: lastBackup.statePath, ageMs: Date.now() - (lastBackup.atMs || 0) } : null,
      guard: { mode: cfg.guardMode, blocked: st.guardBlocked, warned: st.guardWarned },
      errors: st.lastError ? [st.lastError] : [],
      bootedAt: st.bootedAt || null,
    }
    return st.lastStatus
  }

  // ---------------- 写保护
  function hasFreshIntent(target,sid) {
    try {
      const r = core.readTextFile(intentPath)
      if (r.ok) {
        const j = core.safeJson(r.text)
        const rec = j.ok && j.value ? j.value[core.normPath(target)] : null
        const age=Date.now()-Number(rec?.atMs); if(rec?.session===sid && age>=0 && age<=core.INTENT_TTL_MS) return true
      }
    } catch { /* ignore */ }
    return false
  }

  function guardTool(exec) {
    try {
      if (!enabled(sessionOf(exec))) return undefined
      if (!exec || !core.WRITE_TOOLS.has(String(exec.name || ''))) return undefined
      const args = exec.arguments ?? exec.args ?? exec.input ?? exec.parameters
      if (args == null) return undefined
      const hit = core.matchProtected(args, files().filter(core.isRestorable), exec.name)
      if (!hit) return undefined
      if (hasFreshIntent(hit.path,sessionOf(exec).id)) return undefined
      const msg = '【dsh-safety-guard】' + hit.label + ' 是受保护配置，改它之前先声明：先 safety_snap {"label":"改什么"}，改完 safety_verify 并贴 DECLARE。'
      if (cfg.guardMode === 'block') {
        st.guardBlocked++
        return msg
      }
      st.guardWarned++
      log(msg)
      return undefined
    } catch { return undefined }
  }

  // ---------------- 动作（工具和 HTTP 共用）
  function writeIntent(targets,label,sid) {
    try {
      const r = core.readTextFile(intentPath)
      const j = r.ok ? core.safeJson(r.text) : {ok:!fs.existsSync(intentPath),value:{}}
      if(!j.ok || !j.value || Array.isArray(j.value) || typeof j.value!=='object') throw new Error('intent.json 不可读或损坏，未覆盖')
      const map=j.value
      for (const t of targets) map[core.normPath(t)] = { session:sid,atMs: Date.now(), at: core.nowIso(), label: String(label || '') }
      core.ensureDir(dataDir)
      core.atomicWrite(intentPath, JSON.stringify(map, null, 2))
      return true
    } catch (e) {throw e}
  }

  function doSnap(args,session) {
    const list = files().filter(core.isRestorable)
    const chosen = Array.isArray(args.files) && args.files.length
      ? list.filter((f) => args.files.includes(f.key) || args.files.includes(f.path) || args.files.includes(f.label))
      : list
    if (!chosen.length || (Array.isArray(args.files) && args.files.some((key) => !chosen.some(f => [f.key, f.path, f.label].includes(key))))) return { ok: false, error: '请选择可恢复配置；热存储与生成文件不能拍快照' }
    const r = core.snapFiles({ home, profile: profileName, files: chosen, label: args.label || 'snap', note: args.note || '' })
    if (r.ok) {
      writeIntent(chosen.map((f) => f.path), args.label, session.id)
      audit({ kind: 'SNAP', label: r.state.label, state: r.statePath, files: chosen.map((f) => f.key), targets: chosen.map((f) => f.path),
        entries: r.state.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes, exists: f.exists })) })
    }
    return { ok: r.ok, state: r.statePath, label: r.state.label, at: r.state.at, files: r.state.files.map((f) => ({ key: f.key, label: f.label, exists: f.exists, bytes: f.bytes, sha256: f.sha256 })) }
  }

  function doVerify(args,session) {
    const target = args.state || (core.latestState(home, profileName) || {}).statePath
    if (!target) return { ok: false, error: '没有可校验的 state：先 safety_snap' }
    const r = core.verifyState(target, snapshotOpts())
    if (r.error) return r
    if (args.accept === true) {
      const confirmation = confirm(session,'accept',args,r.items.map(({key,path,after})=>({key,path,sha256:after})),baselineDigest()); if (confirmation) return confirmation
      const prev = loadBaseline()
      const checks = core.selfCheck({ home, profile: profileDir, pluginDir: PLUGIN_DIR, requiredBundles: cfg.requiredBundles, baselinePkg: prev && prev.pkg ? prev.pkg : null })
      if (!checks.ok) return { ok: false, error: '关键配置自检未通过，不能接受新基线', failed: checks.failed }
      // inspectSnapshot 已对 allowlist 的键和真实路径逐对核验；不要让空子集或损坏的旧基线退化为全量接受。
      const specs = files(), base = new Map(prev?.files.map(f => [f.key, f]))
      if (!prev || base.size !== prev.files.length || specs.some(f => !core.samePath(base.get(f.key)?.path, f.path))) {
        return { ok: false, error: '旧基线不完整；请先检查全量差异并显式建立完整基线' }
      }
      const byKey = new Map(r.items.map(i => [i.key, i]))
      const accepted = specs.filter(f => core.samePath(byKey.get(f.key)?.path, f.path))
      if (!accepted.length || accepted.length !== r.items.length) return { ok: false, error: '校验子集与受保护文件不一致' }
      const delta = core.buildManifest(accepted, { reason: String(args.label || 'accepted'), note: String(args.note || '') })
      for (const f of delta.files) {
        if (f.sha256 !== byKey.get(f.key).after) return { ok: false, error: '校验后文件已变化，请重新校验：' + f.label }
        f.baselineAtMs = delta.atMs
        base.set(f.key, f)
      }
      const pkgRow = byKey.get('profile.package')
      const manifest = persistBaseline({ ...prev, ...delta, initialAtMs: prev.initialAtMs ?? prev.atMs,
        files: [...base.values()], ...(pkgRow ? { pkg: pkgBundles(pkgRow.after) } : {}) })
      const acceptedKeys = accepted.map(f => f.key)
      audit({ kind: 'ACCEPT', state: target, at: manifest.at, changed: r.changed.map(c => c.path), files: acceptedKeys,
        entries: delta.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })) })
      st.checkCache = { key: '', value: null }
      return { ok: true, accepted: true, before: r, declare: buildDeclare(delta, r), acceptedKeys, baselineAt: manifest.at, baselineFiles: manifest.files.length }
    }
    if (r.ok) {
      return { ...r, accepted: false, rebaselined: false }
    }
    return { ok: false, accepted: false, ...r }
  }

  function buildDeclare(manifest, verify) {
    const f = (manifest.files || [])[0] || {}
    return 'DECLARE ' + JSON.stringify({
      tool: core.TOOL, verdict: 'PASS-DECLARED', at: core.nowIso(),
      files: (manifest.files || []).length, first: f.path, sha256: f.sha256 || '', bytes: f.bytes || 0,
      changed: (verify && verify.changed || []).length,
    })
  }

  function doRestore(args) {
    const target = args.state || core.latestState(home, profileName)?.statePath
    if (!target) return { ok: false, error: '没有可回滚的快照' }
    const r = core.verifyState(target, snapshotOpts())
    if (r.error) return r
    if (r.ok) return { ok: true, skipped: true, reason: '当前内容与快照一致，不需要回滚', state: target }
    return { ...r, ok: true, dryRun: true, error: 'DSH 工具仅预览；请退出 DSH 后用包内 restore.ps1 -Apply -ConfirmDigest <预览摘要> 写回（不加 -Apply 只预览）。', diff: r.changed }
  }

  function doBaseline(args,session) {
    const confirmation=confirm(session,'baseline',args,core.buildManifest(files()).files.map(({key,path,sha256})=>({key,path,sha256})),baselineDigest()); if(confirmation)return confirmation
    const prev = loadBaseline()
    const checks = core.selfCheck({ home, profile: profileDir, pluginDir: PLUGIN_DIR, requiredBundles: cfg.requiredBundles, baselinePkg: prev && prev.pkg ? prev.pkg : null })
    if (!checks.ok) return { ok: false, error: '关键配置自检未通过，不能建立基线' }
    const manifest = writeBaseline(args.label || 'adopt', args.note || '')
    st.checkCache = { key: '', value: null }
    audit({ kind: 'BASELINE', label: manifest.reason, files: manifest.files.length })
    return { ok: true, baseline: { at: manifest.at, label: manifest.reason, files: manifest.files.map((f) => ({ key: f.key, sha256: f.sha256, bytes: f.bytes })) }, declare: 'DECLARE ' + JSON.stringify({ tool: core.TOOL, verdict: 'BASELINE', at: manifest.at, files: manifest.files.length }) }
  }

  function doPreflight(args) {
    if (args.file) {
      let text = args.text
      if (text == null) {
        const spec = files().find(f => core.normPath(f.path) === core.normPath(args.file))
        if (!spec) return { ok: false, error: '只允许读取受保护配置；其他文件请显式提供 text' }
        core.checkPlainPath(spec.path, 'file')
        const r = core.readTextFile(spec.path)
        if (!r.ok) return { ok: false, error: '读不到文件：' + r.error }
        text = r.text
      }
      const r = core.preflightText({ file: String(args.file), text: String(text) })
      return r
    }
    return { ok: false, error: '给 file 或 dir' }
  }

  // ---------------- 工具注册（必须在 apply 顶层）
  const defs = [
    {
      name: 'nexus_safety_status',
      description: '防崩溃插件状态：健康度（绿/黄/红）、未声明改动、最近 change-gate 记录、最近备份、自检失败项。工作区会话也能直接调。',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const s = computeStatus()
        return { ok: true, health: s.health.level, summary: summarize(s), status: s }
      },
      render: (_a, v) => textBlock(v && v.summary ? v.summary : JSON.stringify(v, null, 2)),
    },
    {
      name: 'nexus_safety_check',
      description: '跑一遍配置完整性自检（cordis.patch.yml 编码/YAML/结构、profile package.json 的 bundles 数量与解析、workspace/schedule JSON、Nexus 三件套齐全与版本），返回逐项 PASS/FAIL。',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        st.checkCache = { key: '', value: null }
        const s = computeStatus()
        const reasons = s.health.reasons || []
        // 红/黄必须能给出原因：自检全过且没有其它红因时，整体不能停留在旧的红标记上。
        const level = reasons.length || !s.checks.ok ? s.health.level : 'green'
        return { ok: level !== 'red', level, checks: s.checks, failed: s.checks.failed, reasons }
      },
      render: (_a, v) => textBlock(formatChecks(v)),
    },
    {
      name: 'nexus_safety_snap',
      description: '给受保护文件拍快照（改前称重）：写 state 到当前 profile 的快照目录，并给写保护留 30 分钟声明窗口。参数 label 写清这次改什么。',
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: '这次改动叫什么（会写进 state 和审计）' },
          note: { type: 'string', description: '可选：为什么要改' },
          files: { type: 'array', items: { type: 'string' }, description: '可选：只快照指定 key/label/路径，默认全部' },
        },
      },
      execute: async (args,exec) => doSnap(args || {},sessionOf(exec)),
      render: (_a, v) => textBlock(v.ok ? `已快照 ${v.files.length} 个文件\\nstate=${v.state}\\nlabel=${v.label}` : `快照失败：${v.error || ''}`),
    },
    {
      name: 'nexus_safety_verify',
      description: '对照最近一次快照校验受保护文件：无差异=ok；有差异会列出。确认差异是本次预期的，传 accept:true 建新基线并输出 DECLARE 行（等同 change-gate 的 PASS-DECLARED）。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', description: '可选：指定 state.json 路径，默认最近一次快照' },
          confirm: { type:'string', description:'上次预览返回的一次性确认码' },
          accept: { type: 'boolean', description: '差异是预期的：接受并更新基线，返回 DECLARE' },
          note: { type: 'string', description: '可选：声明理由' },
        },
      },
      execute: async (args,exec) => doVerify(args || {},sessionOf(exec)),
      render: (_a, v) => textBlock(formatVerify(v)),
    },
    {
      name: 'nexus_safety_restore',
      description: '只读预览恢复差异；真正写回须退出 DSH 后由用户运行 restore.ps1。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', description: '可选：state.json 路径，默认最近一次快照' },
        },
      },
      execute: async (args) => doRestore(args || {}),
      render: (_a, v) => textBlock(formatRestore(v)),
    },
    {
      name: 'nexus_safety_baseline',
      description: '把当前配置状态接受为新基线（声明后的收尾）：之后只对「基线之后的变化」报警。',
      parameters: { type: 'object', properties: { label: { type: 'string' }, note: { type: 'string' }, confirm:{type:'string',description:'上次预览返回的一次性确认码'} } },
      execute: async (args,exec) => doBaseline(args || {},sessionOf(exec)),
      render: (_a,v) => v.needsConfirmation ? textBlock(v.error + (v.confirm ? ' confirm='+v.confirm : '')) : textBlock(v.ok ? `新基线：${v.baseline.files.length} 个文件 @ ${v.baseline.at}\\n${v.declare}` : '更新基线失败'),
    },
    {
      name: 'nexus_safety_gate',
      description: '把一次改动按 crash-guard 五维判成 G0–G3，返回该带的证据包、要不要预演、回滚建议。kind 可填：doc/code/plugin-source/skill/config-value/patch-structure/bundles/install/register/data-delete/external-send/system。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string' },
          layer: { type: 'string', description: 'L0-L4' },
          reversible: { type: 'string', description: 'V0-V2' },
          verifiable: { type: 'string', description: 'T0-T2' },
          blastRadius: { type: 'string', description: 'R0-R4' },
          firstTime: { type: 'string', description: 'F0-F2' },
          hasGolden: { type: 'boolean' },
        },
      },
      execute: async (args) => core.classifyGate(args || {}),
      render: (_a, v) => textBlock(formatGate(v)),
    },
    {
      name: 'nexus_safety_preflight',
      description: '危险动作预演：给 file + 新内容，检查 YAML/JSON/JS 语法与结构，不碰原文件。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '要预演的文件路径（按扩展名选校验方式）' },
          text: { type: 'string', description: '可选：新内容；不给就校验当前内容' },
        },
      },
      execute: async (args) => doPreflight(args || {}),
      render: (_a, v) => textBlock(formatPreflight(v)),
    },
  ]

  for (const def of defs) {
    try {
      ctx.effect(() => ctx.tools.register({
        name: def.name,
        description: def.description,
        parameters: { ...def.parameters, additionalProperties: false },
        output: { schema: { type: 'object', additionalProperties: true }, render: def.render || ((_a, v) => textBlock(JSON.stringify(v, null, 2))) },
        execute: async (args, exec) => {
          const session = sessionOf(exec)
          const mutating = ['nexus_safety_snap','nexus_safety_baseline'].includes(def.name) || (def.name==='nexus_safety_verify' && args?.accept===true)
          if (mutating && (!currentProfile || !path.isAbsolute(currentProfile) || !core.samePath(currentProfile,profileDir))) return {ok:false,error:'无法核实本工具绑定当前 profile；不写入。'}
          if (mutating && !enabled(session)) return {ok:false,error:'普通模式或模式不可验证，不修改快照、意图或基线。'}
          try { st.actions++; const v=await def.execute(args || {},exec); if(v?.error && !v.needsConfirmation && mutating) recordFailure({step:def.name,input:session.id,error:v.error,impact:baselinePath,file:path.join(dataDir,'failures.jsonl'),sessionId:session.id}); return v } catch (err) {
            st.lastError = String(err && err.message || err)
            recordFailure({step:def.name,input:session?.id,error:err,impact:mutating ? dataDir : 'read-only check',...(mutating ? {file:path.join(dataDir,'failures.jsonl')}:{}),sessionId:session?.id})
            return { ok: false, error: st.lastError }
          }
        },
      }))
    } catch (err) {
      st.lastError = 'register ' + def.name + ': ' + String(err && err.message || err)
      log(st.lastError)
    }
  }

  // Nexus presents only a projection of the current read-only state.
  ctx.provide('nexusSafetyFeed', { snapshot: () => st.lastStatus });

  // ---------------- 写保护接线
  if (cfg.guardMode !== 'off') {
    try { ctx.effect(() => ctx.tools.guard((exec) => guardTool(exec))) } catch (err) {
      st.lastError = 'guard: ' + String(err && err.message || err)
      log(st.lastError + '（写保护降级为事后报警）')
    }
  }

  // No unsolicited directory creation, BOOT audit, adoption or background timer.
  const selfCheck = () => { try { return checksFor(ensureBaseline()) } catch (err) { return { checks: [], passed: 0, total: 0, failed: [{ id: 'self-check-error', title: '自检执行失败', ok: false, severity: 'red', detail: String(err && err.message || err).slice(0, 200) }], error: true } } };
  return { status: () => st.lastStatus, computeStatus, files, selfCheck, checksFor, ensureBaseline }
}

// ---------------- 渲染
function summarize(s) {
  const lines = []
  lines.push(`健康度：${badge(s.health.level)}（检查 ${s.checks.passed}/${s.checks.total}）· v${s.version}`)
  lines.push(`未声明改动：${s.changes.counts.undeclared} 个（待声明 ${s.changes.counts.pending}，已声明 ${s.changes.counts.declared}）`)
  if (s.changes.undeclared.length) for (const u of s.changes.undeclared) lines.push(`  ✗ ${u.label}（${u.status}）${u.path}`)
  if (s.changes.counts && s.changes.counts.drifted) {
    lines.push(`热文件正常变化（结构完好，不算未声明）：${s.changes.counts.drifted} 个`)
    for (const d of s.changes.drifted) lines.push(`  ~ ${d.label}（${d.gradeDetail || d.status}）`)
  }
  lines.push(`最近 change-gate：${s.gate ? `${s.gate.verdict} · ${s.gate.label || ''} · ${s.gate.at}` : '无记录'}`)
  lines.push(`最近备份：${s.backup ? `${s.backup.at} · ${s.backup.label}` : '无'}`)
  if (s.health.reasons.length) {
    lines.push('原因：')
    for (const r of s.health.reasons.slice(0, 6)) lines.push(`  [${r.level}] ${r.why}`)
  }
  lines.push(`写保护：${s.guard.mode}（已拦 ${s.guard.blocked} / 已告警 ${s.guard.warned}）`)
  return lines.join('\n')
}

function badge(level) {
  return level === 'red' ? '🔴 RED（有真问题）' : level === 'yellow' ? '🟡 YELLOW（要留意）' : '🟢 GREEN（正常）'
}

function formatChecks(v) {
  const failed = v.checks.failed || []
  const out = [`自检：${v.level} · ${v.checks.passed}/${v.checks.total} 通过`]
  for (const c of failed) out.push(`  ✗ [${c.severity}] ${c.title} — ${c.detail}`)
  if (!failed.length) out.push(v.level === 'green' ? '  全部通过' : '  自检项全部通过（整体非绿，原因见下）')
  // 红/黄必须带原因：check 自己就能定位，别让人再去翻 status。
  if (v.level !== 'green') {
    const all = Array.isArray(v.reasons) ? v.reasons : []
    const shown = all.slice(0, 2).map((r) => r && r.why ? `[${r.level || 'yellow'}] ${r.why}` : String(r))
    const more = all.length - shown.length
    out.push('原因：' + (shown.length
      ? shown.join('；') + (more > 0 ? `（另有 ${more} 条，见 nexus_safety_status）` : '')
      : '健康度非绿但未给出具体原因，请查 nexus_safety_status'))
  }
  return out.join('\n')
}

function formatVerify(v) {
  if (v.needsConfirmation) return v.error + (v.confirm ? ' confirm='+v.confirm : '')
  if (v.error) return '校验失败：' + v.error
  if (v.accepted) {
    const lines = ['差异已接受（新基线已建，DECLARE 见末尾）']
    for (const c of (v.before && v.before.changed) || []) lines.push(`  ~ ${c.path}（${c.status}，${c.delta >= 0 ? '+' : ''}${c.delta} B）`)
    lines.push('', v.declare)
    return lines.join('\n')
  }
  if (v.ok) return `校验通过：${(v.items || []).length} 个文件与快照一致\\nstate=${v.state}`
  const lines = [`校验发现差异（${(v.changed || []).length} 个文件）`]
  for (const c of v.changed || []) lines.push(`  ~ ${c.path}（${c.status}，${c.delta >= 0 ? '+' : ''}${c.delta} B）`)
  lines.push('', '如果差异是本次预期：重跑 safety_verify {"accept":true,"note":"理由"} 建新基线并拿 DECLARE。')
  return lines.join('\n')
}

function formatRestore(v) {
  if (v.error) return '回滚未执行：' + v.error + (v.diff ? '\\n' + JSON.stringify(v.diff, null, 2) : '')
  if (v.skipped) return '不需要回滚：' + v.reason
  const lines = [v.ok ? '回滚完成（sha 已核对）' : '回滚有失败项（见下）']
  for (const i of v.items || []) lines.push(`  ${i.action} ${i.path}${i.bad ? '（坏文件另存 ' + i.bad + '）' : ''}`)
  return lines.join('\n')
}

function formatGate(v) {
  const lines = [`判定：${v.level}${v.g2b ? '（G2b 双区）' : ''}`]
  for (const r of v.reasons || []) lines.push('  · ' + r)
  lines.push('证据包：' + ((v.evidence || []).join(' / ') || '无'))
  lines.push('预演：' + (v.preflight ? '必须（danger-preflight）' : '不强制'))
  lines.push('建议：' + v.advice)
  return lines.join('\n')
}

function formatPreflight(v) {
  if (v.error) return '预演失败：' + v.error
  const lines = [`预演：${v.ok ? 'PASS' : 'FAIL'} · ${v.file || v.dir}`]
  for (const c of v.checks || []) lines.push(`  ${c.ok ? '✓' : '✗'} ${c.id} — ${c.detail}`)
  return lines.join('\n')
}


/**
 * 合并包入口：装配 + 接通只读面板路由（kit P1 方案 A）。
 * 路由挂不上时降级为「只有工具」，并把原因记进 selfCheck 的 note，不留半接通状态。
 */
export function mount(ctx, cfg = {}, deps = {}) {
  const out = mountSafety(ctx, { ...cfg, isEnabled:deps.isEnabled });
  const routes = { registered: false, reason: '' };
  try {
    // INNER_CONN：web 路由挂在 inject(['connection']) 的 inner 上，外层 get 注册不到浏览器
    let conn = null;
    try { if (typeof ctx.inject === 'function') ctx.inject(['connection'], (inner) => { conn = inner && inner.connection; }); } catch { /* ignore */ }
    if (!conn) conn = ctx.get('connection');
    const reg = conn && conn.fetch && conn.fetch.register;
    if (typeof reg === 'function') {
      const status = async () => {
        let s = null;
        try { s = (out && typeof out.computeStatus === 'function') ? out.computeStatus() : null; } catch { s = null; }
        return new Response(JSON.stringify({
          ok: true,
          version: core.VERSION,
          ...(s ? { at: s.at, health: s.health, checks: s.checks, changes: s.changes.counts, guard: s.guard, failed: s.checks.failed } : (() => {
            const r = (out && typeof out.selfCheck === 'function') ? out.selfCheck() : null;
            return r ? { checks: { passed: r.passed || 0, total: r.total || 0, failed: r.failed || [] }, failed: r.failed || [] } : { checks: { passed: 0, total: 0, failed: [] }, failed: [] };
          })()),
          guardMode: cfg.guardMode || 'off',
        }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      };
      const panel = async () => new Response(PANEL_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      const panelJs = async () => new Response(PANEL_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
      reg.call(conn.fetch, { path: '/api/nexus/safety/status', methods: ['GET'], requestBody: 'buffered', fetch: status });
      reg.call(conn.fetch, { path: '/api/nexus/safety/panel', methods: ['GET'], requestBody: 'buffered', fetch: panel });
      reg.call(conn.fetch, { path: '/api/nexus/safety/panel.js', methods: ['GET'], requestBody: 'buffered', fetch: panelJs });
      routes.registered = true;
    } else routes.reason = 'no-connection-service';
  } catch (err) { routes.reason = String(err && err.message || err).slice(0, 120); }
  return { ...out, routes };
}

const PANEL_HTML = (() => {
  try { return fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.html'), 'utf8'); } catch { return '<!doctype html><meta charset="utf-8"><h1>Nexus 守卫</h1><p>面板资源缺失，请用 nexus_safety_status 工具查看。</p>'; }
})();
const PANEL_JS = (() => {
  try { return fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.js'), 'utf8'); } catch { return '/* panel.js missing */'; }
})();
