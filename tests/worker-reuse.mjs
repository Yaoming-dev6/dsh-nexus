// Offline contract regression. For the native AgentLoop A/B see release-1.7.0/host-check.py.
import assert from 'node:assert/strict';
import {harness, suite, targetId} from './delegate-fixture.mjs';
const s=suite('worker-reuse');
const packet={goal:'核对目标',constraints:'仅独立副本',confirmed:'确认编号21',evidence:'证据21',artifacts:'结果文件21',openIssues:'待确认21',acceptance:'验收终点21'};
async function test(name, body){
  await s.test(name,async()=>{
    const h=harness().mount({inheritPermissions:true});
    h.services.tokenMeter={contextPressure:()=>({projectedTokens:120,contextWindow:64000})};
    h.onCreated=a=>h.ws.sessionIds.push(a.session.id);
    try{await body(h);}finally{h.close();}
  });
}
function done(r){assert.equal(r.status,'done',JSON.stringify(r));return r;}
function actual(h,r){const m=h.agents.get(r.childSessionId).events.find(e=>e.type==='user/message'&&e.data.id===r.messageId);assert.ok(m);return m.data.content[0].text;}
await test('single candidate, omitted route, seven fields and reloaded ledger',async h=>{
  const a=done(await h.dispatch({handoff:packet,topic:'核对'}));assert.ok(actual(h,a).includes(JSON.stringify(packet)));
  h.disposeAll.forEach(d=>d());h.mount({inheritPermissions:true});
  const b=done(await h.dispatch({task:'复核',fromTaskId:a.id,topic:'核对'}));
  assert.equal(b.targetSessionId,a.childSessionId);assert.equal(b.turn,a.turn+1);assert.notEqual(a.messageId,b.messageId);assert.equal(h.created,1);
  assert.ok(actual(h,b).includes(JSON.stringify(packet)));assert.match(b.selectionReason,/同业务/);
});
await test('explicit target receives the full packet but does not establish worker ownership',async h=>{
  const a=done(await h.dispatch({targetSessionId:targetId,handoff:packet}));assert.ok(actual(h,a).includes(JSON.stringify(packet)));
  assert.notEqual(done(await h.dispatch()).childSessionId,targetId);
});
await test('fresh and reviewer remain isolated, explicit target honored',async h=>{
  const a=done(await h.dispatch({fresh:true}));const b=done(await h.dispatch({reviewOnly:true}));const c=done(await h.dispatch());
  assert.equal(new Set([a.childSessionId,b.childSessionId,c.childSessionId]).size,3);
  assert.equal(done(await h.dispatch({targetSessionId:targetId})).childSessionId,targetId);
  assert.equal((await h.dispatch({fresh:true,targetSessionId:targetId})).ok,false);
});
await test('parallel submissions reserve different workers',async h=>{
  const first=done(await h.dispatch());const rs=(await Promise.all([h.dispatch(),h.dispatch()])).map(done);
  assert.notEqual(rs[0].childSessionId,rs[1].childSessionId);assert.equal(rs.filter(r=>r.targetSessionId===first.childSessionId).length,1);
});
await test('a human turn rules out reuse',async h=>{
  const a=done(await h.dispatch());const w=h.last;w.start({id:'manual-01',role:'user',source:{kind:'user'},content:[{type:'text',text:'日程备忘'}]},false);w.log();w.reply('已记录');w.end('completed');
  assert.notEqual(done(await h.dispatch()).childSessionId,a.childSessionId);
});
for(const reason of ['cold','missing approval','changed approval','high pressure','unknown pressure'])await test('do not automatically use worker: '+reason,async h=>{
  const a=done(await h.dispatch());switch(reason){
    case 'cold':h.agents.delete(a.childSessionId);break;
    case 'missing approval':delete h.services.approval;break;
    case 'changed approval':h.last.session.approvalPolicy='never';break;
    case 'high pressure':h.services.tokenMeter.contextPressure=()=>({projectedTokens:60000,contextWindow:64000});break;
    case 'unknown pressure':delete h.services.tokenMeter;break;
  }
  assert.notEqual(done(await h.dispatch()).childSessionId,a.childSessionId);
});
await test('oversized single field and oversized combined input are rejected before delivery',async h=>{
  for(const input of [{handoff:{constraints:'长'.repeat(2001)}},{task:'a'.repeat(49000),handoff:{acceptance:'b'.repeat(1000)}}])assert.equal((await h.dispatch(input)).ok,false);
  assert.equal(h.sends.length,0);assert.equal(h.created,0);
});
await test('advice is non-dispatching and considers steps, growth and current pressure',async h=>{
  const advice=args=>h.tool('advice',args);assert.equal((await advice({})).recommendation,'local');
  assert.equal((await advice({steps:9})).recommendation,'delegate');assert.equal((await advice({growth:12500})).recommendation,'delegate');
  h.services.tokenMeter.contextPressure=()=>({projectedTokens:60000,contextWindow:64000});assert.equal((await advice({})).recommendation,'delegate');
  assert.equal((await advice({steps:-1})).ok,false);assert.equal(h.sends.length,0);
});
// Synthetic, source-shaped records; no production prompts or filesystem paths.
const samples=()=>[
  {kind:'agent-instructions',form:'instructions',baseline:true,baselineIdentity:'fixture',changes:[{action:'set',scope:'fixture',path:'fixture.md',digest:'a'.repeat(40)}]},
  {kind:'skill-catalog',form:'catalog',entries:[{name:'fixture',description:'fixture'}]},
  {kind:'time-context',form:'snapshot',sections:[{name:'time-context',text:'fixture'}]},
];
for(const scenario of ['valid','outside step','wrong turn','inbox','instructions shape','catalog shape','time section','wrong form','unknown kind'])await test('rc.5 host messages: '+scenario,async h=>{
  h.beforeStep=w=>{
    const sources=samples();
    if(scenario==='instructions shape')delete sources[0].changes[0].digest;
    if(scenario==='catalog shape')delete sources[1].entries[0].description;
    if(scenario==='time section')sources[2].sections[0].text='different';
    if(scenario==='wrong form')sources[1].form='snapshot';
    if(scenario==='unknown kind')sources[2].kind='other-context';
    const step={turn:w.open+(scenario==='wrong turn'?1:0),step:1};
    // Log the exact relay first, then host-projected messages, as the native loop does.
    w.log=()=>{
      if(scenario!=='outside step')w.session.append('step/start',step);
      w.session.append('user/message',w.msg);
      for(const source of sources){const m={id:'fixture-'+source.kind,role:'user',source,content:[{type:'text',text:'fixture'}]};
        if(scenario==='inbox' && source.kind==='skill-catalog')w.session.append('agent/inbox/spliced',{target:'next-step',start:0,removedCount:0,inserted:[m]});
        w.session.append('user/message',m);
      }
      if(scenario!=='outside step')w.session.append('step/end',step);
    };
  };
  const a=done(await h.dispatch());const b=done(await h.dispatch());
  assert.equal(b.childSessionId===a.childSessionId,scenario==='valid');
  if(scenario!=='valid')assert.match(b.selectionReason,/事件归属/);
});
s.end();
