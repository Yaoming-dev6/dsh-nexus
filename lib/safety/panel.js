/* Nexus safety panel (read-only). Served from /api/nexus/safety/panel.js. */
(() => {
  const $ = (id) => document.getElementById(id);
  const text = (id, value) => { const el = $(id); if (el) el.textContent = value == null ? '—' : String(value); };
  async function refresh() {
    text('at', new Date().toLocaleTimeString());
    try {
      const res = await fetch('/api/nexus/safety/status', { cache: 'no-store', headers: { accept: 'application/json' } });
      const j = await res.json();
      if (!res.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + res.status));
      text('health', j.health ? j.health.level : (j.level || '—'));
      text('checks', j.checks ? `${j.checks.passed || 0}/${j.checks.total || 0}` : '—');
      text('changes', j.changes ? `未声明 ${j.changes.undeclared || 0} · 待声明 ${j.changes.pending || 0} · 已声明 ${j.changes.declared || 0}` : '—');
      text('guard', j.guard ? `${j.guard.mode || '—'}（已拦 ${j.guard.blocked || 0} / 告警 ${j.guard.warned || 0}）` : '—');
      text('at', j.at || '—');
      const failed = Array.isArray(j.failed) ? j.failed : [];
      if (failed.length) text('health', (j.health ? j.health.level : 'yellow') + '：' + failed.map((f) => f.title || f.id).join('；'));
    } catch (err) {
      text('health', '读取失败：' + String(err && err.message || err));
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    refresh();
    const btn = document.getElementById('refresh');
    if (btn) btn.addEventListener('click', refresh);
  });
})();
