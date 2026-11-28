// rc.5 Auto is a session-scoped authorization gate, NOT just a sandbox mode.
// Plan mode is collaboration guidance, not a file sandbox. A Nexus relay cannot
// transfer either contract to an ordinary new Session, so do not dispatch under them.
const autoDenied = 'Auto 权限预设的逐调用审核不能安全地转移给 Nexus 普通子会话；不派单。';
const planDenied = '原生 Plan Mode 正在生效或等待生效；不执行 Nexus 派单。';
const folded = new WeakMap();
function loggedPolicy(session) {
  const seq = session.seq;
  let state = Number.isSafeInteger(seq) && folded.get(session);
  if (state && state.seq === seq) return state;
  if (!state || state.seq > seq) state = {seq:0};
  for (const e of session.snapshotEvents(state.seq)) {
    if (e.type === 'permission/preset') state.preset = e.data.preset;
    if (e.type === 'plan/mode') state.plan = e.data.active;
  }
  if (Number.isSafeInteger(seq)) { state.seq = seq; folded.set(session, state); }
  return state;
}
export function verifyHostPolicy(ctx, agent) {
  const session = agent?.session;
  if (!session) throw new Error('无法核对派单会话的宿主策略。');
  const get = key => agent.ctx?.get?.(key) ?? ctx.get(key);
  const presets = get('permissionPresets');
  const plan = get('planMode');
  const logged = loggedPolicy(session);
  // An unavailable Auto integration may no longer advertise Auto even though
  // the durable selection still requests it. Do not substitute ordinary Full.
  if (presets != null) {
    const current = presets.current(session);
    if (typeof current !== 'string' || !current || current === 'auto') throw new Error(autoDenied);
  }
  if (logged.preset === 'auto') throw new Error(autoDenied);
  if (plan != null) {
    const state = plan.get(agent);
    if (state?.active !== false || (state.pending !== undefined && state.pending !== false)) throw new Error(planDenied);
  }
  if (logged.plan) throw new Error(planDenied);
}
export function verifyColdPolicy(state, events) {
  if (state.permissions?.currentValue === 'auto' || events?.findLast(e => e.type === 'permission/preset')?.data.preset === 'auto') throw new Error(autoDenied);
  if (state.plan?.active || state.plan?.pending || events?.findLast(e => e.type === 'plan/mode')?.data.active) throw new Error(planDenied);
}
