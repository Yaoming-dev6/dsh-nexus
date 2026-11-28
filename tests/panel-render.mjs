// Run with the installed DSH Electron in Node mode (ELECTRON_RUN_AS_NODE=1).
// Prints a file: URL for the browser tool. The optional --hold keeps the owned temp file for up to 3 minutes;
// default is a syntax-only probe without filesystem writes. No server, install, CDN, live fetch, or host DOM.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const production=fs.readFileSync(new URL('../client.js',import.meta.url),'utf8');
async function browserTest(vendor){
  const log=document.querySelector('#report'), root=document.querySelector('#panel'), fixture=document.querySelector('#fixture');
  const passes=[];const assert=(v,s)=>{if(!v)throw new Error(s);passes.push(s);log.textContent=passes.length+' PASS · '+s;};
  const wait=async f=>{const until=performance.now()+4000;let result;while(!(result=f())&&performance.now()<until)await new Promise(r=>setTimeout(r,25));if(!result)throw new Error('Timed out: '+String(f));return result;};
  try{
    const values=Object.values(vendor);const React=values.find(v=>v?.createElement&&v?.useState),dom=values.find(v=>typeof v?.createRoot==='function');
    if(!React||!dom)throw new Error('Host vendor exports unavailable: '+Object.entries(vendor).map(([k,v])=>[k,typeof v,v?.name,Object.keys(v||{}).slice(0,6)].join(':')).join(';'));
    const id='T-12345678-1234-4234-8234-123456789abc',running='T-12345678-1234-4234-8234-123456789abd',hub='session-hub-fixture',target='session-target-fixture',ws={id:'workspace-fixture',path:'fixture',hub,title:'隔离工作区',hubState:'ready',member:true,targets:[target]};
    const route={provider:'openai-codex',model:'gpt-6.2-astra',reasoningEffort:'high'};
    const row={id,reviewOnly:true,reviewGate:{stage:'validate',policy:'cross',crossFamilyCompleted:false,accepted:false},title:'校验交付',text:'核对模型和唯一回执',status:'failed',target,delivery:'existing',requestedRoute:route,actualRoute:null,expected:'独立回执',failure:'模型适配器拒绝 high',retryable:true},live={...row,id:running,status:'running',title:'运行中的任务',retryable:false,cancellable:true,failure:''};
    const posts=[],switches=[],healthQueries=[];let enabled=false,revision=0,globalEnabled=true,stale=false;
    const mode=()=>({sessionId:hub,mode:enabled?'nexus':'normal',requested:enabled?'nexus':'normal',enabled,globalEnabled,revision,source:revision?'ui':null,pending:false,warning:revision?null:'无本会话模式记录（全新或已移除），按普通模式。'});
    const pressure=()=>({provider:enabled?'openai-codex':'deepseek-official',model:enabled?'gpt-6.2-astra':'deepseek-flash',windowSource:enabled?'runtime':'provider-preset',contextWindow:enabled?400000:1048576,available:enabled,percent:enabled?37.5:null,pressure:enabled?150000:null,compactThreshold:280001,thresholdSource:'fixture:same-engine',warnings:[]});
    const commands={async execute(sid,line,files){if(sid!==hub||files.length)throw Error('wrong invocation');const response=(kind,b)=>({ok:true,value:{result:{kind,text:JSON.stringify(b)}}});if(line.startsWith('/nexus-mode-ui ')){const [,target,rev]=line.split(' ');if(Number(rev)!==revision||!globalEnabled)return response('error',{error:'revision/gate'});enabled=target==='on';revision++;switches.push(line);return response('success',mode());}const b=JSON.parse(line.slice('/nexus-panel '.length));if(b.op==='session-health'){healthQueries.push([sid,b]);return response('success',{sessionId:sid,status:'degraded',tasks:3,active:1,uncertain:0,checkedAt:'2026-11-28T00:00:00Z'});}if(!enabled||b.confirm!==true)return response('error',{error:'no confirmation or mode'});posts.push(b);if(b.op==='retry')return response('error',{error:'native-delegate-rejected',detail:'策略已撤回：不允许原模型'});if(b.op==='cancel'){live.status='cancelled';live.cancellable=false;return response('success',{task:live});}return response('success',{id:running,status:'running'});}};
    window.fetch=async (url,init={})=>{
      const q=new URL(url,'http://fixture/').searchParams;
      if(init.method==='POST')throw new Error('No HTTP mutations allowed');
      if(q.get('panel')==='status')return Response.json({ok:true,version:'fixture',modules:{}});
      if(stale&&q.has('workspace'))return Response.json({error:'outside-workspace'},{status:409});
      if(q.has('task'))return Response.json({task:q.get('task')===id?row:live,receipt:'',messages:[],timelineAvailable:true});
      if(q.has('workspace'))return Response.json({tasks:[row,live],available:true});
      return Response.json({sessionMode:mode(),pressure:pressure(),workspaces:enabled?[ws]:[],workspace:enabled?ws.id:null,session:hub,role:enabled?'hub':'normal',canBind:true});
    };
    const slots=[],ctx={remote:{commands},inject(_deps,f){f(this);},locale:{register(_n,c){this.copy=c.zh;},bind(){return k=>this.copy[k]||k;},subscribe(){return ()=>{};},getSnapshot(){return 'zh';}},sidebarRightTabs:{register:()=>()=>{}},sidebarRight:{openTab(){}},uiWorkspace:{openSession(){}},layout:{},slots:{register(o,c){slots.push([o,c]);},inject(_s,f){f();},entriesOfSlot:()=>[]},effect(fn){fn();}};
    window.nexusTestModule.factory(n=>{if(n!=='react')throw new Error(n);return React;}).apply(ctx);
    const slot=slots.find(([o])=>o.name==='sidebar.right.pane.tab')[1];dom.createRoot(root).render(React.createElement(slot,{sessionId:hub,useTabInfo:()=>({tab:{visible:true}})}));
    const button=(name,scope=root)=>[...scope.querySelectorAll('button')].find(e=>e.textContent.trim()===name&&!e.disabled);
    const click=async name=>(await wait(()=>button(name))).click(); const byLabel=name=>[...root.querySelectorAll('label')].find(e=>e.querySelector('span')?.textContent===name)?.querySelector('input,textarea,select');
    const fill=(el,value)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
    const fits=()=>{const panel=root.querySelector('article');return panel&&panel.scrollWidth<=panel.clientWidth+1&&[...panel.querySelectorAll('button,input,select,textarea')].every(e=>e.getBoundingClientRect().right<=panel.getBoundingClientRect().right+1);};
    await wait(()=>button('开启 Nexus'));assert(root.textContent.includes('本会话：普通模式')&&!button('派活'),'普通模式显示且不出现干预操作');assert(root.textContent.includes('deepseek-official')&&root.textContent.includes('估算窗口')&&root.textContent.includes('尚无可信水位')&&root.textContent.includes('fixture:same-engine'),'首步展示 provider 预设和阈值来源，不捏造百分比');await click('开启 Nexus');assert(switches.length===0,'切换前显示确认，不提前写入');await click('确认');await wait(()=>root.querySelector('[data-role=hub]'));assert(root.textContent.includes('37.5%')&&root.textContent.includes('宿主实测')&&root.textContent.includes('gpt-6.2-astra')&&switches[0]==='/nexus-mode-ui on 0','模式回执与切换后的 GPT 实测预算在同一会话显示');
    const details=await wait(()=>root.querySelector('[data-nx-mode] details'));details.querySelector('summary').click();await wait(()=>details.open);assert(healthQueries.length===0,'展开详情不会自动读取账本诊断');await click('检查本会话账本');await wait(()=>details.textContent.includes('账本投影可能失步'));assert(healthQueries.length===1&&healthQueries[0][0]===hub&&Object.keys(healthQueries[0][1]).join()==='op'&&root.textContent.includes('本会话：Nexus 模式')&&details.textContent.includes('/nexus status'),'警告来自当前会话真实命令入口，只影响账本提示，不改变模式');details.querySelector('summary').click();
    await click('派活');await wait(()=>byLabel('任务目标'));assert(fits(),'320px 派单无横向溢出');
    const selector=byLabel('派单模型');assert(selector.options.length===4&&!byLabel('推理等级（可选）'),'默认继承且不固化 effort');
    fill(selector,'openai-codex/gpt-6.2-sol');await wait(()=>byLabel('推理等级（可选）'));fill(byLabel('推理等级（可选）'),'max');fill(selector,'openai-codex/gpt-6.2-astra');await wait(()=>byLabel('推理等级（可选）').value==='');assert(true,'切模型清空上个模型的 effort');
    fill(byLabel('任务目标'),'核对夹具');fill(byLabel('目标会话'),target);fill(byLabel('推理等级（可选）'),'high'); // tab and submit share a label: target the form below
    const submit=await wait(()=>root.querySelector('form button[type=submit]:not(:disabled)'));submit.click();await wait(()=>root.querySelector('[role=alertdialog]'));assert(posts.length===0&&root.textContent.includes('这一步退不回去'),'派单揭示成本及不可逆影响，未确认不发');await click('确认');
    await wait(()=>posts.length===1&&root.textContent.includes('请求取消任务'));assert(posts[0].provider===route.provider&&posts[0].model===route.model&&posts[0].reasoningEffort==='high'&&posts[0].targetSessionId===target,'派单请求传递目标/Astra/effort');
    await click('请求取消任务');assert(posts.length===1,'取消先确认、不提前发请求');await click('确认');await wait(()=>posts.length===2&&root.textContent.includes('已取消'));assert(posts[1].op==='cancel'&&posts[1].id===running,'按原 ID 取消后刷新状态');
    await click('返回');await wait(()=>root.querySelector('.nxTaskRow'));root.querySelector('.nxTaskRow').click();await wait(()=>button('按原单重派'));assert(root.textContent.includes('模型适配器拒绝 high')&&root.textContent.includes(row.text)&&root.textContent.includes(target),'目标、路由和失败原因可见');
    assert(root.querySelector('[data-review="reviewPending"]')?.textContent.includes('独立只读审查单')&&root.textContent.includes('尚未完成跨家族审核'),'审查单身份与是否跨审分别显示');
    await click('按原单重派');await wait(()=>root.querySelector('[role=alertdialog]'));assert(root.querySelector('[role=alertdialog]').textContent.includes('副作用')&&posts.length===2,'重派显示副作用确认');await click('确认');await wait(()=>root.textContent.includes('策略已撤回：不允许原模型'));assert(Object.keys(posts[2]).sort().join()===['op','id','workspace','hub','confirm','confirmSideEffects'].sort().join()&&posts[2].id===id,'重派仅回传原 ID + 确认，拒绝原因显示');
    assert(fits(),'320px 拒绝结果及操作不溢出');fixture.style.width='480px';document.body.classList.add('dark');await new Promise(requestAnimationFrame);assert(fits(),'480px 深色布局无横向溢出');
    stale=true;document.dispatchEvent(new Event('visibilitychange'));await wait(()=>!root.querySelector('[data-review]')&&!root.textContent.includes(row.text));assert(!button('按原单重派'),'绑定失效后清除已缓存的审查详情和旧操作');
    await click('退回普通模式');await click('确认');await wait(()=>button('开启 Nexus'));assert(!button('派活')&&switches[1]==='/nexus-mode-ui off 1','退回普通模式后动作消失');globalEnabled=false;document.dispatchEvent(new Event('visibilitychange'));await wait(()=>root.textContent.includes('全局总闸已关闭'));assert(!button('开启 Nexus'),'全局关闭不能会话开启');
    log.textContent='PASS '+passes.length+'/'+passes.length+' · 真实客户端渲染与交互';console.info(log.textContent,passes.join(' | '));document.title=log.textContent;
  }catch(e){log.textContent='FAIL '+String(e.stack||e).slice(0,1500);document.title='FAIL · render fixture';console.error(log.textContent);}
}
if(!process.argv.includes('--hold')){console.log('panel-render: run this script in the installed DSH Node runtime with --hold; inspect the printed local URL (no live host).');}
else {
  if(!process.env.DSH_INSTALL_DIR)throw new Error('DSH_INSTALL_DIR required');
  const req=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json'));
  const dist=path.join(path.dirname(req.resolve('@deepseek-ai/dsh-web-frontend/package.json')),'dist');
  const index=fs.readFileSync(path.join(dist,'index.html'),'utf8');
  const entry=index.match(/href="\.\/(assets\/vendor-[\w-]+\.js)"/u)?.[1],main=index.match(/src="\.\/(assets\/index-[\w-]+\.js)"/u)?.[1];
  if(!entry||!main)throw new Error('Installed DSH build not recognized');
  const asModule=b=>'data:text/javascript;base64,'+Buffer.from(b).toString('base64');
  const shell=fs.readFileSync(path.join(dist,main),'utf8'),match=shell.match(/return\{react:([\w$]+),"react\/jsx-runtime":[\w$]+,"react-dom":[\w$]+,"react-dom\/client":([\w$]+)/u);
  // rc.5 bundles the licensed React, JSX, Scheduler and ReactDOM builds contiguously. Take only
  // these library bodies; the test must never evaluate the DSH application bootstrap or a host UI.
  const start=shell.search(/var [\w$]+=\{exports:\{\}\},[\w$]+=\{\};\/\*\*\s*\* @license React\s*\* react\.production\.min\.js/u);
  const end=match?shell.indexOf(';',shell.indexOf(','+match[2]+'=Qu({__proto__:null,default:')):-1;
  if(!match||start<0||end<start||end-start>400000||!shell.slice(start,end).includes('react-dom.production.min.js'))throw new Error('Unsupported installed React distribution; no fixture was rendered');
  const interop='const qa=v=>v&&v.__esModule&&"default" in v?v.default:v,Qu=(namespace,imports)=>Object.assign(namespace,...imports);';
  const vendor=asModule(interop+shell.slice(start,end+1)+`\nexport {${match[1]} as React,${match[2]} as ReactDOM};`);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-panel-render-'+(process.env.DSH_SESSION_ID||'local')+'-')),file=path.join(dir,'fixture.html');
  try{
    const css=`*{box-sizing:border-box} body{font:14px system-ui;margin:12px;background:#eeeeef;color:#151519;--dsw-alias-bg-layer-1:white;--dsw-alias-bg-base:white;--dsw-alias-label-primary:#171819;--dsw-alias-label-secondary:#444951;--dsw-alias-label-tertiary:#5b6064;--dsw-alias-border-l1:#d3d5da;--dsw-alias-border-l2:#b1b4b9;--dsw-alias-state-error-primary:#ab3434;--dsw-alias-state-warn-primary:#915709;--dsw-alias-button-primary-fill:#183e86;--dsw-alias-label-primary-foreground:white;--dsw-radius-sm:5px;--dsw-radius-md:7px}.dark{background:#181a1d;color:white;--dsw-alias-bg-layer-1:#272a30;--dsw-alias-bg-base:#181a1d;--dsw-alias-label-primary:#f4f4f5;--dsw-alias-label-secondary:#c8c9cd;--dsw-alias-label-tertiary:#b1b4bb;--dsw-alias-state-error-primary:#ffa4a4;--dsw-alias-state-warn-primary:#ecc28a;--dsw-alias-border-l1:#43454b;--dsw-alias-border-l2:#63676d}#fixture{width:320px;max-width:100%;height:82vh}#panel{height:100%}#report{overflow-wrap:anywhere}`;
    const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; connect-src 'none'"><title>Isolated Nexus fixture</title><style>${css}</style><header id="report">正在运行真实组件</header><main id="fixture"><div id="panel"></div></main><script>const reportFailure=e=>{document.title='FAIL · bootstrap';document.getElementById('report').textContent='FAIL '+String(e?.message||e?.reason||e).slice(0,250);console.error(document.getElementById('report').textContent);};window.addEventListener('error',reportFailure);window.addEventListener('unhandledrejection',reportFailure);window.__ModuleLoader__={load:m=>window.nexusTestModule=m};</script><script>${production.replace(/<\/script/gi,'<\\/script')}</script><script type="module">import * as vendor from '${vendor}';(${browserTest.toString()})(vendor);</script></html>`;
    fs.writeFileSync(file,html,{mode:0o600,flag:'wx'});console.log(pathToFileURL(file).href);console.log('client SHA256:',createHash('sha256').update(production).digest('hex'),'vendor:',entry);
    // The bounded process owns cleanup. Enter via stdin to finish early, including after assertions fail.
    const lifetime=Math.min(180000,Math.max(15000,Number(process.env.NEXUS_PANEL_FIXTURE_MS)||180000));
    await new Promise(done=>{const t=setTimeout(done,lifetime);process.stdin.once('data',()=>{clearTimeout(t);done();});});
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
