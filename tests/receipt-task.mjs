// 「回执 = 自动任务」验收：子对话完成后，中枢应收到一条任务卡（不是普通聊天消息），
// 同时在 <dataDir>/inbox/<parentId>/<taskId>.json 落一条可处理、可 ack 的任务条目。
//   node tests/receipt-task.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, parentId } from './delegate-fixture.mjs';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const tick = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// 中枢绑定表：profile 指到临时目录，parentId 是本单的派单会话
const profile = mkdtempSync(join(tmpdir(), 'nexus-receipt-'));
process.env.DSH_PROFILE_DIR = profile;
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'nexus-hubs.v1.json'), JSON.stringify({ v: 1, entries: [['ws', parentId]] }), 'utf8');

const h = harness();
h.mount({ dataDir: h.dataDir });

// 1) 中枢派单完成后应收到任务卡
const r1 = await h.dispatch({});
await tick();
const notices = h.notices.map((m) => (Array.isArray(m?.content) ? m.content.map((c) => c.text).join('\n') : String(m?.content || '')));
ok('派单成功', Boolean(r1 && r1.ok), JSON.stringify(r1).slice(0, 160));
ok('中枢收到 1 条通知', notices.length === 1, 'notices=' + notices.length);
const card = notices[0] || '';
ok('通知是「回执任务」卡而不是普通消息', card.includes('【Nexus 回执任务】'), card.slice(0, 120));
ok('任务卡带标题', card.includes('- 标题：'));
ok('任务卡带耗时', /- 耗时：\d+s|未知/.test(card));
ok('任务卡带处理指令（result + ack）', card.includes('subagent_result') && card.includes('subagent_ack'));

// 2) inbox 里有结构化任务条目
const taskId = r1.id || r1.task?.id;
const inboxFile = join(h.dataDir, 'inbox', parentId, taskId + '.json');
ok('inbox 任务条目已落盘', existsSync(inboxFile), inboxFile);
let rec = null;
if (existsSync(inboxFile)) rec = JSON.parse(readFileSync(inboxFile, 'utf8'));
ok('条目字段齐全（id/status/delivery/receiptFile/seen）',
  Boolean(rec && rec.id === taskId && rec.status === 'done' && rec.delivery && rec.receiptFile && rec.seen === false),
  JSON.stringify(rec && Object.keys(rec)));
ok('条目带 durationSec', rec && (typeof rec.durationSec === 'number'), JSON.stringify(rec && rec.durationSec));

// 3) ack 把任务标记已处理
const ack = await h.tool('ack', { id: taskId });
ok('ack 返回 ok', Boolean(ack && ack.ok), JSON.stringify(ack));
const recAfter = JSON.parse(readFileSync(inboxFile, 'utf8'));
ok('ack 后 inbox 标记 seen + processedAt', recAfter.seen === true && Boolean(recAfter.processedAt), JSON.stringify({ seen: recAfter.seen, at: recAfter.processedAt }));

// 4) 非中枢会话：收不到推送（避免叫醒普通闲聊）
h.parent.session.id = 'session-normal-12345678';
h.parent.session.header.id = 'session-normal-12345678';
const before = h.notices.length;
const r2 = await h.dispatch({});
await tick();
ok('非中枢不再收到推送', h.notices.length === before, 'notices=' + h.notices.length);
ok('非中枢任务仍然正常完成', Boolean(r2 && r2.ok));

// 5) receiptMode=off 时不写 inbox（只落盘回执）
h.close();
rmSync(profile, { recursive: true, force: true });
console.log(`\nreceipt-task: ${pass}/${pass + fail} PASS`);
if (fail) process.exitCode = 1;
