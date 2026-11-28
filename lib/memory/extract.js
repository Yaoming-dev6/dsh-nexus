// 记忆层 · 抽取：规则匹配 → 结构化候选事实（纯函数，零模型）。
// 抽取：纯函数、零模型、零第三方依赖。从会话事件里挑出"值得留"的话并结构化。
//
// 设计取舍（重要，别擅自改）：
//   1. 不调用模型，只按可复查的规则抽取。
//   2. 规则命中即定 kind，顺序有讲究：纠错必须排在决定前面（见 RULES）。
//   3. 只抽"句子"，不抽整段；< 6 字的丢掉。
//   4. 噪音表里必须包含"我们自己的锚点回显"，否则会自我污染。
//

// ---------------- 内联的最小工具（真实项目放在 util.js） ----------------
import { normalizeMessage } from '../provider-normalize.js';
export const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));
export function sha1(s) {
  // 浏览器/Node 通用实现太长，这里用简单哈希示意；生产用 node:crypto 的 createHash('sha1')
  let h1 = 0x811c9dc5 >>> 0;
  const str = String(s);
  for (let i = 0; i < str.length; i++) { h1 ^= str.charCodeAt(i); h1 = (h1 + ((h1 << 1) + (h1 << 4) + (h1 << 7) + (h1 << 8) + (h1 << 24))) >>> 0; }
  return h1.toString(16).padStart(8, '0').repeat(5).slice(0, 40);
}

// ---------------- 类型 ----------------
export const KINDS = ['约定', '纠错', '决定', '结论', '偏好', '待办', '资料'];

/** 强信号规则：命中即定 kind。顺序有讲究——纠错排在决定前面。 */
export const RULES = [
  [/记住|别忘|以后每|说好|约定|最晚|截止|下次一定|每天|每周/, '约定'],
  [/不是.{0,14}是|我说的是|搞错|搞反|重来|你理解错/, '纠错'],
  [/就用|定下|决定|改成|换成|按这个来|就这么办/, '决定'],
  [/原因是|根因|报错是|结论是|修好了|失败了|崩在|错在/, '结论'],
  [/喜欢|不喜欢|讨厌|受不了|习惯用|偏好|总觉得/, '偏好'],
  [/待办|还没|下一步|明天要|需要做|记得做|待办标记/i, '待办'],
];

const SENT_SPLIT = /[。！？!?\n]+/;

/** 纯寒暄：给打分一个负项，不做硬淘汰（有些短句也有用）。 */
const HEDGE = /^(哈哈+|嗯+|哦+|好+|收到|好的|行|ok|OK|谢谢|辛苦了|再见|拜拜)[\s,，。.~～!！?？]*$/;

/**
 * 硬噪音：命中直接丢。
 * 最后两条是我们的锚点标题和工具名——不过滤就会形成
 * "锚点 → 抽成事实 → 进锚点" 的自我污染循环（实测踩到过）。
 */
const NOISE_HARD = [
  /^\[SCHEDULE (CHANGE|REMINDER)\]/,
  /^This is a scheduled message/,
  /ctx_fact_(search|get)|ctx_buffer_search|ctx_pressure|ctx_anchors/,
  /^\s*0\s*条命中/,
  /^\{"ok":false,"error":"[^"]*被安全策略拒绝"/,
  /Current runtime context\./,
  /【心情 · 实时】|【心情·实时】/,
  /This snapshot supersedes earlier runtime-context snapshots/,
  /^## 压缩前已确认的事实/,
  /^```/,
];

export function isNoise(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (HEDGE.test(t)) return true;
  return NOISE_HARD.some((re) => re.test(t));
}

// ---------------- 事件 → 候选事实 ----------------

/** 从一条会话事件里抽出结构化候选事实（不写盘、不打分）。 */
export function extractFromEvent(ev, info = {}) {
  const { sessionId = '', cwd = '', seq = 0, now = Date.now() } = info;
  // rc.5 的 user/message 是角色而不是来源；压缩摘要、快照、定时/代理投递也用此角色。
  // 来源缺失或未知不视为用户确认，仍可在原话层回读。
  if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') return [];
  return candidatesFrom(normText(info.message?.text ?? normalizeMessage(ev.data).text), { who: '主人', sessionId, cwd, seq, now, fromUser: true });
}

/** 把一段话切成候选事实：每个命中的句子 = 一个候选。 */
export function candidatesFrom(text, meta) {
  const out = [];
  const sentences = String(text).split(SENT_SPLIT).map((s) => normText(s)).filter((s) => s.length >= 6);
  const seen = new Set();
  for (const sent of sentences) {
    if (isNoise(sent)) continue;
    let kind = null;
    for (const [re, k] of RULES) { if (re.test(sent)) { kind = k; break; } }
    if (!kind) continue;
    const what = clip(sent, 240);
    const key = sha1(kind + '|' + what.toLowerCase());
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      topic: topicOf(sent, kind),
      who: meta.who,
      what,
      why: whyOf(sent),
      refs: [{ sessionId: meta.sessionId, seq: meta.seq }],   // ← 压缩后回读原话的唯一线索
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      ts: new Date(meta.now).toISOString(),
      fromUser: meta.fromUser === true,
      raw: clip(sent, 800),
      dedupeKey: key,                                         // ← 跨会话去重
    });
  }
  return out;
}

/** 主题：优先取路径/文件名，其次取第一个有实义的短片段（同主题只留最新靠它）。 */
export function topicOf(sent, kind) {
  const pathHit = String(sent).match(/[A-Za-z]:[\\/][^\s'"`]+|[\w.-]+\.(?:js|mjs|ts|json|md|yml|yaml|ps1|exe|py)\b/);
  if (pathHit) return clip(pathHit[0].replace(/\\/g, '/').split('/').pop(), 28);
  const seg = String(sent)
    .replace(/^(我们|我|你|这事儿|这个|那个|其实|所以|然后|另外|还有)[，,]?/, '')
    .replace(/[，,：:].*$/, '')
    .trim();
  return clip(seg || kind, 16);
}

/** 原因：句子里「因为/所以/为了/原因是」之后那一段。 */
export function whyOf(sent) {
  const m = String(sent).match(/(?:因为|所以|为了|原因是|由于)([^。！？!?\n]{2,60})/);
  return m ? clip(normText(m[1]), 80) : '';
}

/** 工具输出摘要：只留"结论行"，别把整段日志塞进库。 */
export function digestToolResult(raw, isError) {
  const lines = String(raw).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const signal = lines.find((l) => /error|错误|失败|denied|拒绝|not found|不存在|exception|exit code|退出码/i.test(l));
  if (signal) return clip((isError ? '[失败] ' : '') + signal, 200);
  const first = lines[0];
  if (/^[{\[]/.test(first)) return clip(`[结构化结果 ${lines.length} 行] ${first}`, 200);
  return clip(first, 200);
}

// ---------------- 打分 ----------------

const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));

/** 重要性打分。novelty ∈ [0,1]。 */
export function scoreFact(cand, novelty = 1) {
  const text = String(cand.what || '');
  let s = 3.0;
  if (!cand.fromUser) s -= 0.6;                                          // AI 自己说的话，权重低
  s += 1.2 * clamp01(novelty);
  if (/\d{1,6}|[A-Za-z]:[\\/]|\/|\\|\.\w{2,5}\b/.test(text)) s += 0.8;    // 可执行性
  if (cand.fromUser && /^(我|咱)/.test(text)) s += 0.5;
  if (HEDGE.test(text)) s -= 2.0;
  if (cand.why) s += 0.4;
  return Math.round(s * 100) / 100;
}

/** 阈值 3.0 是调出来的：低了全是废话把锚点占满，高了漏事。 */
export const isFactWorthy = (score) => score >= 3;
