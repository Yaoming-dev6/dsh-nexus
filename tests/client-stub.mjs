// Load the browser bundle in a stub module loader; catches syntax/factory-time errors.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass += 1; console.log('PASS ' + n); } else { fail += 1; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

let mod = null;
const React = {
  Component: class Component {},
  createElement: () => null,
  useEffect: () => {},
  useMemo: (fn) => (typeof fn === 'function' ? fn() : undefined),
  useRef: (v) => ({ current: v }),
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useSyncExternalStore: (_sub, get) => (typeof get === 'function' ? get() : undefined),
};
const window = { __ModuleLoader__: { load: (m) => { mod = m; } } };
const sandbox = {
  window, console, setTimeout, clearTimeout, fetch: async () => ({ ok: true, json: async () => ({}) }),
  document: { documentElement: { lang: 'zh-CN' }, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
  localStorage: { getItem: () => null, setItem: () => {} },
  navigator: { clipboard: { writeText: async () => {} } },
};
vm.runInNewContext(readFileSync(join(PKG, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' });
ok('client bundle 调用 ModuleLoader', Boolean(mod && mod.id === 'dsh-nexus' && typeof mod.factory === 'function'), JSON.stringify(mod && mod.id));
if (mod && typeof mod.factory === 'function') {
  let out = null;
  try { out = mod.factory((name) => (name === 'react' ? React : {})); } catch (e) { out = { error: String(e && e.message || e) }; }
  ok('client factory 可执行', out && !out.error && out.name === 'dsh-nexus' && typeof out.apply === 'function', JSON.stringify(out && (out.error || out.name)));
  if(out?.apply){
    const slots=[],effects=[],tabs=[];let disposed=false;
    out.apply({locale:{register(){},bind(){return k=>k;}},slots:{inject(_s,f){f();},register(s,c){slots.push([s,c]);}},sidebarRightTabs:{register(r){tabs.push(r);return ()=>{disposed=true;};}},effect(f){effects.push(f());}});
    ok('普通对话/中枢入口和协作面板保留',slots.some(([r])=>r.name==='conversation.hero.options')&&slots.some(([r])=>r.name==='conversation.composer.dock')&&slots.filter(([r])=>r.name==='sidebar.right.pane.tab').length===2&&tabs.length===1);
    for(const dispose of effects)dispose?.();ok('侧栏注册交给宿主清理',disposed);
  }
}
console.log(`\nclient-stub: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
