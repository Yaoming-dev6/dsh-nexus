// Synchronous local, single-writer persistence. No I/O on import/read of diagnostics.
// A staging name is never a data file; recover abandoned stages only on the next explicit write.
//
// 追加写（P3-13 / 1.7.1 问题清单第 10 条）：
//   `appendText` 走真正的尾部追加（O_APPEND 单次 write + fsync + 长度/读回校验），
//   不再「读全文件 → concat → 原子重写」，因此账本追加是 O(1) 而不是 O(n²)。
//   只有带 `maxBytes` 的滚动日志（recordFailure 的诊断文件）仍用原子替换：
//   滚动必须丢掉文件头，那是替换语义，不是追加语义。
//   到 64 MiB 上限不再静默停更：记一次 warn/失败日志，并把命中写进 appendLimitHits() 供状态接口读。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const limit = 64 * 1024 * 1024;
const RING_MAX = 64;
const ring = [];
const ident = '.nexus-tmp-';
const stagePattern = /^\.nexus-tmp-(\d+)-[0-9a-f-]{36}$/;
const err = (code, message) => Object.assign(new Error(message), { code });
// Files whose append was refused because the 64 MiB cap was reached. Exposed for status/panel readers.
const limitHits = new Map();
function existing(p) { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
function plainLocal(p) {
  if(process.platform!=='win32') return;
  // Reject device/UNC names and NTFS alternate streams before any filesystem call.
  if(!/^[a-z]:[\\/]/i.test(p) || p.slice(3).split(/[\\/]/).some(s=>s && (/[<>:"|?*\x00-\x1f]/.test(s) || /[ .]$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)))) throw err('UNSAFE_PATH','Only ordinary local file names are permitted');
}
export function safeDirectory(dir, create = false) {
  const p = path.resolve(dir), parent = path.dirname(p); plainLocal(p);
  if (parent !== p) safeDirectory(parent, create);
  const st = existing(p);
  if (!st && create) { try { fs.mkdirSync(p, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } return safeDirectory(p, false); }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw err('UNSAFE_DIRECTORY', 'Not a plain directory: ' + p);
  return p;
}
export function ownedFile(root, file) {
  const dest = path.resolve(file), rel = path.relative(path.resolve(root), dest); plainLocal(dest);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw err('OUTSIDE_ROOT', 'File is outside its authorized root: ' + dest);
  safeDirectory(path.dirname(dest));
  const st = existing(dest);
  if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1)) throw err('UNSAFE_FILE', 'Not a single plain file: ' + dest);
  return dest;
}
export function deadOwner(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
export function recoverStages(dir) {
  safeDirectory(dir);
  for (const name of fs.readdirSync(dir)) {
    const m = stagePattern.exec(name); if (!m || !deadOwner(Number(m[1]))) continue;
    const file = path.join(dir, name), st = existing(file);
    if (st?.isFile() && !st.isSymbolicLink()) fs.unlinkSync(file);
  }
}
export function atomicWrite(file, contents, { root = path.dirname(file), createOnly = false, checkpoint } = {}) {
  const data = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  if (data.length > limit) throw err('WRITE_LIMIT','Single replacement exceeds 64 MiB');
  const dest = ownedFile(root, file), dir = safeDirectory(path.dirname(dest), true);
  recoverStages(dir);
  const tmp = path.join(dir, `${ident}${process.pid}-${randomUUID()}`);
  let opened = false;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600); opened = true;
    try {
      const mid = Math.floor(data.length / 2);
      fs.writeFileSync(fd, data.subarray(0, mid)); checkpoint?.('partial', tmp);
      fs.writeFileSync(fd, data.subarray(mid)); fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!fs.readFileSync(tmp).equals(data)) throw err('VERIFY_STAGE','Staged file readback failed');
    checkpoint?.('before-commit', tmp); ownedFile(root, dest);
    // createOnly must not overwrite a concurrent creator. Link only the new private file.
    if (createOnly) fs.linkSync(tmp, dest); else { fs.renameSync(tmp, dest); opened = false; }
  } finally { if (opened && existing(tmp)) fs.unlinkSync(tmp); }
}
/** Last byte of an existing file, or -1 when it cannot be read. */
function lastByte(file, size) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(1); return fs.readSync(fd, b, 0, 1, size - 1) === 1 ? b[0] : -1; } finally { fs.closeSync(fd); }
}
/**
 * 真正的追加写：一次 O_APPEND write（缺尾部换行时补在同一段里）+ fsync + 长度校验 + 读回校验。
 * 任何长度/读回不符都抛错，交给调用方记录；不会出现「半条 JSON 和新记录黏在一起」。
 * 到 64 MiB 上限抛 APPEND_LIMIT（调用方必须记录并暴露 ledgerTruncated），绝不静默丢行。
 */
export function appendText(file, text, { root = path.dirname(file), maxBytes, checkpoint } = {}) {
  const data = Buffer.isBuffer(text) ? text : Buffer.from(String(text));
  const dest = ownedFile(root, file);
  const dir = safeDirectory(path.dirname(dest), true);
  const safe = ownedFile(root, file);           // re-check after the directory exists (no symlink swap)
  if (maxBytes) {
    // Rolling capped log: dropping the head is a replacement, not an append; keep the atomic path.
    const st = existing(safe);
    if (st && st.size > limit) throw err('READ_LIMIT','Existing log exceeds the safe rewrite limit');
    const prev = st ? fs.readFileSync(safe) : Buffer.alloc(0);
    if (data.length > maxBytes) throw err('RECORD_LIMIT','One record exceeds rolling log limit');
    let merged = Buffer.concat([prev, prev.length && prev.at(-1) !== 10 ? Buffer.from('\n') : Buffer.alloc(0), data]);
    if (merged.length > maxBytes) merged = merged.subarray(merged.indexOf(10, merged.length - maxBytes - 1) + 1);
    atomicWrite(safe, merged, { root, checkpoint });
    return { appended: data.length, size: merged.length, rotated: true };
  }
  const st = existing(safe), size = st ? st.size : 0;
  if (size > limit || size + data.length + 1 > limit) {
    // Keep the 64 MiB semantics, but reaching it is an explicit reportable state, never a silent stop.
    limitHits.set(safe, { file: safe, at: new Date().toISOString(), size, limit, code: 'APPEND_LIMIT' });
    throw err('APPEND_LIMIT', 'Appending would exceed the 64 MiB limit; rotate or archive this file');
  }
  try { recoverStages(dir); } catch { /* reaping an abandoned stage must never block an append */ }
  const prefix = size > 0 && lastByte(safe, size) !== 10 ? Buffer.from('\n') : null;
  const payload = prefix ? Buffer.concat([prefix, data]) : data;
  const fd = fs.openSync(safe, 'a', 0o600);
  try {
    // O_APPEND single logical record; loop only for a short write, never splitting the record across files.
    let off = 0;
    while (off < payload.length) {
      const n = fs.writeSync(fd, payload, off, payload.length - off);
      if (!n) throw err('SHORT_WRITE', 'Appended record could not be written');
      off += n;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== size + payload.length) throw err('SHORT_WRITE', 'Appended record length mismatch');
    try { fs.fsyncSync(fd); } catch (e) { if (e.code !== 'EINVAL' && e.code !== 'EBADF') throw e; }
  } finally { fs.closeSync(fd); }
  if (payload.length <= 262144) {
    // Corruption detection: the tail must read back byte-for-byte as just written.
    const back = Buffer.alloc(payload.length), rfd = fs.openSync(safe, 'r');
    try {
      if (fs.readSync(rfd, back, 0, payload.length, size) !== payload.length || !back.equals(payload)) throw err('VERIFY_APPEND','Appended record readback failed');
    } finally { fs.closeSync(rfd); }
  }
  return { appended: data.length, size: size + payload.length, rotated: false };
}
/** Append attempts refused by the 64 MiB cap (status interfaces read this; never mutate it outside io.js). */
export function appendLimitHits() { return [...limitHits.values()].map((v) => ({ ...v })); }
export function clearAppendLimitHits() { limitHits.clear(); }
export const APPEND_LIMIT_BYTES = limit;
// Input is a short identifier/path only: never pass prompt text, file contents or credential values.
export function recordFailure({ step, input, error, impact, next = 'Inspect permissions, path and free space before retrying.', file, sessionId }) {
  const message = String(error?.message || error || 'unknown'), suppliedCode=String(error?.code || 'OPERATION_FAILED');
  // Keep ordinary reason codes whole. For unbounded adapter-provided codes store an identifier, never a misleading prefix.
  const reason = /^[\w.:-]{1,120}$/u.test(suppliedCode) ? suppliedCode : 'OTHER_CODE_SHA256:'+createHash('sha256').update(suppliedCode).digest('hex');
  const detail = message.length > 768 ? `${message.slice(0,432)} … ${message.slice(-240)} [sha256:${createHash('sha256').update(message).digest('hex')}]` : message;
  const row = { at: new Date().toISOString(), step: String(step).slice(0,120), input: String(input ?? '').slice(0,384), reason, detail,
    impact: String(impact ?? '').slice(0,384), next: String(next ?? '').slice(0,256), ...(typeof sessionId==='string' && sessionId.length>0 && sessionId.length<=256 ? {sessionId} : {}) };
  ring.push(row); if (ring.length > RING_MAX) ring.shift();
  if (file) { try { appendText(file, JSON.stringify(row)+'\n', { maxBytes: 65536 }); } catch { /* disk itself may be unavailable; ring remains queryable */ } }
  return { ...row };
}
export const recentFailures = () => ring.map(row => ({...row}));
