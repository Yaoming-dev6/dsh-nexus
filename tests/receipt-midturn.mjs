// 「回执 = 自动任务」的回合内投递：中枢**正在跑回合**时，回执卡要进宿主收件箱的 next-step，
// 在下一个 step 就送达（不等回合结束）；中枢空闲时仍走 followup 唤醒。
//   node tests/receipt-midturn.mjs
//
// 机制依据（宿主源码，详见 docs/RECEIPT-MIDTURN-20261128.md）：
//   agent.steer(msg)  = inbox.splice('next-step', ..., [msg]) + wakeDriver()
//   agent.followup    = inbox.splice('next-turn', ...) + wakeDriver()
//   每个 step 边界都 claim 全部 next-step，但 next-turn 只在开新回合时 claim → followup 必须等回合结束。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, parentId } from './delegate-fixture.mjs';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const tick = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const bodyOf = (row) => (Array.isArray(row?.m?.content) ? row.m.content.map((c) => c.text).join('\n') : String(row?.m?.content || ''));

// 中枢绑定表：profile 指到临时目录，parentId 是本单的派单会话
const profile = mkdtempSync(join(tmpdir(), 'nexus-midturn-'));
process.env.DSH_PROFILE_DIR = profile;
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws', parentId]] }), 'utf8');

const h = harness();
h.mount({ dataDir: h.dataDir });

// 把 parent 补成宿主真实 agent 形态：status + inbox + steer/inject/followup。
// fixture 的 parent 只有 followup/inject，这里补齐「运行中投递」需要的部分，并按宿主的
// 入队语义分别记到 next-step / next-turn，才能断言「投进了哪条队列」。
const stepNotices = [], turnNotices = [], queue = { 'next-turn': [], 'next-step': [] };
const hub = h.parent;
hub.status = 'idle';
hub.inbox = {
  get nextTurn() { return queue['next-turn']; },
  get nextStep() { return queue['next-step']; },
  get hasPending() { return queue['next-turn'].length > 0 || queue['next-step'].length > 0; },
};
hub.steer = (m) => { stepNotices.push({ via: 'steer', m }); queue['next-step'].push(m); };
hub.inject = (m) => { stepNotices.push({ via: 'inject', m }); queue['next-step'].push(m); };
hub.followup = (m) => { turnNotices.push({ via: 'followup', m }); queue['next-turn'].push(m); };
const followupOk = hub.followup;

const inboxFile = (id) => join(h.dataDir, 'inbox', parentId, id + '.json');
const receiptOf = (id) => JSON.parse(readFileSync(inboxFile(id), 'utf8'));
// 模拟一次中枢回合内的 pre-step 边界（宿主会在这个边界 claim next-step）
const stepBoundary = (turn = 1) => h.emit('agent/pre-step', { agent: hub, messages: [], modelSelection: hub.model.current(), turn }, () => ({ kind: 'enter', messages: [] }));

// ---- A) 中枢正在跑回合：step 级投递，且只投一次 ----
hub.status = 'running';
const r1 = await h.dispatch({});
await tick();
ok('运行中枢派单成功', Boolean(r1 && r1.ok), JSON.stringify(r1).slice(0, 160));
const card1 = stepNotices.map(bodyOf).filter((t) => t.includes(String(r1?.id)));
ok('运行中收到 step 级投递（正好 1 张）', card1.length === 1, 'step=' + stepNotices.length);
ok('走的是 next-step 入队（不是 followup）', stepNotices.length === 1 && stepNotices[0].via === 'steer' && queue['next-step'].length === 1 && queue['next-turn'].length === 0,
  'via=' + stepNotices[0]?.via + ' step=' + queue['next-step'].length + ' turn=' + queue['next-turn'].length);
ok('短卡带「回执·即时」标识与任务号', card1[0].includes('【Nexus 回执·即时】') && card1[0].includes(String(r1.id)), card1[0].slice(0, 80));
ok('短卡带 subagent_result / subagent_ack 指令', card1[0].includes('subagent_result') && card1[0].includes('subagent_ack'));
ok('短卡不超过 6 行', card1[0].split('\n').length <= 6, 'lines=' + card1[0].split('\n').length);
ok('运行中不重复 followup', turnNotices.length === 0, 'followup=' + turnNotices.length);
const rec1 = existsSync(inboxFile(r1.id)) ? receiptOf(r1.id) : null;
ok('回执条目记下 receiptNoticeAt/announced 且仍未 ack', Boolean(rec1 && rec1.receiptNoticeAt && rec1.announced === true && rec1.seen === false),
  JSON.stringify(rec1 && { seen: rec1.seen, announced: rec1.announced, at: rec1.receiptNoticeAt }));

// ---- B) 同一回合再完成一单：各投一次，不重复 ----
const r2 = await h.dispatch({});
await tick();
const cards = stepNotices.map(bodyOf);
ok('第二单也在运行中投递', stepNotices.length === 2, 'step=' + stepNotices.length);
ok('同一任务只投递一次（第一单未被重投）', cards.filter((t) => t.includes(String(r1.id))).length === 1 && cards.filter((t) => t.includes(String(r2.id))).length === 1,
  'r1=' + cards.filter((t) => t.includes(String(r1.id))).length + ' r2=' + cards.filter((t) => t.includes(String(r2.id))).length);

// ---- C) 中枢空闲：仍走 followup，不做 step 投递 ----
hub.status = 'idle';
const r3 = await h.dispatch({});
await tick();
const turn3 = turnNotices.map(bodyOf).filter((t) => t.includes(String(r3.id)));
ok('空闲中枢仍收到 followup 长卡', turn3.length === 1 && turn3[0].includes('【Nexus 回执任务】'), 'followup=' + turnNotices.length);
ok('空闲时没有 step 级投递', stepNotices.length === 2, 'step=' + stepNotices.length);
const rec3 = receiptOf(r3.id);
ok('followup 也记 announced（避免下回合重复补卡）', rec3.announced === true && rec3.announcedVia === 'followup' && rec3.seen === false,
  JSON.stringify({ announced: rec3.announced, via: rec3.announcedVia }));

// ---- D) ack 之后不再投递 ----
// followup 通道故障 → 回执只落盘、推不出去，成为「待投递」条目
hub.followup = () => { throw new Error('followup down'); };
const r4 = await h.dispatch({});
await tick();
ok('followup 故障时回执只落盘（保持未推送）', receiptOf(r4.id).seen === false && receiptOf(r4.id).announced !== true,
  JSON.stringify({ seen: receiptOf(r4.id).seen, announced: receiptOf(r4.id).announced }));
const ack4 = await h.tool('ack', { id: r4.id });
ok('ack 把条目置 seen', Boolean(ack4 && ack4.ok) && receiptOf(r4.id).seen === true, JSON.stringify(ack4));
hub.status = 'running';
stepBoundary(2);
await tick();
ok('ack 后不再补投', stepNotices.map(bodyOf).every((t) => !t.includes(String(r4.id))), 'step=' + stepNotices.length);

// ---- E) 待投递判据 + 补投只一次 ----
// 仍然 followup 故障且中枢空闲 → 回执只落盘，成为「待投递」条目
hub.status = 'idle';
const before = stepNotices.length;
const r5 = await h.dispatch({});
await tick();
ok('未推送条目进入待投递判据', receiptOf(r5.id).seen === false && receiptOf(r5.id).announced !== true);
hub.status = 'running';
stepBoundary(3);
await tick();
const card5 = stepNotices.map(bodyOf).filter((t) => t.includes(String(r5.id)));
ok('中枢跑回合时补投一张短卡', stepNotices.length === before + 1 && card5.length === 1, 'delta=' + (stepNotices.length - before));
stepBoundary(4);
await tick();
ok('同一任务不重复补投', stepNotices.filter((n) => bodyOf(n).includes(String(r5.id))).length === 1);
ok('补投也写回执标记', receiptOf(r5.id).announced === true && Boolean(receiptOf(r5.id).receiptNoticeAt));
hub.followup = followupOk;

// ---- F) receiptMidTurn=false 时回到旧行为（followup） ----
const h2 = harness();
h2.mount({ dataDir: h2.dataDir, receiptMidTurn: false });
const offStep = [];
h2.parent.status = 'running';
h2.parent.steer = (m) => offStep.push(m);
h2.parent.inject = (m) => offStep.push(m);
const r6 = await h2.dispatch({});
await tick();
ok('receiptMidTurn=false 时不做 step 投递', offStep.length === 0, 'step=' + offStep.length);
ok('receiptMidTurn=false 时仍收到 followup', h2.notices.length === 1, 'notices=' + h2.notices.length);
h2.close();

h.close();
rmSync(profile, { recursive: true, force: true });
console.log(`\nreceipt-midturn: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
