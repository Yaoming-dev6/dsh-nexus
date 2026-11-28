// Render active facts and their IDs within the selected provider's estimate.
import { estimateTokens } from '../provider.js';
export { estimateTokens };
export const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));

export function shortDate(ts) {
  try {
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '?';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  } catch { return '?'; }
}

// ---------------- 锚点 ----------------

export const ANCHOR_TITLE = '## 压缩前已确认的事实（原文在库里，按 id 可取回；不要凭印象重述）';

/** 类型权重：纠错最高（丢了会重复犯错），资料最低（最容易重新查到）。 */
const KIND_WEIGHT = { 纠错: 5, 决定: 4, 约定: 3.5, 结论: 3, 偏好: 2, 待办: 1.5, 资料: 0.5 };

/** 优先级 = 类型权重 + 分数 + 新近度（30 天内线性衰减）。 */
export function priorityOf(fact, now = Date.now()) {
  const kw = KIND_WEIGHT[fact.kind] ?? 1;
  const sc = Number(fact.score) || 0;
  const t = Date.parse(fact.ts || '') || now;
  const ageDays = Math.max(0, (now - t) / 86400000);
  const recency = Math.max(0, 1 - ageDays / 30);
  return kw + sc * 0.3 + recency * 0.8;
}

/** 一条事实怎么渲染成一锚点行（≤90 字，带 fact id）。 */
export function anchorLine(fact) {
  const when = shortDate(fact.ts);
  const what = String(fact.what || fact.short || '');
  const why = fact.why ? `（${clip(fact.why, 16)}）` : '';
  const line = `- [${fact.id}] ${when} ${fact.kind}：${clip(what, 40)}${why}`;
  return line.length > 90 ? line.slice(0, 89) + '…' : line;
}

/**
 * 渲染锚点。
 * @param facts 候选事实（需含 id/ts/kind/what/why/score/status）
 * @param opts  { budgetTokens, now, title }
 * @returns { text, tokens, ids, dropped }
 */
export function renderAnchors(facts, opts = {}) {
  const budget = Math.max(0, opts.budgetTokens ?? 400);
  const estimate=s=>estimateTokens(s,opts.provider??'deepseek-official');
  const now = Number(opts.now) || Date.now();
  const title = opts.title || ANCHOR_TITLE;

  const pool = (Array.isArray(facts) ? facts : [])
    .filter((f) => f && f.id && (f.what || f.short) && f.status === 'active')
    .map((f) => ({ ...f, _p: priorityOf(f, now) }))
    .sort((a, b) => b._p - a._p);

  const headTokens = estimate(title + '\n');
  let tokens = headTokens;
  const lines = [];
  const ids = [];
  let dropped = 0;

  for (const f of pool) {
    const line = anchorLine(f);
    const t = estimate(line + '\n');
    // 关键：超预算就"跳过这条，试下一条更短的"，不是截断最后一行。
    // 截断会留下半句，模型读到半句会瞎猜。
    if (tokens + t > budget) { dropped += 1; continue; }
    tokens += t;
    lines.push(line);
    ids.push(f.id);
  }

  if (!lines.length) return { text: '', tokens: 0, ids: [], dropped: pool.length };
  const text = [title, ...lines].join('\n');
  return { text, tokens: estimate(text), ids, dropped };
}
