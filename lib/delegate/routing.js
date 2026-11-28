// Product billing boundary, intersected with the dispatching session's recorded policy.
const supported = new Set(['deepseek-official/deepseek-flash', 'openai-codex/gpt-6.2-sol', 'openai-codex/gpt-6.2-astra']);
export const sameRoute = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
export function selection(value) {
  const { provider, model, reasoningEffort } = value || {};
  if (provider === 'deepseek-account') throw new Error('禁止私人计费路由 deepseek-account。');
  if (!provider || !model) throw new Error('无法证明当前模型：provider 和 model 必须成对提供。');
  if (!supported.has(`${provider}/${model}`)) throw new Error('未授权的模型：' + provider + '/' + model);
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !reasoningEffort.trim())) throw new Error('reasoningEffort 不能为空。');
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}
export function defaultsOf(raw) {
  const [provider, model, effort] = [raw.defaultProvider, raw.defaultModel, raw.defaultReasoningEffort].map(v => String(v ?? '').trim());
  return provider || model || effort ? selection({ provider, model, reasoningEffort: effort || undefined }) : null;
}
export function authorize(parent, value) {
  const route = selection(value);
  const policy = parent.session.snapshotEvents().find(e => e.type === 'subagent/model-selection-policy');
  const choices = policy === undefined ? [parent.model?.current?.()] : policy.data?.allowedModels;
  if (!Array.isArray(choices) || !choices.some(x => x?.provider === route.provider && x.model === route.model)) throw new Error('模型未获当前派单会话授权。');
  return route;
}
export function getRoute(parent, args, defaults, target) {
  const explicit = args.provider !== undefined || args.model !== undefined || args.reasoningEffort !== undefined;
  return authorize(parent, explicit ? args : target ? target.model?.current?.() : defaults ?? parent.model?.current?.());
}
export async function preflight(agent, route, signal) {
  const resolved = await agent.ctx.get('llm').resolveCallConfig(route, signal);
  if (resolved?.provider !== route.provider || resolved?.model !== route.model || (route.reasoningEffort !== undefined && resolved.reasoningEffort !== route.reasoningEffort)) throw new Error('适配器返回不匹配的有效路由；停止派单。');
}
