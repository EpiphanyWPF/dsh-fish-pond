import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import zlib, { zstdCompressSync } from 'node:zlib';
import crypto from 'node:crypto';
import { buildWakeRRule, isOwnWakeTask, isPondWakeTask, listAllScheduleTasks, sameWorkspacePath, syncWakeSchedule, wakeHoursFor } from '../lib/init.js';
import { buildBrief } from '../lib/brief.js';
import { commitRecords } from '../lib/commit.js';
import { searchMemory } from '../lib/search.js';
import { searchMemoryHybrid } from '../lib/vector-search.js';
import { checkPond } from '../lib/check.js';
import { recentChat, rollRecentChat, refreshTempState, formatTempMd } from '../lib/chat-memory.js';
import { importSessions } from '../lib/import.js';
import { sessionsDirName, writeTextAtomic } from '../lib/util.js';
import { scanText } from '../lib/content-filter.js';
import { isAutoUserText, isSystemText, parseSessionMessages, readSessionTextResult } from '../lib/session-io.js';
import { acquireLock, releaseLock, runWithLock, normalizeLockKey } from '../lib/lock.js';
import { createSessionScope, claimsFilePath, claimsDiagnostics, claimSession } from '../lib/pond-scope.js';
import {
  captureConversationSignals,
  captureLayeredPreferences,
  ensureDecisionIndex,
  findDecisionConflicts,
  listDecisions,
  mutateDecision,
  pendingLayerCandidates,
  readEmotions,
  resetEmotion,
  reviewLayerCandidate,
  selectMemoryLayers,
} from '../lib/memory-system.js';

const oldDshHomeEnv = process.env.DSH_HOME;
const smokeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-home-'));
process.env.DSH_HOME = smokeHome;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-test-'));
const root = path.join(tmp, 'dafeiyu');
const tools = new Map();
const calls = { created: [], deleted: [] };
let llmServiceReads = 0;

const schedule = {
  tasks: [],
  async list() {
    return { items: this.tasks.slice(), total: this.tasks.length, shown: this.tasks.length, limit: 200, offset: 0 };
  },
  async create(request, actorSessionId) {
    calls.created.push({ request, actorSessionId });
    const task = {
      id: `schedule-${calls.created.length}`,
      title: request.title,
      prompt: request.prompt,
      kind: request.timing.kind,
      rrule: request.timing.rrule,
      target: request.target,
      status: 'active',
      scheduledAt: '2026-12-20T00:00:00.000Z',
    };
    this.tasks.push(task);
    return task;
  },
  async edit(request, actorSessionId) {
    calls.deleted.push({ request, actorSessionId });
    this.tasks = this.tasks.filter((t) => t.id !== request.id);
    return { id: request.id };
  },
};

const ctx = {
  tools: {
    register(def) {
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
  },
  workingDirectory: {
    async ensure() {
      return tmp;
    },
  },
  get(name) {
    if (name === 'llm') llmServiceReads += 1;
    return name === 'schedule' ? schedule : undefined;
  },
};

apply(ctx, { dataDir: 'dafeiyu', presetId: 'fish-pond' });
assert.deepEqual([...tools.keys()].sort(), ['fish_brief', 'fish_check', 'fish_commit', 'fish_decision', 'fish_emotion', 'fish_import', 'fish_init', 'fish_layer', 'fish_search']);
const exec = { agent: { session: { id: 'session-test' } }, signal: new AbortController().signal };

// 1. 未初始化时 fish_brief 给出引导而不是报错
const before = await tools.get('fish_brief').execute({}, exec);
assert.match(before, /还没建窝/);

// 2. 默认作息：01:00–09:00 睡 → 醒着的小时是 0,9..23
assert.deepEqual(wakeHoursFor('01:00', '09:00'), [0, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
assert.deepEqual(wakeHoursFor('22:00', '08:00'), [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
assert.deepEqual(wakeHoursFor('00:00', '00:00'), []);
// 2b. 非整点作息按真实分钟算触发点（心跳分钟 = 醒来分钟）
assert.deepEqual(wakeHoursFor('01:15', '09:30'), [0, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
assert.deepEqual(wakeHoursFor('22:45', '07:15'), [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
const rule = buildWakeRRule({ name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', timeZone: 'Asia/Shanghai' }, { now: new Date('2026-12-19T02:00:00Z') });
assert.match(rule.rrule, /^DTSTART;TZID=Asia\/Shanghai:20261219T000000\nRRULE:FREQ=DAILY;BYHOUR=0,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23;BYMINUTE=0$/);
const halfRule = buildWakeRRule({ name: '小蓝', sleepStart: '01:15', sleepEnd: '09:30', timeZone: 'Asia/Shanghai' }, { now: new Date('2026-12-19T02:00:00Z') });
assert.match(halfRule.rrule, /^DTSTART;TZID=Asia\/Shanghai:20261219T003000\nRRULE:FREQ=DAILY;BYHOUR=0,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23;BYMINUTE=30$/);

// 3. 初始化
const initText = await tools.get('fish_init').execute({
  name: '小蓝',
  personality: '有点懒，爱吃，说话直',
  user_name: '阿明',
  sleep_start: '01:00',
  sleep_end: '09:00',
}, exec);
assert.match(initText, /鱼窝建好了/);
assert.match(initText, /心跳：已登记/);
for (const rel of [
  'fish.json', 'persona.md', 'state.json', 'wake.md', 'thread.md', 'half.md', 'interest.md', 'brief.md',
  'memory/long-term.md', 'memory/details.md', 'memory/corrections.md', 'feed/inbox.md', 'feed/log.csv',
]) {
  assert.ok(fs.existsSync(path.join(root, rel)), `missing ${rel}`);
}
assert.equal(schedule.tasks.length, 1);
assert.equal(schedule.tasks[0].title, '鱼塘心跳 · 小蓝');
assert.equal(schedule.tasks[0].kind, 'rrule');
assert.deepEqual(schedule.tasks[0].target, { kind: 'new', create: { cwd: tmp, agentPreset: 'fish-pond' } });
assert.match(schedule.tasks[0].prompt, /fish_brief/);
assert.equal(calls.created[0].actorSessionId, 'session-test');

// P1: explicit user requests to remember a fact are persisted at the next brief.
const currentSessionDir = path.join(smokeHome, 'sessions', sessionsDirName(tmp), 'session-test');
fs.mkdirSync(currentSessionDir, { recursive: true });
const explicitRequest = {
  type: 'user/message',
  time: Date.now(),
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请记住：我喜欢无糖豆浆。' }] },
};
fs.writeFileSync(path.join(currentSessionDir, 'session.v4.jsonl'), [
  JSON.stringify({ type: 'session', id: 'session-test', agentPreset: 'fish-pond' }),
  JSON.stringify(explicitRequest),
].join('\n') + '\n');
const explicitBrief = await tools.get('fish_brief').execute({}, exec);
assert.match(explicitBrief, /已自动保存主人明确要求记住的内容：我喜欢无糖豆浆/);
const longtermAfterExplicit = fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8');
assert.match(longtermAfterExplicit, /我喜欢无糖豆浆/);
await tools.get('fish_brief').execute({}, exec);
assert.equal((fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8').match(/^.*我喜欢无糖豆浆.*$/gm) || []).length, 1);

// 4. 再初始化（改作息）不丢日记和状态，替换旧心跳
const journalFile = fs.readdirSync(path.join(root, 'memory', 'journal'))[0];
fs.appendFileSync(path.join(root, 'memory', 'journal', journalFile), '\n## 2026-12-19 12:00\n今天吃了小虾。\n');
const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
state.wakes = 3;
fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state, null, 2));
const again = await tools.get('fish_init').execute({
  name: '小蓝', personality: '有点懒，爱吃，说话直', user_name: '阿明', sleep_start: '22:00', sleep_end: '08:00',
}, exec);
assert.match(again, /08:00、09:00/);
assert.equal(schedule.tasks.length, 1);
assert.equal(schedule.tasks[0].rrule.includes('BYHOUR=8,9,10,11,12,13,14,15,16,17,18,19,20,21;'), true);
assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).wakes, 3);
assert.match(fs.readFileSync(path.join(root, 'memory', 'journal', journalFile), 'utf8'), /今天吃了小虾/);
assert.match(fs.readFileSync(path.join(root, 'persona.md'), 'utf8'), /名字：小蓝/);
assert.match(fs.readFileSync(path.join(root, 'persona.md'), 'utf8'), /作息：22:00 睡，08:00 醒/);

// 4b. 只改名字、其余参数不填时，原来的称呼/性格/作息都保留；自动生成的人设跟着更新
const again2 = await tools.get('fish_init').execute({ name: '小蓝' }, exec);
assert.match(again2, /作息：22:00 睡，08:00 醒/);
const fishAfter = JSON.parse(fs.readFileSync(path.join(root, 'fish.json'), 'utf8'));
assert.equal(fishAfter.userName, '阿明');
assert.equal(fishAfter.personality, '有点懒，爱吃，说话直');
assert.equal(fishAfter.sleepStart, '22:00');
assert.equal(fishAfter.sleepEnd, '08:00');
assert.match(fs.readFileSync(path.join(root, 'persona.md'), 'utf8'), /性格：有点懒，爱吃，说话直/);
assert.match(fs.readFileSync(path.join(root, 'persona.md'), 'utf8'), /作息：22:00 睡，08:00 醒/);

// 4c. 新心跳建失败时，旧心跳不能先被删掉
let editCalled = 0;
const failingSchedule = {
  tasks: [{ id: 'old-heart', title: '鱼塘心跳 · 小蓝', target: { kind: 'new', create: { cwd: tmp, agentPreset: 'fish-pond' } } }],
  async list() { return { items: this.tasks.slice() }; },
  async create() { throw new Error('boom'); },
  async edit() { editCalled++; return { id: 'old-heart' }; },
};
const failedWake = await syncWakeSchedule(failingSchedule, {
  workspaceCwd: tmp,
  root,
  fish: { name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true },
  actorSessionId: 'session-test',
});
assert.equal(failedWake.ok, false);
assert.match(failedWake.message, /旧心跳没动/);
assert.equal(failingSchedule.tasks.length, 1);
assert.equal(editCalled, 0);

// 5. fish_brief 拼装并写回 brief.md
const briefText = await tools.get('fish_brief').execute({}, exec);
assert.match(briefText, /# brief · 小蓝/);
assert.match(briefText, /阿明/);
assert.match(briefText, /有点懒，爱吃/);
assert.match(briefText, /今天吃了小虾/);
assert.match(briefText, /还没消化的投喂/);
assert.equal(fs.readFileSync(path.join(root, 'brief.md'), 'utf8'), briefText);
assert.ok(briefText.length <= 12000);

// 5b. fish_search 按词搜旧事
const found = await tools.get('fish_search').execute({ query: '小虾' }, exec);
assert.equal(llmServiceReads, 0, '本地检索不应读取或等待 LLM 服务');
assert.match(found, /找到 1 条/);
assert.match(found, /命中 1 个文件\/分段/);
assert.match(found, /dafeiyu\/memory\/journal\//);
assert.match(found, /今天吃了小虾/);
assert.match(found, /2026-12-19 12:00/);
const foundLong = await tools.get('fish_search').execute({ query: '阿明' }, exec);
assert.match(foundLong, /找到 \d+ 条/);
assert.match(foundLong, /persona\.md/);
const foundNone = await tools.get('fish_search').execute({ query: '不存在的词zzz' }, exec);
assert.match(foundNone, /没找到/);
const foundLimit = await tools.get('fish_search').execute({ query: '小虾 阿明', limit: 1 }, exec);
assert.match(foundLimit, /只列前 1 条/);
const emptyQuery = await tools.get('fish_search').execute({ query: '  ' }, exec);
assert.match(emptyQuery, /给个词再搜/);
// 5b2. 查询清洗：问句里的「请问/是多少」不参与找词
const cleanedQuery = await tools.get('fish_search').execute({ query: '请问小虾是多少' }, exec);
assert.match(cleanedQuery, /找到 1 条/);
assert.match(cleanedQuery, /今天吃了小虾/);
// 5b3. 页（文件）聚合：同一文件多节命中只输出最相关的一节
fs.appendFileSync(path.join(root, 'memory', 'journal', journalFile), '\n## 2026-12-19 13:00\n又吃了小虾。\n');
const aggregated = await tools.get('fish_search').execute({ query: '小虾' }, exec);
assert.match(aggregated, /找到 1 条/);
assert.doesNotMatch(aggregated, /只列前/);
// 5b4. 查询清洗只洗两头的问句词，不伤专名、原话和版本号
const sm = (q) => searchMemory(root, q, { now: Date.parse('2026-12-21T12:00:00+08:00') });
assert.equal(sm('十万个为什么').cleanedQuery, '十万个为什么');
assert.equal(sm('的士司机').cleanedQuery, '的士司机');
assert.equal(sm('0.5.0').cleanedQuery, '0.5.0');
assert.equal(sm('有什么好看的').cleanedQuery, '有什么好看的');
assert.equal(sm('请问小虾是多少').cleanedQuery, '小虾');
// 5b5. 文件聚合保留的是最高分那一节（第一节弱命中、第二节强命中）
fs.mkdirSync(path.join(root, 'memory', 'topics'), { recursive: true });
fs.writeFileSync(path.join(root, 'memory', 'topics', 'agg-test.md'), '# 测试文件\n\n## 第一节\n蓝莓\n\n## 第二节\n蓝莓 蓝莓 蓝莓\n');
const aggHit = sm('蓝莓');
assert.equal(aggHit.total, 1);
assert.match(aggHit.hits[0].title, /第二节/);

// 5c. brief 取最近两篇有内容的日记结尾；今天的空文件不能挡住昨天
const tmpBrief = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-brief-'));
const journalDir = path.join(tmpBrief, 'memory', 'journal');
fs.mkdirSync(journalDir, { recursive: true });
fs.writeFileSync(path.join(journalDir, '2026-12-19.md'), '# 2026-12-19\n\n## 2026-12-19 21:00\n前天的事。\n');
fs.writeFileSync(path.join(journalDir, '2026-12-20.md'), '# 2026-12-20\n\n## 2026-12-20 22:00\n昨天的事。\n');
fs.writeFileSync(path.join(journalDir, '2026-12-21.md'), '# 2026-12-21\n');
const briefEmptyToday = buildBrief(tmpBrief, { now: new Date('2026-12-21T10:00:00+08:00') }).text;
assert.match(briefEmptyToday, /最近日记（2026-12-20、2026-12-19，结尾）/);
assert.match(briefEmptyToday, /昨天的事/);
assert.match(briefEmptyToday, /前天的事/);
fs.writeFileSync(path.join(journalDir, '2026-12-21.md'), `# 2026-12-21\n\n## 2026-12-21 09:00\n【最开头】${'开头'.repeat(400)}\n今天收尾的话。\n`);
const briefWithToday = buildBrief(tmpBrief, { now: new Date('2026-12-21T10:00:00+08:00') }).text;
assert.match(briefWithToday, /最近日记（2026-12-21、2026-12-20，结尾）/);
assert.match(briefWithToday, /今天收尾的话/);
assert.doesNotMatch(briefWithToday, /【最开头】/);
fs.rmSync(tmpBrief, { recursive: true, force: true });

// 5d. 临时状态过期不拼入 brief；check 对毫秒时间戳和 ISO 字符串都能正确判断
const tmpTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-temp-'));
fs.writeFileSync(path.join(tmpTemp, 'fish.json'), JSON.stringify({ name: '小蓝' }));
const tempMdPath = path.join(tmpTemp, 'memory', 'temp-state.md');
const tempJsonPath = path.join(tmpTemp, 'memory', 'temp-state.json');
fs.mkdirSync(path.dirname(tempMdPath), { recursive: true });
fs.writeFileSync(tempMdPath, '过期临时状态不该出现');
fs.writeFileSync(tempJsonPath, JSON.stringify({ expiresAt: '2026-12-21T11:00:00+08:00' }));
const fixedTempNow = new Date('2026-12-21T12:00:00+08:00');
let tempBrief = buildBrief(tmpTemp, { now: fixedTempNow }).text;
assert.doesNotMatch(tempBrief, /过期临时状态不该出现/);
fs.writeFileSync(tempMdPath, '有效临时状态');
fs.writeFileSync(tempJsonPath, JSON.stringify({ expiresAt: '2026-12-21T13:00:00+08:00' }));
tempBrief = buildBrief(tmpTemp, { now: fixedTempNow }).text;
assert.match(tempBrief, /有效临时状态/);
let tempCheck = await checkPond(tmpTemp, { now: fixedTempNow });
assert.match(tempCheck, /临时状态有效到/);
assert.doesNotMatch(tempCheck, /临时状态已过期/);
fs.writeFileSync(tempJsonPath, JSON.stringify({ expiresAt: Date.parse('2026-12-21T11:00:00+08:00') }));
tempCheck = await checkPond(tmpTemp, { now: fixedTempNow });
assert.match(tempCheck, /临时状态已过期/);
fs.rmSync(tmpTemp, { recursive: true, force: true });

// 6. 关闭心跳
const off = await tools.get('fish_init').execute({
  name: '小蓝', user_name: '阿明', sleep_start: '22:00', sleep_end: '08:00', wake_enabled: false,
}, exec);
assert.match(off, /已关闭/);
assert.equal(schedule.tasks.length, 0);

// 7. 没有 schedule 服务时也能建窝
const ctxNoSchedule = { ...ctx, get: () => undefined };
const tools2 = new Map();
ctxNoSchedule.tools = { register(def) { tools2.set(def.name, def); return () => {}; } };
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-test2-'));
const ctx2 = { ...ctxNoSchedule, workingDirectory: { async ensure() { return tmp2; } } };
apply(ctx2, { dataDir: 'dafeiyu', presetId: 'fish-pond' });
const noSched = await tools2.get('fish_init').execute({ name: '小红' }, { agent: { session: { id: 's2' } } });
assert.match(noSched, /没有定时服务/);
assert.ok(fs.existsSync(path.join(tmp2, 'dafeiyu', 'fish.json')));

// 8. 旧鱼窝（已有 persona.md/state.json、没有 fish.json）也认得，且不覆盖人设
const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-test3-'));
const legacyRoot = path.join(tmp3, 'dafeiyu');
fs.mkdirSync(legacyRoot, { recursive: true });
const legacyPersona = '# 我是谁\n\n- 名字：老鱼\n- 性格：旧窝里长出来的\n';
fs.writeFileSync(path.join(legacyRoot, 'persona.md'), legacyPersona);
fs.writeFileSync(path.join(legacyRoot, 'state.json'), JSON.stringify({ mood: '安稳', wakes: 7 }));
const tools3 = new Map();
const ctx3 = {
  tools: { register(def) { tools3.set(def.name, def); return () => {}; } },
  workingDirectory: { async ensure() { return tmp3; } },
  get(name) { return name === 'schedule' ? schedule : undefined; },
};
apply(ctx3, { dataDir: 'dafeiyu', presetId: 'fish-pond' });
const legacyBrief = await tools3.get('fish_brief').execute({}, { agent: { session: { id: 's3' } } });
assert.doesNotMatch(legacyBrief, /还没建窝/);
assert.match(legacyBrief, /安稳/);
const legacyInit = await tools3.get('fish_init').execute({
  name: '新名', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00',
}, { agent: { session: { id: 's3' } } });
assert.match(legacyInit, /persona\.md 已存在/);
assert.equal(fs.readFileSync(path.join(legacyRoot, 'persona.md'), 'utf8'), legacyPersona);
assert.equal(JSON.parse(fs.readFileSync(path.join(legacyRoot, 'state.json'), 'utf8')).wakes, 7);
const legacyHealth = await tools3.get('fish_check').execute({}, { agent: { session: { id: 's3' } } });
assert.match(legacyHealth, /\[OK\] 心跳任务在/);

// 9. fish_import 把旧 DSH 会话捞进鱼窝（跨工作区必须显式指定 workspace / all_workspaces）
const tmpHome = path.join(tmp, 'dsh-home');
const oldCwd = path.join(tmp, 'old-workspace');
const oldWsPath = path.join(tmpHome, 'sessions', `--${oldCwd.replace(/[:\\/]+/g, '-')}--`);
const sessionDir = path.join(oldWsPath, 'session-1a951173-0000-0000');
fs.mkdirSync(sessionDir, { recursive: true });
const t0 = Date.parse('2026-12-10T09:00:00+08:00');
const rawLines = [
  JSON.stringify({ type: 'session', session: 1, agentPreset: 'fish-pond' }),
  JSON.stringify({ type: 'user/message', time: t0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我叫阿明，最喜欢看鲸鱼。' }] } }),
  JSON.stringify({ type: 'assistant/message', time: t0 + 1000, data: { message: { content: [{ type: 'text', text: '记住啦，阿明。' }] } } }),
  JSON.stringify({ type: 'user/message', time: t0 + 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }] } }),
  JSON.stringify({ type: 'user/message', time: t0 + 3000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '周末一起去爬山吧。' }] } }),
].join('\n');
fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(rawLines)));
const oldHome = process.env.DSH_HOME;
process.env.DSH_HOME = tmpHome;
let imported;
let importedAgain;
let foundImported;
try {
  const importOldWs = { workspace: oldCwd };
  imported = await tools.get('fish_import').execute(importOldWs, exec);
  assert.match(imported, /捞了 1 场/);
  assert.match(imported, /3 条/);
  const importedFile = fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8');
  assert.match(importedFile, /# 旧会话导入/);
  assert.match(importedFile, /我叫阿明，最喜欢看鲸鱼/);
  assert.match(importedFile, /记住啦，阿明/);
  assert.match(importedFile, /周末一起去爬山吧/);
  assert.doesNotMatch(importedFile, /Time sampled/);
  assert.match(importedFile, /## 旧会话 1a951173/);
  foundImported = await tools.get('fish_search').execute({ query: '鲸鱼' }, exec);
  assert.match(foundImported, /imported-sessions\.md/);
  importedAgain = await tools.get('fish_import').execute(importOldWs, exec);
  assert.match(importedAgain, /没有新的旧会话/);

  // H2：默认只导当前工作区、鱼窝预设的会话；跨工作区要显式 all_workspaces=true
  const otherWsDir = path.join(tmpHome, 'sessions', sessionsDirName(path.join(tmp, 'another-workspace')), 'session-other-1');
  fs.mkdirSync(otherWsDir, { recursive: true });
  const otherLines = [
    JSON.stringify({ type: 'session', agentPreset: 'fish-pond' }),
    JSON.stringify({ type: 'user/message', time: t0 + 10000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别的鱼窝里的旧事：蓝鲸。' }] } }),
  ].join('\n');
  fs.writeFileSync(path.join(otherWsDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(otherLines)));
  const generalDir = path.join(tmpHome, 'sessions', `--${tmp.replace(/[:\\/]+/g, '-')}--`, 'session-general-1');
  fs.mkdirSync(generalDir, { recursive: true });
  const generalLines = [
    JSON.stringify({ type: 'session', agentPreset: 'general' }),
    JSON.stringify({ type: 'user/message', time: t0 + 20000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '普通编程助手的旧事：灯塔。' }] } }),
  ].join('\n');
  fs.writeFileSync(path.join(generalDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(generalLines)));
  const defaultAgain = await tools.get('fish_import').execute({}, exec);
  assert.match(defaultAgain, /没有新的旧会话/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8'), /蓝鲸/);
  const allWs = await tools.get('fish_import').execute({ all_workspaces: true }, exec);
  assert.match(allWs, /捞了 1 场/);
  assert.match(fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8'), /蓝鲸/);
  const afterPreset = await tools.get('fish_import').execute({}, exec);
  assert.match(afterPreset, /没有新的旧会话/);
  const afterPresetAll = await tools.get('fish_import').execute({ all_workspaces: true }, exec);
  assert.match(afterPresetAll, /没有新的旧会话/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8'), /灯塔/);
} finally {
  process.env.DSH_HOME = oldHome;
}

// 10. fish_brief 从 DSH 会话记录里带上最近对话原话、滚动摘要和临时状态
const liveSessionDir = path.join(tmpHome, 'sessions', `--${tmp.replace(/[:\\/]+/g, '-')}--`, 'session-live-1');
fs.mkdirSync(liveSessionDir, { recursive: true });
const nowMs = Date.now();
const liveLines = [
  JSON.stringify({ type: 'session', session: 1, agentPreset: 'fish-pond' }),
  JSON.stringify({ type: 'user/message', time: nowMs - 120000, data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }] } }),
  JSON.stringify({ type: 'user/message', time: nowMs - 90000, data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\n【鱼塘心跳】' }] } }),
  JSON.stringify({ type: 'user/message', time: nowMs - 60000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天去看海豚表演吗？' }] } }),
  JSON.stringify({ type: 'assistant/message', time: nowMs - 59000, data: { message: { content: [{ type: 'reasoning', text: '想一下' }, { type: 'text', text: '好啊，去看海豚。' }] } } }),
  JSON.stringify({ type: 'user/message', time: nowMs - 30000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '顺便买点橘子。' }] } }),
  JSON.stringify({ type: 'assistant/message', time: nowMs - 29000, data: { message: { content: [{ type: 'text', text: '行，买橘子。' }] } } }),
].join('\n');
fs.writeFileSync(path.join(liveSessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(liveLines)));
process.env.DSH_HOME = tmpHome;
try {
  const briefWithChat = await tools.get('fish_brief').execute({}, exec);
  assert.match(briefWithChat, /最近对话原话/);
  assert.match(briefWithChat, /海豚/);
  assert.match(briefWithChat, /橘子/);
  assert.match(briefWithChat, /临时状态/);
  assert.doesNotMatch(briefWithChat, /Time sampled/);
  assert.doesNotMatch(briefWithChat, /SCHEDULE REMINDER/);
  assert.ok(briefWithChat.length <= 12000);
  for (const rel of ['memory/recent-chat.md', 'memory/rolling-summary.md', 'memory/temp-state.md', 'memory/temp-state.json']) {
    assert.ok(fs.existsSync(path.join(root, rel)), `missing ${rel}`);
  }
  const foundChat = await tools.get('fish_search').execute({ query: '海豚' }, exec);
  assert.match(foundChat, /recent-chat\.md/);

  // 10b. H7：滚动摘要损坏时备份并报错，不把历史覆盖成空摘要
  const rsDir = path.join(root, 'memory');
  const rsJsonPath = path.join(rsDir, 'rolling-summary.json');
  const rsMdPath = path.join(rsDir, 'rolling-summary.md');
  const savedRsJson = fs.existsSync(rsJsonPath) ? fs.readFileSync(rsJsonPath, 'utf8') : null;
  const savedRsMd = fs.readFileSync(rsMdPath, 'utf8');
  const oldMd = '# 滚动会话摘要\n\n## 2026-12-01\n- 12:00 主人：「旧摘要」→ 鱼：「旧回答」\n';
  const summaryBackupNames = () => fs.readdirSync(rsDir).filter((n) => /^rolling-summary\.(json|md)\.corrupt-.*\.bak$/.test(n));
  try {
    fs.writeFileSync(rsJsonPath, '{broken');
    fs.writeFileSync(rsMdPath, oldMd);
    const corruptRoll = rollRecentChat(root, tmp);
    assert.match(corruptRoll.changed.join('\n'), /摘要没写成/);
    assert.equal(fs.readFileSync(rsJsonPath, 'utf8'), '{broken');
    assert.equal(fs.readFileSync(rsMdPath, 'utf8'), oldMd);
    const jsonBackups = summaryBackupNames().filter((n) => n.startsWith('rolling-summary.json.'));
    assert.ok(jsonBackups.length > 0);
    assert.equal(fs.readFileSync(path.join(rsDir, jsonBackups[0]), 'utf8'), '{broken');

    // JSON 不存在但 Markdown 里有历史，也不能当成“首次创建”而清空
    fs.rmSync(rsJsonPath);
    const missingRoll = rollRecentChat(root, tmp);
    assert.match(missingRoll.changed.join('\n'), /摘要没写成/);
    assert.ok(!fs.existsSync(rsJsonPath));
    assert.equal(fs.readFileSync(rsMdPath, 'utf8'), oldMd);
    assert.ok(summaryBackupNames().some((n) => n.startsWith('rolling-summary.md.')));

    // JSON 合法但 rounds 为空、MD 有历史，同样当作不一致拒绝
    fs.writeFileSync(rsJsonPath, JSON.stringify({ version: 1, rounds: {} }));
    const emptyRoll = rollRecentChat(root, tmp);
    assert.match(emptyRoll.changed.join('\n'), /摘要没写成/);
    assert.equal(fs.readFileSync(rsJsonPath, 'utf8'), JSON.stringify({ version: 1, rounds: {} }));
    assert.equal(fs.readFileSync(rsMdPath, 'utf8'), oldMd);
  } finally {
    if (savedRsJson === null) fs.rmSync(rsJsonPath, { force: true });
    else fs.writeFileSync(rsJsonPath, savedRsJson);
    fs.writeFileSync(rsMdPath, savedRsMd);
    for (const n of summaryBackupNames()) fs.rmSync(path.join(rsDir, n), { force: true });
  }
} finally {
  process.env.DSH_HOME = oldHome;
}

// 11. fish_commit 校验 / 作废 / 替换 / 重复 / 18+ 整批拒收 与 fish_check 体检
const c1 = await tools.get('fish_commit').execute({
  records: [
    { kind: 'journal', body: '今天把记忆内核也装进插件了。', source: 'user' },
    { kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-19', body: '主人说插件先做能用的。', source: 'user', evidence: '2026-12-19 亲口' },
    { kind: 'topic', topic: 'projects', action: 'insert', date: '2026-12-19', body: '养鱼插件 v0.3', source: 'agent', evidence: '写了测试' },
    { kind: 'correction', keyword: '插件版本', old: '0.2.0', current: '0.3.0', evidence: '2026-12-19 升级', date: '2026-12-19', source: 'agent' },
  ],
}, exec);
assert.match(c1, /已经记下 4 条/);
const c1Longterm = fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8');
assert.match(c1Longterm, /LT-2026-12-19#01/);
assert.match(c1Longterm, /- \[亲口\]〔LT-2026-12-19#01〕2026-12-19：主人说插件先做能用的。｜依据：2026-12-19 亲口/);
const c1Topic = fs.readFileSync(path.join(root, 'memory', 'topics', 'projects.md'), 'utf8');
assert.match(c1Topic, /养鱼插件 v0\.3/);
assert.match(c1Topic, /｜来源：我推的｜生效：2026-12-19｜依据：写了测试/);
const c1Correction = fs.readFileSync(path.join(root, 'memory', 'corrections.md'), 'utf8');
assert.match(c1Correction, /旧说法：0\.2\.0/);
assert.match(c1Correction, /｜证据：2026-12-19 升级｜日期：2026-12-19｜来源：我推的/);
assert.ok(fs.existsSync(path.join(root, 'memory', 'commit-log.jsonl')));
assert.ok(fs.readdirSync(path.join(root, 'memory', 'backups')).some((d) => d.startsWith('commit-')));

// 11a. 同一秒内两次提交，备份目录不能互相盖掉
const sameTime = new Date('2026-12-21T12:34:56+08:00');
const b1 = commitRecords(root, [{ kind: 'longterm', action: 'insert', section: '我记得的事', body: '同一秒第一条。', source: 'agent', evidence: '测试' }], { now: sameTime });
const b2 = commitRecords(root, [{ kind: 'longterm', action: 'insert', section: '我记得的事', body: '同一秒第二条。', source: 'agent', evidence: '测试' }], { now: sameTime });
assert.ok(b1.backup && b2.backup);
assert.notEqual(b1.backup, b2.backup);
assert.ok(fs.existsSync(path.join(root, b1.backup)));
assert.ok(fs.existsSync(path.join(root, b2.backup)));

const c2 = await tools.get('fish_commit').execute({
  records: [
    { kind: 'longterm', action: 'supersede', target: '主人说插件先做能用的', section: '我记得的事', body: '主人让插件先做能跑通的，再做细的。', source: 'relayed', evidence: '补记' },
    { kind: 'topic', topic: 'projects', action: 'expire', target: '养鱼插件 v0.3', evidence: '已完成' , source: 'agent' },
  ],
}, exec);
assert.match(c2, /已经记下 2 条/);
const lt = fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8');
assert.match(lt, /## 已作废/);
assert.match(lt, /主人说插件先做能用的/);
assert.match(lt, /主人让插件先做能跑通的/);
const tp = fs.readFileSync(path.join(root, 'memory', 'topics', 'projects.md'), 'utf8');
assert.match(tp, /## 已作废/);

const c3 = await tools.get('fish_commit').execute({
  records: [{ kind: 'journal', body: '今天把记忆内核也装进插件了。', source: 'user' }],
}, exec);
assert.match(c3, /跳过 1 条重复/);

// 11b. 流水里的 index 是原来那一批的序号，不会因为前面跳过了重复项就往前挪
const logFile = path.join(root, 'memory', 'commit-log.jsonl');
const logBefore = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
const c3b = await tools.get('fish_commit').execute({
  records: [
    { kind: 'journal', body: '今天把记忆内核也装进插件了。', source: 'user' },
    { kind: 'journal', body: '跳过的那条后面又记下一条。', source: 'user' },
  ],
}, exec);
assert.match(c3b, /已经记下 1 条（跳过 1 条重复）/);
const logAfter = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.equal(logAfter.length, logBefore + 1);
assert.equal(logAfter[logAfter.length - 1].index, 2);

const ltBefore = fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8');
const c4 = await tools.get('fish_commit').execute({
  records: [{ kind: 'longterm', action: 'insert', section: '我记得的事', body: '干跑不写', source: 'agent', evidence: 'test' }],
  dry_run: true,
}, exec);
assert.match(c4, /试写通过/);
assert.equal(fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8'), ltBefore);

const c5 = await tools.get('fish_commit').execute({
  records: [
    { kind: 'journal', body: '合法的一条不该被写进去。', source: 'user' },
    { kind: 'longterm', action: 'insert', section: '我记得的事', body: '色情', source: 'agent', evidence: 'x' },
  ],
}, exec);
assert.match(c5, /没收，一条都没写/);
assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'long-term.md'), 'utf8'), /合法的一条不该被写进去/);
for (const f of fs.readdirSync(path.join(root, 'memory', 'journal'))) {
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'journal', f), 'utf8'), /合法的一条不该被写进去/);
}

const wakeBack = await tools.get('fish_init').execute({ name: '小蓝', wake_enabled: true }, exec);
assert.match(wakeBack, /心跳：已登记/);
const health = await tools.get('fish_check').execute({}, exec);
assert.match(health, /体检完/);
assert.match(health, /\[OK\] 心跳任务在/);
assert.match(health, /\[OK\] 搜索能用/);
assert.match(health, /最近对话原话/);

// 12. H1–H7 与中优先项回归测试（独立鱼窝，不改动上面已建好的鱼窝）
const extraDirs = [];
const extraDir = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  extraDirs.push(d);
  return d;
};
const captureError = (fn) => {
  try { fn(); } catch (e) { return e; }
  return null;
};
const write = (dir, rel, body) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

// New memory system regressions. Ambiguous preferences stay reviewable, short-lived
// wishes expire, and explicit decisions/emotions can be backfilled without tool calls.
const memorySystemRoot = extraDir('fish-pond-memory-system-');
const ambiguousCapture = captureLayeredPreferences(memorySystemRoot, [{ user: '我喜欢无糖豆浆。' }]);
assert.equal(ambiguousCapture.pending, 1);
assert.equal(fs.existsSync(path.join(memorySystemRoot, 'memory', 'layers', 'profile.md')), false);
const pendingCandidate = pendingLayerCandidates(memorySystemRoot)[0];
assert.match(pendingCandidate.body, /无糖豆浆/);
reviewLayerCandidate(memorySystemRoot, pendingCandidate.id, 'confirm');
assert.match(fs.readFileSync(path.join(memorySystemRoot, 'memory', 'layers', 'profile.md'), 'utf8'), /无糖豆浆/);
const temporaryCapture = captureLayeredPreferences(memorySystemRoot, [{ user: '我希望今天早点回家。' }]);
assert.equal(temporaryCapture.temporary, 1);
assert.ok(selectMemoryLayers(memorySystemRoot, '早点回家').some((row) => /temporary.*早点回家/.test(row)));
assert.equal(captureLayeredPreferences(memorySystemRoot, [{ _id: 'today-wish', user: '我今天想要西瓜。' }]).temporary, 1,
  '时间状语位于偏好动词之前时也应识别为临时想法');
const temporaryNow = new Date('2026-01-01T00:00:00.000Z');
const temporaryRoot = extraDir('fish-pond-temporary-expiry-');
const temporaryRound = { _sid: 'session-expiry', _id: 'turn-1', user: '我希望今天早点休息。' };
captureLayeredPreferences(temporaryRoot, [temporaryRound], temporaryNow);
assert.ok(selectMemoryLayers(temporaryRoot, '早点休息', { now: temporaryNow.getTime() }).length);
assert.equal(selectMemoryLayers(temporaryRoot, '早点休息', { now: temporaryNow.getTime() + 2 * 86400_000 }).length, 0);
assert.equal(captureLayeredPreferences(temporaryRoot, [temporaryRound], new Date(temporaryNow.getTime() + 2 * 86400_000)).added, 0,
  '过期的旧会话回扫不得重新激活临时状态');
assert.equal(captureLayeredPreferences(temporaryRoot, [{ ...temporaryRound, _id: 'turn-2' }], new Date(temporaryNow.getTime() + 2 * 86400_000)).temporary, 1,
  '用户在新会话重新表达相同短期想法后应建立新状态');
const dismissedRoot = extraDir('fish-pond-candidate-dismiss-');
captureLayeredPreferences(dismissedRoot, [{ user: '我希望你以后提醒我喝水。' }]);
const dismissed = pendingLayerCandidates(dismissedRoot)[0];
reviewLayerCandidate(dismissedRoot, dismissed.id, 'dismiss');
assert.equal(captureLayeredPreferences(dismissedRoot, [{ user: '我希望你以后提醒我喝水。' }]).pending, 0,
  '已忽略候选不应在每次 brief 里重复出现');
const directLongTerm = captureLayeredPreferences(memorySystemRoot, [{ user: '我一直喜欢绿茶。' }]);
assert.equal(directLongTerm.confirmed, 1);
assert.match(fs.readFileSync(path.join(memorySystemRoot, 'memory', 'layers', 'profile.md'), 'utf8'), /绿茶/);
const polarityRoot = extraDir('fish-pond-preference-polarity-');
captureLayeredPreferences(polarityRoot, [
  { _sid: 's1', _id: 't1', user: '我不喜欢香菜。' },
  { _sid: 's1', _id: 't2', user: '我喜欢香菜。' },
  { _sid: 's1', _id: 't3', user: '我一直不习惯早起。' },
  { _sid: 's1', _id: 't4', user: '我一直习惯早起。' },
  { _sid: 's1', _id: 't5', user: '以后都不要喊我老板。' },
], new Date('2026-03-01T00:00:00Z'));
const polarityCandidates = pendingLayerCandidates(polarityRoot);
assert.equal(polarityCandidates.length, 2, '相反偏好必须保留不同方向，且进入独立候选');
assert.ok(polarityCandidates.some((row) => row.body.includes('不喜欢香菜')));
assert.ok(polarityCandidates.some((row) => row.body.includes('喜欢香菜')));
const polarityProfile = fs.readFileSync(path.join(polarityRoot, 'memory', 'layers', 'profile.md'), 'utf8');
assert.match(polarityProfile, /不习惯早起/);
assert.match(polarityProfile, /习惯早起/);
assert.match(fs.readFileSync(path.join(polarityRoot, 'memory', 'layers', 'rules.md'), 'utf8'), /不要喊我老板/);

const signalRoot = extraDir('fish-pond-memory-signals-');
const signalRounds = [{ _sid: 'signal-session', _id: 'signal-turn', user: '我决定把照片备份迁到新磁盘。', assistant: '我现在很安心，也很开心，终于有了可靠的备份。' }];
const firstSignals = captureConversationSignals(signalRoot, signalRounds);
assert.equal(firstSignals.decisions, 1);
assert.equal(firstSignals.emotions, 2);
assert.equal(captureConversationSignals(signalRoot, signalRounds).decisions, 0, '相同会话回扫不得重复建决策候选');
assert.equal(captureConversationSignals(signalRoot, signalRounds).emotions, 0, '相同会话回扫不得反复刷新情绪时间');
assert.equal(listDecisions(signalRoot)[0].status, 'candidate');
const confirmedSignal = mutateDecision(signalRoot, { action: 'confirm', id: listDecisions(signalRoot)[0].id });
assert.equal(confirmedSignal.status, 'active');
assert.equal(readEmotions(signalRoot).some((row) => row.name === '安心'), true);
assert.equal(readEmotions(signalRoot).some((row) => row.name === '开心'), true, '一轮对话中的多种明确情绪都应补记');
resetEmotion(signalRoot, '安心');
assert.equal(captureConversationSignals(signalRoot, signalRounds).emotions, 0, '重置后回扫同一事件不得恢复旧情绪');
assert.equal(readEmotions(signalRoot).some((row) => row.name === '安心'), false);

const conflictRoot = extraDir('fish-pond-conflict-query-');
const leftDecision = mutateDecision(conflictRoot, { action: 'record', title: '项目发布安排', keywords: ['发布'], evidence: '会议纪要 A', rationale: '检查窗口', conclusion: '应该本周发布', confidence: 60 });
mutateDecision(conflictRoot, { action: 'record', title: '右侧独有词部署方案', keywords: ['发布'], evidence: '会议纪要 B', rationale: '风险较高', conclusion: '不应该本周发布', confidence: 55 });
const rightOnlyConflicts = findDecisionConflicts(conflictRoot, '右侧独有词');
assert.ok(rightOnlyConflicts.candidates.some((pair) => pair.left === leftDecision.id), '查询命中后一条也应返回整组冲突');
const samePolarityRoot = extraDir('fish-pond-conflict-polarity-');
mutateDecision(samePolarityRoot, { action: 'record', title: '备份建议', keywords: ['备份'], evidence: 'a', rationale: 'a', conclusion: '不应该删除备份', confidence: 60 });
mutateDecision(samePolarityRoot, { action: 'record', title: '备份规则', keywords: ['备份'], evidence: 'b', rationale: 'b', conclusion: '不应该清除备份', confidence: 60 });
assert.equal(findDecisionConflicts(samePolarityRoot).candidates.length, 0, '两个否定结论不能因子串重叠被误判为冲突');

const vectorRoot = extraDir('fish-pond-vector-search-');
write(vectorRoot, 'memory/journal/2026-03-02.md', '# 2026-03-02\n\n## 一起吃饭\n今天和小虾一起吃了晚饭，聊到海边。');
const mockEncoder = async (texts, isQuery = false) => texts.map((text) =>
  (isQuery ? /棘鱼/.test(text) : /小虾/.test(text)) ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
const semanticOnly = await searchMemoryHybrid(vectorRoot, '棘鱼', { encoder: mockEncoder, timeoutMs: 5000 });
assert.equal(semanticOnly.semantic, true);
assert.ok(semanticOnly.hits.some((hit) => hit.rel === 'memory/journal/2026-03-02.md' && hit.semanticOnly),
  '语义候选应能补充关键词未命中的记忆');
const timedOutVector = await searchMemoryHybrid(vectorRoot, '棘鱼', {
  encoder: () => new Promise(() => {}), timeoutMs: 5,
});
assert.equal(timedOutVector.semantic, false, '向量后端超时必须回退，不阻塞本地检索');

const archiveRoot = extraDir('fish-pond-decision-archive-');
const oldDecisions = Array.from({ length: 2000 }, (_, i) => ({
  id: `D-${String(i).padStart(4, '0')}`, title: `旧决策 ${i}`, keywords: ['archive'], evidence: `archive-evidence-${i}`,
  rationale: '旧证据和理由保留', uncertainty: '', conclusion: '保留', confidence: 50, status: 'active',
  related: [], conflicts: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', history: [],
}));
write(archiveRoot, 'memory/decisions.json', JSON.stringify({ version: 1, decisions: oldDecisions }));
mutateDecision(archiveRoot, { action: 'record', title: '新决策', keywords: ['fresh'], evidence: 'new evidence', rationale: 'new reason', conclusion: '继续', confidence: 60 });
const archivedData = JSON.parse(fs.readFileSync(path.join(archiveRoot, 'memory', 'decisions.archive.json'), 'utf8'));
assert.equal(archivedData.decisions[0].id, 'D-0000');
assert.equal(JSON.parse(fs.readFileSync(path.join(archiveRoot, 'memory', 'decisions.json'), 'utf8')).decisions.length, 2000);
write(archiveRoot, 'memory/decisions.md', '# deliberately stale index\n');
assert.ok(searchMemory(archiveRoot, 'archive-evidence-0000').hits.some((hit) => hit.rel === 'memory/decisions-archive.md'));
assert.doesNotMatch(fs.readFileSync(path.join(archiveRoot, 'memory', 'decisions.md'), 'utf8'), /deliberately stale/);
assert.equal(ensureDecisionIndex(archiveRoot).rebuilt, false);

// H1：同日 supersede 先分配新编号，再删旧条，新旧 LT 不撞号
const h1Root = extraDir('fish-pond-h1-');
write(h1Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n- [亲口]〔LT-2026-12-20#01〕2026-12-20：旧条目。｜依据：旧证据\n');
const h1Res = commitRecords(h1Root, [{
  kind: 'longterm', action: 'supersede', target: 'LT-2026-12-20#01',
  section: '我记得的事', date: '2026-12-20', body: '新条目。', source: 'user', evidence: '新证据',
}]);
assert.equal(h1Res.actions[0].id, 'LT-2026-12-20#02');
const h1Text = fs.readFileSync(path.join(h1Root, 'memory', 'long-term.md'), 'utf8');
const h1Current = h1Text.split('## 已作废')[0];
assert.equal((h1Current.match(/LT-2026-12-20#02/g) || []).length, 1);
assert.equal((h1Current.match(/LT-2026-12-20#01/g) || []).length, 0);
assert.match(h1Text, /## 已作废[\s\S]*LT-2026-12-20#01/);

// H2：读取目标失败（非 ENOENT）时中止整批，不能当成空文件覆盖，第一条也不能先写
const h2Root = extraDir('fish-pond-h2-');
fs.mkdirSync(path.join(h2Root, 'memory', 'journal', '2026-12-22.md'), { recursive: true });
const h2Err = captureError(() => commitRecords(h2Root, [
  { kind: 'journal', date: '2026-12-21', body: '第一条合法', source: 'user' },
  { kind: 'journal', date: '2026-12-22', body: '第二条读不了', source: 'user' },
]));
assert.ok(h2Err);
assert.match(h2Err.message, /读取 .*失败/);
assert.ok(!fs.existsSync(path.join(h2Root, 'memory', 'journal', '2026-12-21.md')));
assert.ok(!fs.existsSync(path.join(h2Root, 'memory', 'commit-log.jsonl')));

// H3a：写阶段失败时回滚已写文件；日志追加失败也要回滚
const h3Root = extraDir('fish-pond-h3-');
const h3Corr = write(h3Root, 'memory/corrections.md', '# 更正台账\n\n');
const h3Lt = write(h3Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n');
const h3CorrBefore = fs.readFileSync(h3Corr, 'utf8');
const h3LtBefore = fs.readFileSync(h3Lt, 'utf8');
const realAppend = fs.appendFileSync;
fs.appendFileSync = function patchedAppend(file, ...rest) {
  if (String(file).endsWith('commit-log.jsonl')) throw new Error('simulated commit-log failure');
  return realAppend.call(this, file, ...rest);
};
let h3Err;
try {
  commitRecords(h3Root, [
    { kind: 'correction', keyword: '版本', old: '1.0', current: '2.0', evidence: '升级', source: 'agent' },
    { kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '回滚测试条目。', source: 'agent', evidence: '测试' },
  ]);
} catch (e) {
  h3Err = e;
} finally {
  fs.appendFileSync = realAppend;
}
assert.ok(h3Err && h3Err.rolledBack === true);
assert.match(h3Err.message, /一条都没写/);
assert.equal(fs.readFileSync(h3Corr, 'utf8'), h3CorrBefore);
assert.equal(fs.readFileSync(h3Lt, 'utf8'), h3LtBefore);
assert.ok(!fs.existsSync(path.join(h3Root, 'memory', 'commit-log.jsonl')));

// H3b：第二文件写入失败且回滚也失败时，报 partial（哪些已写、哪些没回滚）
const h3bRoot = path.join(extraDir('fish-pond-h3b-'), 'pond');
const h3bCorr = write(h3bRoot, 'memory/corrections.md', '# 更正台账\n\n');
const h3bLt = write(h3bRoot, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n');
write(h3bRoot, 'fish.json', '{}\n');
write(h3bRoot, 'state.json', '{}\n');
const h3bCorrBefore = fs.readFileSync(h3bCorr, 'utf8');
const h3bLtBefore = fs.readFileSync(h3bLt, 'utf8');
const realWrite = fs.writeFileSync;
let corrTempWrites = 0;
const installPartialPatch = () => {
  corrTempWrites = 0;
  fs.writeFileSync = function patchedWrite(file, data, ...rest) {
    const s = String(file);
    if (s.includes(`${path.sep}backups${path.sep}`)) return realWrite.call(this, file, data, ...rest);
    if (s.includes('long-term.md.') && s.endsWith('.tmp')) throw new Error('simulated long-term write failure');
    if (s.includes('corrections.md.') && s.endsWith('.tmp')) {
      corrTempWrites++;
      if (corrTempWrites >= 2) throw new Error('simulated rollback failure');
    }
    return realWrite.call(this, file, data, ...rest);
  };
};
const h3bRecords = [
  { kind: 'correction', keyword: '版本', old: '1.0', current: '2.0', evidence: '升级', source: 'agent' },
  { kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '部分写入测试。', source: 'agent', evidence: '测试' },
];
let h3bErr;
installPartialPatch();
try {
  commitRecords(h3bRoot, h3bRecords);
} catch (e) {
  h3bErr = e;
} finally {
  fs.writeFileSync = realWrite;
}
assert.ok(h3bErr && h3bErr.partial);
assert.deepEqual(h3bErr.partial.written, ['memory/corrections.md']);
assert.deepEqual(h3bErr.partial.rollbackFailed, ['memory/corrections.md']);
assert.match(h3bErr.message, /回滚也没全成/);
assert.equal(fs.readFileSync(h3bLt, 'utf8'), h3bLtBefore);
// M3：回滚失败时 WAL 必须留着（下次提交会按它补齐）；这里手工清掉再测工具层的 partial 报告。
assert.ok(fs.existsSync(path.join(h3bRoot, 'memory', '.commit-txn.json')));
fs.rmSync(path.join(h3bRoot, 'memory', '.commit-txn.json'), { force: true });

// H3c：工具层 catch 按 partial 如实报告，不能谎称“一条都没写”
fs.writeFileSync(h3bCorr, h3bCorrBefore);
fs.writeFileSync(h3bLt, h3bLtBefore);
const partialTools = new Map();
const ctxPartial = {
  tools: { register(def) { partialTools.set(def.name, def); return () => partialTools.delete(def.name); } },
  workingDirectory: { async ensure() { return path.dirname(h3bRoot); } },
  get() { return undefined; },
};
apply(ctxPartial, { dataDir: path.basename(h3bRoot), presetId: 'fish-pond' });
installPartialPatch();
let partialToolOutput;
try {
  partialToolOutput = await partialTools.get('fish_commit').execute({ records: h3bRecords }, { agent: { session: { id: 'session-partial' } } });
} finally {
  fs.writeFileSync = realWrite;
}
assert.match(partialToolOutput, /写入中途出错/);
assert.match(partialToolOutput, /回滚也没全成/);
assert.doesNotMatch(partialToolOutput, /一条都没写/);

// H4：原话子串命中多条要拒绝；LT 编号则精确匹配
const h4Root = extraDir('fish-pond-h4-');
const h4File = write(h4Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n'
  + '- [亲口]〔LT-2026-12-20#01〕2026-12-20：重复片段甲。｜依据：a\n'
  + '- [亲口]〔LT-2026-12-20#02〕2026-12-20：重复片段乙。｜依据：b\n');
const h4Before = fs.readFileSync(h4File, 'utf8');
const h4Err = captureError(() => commitRecords(h4Root, [{
  kind: 'longterm', action: 'expire', target: '重复片段', source: 'agent', evidence: '测试',
}]));
assert.ok(h4Err);
assert.match(h4Err.message, /同时匹配到 2 条现行记录/);
assert.equal(fs.readFileSync(h4File, 'utf8'), h4Before);
const h4Exact = commitRecords(h4Root, [{
  kind: 'longterm', action: 'expire', target: 'LT-2026-12-20#01', source: 'agent', evidence: '测试',
}]);
assert.equal(h4Exact.actions[0].action, 'expire');
const h4After = fs.readFileSync(h4File, 'utf8');
assert.match(h4After.split('## 已作废')[0], /LT-2026-12-20#02/);
assert.match(h4After.split('## 已作废')[0], /重复片段乙/);
assert.doesNotMatch(h4After.split('## 已作废')[0], /LT-2026-12-20#01/);
assert.match(h4After, /## 已作废[\s\S]*LT-2026-12-20#01/);
assert.match(h4After, /## 已作废[\s\S]*重复片段甲/);

// 去重按完整正文；supersede 新正文已存在时旧条也要作废并指向已有条
const dRoot = extraDir('fish-pond-dedupe-');
write(dRoot, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n- [亲口]〔LT-2026-12-20#01〕2026-12-20：短句。｜依据：a\n');
const d1 = commitRecords(dRoot, [{ kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '这是短句。的扩展。', source: 'user', evidence: 'e1' }]);
assert.equal(d1.actions[0].action, 'insert');
const d2 = commitRecords(dRoot, [{ kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '短句', source: 'user', evidence: 'e2' }]);
assert.equal(d2.actions[0].action, 'insert');
const d3 = commitRecords(dRoot, [{
  kind: 'longterm', action: 'supersede', target: 'LT-2026-12-20#01', date: '2026-12-22',
  body: '这是短句。的扩展。', source: 'user', evidence: '去重',
}]);
assert.equal(d3.actions[0].action, 'supersede');
assert.equal(d3.actions[0].id, 'LT-2026-12-21#01');
assert.match(d3.actions[0].note, /新正文已存在/);
const dText = fs.readFileSync(path.join(dRoot, 'memory', 'long-term.md'), 'utf8');
const dCurrent = dText.split('## 已作废')[0];
assert.doesNotMatch(dCurrent, /LT-2026-12-20#01/);
assert.equal((dCurrent.match(/这是短句。的扩展。/g) || []).length, 1);
assert.match(dText, /## 已作废[\s\S]*被：已存在条目〔LT-2026-12-21#01〕/);

// 只新增文件时，不返回不存在的备份目录
const onlyNew = commitRecords(dRoot, [{ kind: 'journal', date: '2026-12-30', body: '只新增文件。', source: 'user' }]);
assert.equal(onlyNew.backup, null);
assert.match(onlyNew.message, /只新增了文件，没有旧版本可备份/);
assert.doesNotMatch(onlyNew.message, /写前备份在/);

// 日期/时间范围与 topic 文件名校验
const vRoot = extraDir('fish-pond-validate-');
const vDate = captureError(() => commitRecords(vRoot, [{ kind: 'journal', date: '2026-02-30', body: 'x', source: 'user' }]));
assert.match(vDate.message, /不是真实日期/);
const vTime = captureError(() => commitRecords(vRoot, [{ kind: 'journal', date: '2026-12-21', time: '99:99', body: 'x', source: 'user' }]));
assert.match(vTime.message, /time 超出范围/);
for (const badTopic of ['con', 'nul', 'com1']) {
  const vTopic = captureError(() => commitRecords(vRoot, [{ kind: 'topic', topic: badTopic, action: 'insert', body: 'x', source: 'agent', evidence: 'e' }]));
  assert.match(vTopic.message, /Windows 保留名/);
}
const vLongTopic = captureError(() => commitRecords(vRoot, [{ kind: 'topic', topic: 'a'.repeat(65), action: 'insert', body: 'x', source: 'agent', evidence: 'e' }]));
assert.match(vLongTopic.message, /topic 太长了/);
const vBadTopic = captureError(() => commitRecords(vRoot, [{ kind: 'topic', topic: '../evil', action: 'insert', body: 'x', source: 'agent', evidence: 'e' }]));
assert.match(vBadTopic.message, /topic 要写一个短名字/);
for (const f of ['fish.json', 'state.json', 'memory/long-term.md']) assert.ok(!fs.existsSync(path.join(vRoot, f)));

// H5/H6 与非整点心跳：分页任务表、wakeTaskId、改名/关闭删旧任务、身份行同步、损坏 JSON 不覆盖
const tmpWake = extraDir('fish-pond-wake-');
const wakeTasks = [{
  id: 'other-task', title: '别的任务', target: { kind: 'new', create: { cwd: tmpWake, agentPreset: 'other' } },
}];
const wakeListCalls = [];
const paginatedSchedule = {
  tasks: wakeTasks,
  async list({ limit = 100, offset = 0 } = {}) {
    wakeListCalls.push({ limit, offset });
    const items = this.tasks.slice(offset, offset + 1); // 故意每页只给 1 个，逼出分页逻辑
    return { items, total: this.tasks.length, shown: items.length, limit: 1, offset };
  },
  async create(request) {
    const task = {
      id: `wake-${this.tasks.length + 1}`, title: request.title, prompt: request.prompt,
      kind: request.timing.kind, rrule: request.timing.rrule, target: request.target,
      status: 'active', scheduledAt: '2026-12-22T00:00:00.000Z',
    };
    this.tasks.push(task);
    return task;
  },
  async edit(request) {
    this.tasks = this.tasks.filter((t) => t.id !== request.id);
    return { id: request.id };
  },
};
const wakeTools = new Map();
const ctxWake = {
  tools: { register(def) { wakeTools.set(def.name, def); return () => wakeTools.delete(def.name); } },
  workingDirectory: { async ensure() { return tmpWake; } },
  get(name) { return name === 'schedule' ? paginatedSchedule : undefined; },
};
apply(ctxWake, { dataDir: 'dafeiyu', presetId: 'fish-pond' });
const wakeExec = { agent: { session: { id: 'session-wake' } } };
const wakeInit = await wakeTools.get('fish_init').execute({
  name: '小蓝', personality: '直', user_name: '阿明', sleep_start: '01:15', sleep_end: '09:30',
}, wakeExec);
assert.match(wakeInit, /鱼窝建好了/);
assert.match(wakeInit, /00:30、09:30、10:30/);
const wakeRoot = path.join(tmpWake, 'dafeiyu');
const firstWakeTask = paginatedSchedule.tasks.find((t) => t.title === '鱼塘心跳 · 小蓝');
assert.ok(firstWakeTask);
assert.match(firstWakeTask.rrule, /;BYMINUTE=30$/);
let wakeFish = JSON.parse(fs.readFileSync(path.join(wakeRoot, 'fish.json'), 'utf8'));
assert.equal(wakeFish.wakeTaskId, firstWakeTask.id);
const wakeCheck = await wakeTools.get('fish_check').execute({}, wakeExec);
assert.match(wakeCheck, /\[OK\] 心跳任务在/);
assert.ok(wakeListCalls.some((c) => c.offset > 0), '心跳/体检应分页列出全部任务');

const oldTaskId = wakeFish.wakeTaskId;
const wakeRename = await wakeTools.get('fish_init').execute({ name: '紫鱼' }, wakeExec);
assert.match(wakeRename, /心跳：已登记/);
assert.match(wakeRename, /身份行也跟着更新了/);
const wakeLongterm = fs.readFileSync(path.join(wakeRoot, 'memory', 'long-term.md'), 'utf8');
assert.match(wakeLongterm, /- 紫鱼，住在阿明电脑里的一条鱼。/);
assert.doesNotMatch(wakeLongterm, /- 小蓝，住在阿明电脑里的一条鱼。/);
const renamedTask = paginatedSchedule.tasks.find((t) => t.title === '鱼塘心跳 · 紫鱼');
assert.ok(renamedTask);
assert.notEqual(renamedTask.id, oldTaskId);
assert.ok(!paginatedSchedule.tasks.some((t) => t.id === oldTaskId), '改名后旧心跳任务要删干净');
assert.ok(paginatedSchedule.tasks.some((t) => t.id === 'other-task'));
wakeFish = JSON.parse(fs.readFileSync(path.join(wakeRoot, 'fish.json'), 'utf8'));
assert.equal(wakeFish.wakeTaskId, renamedTask.id);

const wakeOff = await wakeTools.get('fish_init').execute({ name: '紫鱼', wake_enabled: false }, wakeExec);
assert.match(wakeOff, /心跳：已关闭/);
assert.ok(!paginatedSchedule.tasks.some((t) => String(t.title).startsWith('鱼塘心跳')), '关闭心跳要删净旧任务');
assert.ok(paginatedSchedule.tasks.some((t) => t.id === 'other-task'), '不能误删别的任务');
wakeFish = JSON.parse(fs.readFileSync(path.join(wakeRoot, 'fish.json'), 'utf8'));
assert.ok(!wakeFish.wakeTaskId);
const wakeCheckOff = await wakeTools.get('fish_check').execute({}, wakeExec);
assert.match(wakeCheckOff, /\[OK\] 心跳已关闭/);
assert.doesNotMatch(wakeCheckOff, /没找到心跳任务/);

// H6：fish.json / state.json 坏了要停下并提示，不能用默认值覆盖
const fishFile = path.join(wakeRoot, 'fish.json');
const fishBeforeCorrupt = fs.readFileSync(fishFile, 'utf8');
fs.writeFileSync(fishFile, '{bad');
await assert.rejects(() => wakeTools.get('fish_init').execute({ name: '紫鱼' }, wakeExec), /读不出来/);
assert.equal(fs.readFileSync(fishFile, 'utf8'), '{bad');
fs.writeFileSync(fishFile, fishBeforeCorrupt);
const stateFile = path.join(wakeRoot, 'state.json');
const stateBeforeCorrupt = fs.readFileSync(stateFile, 'utf8');
fs.writeFileSync(stateFile, '{bad state');
await assert.rejects(() => wakeTools.get('fish_init').execute({ name: '紫鱼' }, wakeExec), /读不出来/);
assert.equal(fs.readFileSync(stateFile, 'utf8'), '{bad state');
assert.equal(fs.readFileSync(fishFile, 'utf8'), fishBeforeCorrupt);
fs.writeFileSync(stateFile, stateBeforeCorrupt);

// tools.js 的 dataDir 越界判断：..notes 合法，../outside 拒绝
const tmpDot = extraDir('fish-pond-dot-');
const dotTools = new Map();
const dotCtx = {
  tools: { register(def) { dotTools.set(def.name, def); return () => dotTools.delete(def.name); } },
  workingDirectory: { async ensure() { return tmpDot; } },
  get() { return undefined; },
};
apply(dotCtx, { dataDir: '..notes', presetId: 'fish-pond' });
const dotInit = await dotTools.get('fish_init').execute({ name: '点点' }, { agent: { session: { id: 'session-dot' } } });
assert.match(dotInit, /鱼窝建好了/);
assert.ok(fs.existsSync(path.join(tmpDot, '..notes', 'fish.json')));
const badTools = new Map();
apply({
  ...dotCtx,
  tools: { register(def) { badTools.set(def.name, def); return () => badTools.delete(def.name); } },
}, { dataDir: '../outside', presetId: 'fish-pond' });
await assert.rejects(
  () => badTools.get('fish_init').execute({ name: '越界' }, { agent: { session: { id: 'session-bad' } } }),
  /dataDir 必须留在当前工作区里面/,
);

// 13. 第二轮 GPT 复盘修复回归（A-H1 / H2 / M1–M4 / M6 / M7 / M11 / M17–M24）
const makeSchedule = () => ({
  tasks: [],
  created: 0,
  async list({ limit = 100, offset = 0 } = {}) {
    const items = this.tasks.slice(offset, offset + limit);
    return { items, total: this.tasks.length, shown: items.length, limit, offset };
  },
  async create(request) {
    this.created += 1;
    const task = {
      id: `t-${this.created}`,
      title: request.title,
      prompt: request.prompt,
      kind: request.timing.kind,
      rrule: request.timing.rrule,
      target: request.target,
      status: 'active',
      scheduledAt: '2026-12-22T00:00:00.000Z',
    };
    this.tasks.push(task);
    return task;
  },
  async edit(request) {
    this.tasks = this.tasks.filter((t) => t.id !== request.id);
    return { id: request.id };
  },
});
const toolsFor = (sched, cwd, dataDir, preset = 'fish-pond') => {
  const map = new Map();
  const c = {
    tools: { register(def) { map.set(def.name, def); return () => map.delete(def.name); } },
    workingDirectory: { async ensure() { return cwd; } },
    get(name) { return name === 'schedule' ? sched : undefined; },
  };
  apply(c, { dataDir, presetId: preset });
  return map;
};
const instExec = { agent: { session: { id: 'session-inst' } } };
const readFish = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'fish.json'), 'utf8'));

// H1：同一工作区、不同 dataDir、同名两条鱼，心跳按鱼窝实例标识互不误删
const instWs = extraDir('fish-pond-inst-');
const instSched = makeSchedule();
const toolsA = toolsFor(instSched, instWs, 'pondA');
const toolsB = toolsFor(instSched, instWs, 'pondB', 'fish-b');
const instExecA = { agent: { session: { id: 'session-inst-a' } } };
const instExecB = { agent: { session: { id: 'session-inst-b' } } };
await toolsA.get('fish_init').execute({ name: '小蓝', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00' }, instExecA);
await toolsB.get('fish_init').execute({ name: '小蓝', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00' }, instExecB);
assert.equal(instSched.tasks.length, 2, '两条鱼应各有一条心跳');
const fishA1 = readFish(path.join(instWs, 'pondA'));
const fishB1 = readFish(path.join(instWs, 'pondB'));
assert.notEqual(fishA1.pondId, fishB1.pondId);
assert.match(instSched.tasks[0].prompt, new RegExp(`〔鱼窝标识：${fishA1.pondId}〕`));
assert.match(instSched.tasks[1].prompt, new RegExp(`〔鱼窝标识：${fishB1.pondId}〕`));
assert.match(await toolsB.get('fish_check').execute({}, instExecB), /\[OK\] 心跳任务在/);
await toolsA.get('fish_init').execute({ name: '蓝鱼' }, instExecA);
assert.equal(instSched.tasks.length, 2);
assert.ok(instSched.tasks.some((t) => t.id === fishB1.wakeTaskId), 'A 改名不能删 B 的心跳');
assert.ok(!instSched.tasks.some((t) => t.id === fishA1.wakeTaskId), 'A 改名要删自己的旧心跳');
await toolsA.get('fish_init').execute({ name: '蓝鱼', wake_enabled: false }, instExecA);
assert.equal(instSched.tasks.length, 1, 'A 关闭后 B 的心跳还在');
assert.equal(instSched.tasks[0].id, fishB1.wakeTaskId);
assert.match(await toolsB.get('fish_check').execute({}, instExecB), /\[OK\] 心跳任务在/);

// H1：复制鱼窝后当作新实例重新登记，不动原鱼窝的任务
const copyWs = extraDir('fish-pond-copy-');
fs.cpSync(path.join(instWs, 'pondB'), path.join(copyWs, 'pondB'), { recursive: true });
const copyTools = toolsFor(instSched, copyWs, 'pondB');
const copyExec = { agent: { session: { id: 'session-copy' } } };
const copyInit = await copyTools.get('fish_init').execute({ name: '小蓝' }, copyExec);
assert.match(copyInit, /复制\/搬过来/);
const fishC = readFish(path.join(copyWs, 'pondB'));
assert.notEqual(fishC.pondId, fishB1.pondId);
assert.ok(fishC.wakeTaskId && fishC.wakeTaskId !== fishB1.wakeTaskId);
assert.ok(instSched.tasks.some((t) => t.id === fishB1.wakeTaskId), '复制鱼窝不能删原鱼窝的心跳');
assert.equal(instSched.tasks.filter((t) => String(t.prompt || '').includes(`〔鱼窝标识：${fishC.pondId}〕`)).length, 1);
assert.match(await toolsB.get('fish_check').execute({}, instExecB), /\[OK\] 心跳任务在/);

// M22：自定义 dataDir / presetId；已有鱼窝记的 presetId 优先于插件配置
const customWs = extraDir('fish-pond-custom-');
const customSched = makeSchedule();
const customTools = toolsFor(customSched, customWs, 'my-pond', 'my-fish');
const customInit = await customTools.get('fish_init').execute({ name: '小青', user_name: '阿明' }, instExec);
assert.match(customInit, /鱼窝建好了/);
const customFish = readFish(path.join(customWs, 'my-pond'));
assert.equal(customFish.presetId, 'my-fish');
assert.equal(customSched.tasks[0].target.create.agentPreset, 'my-fish');
const customTools2 = toolsFor(customSched, customWs, 'my-pond', 'other-preset');
await customTools2.get('fish_init').execute({ name: '小青' }, instExec);
assert.equal(readFish(path.join(customWs, 'my-pond')).presetId, 'my-fish');

// M4/M1：日记标题写来源、正文可多行、依据可选；其余结构字段拒绝换行
const jRoot = extraDir('fish-pond-journal-');
const j1 = commitRecords(jRoot, [{ kind: 'journal', date: '2026-12-21', time: '10:00', body: '第一行\n第二行', source: 'user' }]);
assert.equal(j1.actions[0].action, 'append');
const jText = fs.readFileSync(path.join(jRoot, 'memory', 'journal', '2026-12-21.md'), 'utf8');
assert.match(jText, /## 2026-12-21 10:00 · 亲口/);
assert.match(jText, /第一行\n第二行/);
commitRecords(jRoot, [{ kind: 'journal', date: '2026-12-21', time: '11:00', body: '带依据的日记', source: 'agent', evidence: '想起的' }]);
assert.match(fs.readFileSync(path.join(jRoot, 'memory', 'journal', '2026-12-21.md'), 'utf8'), /## 2026-12-21 11:00 · 我推的｜依据：想起的/);
const mlRoot = extraDir('fish-pond-multiline-');
for (const rec of [
  { kind: 'longterm', action: 'insert', section: '我记得的事', body: '第一行\n第二行', source: 'agent', evidence: 'e' },
  { kind: 'longterm', action: 'insert', section: '我记得的事', body: '正常正文', source: 'agent', evidence: '依据\n换行' },
  { kind: 'longterm', action: 'insert', section: '我记得的事\n已作废', body: '正常正文', source: 'agent', evidence: 'e' },
  { kind: 'correction', keyword: 'a\nb', old: '1', current: '2', evidence: 'e', source: 'agent' },
  { kind: 'longterm', action: 'expire', target: '第一行\n第二行', source: 'agent', evidence: 'e' },
]) {
  const err = captureError(() => commitRecords(mlRoot, [rec]));
  assert.ok(err, '换行应被拒绝');
  assert.match(err.message, /不能换行/);
}
assert.ok(!fs.existsSync(path.join(mlRoot, 'memory', 'long-term.md')));

// M3：新增长期记忆不能写进「已作废」保留章节
const m3Root = extraDir('fish-pond-m3-');
write(m3Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n## 已作废\n\n');
const m3Err = captureError(() => commitRecords(m3Root, [{
  kind: 'longterm', action: 'insert', section: '已作废', body: '不该进作废区', source: 'agent', evidence: 'e',
}]));
assert.ok(m3Err);
assert.match(m3Err.message, /保留章节/);
assert.doesNotMatch(fs.readFileSync(path.join(m3Root, 'memory', 'long-term.md'), 'utf8'), /不该进作废区/);

// M2：目标片段只认记录正文（或完整 LT 编号），不认依据/日期/模板身份行
const m2Root = extraDir('fish-pond-m2-');
write(m2Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n- 小蓝，住在阿明电脑里的一条鱼。\n- [亲口]〔LT-2026-12-20#01〕2026-12-20：短正文。｜依据：依据里才有的词\n');
for (const target of ['依据里才有的词', '2026-12-20', '住在阿明电脑里']) {
  const err = captureError(() => commitRecords(m2Root, [{ kind: 'longterm', action: 'expire', target, source: 'agent', evidence: 'e' }]));
  assert.ok(err, `不该匹配到：${target}`);
  assert.match(err.message, /没找到要处理的条目/);
}
assert.equal(commitRecords(m2Root, [{ kind: 'longterm', action: 'expire', target: '短正文', source: 'agent', evidence: 'e' }]).actions[0].action, 'expire');

// M6：手改过的 persona 字段不覆盖，没改过的字段照常更新
const pWs = extraDir('fish-pond-persona-');
const pSched = makeSchedule();
const pTools = toolsFor(pSched, pWs, 'dafeiyu');
const pExec = { agent: { session: { id: 'session-p' } } };
await pTools.get('fish_init').execute({ name: '小蓝', user_name: '阿明', personality: '原性格', sleep_start: '01:00', sleep_end: '09:00' }, pExec);
const pFile = path.join(pWs, 'dafeiyu', 'persona.md');
fs.writeFileSync(pFile, fs.readFileSync(pFile, 'utf8').replace('- 性格：原性格', '- 性格：我自己写的性格'));
const pAgain = await pTools.get('fish_init').execute({ name: '小蓝', personality: '新性格', sleep_start: '22:00', sleep_end: '08:00' }, pExec);
assert.match(pAgain, /手改过的字段没动：性格/);
const pAfter = fs.readFileSync(pFile, 'utf8');
assert.match(pAfter, /性格：我自己写的性格/);
assert.match(pAfter, /作息：22:00 睡，08:00 醒/);

// M7：最近对话只收鱼窝预设，普通编程助手会话不混进 brief / 旧会话导入
const generalLive = path.join(tmpHome, 'sessions', `--${tmp.replace(/[:\\/]+/g, '-')}--`, 'session-general-live');
fs.mkdirSync(generalLive, { recursive: true });
fs.writeFileSync(
  path.join(generalLive, 'session.v4.jsonl.zstd'),
  zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session', agentPreset: 'general' }),
    JSON.stringify({ type: 'user/message', time: Date.now() - 60000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '普通编程助手聊的暗号：独木舟。' }] } }),
  ].join('\n'))),
);
process.env.DSH_HOME = tmpHome;
try {
  const briefNoGeneral = await tools.get('fish_brief').execute({}, exec);
  assert.doesNotMatch(briefNoGeneral, /独木舟/);
  assert.match(briefNoGeneral, /海豚/);
  // 当前工作区里还有一场没带预设的旧 live 会话（按老会话保守收下），再导一次就没有新的了
  const importNoGeneral = await tools.get('fish_import').execute({}, exec);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8'), /独木舟/);
  const importNoGeneralAgain = await tools.get('fish_import').execute({}, exec);
  assert.match(importNoGeneralAgain, /没有新的旧会话/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'memory', 'imported-sessions.md'), 'utf8'), /独木舟/);
} finally {
  process.env.DSH_HOME = oldHome;
}

// M11：摘要损坏时 brief 带警告、体检要报出来（只读检查，不制造备份）
const m11Root = extraDir('fish-pond-m11-');
write(m11Root, 'fish.json', JSON.stringify({ name: '小蓝', wakeEnabled: false }, null, 2) + '\n');
write(m11Root, 'state.json', '{}\n');
write(m11Root, 'persona.md', '# 我是谁\n\n- 名字：小蓝\n');
write(m11Root, 'memory/rolling-summary.json', '{broken\n');
write(m11Root, 'memory/rolling-summary.md', '# 滚动会话摘要\n\n## 2026-12-20\n- 12:00 主人：「你好」→ 鱼：「嗯」\n');
const m11Now = new Date('2026-12-21T12:00:00+08:00');
const m11Brief = buildBrief(m11Root, { now: m11Now }).text;
assert.match(m11Brief, /注意：滚动摘要损坏/);
const m11Check = await checkPond(m11Root, { now: m11Now });
assert.match(m11Check, /滚动摘要要注意/);
assert.match(m11Check, /损坏/);
assert.ok(!fs.readdirSync(path.join(m11Root, 'memory')).some((f) => f.includes('.corrupt-')), '只读体检不应制造备份');

// M17：Windows 下合集分段（forward-slash rel 规范化）同一合集多条命中都保留
const m17Root = extraDir('fish-pond-m17-');
write(m17Root, 'memory/imported-sessions.md', '## 旧会话 aaa · 2026-12-01\n海豚甲。\n\n## 旧会话 bbb · 2026-12-02\n海豚乙。\n');
const m17 = searchMemory(m17Root, '海豚', { limit: 8, now: Date.parse('2026-12-21T12:00:00+08:00') });
assert.equal(m17.hits.length, 2, '同一合集的两节都要留下');
assert.ok(m17.hits.every((h) => h.rel === 'memory/imported-sessions.md' && !h.rel.includes('\\')));

// M18：已作废旧说法降权排在现行之后；brief 把作废区隔离到末尾
const m18Root = extraDir('fish-pond-m18-');
write(m18Root, 'fish.json', JSON.stringify({ name: '小蓝' }, null, 2) + '\n');
write(m18Root, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n'
  + '- [亲口]〔LT-2026-12-20#01〕2026-12-20：现行说法：一起去浮潜。｜依据：e\n\n'
  + '## 已作废\n\n'
  + '- [亲口]〔LT-2026-12-20#02〕2026-12-20：作废说法：一起去浮潜。｜作废：2026-12-21｜依据：e\n');
const m18Now = Date.parse('2026-12-21T12:00:00+08:00');
const m18Search = searchMemory(m18Root, '浮潜', { now: m18Now });
assert.ok(m18Search.hits.length >= 1);
assert.equal(m18Search.hits[0].expired, false);
assert.match(m18Search.hits[0].snippet, /现行说法/);
const m18Old = searchMemory(m18Root, '作废', { now: m18Now });
assert.equal(m18Old.hits[0].expired, true, '已作废的仍能搜到但标记为作废');
const m18Brief = buildBrief(m18Root, { now: new Date(m18Now) }).text;
assert.match(m18Brief, /长期记忆 · 已作废/);
assert.ok(m18Brief.indexOf('现行说法') < m18Brief.indexOf('作废说法'));

// M19：长期记忆太长时优先保留较新条目
const m19Root = extraDir('fish-pond-m19-');
write(m19Root, 'fish.json', JSON.stringify({ name: '小蓝' }, null, 2) + '\n');
const m19Records = [];
for (let day = 1; day <= 30; day++) {
  const dd = String(day).padStart(2, '0');
  m19Records.push(`- [亲口]〔LT-2026-11-${dd}#01〕2026-11-${dd}：第${dd}条${'记录内容'.repeat(20)}。｜依据：测试`);
}
write(m19Root, 'memory/long-term.md', `# long-term\n\n## 我记得的事\n\n${m19Records.join('\n')}\n`);
const m19Brief = buildBrief(m19Root, { now: new Date('2026-12-21T12:00:00+08:00') }).text;
assert.match(m19Brief, /第30条/);
assert.doesNotMatch(m19Brief, /第01条/);
assert.match(m19Brief, /只摘了较新的/);

// M20：查询清洗后原始查询仍参与打分（原话完整短语能命中），版本号整体成词
const m20Root = extraDir('fish-pond-m20-');
// 用分段合集文件，才能把「原话 / 改述 / 问法 / 昨天」四节同时留在结果里比较排序。
write(m20Root, 'memory/imported-sessions.md', [
  '## 原话',
  '他说：小蓝，吃虾。',
  '',
  '## 改述',
  '小蓝今天吃了虾。',
  '',
  '## 问法',
  '你吃小虾吗？',
  '',
  '## 昨天',
  '昨天吃了小虾。',
  '',
  '## 版本',
  '插件版本 0.5.0 好用',
  '',
].join('\n'));
const m20Now = Date.parse('2026-12-21T12:00:00+08:00');
const m20A = searchMemory(m20Root, '小蓝，吃虾', { now: m20Now });
assert.equal(m20A.cleanedQuery, '小蓝 吃虾');
assert.equal(m20A.hits[0].title, '原话');
assert.match(m20A.hits[0].snippet, /小蓝，吃虾/);
assert.ok(m20A.hits.findIndex((h) => h.title === '改述') > 0, '原话完整短语应排在拆词命中前面');
const m20B = searchMemory(m20Root, '小虾吗', { now: m20Now });
assert.equal(m20B.cleanedQuery, '小虾');
assert.equal(m20B.hits[0].title, '问法');
const m20C = searchMemory(m20Root, '0.5.0', { now: m20Now });
assert.equal(m20C.total, 1);
assert.match(m20C.hits[0].snippet, /0\.5\.0/);

// M21：片段窗口选完整短语/最高权重词的位置，不选最早出现的任意词
const m21Root = extraDir('fish-pond-m21-');
write(m21Root, 'memory/details.md', [
  '## 表演',
  `${'苹果'.repeat(10)}${'甲的'.repeat(80)}海豚表演开始了。`,
  '',
  '## 间隔',
  `小${'甲'.repeat(200)}蓝莓`,
  '',
].join('\n'));
const m21Now = Date.parse('2026-12-21T12:00:00+08:00');
const m21A = searchMemory(m21Root, '海豚表演', { now: m21Now });
assert.equal(m21A.total, 1);
assert.match(m21A.hits[0].snippet, /海豚表演/);
assert.doesNotMatch(m21A.hits[0].snippet, /苹果/);
const m21B = searchMemory(m21Root, '小 蓝莓', { now: m21Now });
assert.match(m21B.hits[0].snippet, /蓝莓/);
assert.ok(!m21B.hits[0].snippet.includes('小'), '片段应从高权重词「蓝莓」处截取，而不是文首的「小」');

// M23：缺 zstd 能力时 recentChat 给出清晰提示（含版本要求）
const realZstd = zlib.zstdDecompressSync;
zlib.zstdDecompressSync = undefined;
let noZstdChat;
process.env.DSH_HOME = tmpHome;
try {
  noZstdChat = recentChat(root, tmp);
} finally {
  zlib.zstdDecompressSync = realZstd;
  process.env.DSH_HOME = oldHome;
}
assert.match(noZstdChat.warning, /没有 zstd 解压能力/);
assert.match(noZstdChat.warning, />=23\.8/);

// M24：体检更严（暂停/预设不一致/作息不一致/任务 id 没记准）；id 写回失败要提示
const m24Ws = extraDir('fish-pond-m24-');
const m24Sched = makeSchedule();
const m24Tools = toolsFor(m24Sched, m24Ws, 'dafeiyu');
await m24Tools.get('fish_init').execute({ name: '小蓝', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
const m24Task = m24Sched.tasks[0];
assert.ok(m24Task && m24Task.id);
const m24Original = { status: m24Task.status, preset: m24Task.target.create.agentPreset, rrule: m24Task.rrule };
m24Task.status = 'paused';
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /心跳任务没在运行/);
m24Task.status = m24Original.status;
m24Task.target.create.agentPreset = 'other-preset';
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /预设是 other-preset/);
m24Task.target.create.agentPreset = m24Original.preset;
m24Task.rrule = 'RRULE:FREQ=DAILY;BYHOUR=1';
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /作息规则和 fish\.json 对不上/);
m24Task.rrule = m24Original.rrule;
const m24FishFile = path.join(m24Ws, 'dafeiyu', 'fish.json');
const m24Fish = readFish(path.join(m24Ws, 'dafeiyu'));
m24Fish.wakeTaskId = '';
fs.writeFileSync(m24FishFile, `${JSON.stringify(m24Fish, null, 2)}\n`);
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /没记准心跳任务 id/);

// M17：心跳任务缺状态/预设/规则、时区不同都要报出来，不能当成没事
m24Fish.wakeTaskId = m24Task.id;
m24Fish.timeZone = 'Asia/Shanghai';
fs.writeFileSync(m24FishFile, `${JSON.stringify(m24Fish, null, 2)}\n`);
const m24Preset = m24Task.target.create.agentPreset;
const m24Rule = m24Task.rrule;
m24Task.status = undefined;
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /缺少状态字段/);
m24Task.status = m24Original.status;
m24Task.target.create.agentPreset = '';
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /缺少预设字段/);
m24Task.target.create.agentPreset = m24Preset;
m24Task.rrule = '';
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /缺少作息规则/);
m24Task.rrule = m24Rule.replace(/TZID=[^:]+/, 'TZID=UTC');
assert.match(m24Task.rrule, /TZID=UTC/);
assert.match(await m24Tools.get('fish_check').execute({}, instExec), /时区对不上/);
m24Task.rrule = m24Rule;

const m24Empty = extraDir('fish-pond-m24b-');
const persistFail = await syncWakeSchedule(makeSchedule(), {
  workspaceCwd: m24Empty,
  root: m24Empty,
  fish: { name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, pondId: 'pond-aaaa', presetId: 'fish-pond' },
  presetId: 'fish-pond',
});
assert.equal(persistFail.ok, false);
assert.equal(persistFail.idPersisted, false);
assert.match(persistFail.message, /没能写回 fish\.json/);

// 14. 第三轮加固回归（M5 并发/崩溃事务、M8–M10 会话读取/排序/滚动摘要、M12 临时状态自愈、M13–M16 导入与格式、低优先项）
const savedDshHome = process.env.DSH_HOME;
const mkUser = (text, time, kind = 'user') => ({
  type: 'user/message',
  time,
  data: { source: { kind }, content: [{ type: 'text', text }] },
});
const mkBot = (text, time) => ({
  type: 'assistant/message',
  time,
  data: { message: { content: [{ type: 'text', text }] } },
});
const jsonl = (header, rows) => [header, ...rows].map((o) => JSON.stringify(o)).join('\n');
const putSession = (wsDir, id, body, file = 'session.v4.jsonl', mtimeMs = null) => {
  const dir = path.join(wsDir, `session-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, file);
  fs.writeFileSync(f, body);
  if (mtimeMs) fs.utimesSync(f, new Date(mtimeMs), new Date(mtimeMs));
  return dir;
};

// M5：提交锁 / 过期锁 / WAL 崩溃恢复
const m5Root = extraDir('fish-pond-m5-');
const m5JournalRec = (body) => ({ kind: 'journal', body, source: 'user' });
assert.equal(commitRecords(m5Root, [m5JournalRec('第一条')]).ok, true);
const m5Lock = path.join(m5Root, 'memory', '.commit.lock');
const m5Wal = path.join(m5Root, 'memory', '.commit-txn.json');
assert.ok(!fs.existsSync(m5Lock), '提交完锁要释放');
fs.writeFileSync(m5Lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
const m5Busy = captureError(() => commitRecords(m5Root, [m5JournalRec('被锁挡住')], { lockTimeoutMs: 80, lockRetryMs: 10 }));
assert.ok(m5Busy, '有锁时应该报错');
assert.equal(m5Busy.code, 'COMMIT_LOCKED');
assert.match(m5Busy.message, /记忆写入正忙/);
assert.ok(fs.existsSync(m5Lock), '拿不到锁不能删掉别人的锁');
fs.rmSync(m5Lock, { force: true });
fs.writeFileSync(m5Lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() - 120000 }));
const m5Stale = commitRecords(m5Root, [m5JournalRec('过期锁也能写')]);
assert.match(m5Stale.message, /已经记下 1 条/);
assert.ok(!fs.existsSync(m5Lock), '过期锁提交完也要清掉');
// dry_run 不拿锁、不重放
fs.writeFileSync(m5Lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
const m5Dry = commitRecords(m5Root, [m5JournalRec('试写不碰锁')], { dryRun: true });
assert.match(m5Dry.message, /试写通过/);
fs.rmSync(m5Lock, { force: true });

// WAL 重放：模拟上次写到一半进程没了
const m5WalFile = path.join(m5Root, 'memory', 'journal', 'wal-recovered.md');
const m5WalText = '# 日记\n\n- 上次崩溃前写到一半的内容。\n';
const m5Log = path.join(m5Root, 'memory', 'commit-log.jsonl');
fs.writeFileSync(m5Wal, JSON.stringify({
  version: 1,
  txid: 'tx-crash-1',
  files: [{ rel: 'memory/journal/wal-recovered.md', text: m5WalText }],
  log: { rel: 'memory/commit-log.jsonl', txid: 'tx-crash-1', text: `${JSON.stringify({ txid: 'tx-crash-1', kind: 'journal' })}\n` },
}));
const m5Recover = commitRecords(m5Root, [m5JournalRec('恢复后的新一条')]);
assert.match(m5Recover.message, /上次中断的提交已补齐/);
assert.match(fs.readFileSync(m5WalFile, 'utf8'), /上次崩溃前写到一半/);
assert.equal((fs.readFileSync(m5Log, 'utf8').match(/tx-crash-1/g) || []).length, 1);
assert.match(fs.readFileSync(m5Log, 'utf8'), /恢复后的新一条/);
assert.ok(!fs.existsSync(m5Wal), 'WAL 补齐后要删掉');
// 重放幂等：日志里已有同一 txid 时不能重复追加
fs.writeFileSync(m5Wal, JSON.stringify({
  version: 1,
  txid: 'tx-crash-1',
  files: [{ rel: 'memory/journal/wal-recovered.md', text: m5WalText }],
  log: { rel: 'memory/commit-log.jsonl', txid: 'tx-crash-1', text: `${JSON.stringify({ txid: 'tx-crash-1' })}\n` },
}));
const m5Dup = commitRecords(m5Root, [m5JournalRec('重放不会重复记流水')]);
assert.match(m5Dup.message, /上次中断的提交已补齐/);
assert.equal((fs.readFileSync(m5Log, 'utf8').match(/tx-crash-1/g) || []).length, 1);
// 坏 WAL：备份后继续写，不能静默覆盖
fs.writeFileSync(m5Wal, '{不是 JSON');
const m5Bad = commitRecords(m5Root, [m5JournalRec('坏 WAL 也能继续写')]);
assert.match(m5Bad.message, /提交记录坏了/);
assert.ok(!fs.existsSync(m5Wal));
assert.ok(fs.readdirSync(path.join(m5Root, 'memory')).some((n) => n.startsWith('.commit-txn.json.corrupt-') && n.endsWith('.bak')));
assert.match(fs.readFileSync(m5WalFile, 'utf8'), /上次崩溃前写到一半/);

// M8：多场会话按消息时间归并，不按文件 mtime 整场拼接；扫描上限不再只 12 场
const m8Ws = extraDir('fish-pond-m8-');
const m8Home = path.join(m8Ws, 'home');
const m8Cwd = path.join(m8Ws, 'ws');
const m8Root = path.join(m8Ws, 'pond');
const m8Dir = path.join(m8Home, 'sessions', sessionsDirName(m8Cwd));
const m8Base = Date.parse('2026-12-20T10:00:00');
const m8T = (min) => m8Base + min * 60000;
try {
  process.env.DSH_HOME = m8Home;
  putSession(m8Dir, 'aaa', jsonl({ type: 'session' }, [
    mkUser('A1', m8T(1)), mkBot('a1', m8T(1) + 500),
    mkUser('A2', m8T(5)), mkBot('a2', m8T(5) + 500),
  ]), 'session.v4.jsonl', m8T(10));
  putSession(m8Dir, 'bbb', jsonl({ type: 'session' }, [
    mkUser('B1', m8T(3)), mkBot('b1', m8T(3) + 500),
    mkUser('B2', m8T(7)), mkBot('b2', m8T(7) + 500),
  ]), 'session.v4.jsonl', m8T(20));
  putSession(m8Dir, 'ccc', jsonl({ type: 'session' }, [
    mkUser('C1', m8T(2)), mkBot('c1', m8T(2) + 500),
    mkUser('C2', m8T(6)), mkBot('c2', m8T(6) + 500),
  ]), 'session.v4.jsonl', m8T(30));
  const m8Chat = recentChat(m8Root, m8Cwd, { rounds: 2, digestRounds: 10, presetId: '' });
  assert.deepEqual(m8Chat.rounds.map((r) => r.user), ['C2', 'B2']);
  assert.deepEqual(m8Chat.older.map((r) => r.user), ['A1', 'C1', 'B1', 'A2']);
  assert.equal(m8Chat.sessionCount, 3);
  const m8Limited = recentChat(m8Root, m8Cwd, { rounds: 2, digestRounds: 2, maxSessions: 2, presetId: '' });
  assert.deepEqual(m8Limited.rounds.map((r) => r.user), ['C2', 'B2']);
  assert.deepEqual(m8Limited.older.map((r) => r.user), ['C1', 'B1']);

  const m8ManyWs = path.join(m8Ws, 'many');
  const m8ManyHome = path.join(m8ManyWs, 'home');
  const m8ManyCwd = path.join(m8ManyWs, 'ws');
  const m8ManyDir = path.join(m8ManyHome, 'sessions', sessionsDirName(m8ManyCwd));
  const m8Now = Date.now();
  for (let i = 0; i < 15; i++) {
    putSession(m8ManyDir, `many-${i}`, jsonl({ type: 'session' }, [
      mkUser(`多场第${i + 1}句`, m8Now - (15 - i) * 30000),
      mkBot(`多场第${i + 1}答`, m8Now - (15 - i) * 30000 + 500),
    ]), 'session.v4.jsonl', m8Now);
  }
  process.env.DSH_HOME = m8ManyHome;
  const m8Many = recentChat(path.join(m8ManyWs, 'pond'), m8ManyCwd, { rounds: 15, digestRounds: 0, presetId: '' });
  assert.equal(m8Many.rounds.length, 15);
  assert.equal(m8Many.sessionCount, 15);
  assert.equal(m8Many.rounds[0].user, '多场第1句');
  assert.equal(m8Many.rounds[14].user, '多场第15句');
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M9：跨 zstd 帧边界不丢消息；连续 assistant 用换行拼接不覆盖；自动轮次/系统消息的回复被过滤
const m9Ws = extraDir('fish-pond-m9-');
const m9Home = path.join(m9Ws, 'home');
const m9Cwd = path.join(m9Ws, 'ws');
const m9Root = path.join(m9Ws, 'pond');
const m9Dir = path.join(m9Home, 'sessions', sessionsDirName(m9Cwd));
const m9Base = Date.parse('2026-12-20T09:00:00');
try {
  process.env.DSH_HOME = m9Home;
  const m9Rows = [];
  for (let i = 0; i < 45; i++) {
    const t = m9Base + i * 60000;
    m9Rows.push(mkUser(`第${i + 1}问：鱼在吗`, t), mkBot(`第${i + 1}答：在的`, t + 1000));
  }
  const m9Raw = jsonl({ type: 'session' }, m9Rows);
  const m9Frames = [];
  for (let i = 0; i < m9Raw.length; i += 37) m9Frames.push(zstdCompressSync(Buffer.from(m9Raw.slice(i, i + 37))));
  putSession(m9Dir, 'frames', Buffer.concat(m9Frames), 'session.v4.jsonl.zstd', Date.now());
  const m9Chat = recentChat(m9Root, m9Cwd, { rounds: 60, digestRounds: 0, presetId: '' });
  assert.equal(m9Chat.rounds.length, 45);
  assert.equal(m9Chat.rounds[0].user, '第1问：鱼在吗');
  assert.equal(m9Chat.rounds[0].assistant, '第1答：在的');
  assert.equal(m9Chat.rounds[44].user, '第45问：鱼在吗');
  assert.equal(m9Chat.rounds[44].assistant, '第45答：在的');
  // M9：跨 40 帧一批的批次边界也不能把中文 UTF-8 字符解坏
  for (let i = 0; i < 45; i++) {
    assert.equal(m9Chat.rounds[i].user, `第${i + 1}问：鱼在吗`);
    assert.equal(m9Chat.rounds[i].assistant, `第${i + 1}答：在的`);
  }
  assert.doesNotMatch(JSON.stringify(m9Chat.rounds), /\uFFFD/);

  const m9bLines = jsonl({ type: 'session' }, [
    mkUser('[SCHEDULE REMINDER]\n【鱼塘心跳】', m9Base + 100000, 'schedule'),
    mkBot('自动回复不该出现', m9Base + 101000),
    mkUser('问1', m9Base + 102000),
    mkBot('第一段\n第二行', m9Base + 103000),
    mkBot('补充说明', m9Base + 104000),
    mkUser('Time sampled while preparing turn 1', m9Base + 105000),
    mkBot('系统消息后的回复不该出现', m9Base + 106000),
    mkUser('问2', m9Base + 107000),
    mkBot('答2', m9Base + 108000),
  ]);
  const m9bFrames = [];
  for (const line of m9bLines.split('\n')) {
    if (line.includes('第一段')) {
      const mid = Math.floor(line.length / 2);
      m9bFrames.push(zstdCompressSync(Buffer.from(line.slice(0, mid))), zstdCompressSync(Buffer.from(`${line.slice(mid)}\n`)));
    } else {
      m9bFrames.push(zstdCompressSync(Buffer.from(`${line}\n`)));
    }
  }
  const m9bWs = path.join(m9Ws, 'b');
  const m9bHome = path.join(m9bWs, 'home');
  const m9bCwd = path.join(m9bWs, 'ws');
  const m9bRoot = path.join(m9bWs, 'pond');
  const m9bDir = path.join(m9bHome, 'sessions', sessionsDirName(m9bCwd));
  process.env.DSH_HOME = m9bHome;
  putSession(m9bDir, 'assist', Buffer.concat(m9bFrames), 'session.v4.jsonl.zstd', Date.now());
  const m9bChat = recentChat(m9bRoot, m9bCwd, { rounds: 10, digestRounds: 0, presetId: '' });
  const m9bRounds = m9bChat.rounds.filter((r) => r.user === '问1' || r.user === '问2');
  assert.equal(m9bRounds.length, 2);
  assert.equal(m9bRounds[0].assistant, '第一段\n第二行\n补充说明');
  assert.equal(m9bRounds[1].assistant, '答2');
  assert.doesNotMatch(JSON.stringify(m9bChat.rounds), /自动回复不该出现|系统消息后的回复不该出现/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M10：滚动摘要从游标往后补齐（不再只留 65 轮窗口）；每轮最多补 500 条，剩下的下一轮继续
const m10Ws = extraDir('fish-pond-m10-');
const m10Home = path.join(m10Ws, 'home');
const m10Cwd = path.join(m10Ws, 'ws');
const m10Root = path.join(m10Ws, 'pond');
const m10Dir = path.join(m10Home, 'sessions', sessionsDirName(m10Cwd));
const m10Base = Date.parse('2026-12-01T00:00:00');
const mkRounds = (n, prefix) => {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push(mkUser(`${prefix}第${i + 1}轮的话`, m10Base + i * 60000), mkBot(`${prefix}第${i + 1}轮的回`, m10Base + i * 60000 + 1000));
  }
  return rows;
};
try {
  process.env.DSH_HOME = m10Home;
  putSession(m10Dir, 'm10a', jsonl({ type: 'session' }, mkRounds(130, 'A')), 'session.v4.jsonl', Date.now());
  const m10First = rollRecentChat(m10Root, m10Cwd, { presetId: '' });
  assert.ok(m10First.message.includes('总摘要累计 115 轮（这次新增 115 轮）'), m10First.message);
  const m10Digest1 = JSON.parse(fs.readFileSync(path.join(m10Root, 'memory', 'rolling-summary.json'), 'utf8'));
  const m10U1 = Object.values(m10Digest1.rounds).map((r) => r.u);
  assert.equal(m10U1.length, 115);
  assert.ok(m10U1.includes('A第1轮的话'), '65 轮窗口之外的最早对话也要补进摘要');
  assert.ok(m10U1.includes('A第66轮的话'));
  assert.ok(m10U1.includes('A第115轮的话'));
  assert.ok(!m10U1.includes('A第116轮的话'));
  const m10Second = rollRecentChat(m10Root, m10Cwd, { presetId: '' });
  assert.match(m10Second.message, /总摘要累计 115 轮（这次新增 0 轮）/);

  const m10bWs = path.join(m10Ws, 'b');
  const m10bHome = path.join(m10bWs, 'home');
  const m10bCwd = path.join(m10bWs, 'ws');
  const m10bRoot = path.join(m10bWs, 'pond');
  const m10bDir = path.join(m10bHome, 'sessions', sessionsDirName(m10bCwd));
  process.env.DSH_HOME = m10bHome;
  putSession(m10bDir, 'm10b', jsonl({ type: 'session' }, mkRounds(700, 'B')), 'session.v4.jsonl', Date.now());
  const m10bFirst = rollRecentChat(m10bRoot, m10bCwd, { presetId: '' });
  assert.match(m10bFirst.message, /这次新增 500 轮/);
  assert.match(m10bFirst.message, /还有 185 轮更早的对话排在后面，下次继续补/);
  const m10bSecond = rollRecentChat(m10bRoot, m10bCwd, { presetId: '' });
  assert.match(m10bSecond.message, /这次新增 185 轮/);
  assert.match(m10bSecond.message, /总摘要累计 685 轮/);
  const m10bDigest = JSON.parse(fs.readFileSync(path.join(m10bRoot, 'memory', 'rolling-summary.json'), 'utf8'));
  const m10bU = Object.values(m10bDigest.rounds).map((r) => r.u);
  assert.equal(m10bU.length, 685);
  assert.ok(m10bU.includes('B第685轮的话'));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M6：全局摘要游标晚于旧会话时，旧会话里没进摘要的更早对话也要补上（不能按游标提前停）
const m6Ws = extraDir('fish-pond-m6-');
const m6Home = path.join(m6Ws, 'home');
try {
  process.env.DSH_HOME = m6Home;
  const m6Cwd = path.join(m6Ws, 'ws');
  const m6Dir = path.join(m6Home, 'sessions', sessionsDirName(m6Cwd));
  const m6Root = path.join(m6Ws, 'pond');
  const m6SeedBase = Date.parse('2026-12-10T00:00:00');
  const m6BigBase = Date.parse('2026-10-01T00:00:00');
  const m6SeedRows = [];
  for (let i = 0; i < 30; i++) {
    m6SeedRows.push(mkUser(`种子第${i + 1}轮的话`, m6SeedBase + i * 60000), mkBot(`种子第${i + 1}轮的回`, m6SeedBase + i * 60000 + 1000));
  }
  putSession(m6Dir, 'seed', jsonl({ type: 'session' }, m6SeedRows), 'session.v4.jsonl', m6SeedBase + 30 * 60000);
  rollRecentChat(m6Root, m6Cwd, { presetId: '' });
  const m6BigRows = [];
  for (let i = 0; i < 600; i++) {
    m6BigRows.push(mkUser(`老会话第${i + 1}轮的话`, m6BigBase + i * 60000), mkBot(`老会话第${i + 1}轮的回`, m6BigBase + i * 60000 + 1000));
  }
  putSession(m6Dir, 'big', jsonl({ type: 'session' }, m6BigRows), 'session.v4.jsonl', m6BigBase + 600 * 60000);
  const m6First = rollRecentChat(m6Root, m6Cwd, { presetId: '' });
  assert.match(m6First.message, /这次新增 500 轮/);
  assert.match(m6First.message, /还有 100 轮更早的对话排在后面，下次继续补/);
  const m6Second = rollRecentChat(m6Root, m6Cwd, { presetId: '' });
  assert.match(m6Second.message, /这次新增 100 轮/);
  const m6Digest = JSON.parse(fs.readFileSync(path.join(m6Root, 'memory', 'rolling-summary.json'), 'utf8'));
  const m6U = Object.values(m6Digest.rounds).map((r) => r.u);
  assert.equal(m6U.length, 615);
  assert.ok(m6U.includes('老会话第1轮的话'), '游标之后的旧会话更早轮次也要补上');
  assert.ok(m6U.includes('老会话第600轮的话'));
  assert.ok(m6U.includes('种子第1轮的话'));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M7：会话多时按 id 轮转扫描并记住游标，较老的会话下次接着补
const m7Ws = extraDir('fish-pond-m7-');
const m7Home = path.join(m7Ws, 'home');
try {
  process.env.DSH_HOME = m7Home;
  const m7Cwd = path.join(m7Ws, 'ws');
  const m7Dir = path.join(m7Home, 'sessions', sessionsDirName(m7Cwd));
  const m7Root = path.join(m7Ws, 'pond');
  const m7Base = Date.parse('2026-11-15T00:00:00');
  for (let i = 0; i < 5; i++) {
    const rows = [];
    for (let j = 0; j < 25; j++) {
      rows.push(mkUser(`池${i}第${j + 1}轮的话`, m7Base + i * 3600000 + j * 60000), mkBot(`池${i}第${j + 1}轮的回`, m7Base + i * 3600000 + j * 60000 + 1000));
    }
    putSession(m7Dir, `m7-${i}`, jsonl({ type: 'session' }, rows), 'session.v4.jsonl', m7Base + (i + 1) * 3600000);
  }
  const m7First = rollRecentChat(m7Root, m7Cwd, { presetId: '', maxSessions: 2 });
  assert.match(m7First.message, /还有 3 场较老的会话排在后面，下次继续扫/);
  assert.ok(m7First.warnings.some((w) => /还有 3 场较老的会话这次没扫到/.test(w)));
  rollRecentChat(m7Root, m7Cwd, { presetId: '', maxSessions: 2 });
  rollRecentChat(m7Root, m7Cwd, { presetId: '', maxSessions: 2 });
  const m7Digest = JSON.parse(fs.readFileSync(path.join(m7Root, 'memory', 'rolling-summary.json'), 'utf8'));
  const m7U = Object.values(m7Digest.rounds).map((r) => r.u).filter((u) => /池\d第\d+轮的话/.test(u));
  assert.equal(m7U.length, 110);
  assert.ok(m7U.includes('池0第1轮的话'), '轮转之后最早那场的会话也要补到');
  assert.ok(m7U.includes('池2第1轮的话'));
  assert.ok(m7Digest.backfill && typeof m7Digest.backfill.sessionCursor === 'string');
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// P2: recent-chat scans report sessions left beyond the per-refresh cap.
const scanCapBase = extraDir('fish-pond-scan-cap-');
const scanCapHome = path.join(scanCapBase, 'home');
const scanCapCwd = path.join(scanCapBase, 'workspace');
try {
  process.env.DSH_HOME = scanCapHome;
  const scanCapDir = path.join(scanCapHome, 'sessions', sessionsDirName(scanCapCwd));
  const sameMtime = Date.now();
  for (const id of ['scan-cap-a', 'scan-cap-b']) {
    putSession(scanCapDir, id, jsonl({ type: 'session' }, [
      mkUser(`扫描上限测试 ${id}`, sameMtime - 120000),
      mkBot('收到', sameMtime - 119000),
    ]), 'session.v4.jsonl', sameMtime);
  }
  const scanCap = recentChat(path.join(scanCapBase, 'pond'), scanCapCwd, {
    rounds: 1, digestRounds: 0, maxSessions: 1, presetId: '',
  });
  assert.ok(scanCap.warnings.some((warning) => /还有 1 场未检查/.test(warning)));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M10：滚动摘要额外扫描到的截断会话也要汇总告警；普通 JSONL 尾巴坏了也要报
const m10wWs = extraDir('fish-pond-m10w-');
const m10wHome = path.join(m10wWs, 'home');
try {
  process.env.DSH_HOME = m10wHome;
  const m10wCwd = path.join(m10wWs, 'ws');
  const m10wDir = path.join(m10wHome, 'sessions', sessionsDirName(m10wCwd));
  const m10wRoot = path.join(m10wWs, 'pond');
  const m10wBase = Date.parse('2026-12-18T08:00:00');
  const m10wLines = [];
  for (let i = 0; i < 3; i++) {
    m10wLines.push(JSON.stringify(mkUser(`截断问${i + 1}`, m10wBase + i * 60000)), JSON.stringify(mkBot(`截断答${i + 1}`, m10wBase + i * 60000 + 1000)));
  }
  const m10wFrames = m10wLines.map((l) => zstdCompressSync(Buffer.from(l + '\n')));
  putSession(m10wDir, 'trunc', Buffer.concat([...m10wFrames, Buffer.from('garbage-zstd-tail')]), 'session.v4.jsonl.zstd', Date.now());
  const m10wChat = recentChat(m10wRoot, m10wCwd, { presetId: '' });
  assert.match(m10wChat.warning, /有 1 场会话记录末尾不完整（可能被截断）/);
  const m10wRoll = rollRecentChat(m10wRoot, m10wCwd, { presetId: '' });
  assert.ok(m10wRoll.warnings.some((w) => /更早的对话里有 1 场会话记录末尾不完整/.test(w)));

  const m10wPlainWs = path.join(m10wWs, 'plain');
  const m10wPlainHome = path.join(m10wPlainWs, 'home');
  const m10wPlainCwd = path.join(m10wPlainWs, 'ws');
  const m10wPlainDir = path.join(m10wPlainHome, 'sessions', sessionsDirName(m10wPlainCwd));
  process.env.DSH_HOME = m10wPlainHome;
  putSession(m10wPlainDir, 'broken-jsonl', jsonl({ type: 'session' }, [
    mkUser('尾巴问题问1', m10wBase + 10000), mkBot('尾巴问题答1', m10wBase + 11000),
  ]) + '{"type":"message","role":"user","content":[{"type":"text","text":"半截', 'session.v4.jsonl', Date.now());
  const m10wPlainChat = recentChat(path.join(m10wPlainWs, 'pond'), m10wPlainCwd, { presetId: '' });
  assert.match(m10wPlainChat.warning, /有 1 场会话记录末尾不完整（可能被截断）/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M12：临时状态两份文件同一来源时，Markdown 丢了或旧了要按 JSON 自愈；brief 不信旧 Markdown
const m12Ws = extraDir('fish-pond-m12-');
const m12Home = path.join(m12Ws, 'home');
const m12Cwd = path.join(m12Ws, 'ws');
const m12Root = path.join(m12Ws, 'pond');
const m12Dir = path.join(m12Home, 'sessions', sessionsDirName(m12Cwd));
const m12Base = Date.parse('2026-12-20T10:00:00');
try {
  process.env.DSH_HOME = m12Home;
  putSession(m12Dir, 'm12', jsonl({ type: 'session', agentPreset: 'fish-pond' }, [
    mkUser('去看海豚表演吗', m12Base), mkBot('好啊，去看海豚。', m12Base + 1000),
    mkUser('顺便买橘子', m12Base + 2000), mkBot('行，买橘子。', m12Base + 3000),
  ]), 'session.v4.jsonl', Date.now());
  const m12First = refreshTempState(m12Root, m12Cwd);
  const m12Json = path.join(m12Root, 'memory', 'temp-state.json');
  const m12Md = path.join(m12Root, 'memory', 'temp-state.md');
  assert.ok(m12First.state);
  assert.ok(fs.existsSync(m12Json) && fs.existsSync(m12Md));
  const m12State = JSON.parse(fs.readFileSync(m12Json, 'utf8'));
  const m12Expected = formatTempMd(m12State);
  assert.equal(fs.readFileSync(m12Md, 'utf8'), m12Expected);
  fs.rmSync(m12Md);
  const m12Heal = refreshTempState(m12Root, m12Cwd);
  assert.equal(m12Heal.changed, true);
  assert.equal(fs.readFileSync(m12Md, 'utf8'), m12Expected);
  fs.writeFileSync(m12Md, '旧的 Markdown 内容\n');
  const m12Heal2 = refreshTempState(m12Root, m12Cwd);
  assert.equal(m12Heal2.changed, true);
  assert.equal(fs.readFileSync(m12Md, 'utf8'), m12Expected);
  fs.writeFileSync(m12Md, '旧的 Markdown 内容\n');
  const m12Brief = buildBrief(m12Root, { now: new Date(m12State.latestMs + 1000) });
  assert.doesNotMatch(m12Brief.text, /旧的 Markdown 内容/);
  assert.match(m12Brief.text, /最近主人说：「顺便买橘子」/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M13–M16：导入增量 / 清单损坏 / 正文丢失恢复 / 自动回复过滤 / since 按消息时间 / 多格式 / 坏文件不静默
const impBase = extraDir('fish-pond-imp-');
const impHome = path.join(impBase, 'home');
const impCwd = path.join(impBase, 'ws');
const impRoot = path.join(impBase, 'pond');
const impDir = path.join(impHome, 'sessions', sessionsDirName(impCwd));
const impBody = path.join(impRoot, 'memory', 'imported-sessions.md');
const impManifest = path.join(impRoot, '.imported-sessions.json');
const impT = (s) => Date.parse(s);
const impSessionDir = putSession(impDir, 'imp-1', '', 'session.v4.jsonl', Date.now() - 10000);
const impFile = path.join(impSessionDir, 'session.v4.jsonl');
fs.writeFileSync(impFile, jsonl({ type: 'session' }, [
  mkUser('[SCHEDULE REMINDER]\n【鱼塘心跳】', impT('2026-12-14T09:00:00'), 'schedule'),
  mkBot('自动回复不该出现', impT('2026-12-14T09:01:00')),
  mkUser('第一句真话', impT('2026-12-14T10:00:00')),
  mkBot('第一答', impT('2026-12-14T10:01:00')),
  mkUser('Time sampled while preparing turn 1', impT('2026-12-14T10:02:00')),
  mkBot('系统后的回复不该出现', impT('2026-12-14T10:03:00')),
  mkUser('第二句真话', impT('2026-12-17T10:00:00')),
  mkBot('第二答', impT('2026-12-17T10:01:00')),
  mkUser('第三句真话', impT('2026-12-18T10:00:00')),
  mkBot('第三答', impT('2026-12-18T10:01:00')),
]));
const imp1 = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '', since: '2026-12-16' });
assert.match(imp1.message, /捞了 1 场/);
assert.match(imp1.message, /4 条/);
let impText = fs.readFileSync(impBody, 'utf8');
assert.match(impText, /第二句真话/);
assert.match(impText, /第三句真话/);
assert.doesNotMatch(impText, /第一句真话/);
assert.doesNotMatch(impText, /自动回复不该出现|系统后的回复不该出现/);
assert.match(impText, /<!-- fish-import: /);

// 活动会话新增消息：只补新增，不重复旧内容
fs.appendFileSync(impFile, `\n${[
  mkUser('第四句真话', impT('2026-12-19T10:00:00')),
  mkBot('第四答', impT('2026-12-19T10:01:00')),
].map((o) => JSON.stringify(o)).join('\n')}\n`);
const imp2 = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '' });
assert.match(imp2.message, /捞了 1 场/);
impText = fs.readFileSync(impBody, 'utf8');
// M11：当时被 since 跳过的早期消息没有记成已导入，取消 since 后应当补回，且只补一次。
assert.equal((impText.match(/第一句真话/g) || []).length, 1);
assert.equal((impText.match(/第二句真话/g) || []).length, 1);
assert.equal((impText.match(/第四句真话/g) || []).length, 1);
assert.match(impText, /（续）/);

// 清单损坏：正文标记仍能恢复增量，不重复导入
fs.writeFileSync(impManifest, '{broken');
fs.appendFileSync(impFile, `\n${[
  mkUser('第五句真话', impT('2026-12-20T10:00:00')),
  mkBot('第五答', impT('2026-12-20T10:01:00')),
].map((o) => JSON.stringify(o)).join('\n')}\n`);
const imp3 = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '' });
assert.match(imp3.message, /捞了 1 场/);
impText = fs.readFileSync(impBody, 'utf8');
assert.equal((impText.match(/第四句真话/g) || []).length, 1);
assert.equal((impText.match(/第五句真话/g) || []).length, 1);
const impManifest1 = JSON.parse(fs.readFileSync(impManifest, 'utf8'));
assert.equal(impManifest1.version, 2);
assert.ok(Object.keys(impManifest1.sessions).length >= 1);

// 正文丢了但清单还在：从 since 重新导入
fs.rmSync(impBody);
const imp4 = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '', since: '2026-12-16' });
assert.match(imp4.message, /捞了 1 场/);
impText = fs.readFileSync(impBody, 'utf8');
assert.equal((impText.match(/第二句真话/g) || []).length, 1);
assert.equal((impText.match(/第五句真话/g) || []).length, 1);
assert.doesNotMatch(impText, /第一句真话/);

// 多格式：明文 v4 / zstd v3 都能导入；坏压缩文件报出来但不挡别的会话
putSession(impDir, 'imp-v4plain', jsonl({ type: 'session' }, [
  mkUser('明文格式的橙子', impT('2026-12-21T08:00:00')),
  mkBot('明文格式的回答', impT('2026-12-21T08:01:00')),
]), 'session.v4.jsonl', Date.now());
putSession(impDir, 'imp-v3zstd', zstdCompressSync(Buffer.from(jsonl(
  { type: 'session', session: 3 },
  [
    mkUser('旧格式里的蓝莓', impT('2026-12-21T09:00:00')),
    mkBot('旧格式的回答', impT('2026-12-21T09:01:00')),
  ],
))), 'session.v3.jsonl.zstd', Date.now());
putSession(impDir, 'imp-badzstd', Buffer.from('这不是 zstd 数据'), 'session.v4.jsonl.zstd', Date.now());
const imp5 = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '' });
assert.match(imp5.message, /捞了 3 场/);
assert.match(imp5.message, /读不出来/);
impText = fs.readFileSync(impBody, 'utf8');
assert.match(impText, /明文格式的橙子/);
assert.match(impText, /旧格式里的蓝莓/);
assert.equal((impText.match(/第一句真话/g) || []).length, 1);

// M11：按 since 跳过的行不算进度；乱序的早消息不被混入；since 提前后补齐且不重复
const impM11Dir = putSession(impDir, 'imp-m11', '', 'session.v4.jsonl', Date.now());
fs.writeFileSync(path.join(impM11Dir, 'session.v4.jsonl'), jsonl({ type: 'session' }, [
  mkUser('M11 下午的苹果', impT('2026-12-18T15:00:00')),
  mkBot('M11 苹果答', impT('2026-12-18T15:01:00')),
  mkUser('M11 乱序的香蕉', impT('2026-12-14T08:00:00')),
  mkBot('M11 香蕉答', impT('2026-12-14T08:01:00')),
  mkUser('M11 后来的橘子', impT('2026-12-19T09:00:00')),
  mkBot('M11 橘子答', impT('2026-12-19T09:01:00')),
  mkUser('M11 乱序的葡萄', impT('2026-12-15T09:00:00')),
  mkBot('M11 葡萄答', impT('2026-12-15T09:01:00')),
]));
const impM11a = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '', since: '2026-12-16' });
assert.match(impM11a.message, /捞了 1 场/);
assert.match(impM11a.message, /4 条/);
impText = fs.readFileSync(impBody, 'utf8');
assert.match(impText, /M11 下午的苹果/);
assert.match(impText, /M11 后来的橘子/);
assert.doesNotMatch(impText, /M11 乱序的香蕉|M11 乱序的葡萄/);
const impM11b = importSessions(impRoot, { dshHome: impHome, workspaceCwd: impCwd, presetId: '', since: '2026-12-13' });
assert.match(impM11b.message, /捞了 1 场/);
assert.match(impM11b.message, /4 条/);
impText = fs.readFileSync(impBody, 'utf8');
for (const w of ['M11 下午的苹果', 'M11 后来的橘子', 'M11 乱序的香蕉', 'M11 乱序的葡萄']) {
  assert.equal((impText.match(new RegExp(w, 'g')) || []).length, 1, `${w} 应恰好出现一次`);
}

// M16：读不到会话时 brief 标明旧内容；小预算不超限；体检按 meta 预算；搜索健康不依赖「我」
const m16Ws = extraDir('fish-pond-m16-');
const m16Home = path.join(m16Ws, 'home');
const m16Cwd = path.join(m16Ws, 'ws');
const m16Sched = makeSchedule();
const m16Tools = toolsFor(m16Sched, m16Cwd, 'dafeiyu', 'fish-pond');
await m16Tools.get('fish_init').execute({ name: '小蓝', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
const m16RootDir = path.join(m16Cwd, 'dafeiyu');
try {
  process.env.DSH_HOME = m16Home;
  write(m16RootDir, 'memory/recent-chat.md', '# 最近对话原话\n\n## 10:00 主人\n上一次保存的旧对话\n');
  putSession(path.join(m16Home, 'sessions', sessionsDirName(m16Cwd)), 'm16', zstdCompressSync(Buffer.from(jsonl({ type: 'session' }, [
    mkUser('这一场应该因为没 zstd 读不出来', Date.now() - 60000),
    mkBot('这条回复也读不出来', Date.now() - 59000),
  ]))), 'session.v4.jsonl.zstd', Date.now());
  const savedZstdSync = zlib.zstdDecompressSync;
  let m16Stale;
  try {
    zlib.zstdDecompressSync = undefined;
    m16Stale = await m16Tools.get('fish_brief').execute({}, instExec);
  } finally {
    zlib.zstdDecompressSync = savedZstdSync;
  }
  assert.match(m16Stale, /这次没能从会话记录刷新/);
  assert.match(m16Stale, /上一次保存的旧对话/);
  assert.match(m16Stale, /没有 zstd 解压能力/);

  const m16Tiny = buildBrief(m16RootDir, { maxChars: 120 });
  assert.ok(m16Tiny.text.length <= 120);
  assert.match(m16Tiny.text, /按预算截断了/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(m16RootDir, 'brief.meta.json'), 'utf8')).maxChars, 120);

  const m16Big = await m16Tools.get('fish_brief').execute({ max_chars: 20000 }, instExec);
  assert.ok(m16Big.length <= 20000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(m16RootDir, 'brief.meta.json'), 'utf8')).maxChars, 20000);
  // 体检按 meta 预算判定：brief.md 超 12000 但上限是 20000 时不报警；meta 去掉后回退 12000
  fs.writeFileSync(path.join(m16RootDir, 'brief.md'), '字'.repeat(13000));
  const m16CheckOk = await m16Tools.get('fish_check').execute({}, instExec);
  assert.doesNotMatch(m16CheckOk, /\[!\] brief\.md/);
  assert.match(m16CheckOk, /\[OK\] brief\.md 有 13000 字（上限 20000）/);
  fs.rmSync(path.join(m16RootDir, 'brief.meta.json'));
  const m16CheckBad = await m16Tools.get('fish_check').execute({}, instExec);
  assert.match(m16CheckBad, /\[!\] brief\.md 有 13000 字（上限 12000）/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// 搜索健康：一条都没搜到时也算通过（不再依赖「我」能命中）
const m16sRoot = extraDir('fish-pond-m16s-');
write(m16sRoot, 'fish.json', JSON.stringify({ name: '小蓝' }));
write(m16sRoot, 'state.json', '{}');
write(m16sRoot, 'persona.md', 'brief 测试。\n');
write(m16sRoot, 'wake.md', '海豚和橘子。\n');
const m16sCheck = await checkPond(m16sRoot, { now: new Date('2026-12-21T10:00:00+08:00') });
assert.match(m16sCheck, /\[OK\] 搜索能用（试搜「我」有 0 条）/);

// 内容过滤不再误伤常见词
assert.equal(scanText('今天测一下有没有码率').blocked, false);
assert.equal(scanText('xxx 项目进度').blocked, false);
assert.equal(scanText('走光了，先回去').blocked, false);
assert.equal(scanText('无码率视频').blocked, false);
assert.equal(scanText('这是色情内容').blocked, true);
assert.equal(scanText('有码的视频').blocked, true);
assert.equal(scanText('xxx 视频').blocked, true);

// 时区：搜索的“今天”按 fish.json 的 timeZone 算（纽约当地还是 12-20，比 12-21 更新）
const tzRoot = extraDir('fish-pond-tz-');
write(tzRoot, 'fish.json', JSON.stringify({ name: '小蓝', timeZone: 'America/New_York' }));
write(tzRoot, 'memory/journal/2026-12-20.md', '# 时区测试\n\n同一个词：时区苹果。\n');
write(tzRoot, 'memory/journal/2026-12-21.md', '# 时区测试\n\n同一个词：时区苹果。\n');
const tzSearch = searchMemory(tzRoot, '时区苹果', { now: Date.parse('2026-12-21T02:00:00+08:00'), limit: 5 });
assert.ok(tzSearch.total >= 2);
assert.match(tzSearch.hits[0].file, /2026-12-20\.md$/);

// 按码点算词长：emoji 也能搜到
const emojiRoot = extraDir('fish-pond-emoji-');
write(emojiRoot, 'memory/details.md', '# 表情\n\n主人发了个 🐟 表情，还配了一个 🐠。\n');
const emojiSearch = searchMemory(emojiRoot, '🐟', { limit: 3 });
assert.equal(emojiSearch.total, 1);
assert.match(emojiSearch.hits[0].snippet, /🐟/);

// 15. 第四轮回归：H1–H4、锁/WAL 生命周期、M 系列关键修复
// M1：锁释放核对 owner；别人的锁不能被 releaseLock 删掉，活进程的锁不算过期
const lockRoot = extraDir('fish-pond-lock-');
const lockFile = path.join(lockRoot, 'memory', '.commit.lock');
fs.mkdirSync(path.dirname(lockFile), { recursive: true });
const lockPayload = { version: 2, pid: process.pid, host: 'another-host', token: 'other-token', at: Date.now(), beatAt: Date.now() };
fs.writeFileSync(lockFile, JSON.stringify(lockPayload));
assert.ok(fs.existsSync(lockFile));
// H1/H2：新提交拿不到锁时，不能读改写、也不能提前消耗 WAL
write(lockRoot, 'memory/long-term.md', '# long-term\n\n## 我记得的事\n\n');
const lkWal = path.join(lockRoot, 'memory', '.commit-txn.json');
fs.writeFileSync(lkWal, JSON.stringify({
  version: 2, txid: 'tx-lock-wait', files: [{ rel: 'memory/long-term.md', text: '# long-term\n\n## 我记得的事\n\n- 等锁期间不能重放。\n' }], log: null,
}));
const lkErr = captureError(() => commitRecords(lockRoot, [
  { kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '锁外提交。', source: 'agent', evidence: '测试' },
], { lockTimeoutMs: 80, lockRetryMs: 10 }));
assert.ok(lkErr);
assert.match(lkErr.message, /正忙|锁/);
assert.ok(fs.existsSync(lkWal), '拿不到锁时 WAL 必须原样留着');
assert.doesNotMatch(fs.readFileSync(path.join(lockRoot, 'memory', 'long-term.md'), 'utf8'), /等锁期间不能重放/);
fs.rmSync(lockFile, { force: true });
const lockFresh = acquireLock(lockFile, { timeoutMs: 500 });
assert.ok(lockFresh);
const lockFreshInfo = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
fs.writeFileSync(lockFile, JSON.stringify({ ...lockFreshInfo, token: 'tampered-token' }));
lockFresh.release();
assert.ok(fs.existsSync(lockFile), '释放时 token 不符不能删别人的锁');
releaseLock(lockFresh);
assert.ok(fs.existsSync(lockFile));
fs.rmSync(lockFile, { force: true });
const lkAfter = commitRecords(lockRoot, [
  { kind: 'longterm', action: 'insert', section: '我记得的事', date: '2026-12-21', body: '拿到锁后的提交。', source: 'agent', evidence: '测试' },
]);
assert.match(lkAfter.message, /上次中断的提交已补齐/);
assert.match(fs.readFileSync(path.join(lockRoot, 'memory', 'long-term.md'), 'utf8'), /等锁期间不能重放/);
// M2：同 txid 多条流水按“还差几行”补；末尾半截行安全丢弃
const halfRoot = extraDir('fish-pond-wal-half-');
write(halfRoot, 'memory/commit-log.jsonl', `${JSON.stringify({ txid: 'tx-half', index: 1, kind: 'journal' })}\n{"txid":"tx-half","index":2,"kind":`);
write(halfRoot, 'memory/.commit-txn.json', JSON.stringify({
  version: 2,
  txid: 'tx-half',
  files: [],
  log: {
    rel: 'memory/commit-log.jsonl',
    txid: 'tx-half',
    text: `${JSON.stringify({ txid: 'tx-half', index: 1, kind: 'journal' })}\n${JSON.stringify({ txid: 'tx-half', index: 2, kind: 'journal' })}\n`,
  },
}));
commitRecords(halfRoot, [{ kind: 'journal', body: 'M2 之后的正常提交', source: 'user' }]);
const halfLog = fs.readFileSync(path.join(halfRoot, 'memory', 'commit-log.jsonl'), 'utf8');
assert.equal((halfLog.match(/tx-half/g) || []).length, 2);
assert.doesNotMatch(halfLog, /"kind":\s*$/m);
assert.ok(halfLog.trimEnd().split('\n').every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), '半截行要丢掉');
// H3：force=true 清空旧正文重导全部符合条件会话；默认 20 场上限不缩水
const h3rBase = extraDir('fish-pond-h3-import-');
const h3rHome = path.join(h3rBase, 'home');
const h3rCwd = path.join(h3rBase, 'ws');
const h3rRoot = path.join(h3rBase, 'pond');
const h3rDir = path.join(h3rHome, 'sessions', sessionsDirName(h3rCwd));
const h3rNow = Date.now();
for (let i = 0; i < 23; i++) {
  putSession(h3rDir, `h3-${i}`, jsonl({ type: 'session', agentPreset: 'fish-pond' }, [
    mkUser(`批量会话第${i + 1}句`, h3rNow - (30 - i) * 60000),
    mkBot(`批量第${i + 1}答`, h3rNow - (30 - i) * 60000 + 1000),
  ]), 'session.v4.jsonl', h3rNow - (30 - i) * 60000);
}
const h3r1 = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond' });
assert.match(h3r1.message, /捞了 20 场/);
const h3r2 = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond' });
assert.match(h3r2.message, /捞了 3 场/, '分页继续导，历史不缩水');
const h3rBody = path.join(h3rRoot, 'memory', 'imported-sessions.md');
const h3rAllText = fs.readFileSync(h3rBody, 'utf8');
fs.writeFileSync(h3rBody, `${h3rAllText}\n旧残留内容不要留\n`);
const h3rForce = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond', force: true });
assert.match(h3rForce.message, /捞了 23 场/, 'force 要重导全部，不能被旧标记/旧清单挡住，也不能被默认 20 场截断');
const h3rForcedText = fs.readFileSync(h3rBody, 'utf8');
assert.doesNotMatch(h3rForcedText, /旧残留内容不要留/);
assert.match(h3rForcedText, /批量会话第1句/);
assert.match(h3rForcedText, /批量会话第23句/);
// H1/H2：force 替换前留备份（放 memory/backups/，不进搜索）；旧位置备份也不进搜索
const h3rBackupDir = path.join(h3rRoot, 'memory', 'backups');
const h3rBackups = fs.readdirSync(h3rBackupDir).filter((n) => n.startsWith('imported-sessions.force-bak-') && n.endsWith('.md'));
assert.ok(h3rBackups.length >= 1, 'force 替换旧正文前要留备份');
assert.match(fs.readFileSync(path.join(h3rBackupDir, h3rBackups[0]), 'utf8'), /旧残留内容不要留/);
const h3rSearch = searchMemory(h3rRoot, '旧残留内容不要留', { limit: 10 });
assert.equal(h3rSearch.total, 0, 'force 备份不能进正常搜索');
const h2rBakRoot = extraDir('fish-pond-h2bak-');
fs.mkdirSync(path.join(h2rBakRoot, 'memory'), { recursive: true });
fs.writeFileSync(path.join(h2rBakRoot, 'memory', 'imported-sessions.force-bak-old.md'), '# 旧备份\n\n鲸鱼旧秘密 h2r\n');
const h2rBakSearch = searchMemory(h2rBakRoot, '鲸鱼旧秘密', { limit: 5 });
assert.equal(h2rBakSearch.total, 0, '旧位置的 force 备份也不能被搜到');
// M27：force 备份最多留最近 5 份
for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(h3rBackupDir, `imported-sessions.force-bak-2000-01-0${i}T000000000Z.md`), `旧备份${i}`);
const h3rForce2 = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond', force: true });
assert.match(h3rForce2.message, /捞了 23 场/);
const h3rKeptBackups = fs.readdirSync(h3rBackupDir).filter((n) => n.startsWith('imported-sessions.force-bak-') && n.endsWith('.md'));
assert.ok(h3rKeptBackups.length <= 5, 'force 备份只留最近 5 份');
const h3rManifest = path.join(h3rRoot, '.imported-sessions.json');
const h3rBodyBefore = fs.readFileSync(h3rBody, 'utf8');
const h3rManifestBefore = fs.readFileSync(h3rManifest, 'utf8');
const h3rBadDir = path.join(h3rDir, 'session-h3-bad');
fs.mkdirSync(h3rBadDir, { recursive: true });
fs.writeFileSync(path.join(h3rBadDir, 'session.v4.jsonl.zstd'), Buffer.from('not-a-zstd-frame'));
const h3rBad = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond', force: true });
assert.equal(h3rBad.ok, false, '有会话读不出来时 force 不能替换旧记录');
assert.match(h3rBad.message, /这次没重导成/);
assert.match(h3rBad.message, /读不出来/);
assert.equal(fs.readFileSync(h3rBody, 'utf8'), h3rBodyBefore, '拒绝重导时旧正文不能被改');
assert.equal(fs.readFileSync(h3rManifest, 'utf8'), h3rManifestBefore, '拒绝重导时旧清单不能被改');
const h3rScan = importSessions(h3rRoot, { dshHome: h3rHome, workspaceCwd: h3rCwd, presetId: 'fish-pond', force: true, maxScan: 1 });
assert.equal(h3rScan.ok, false, '扫描不完整时 force 也要保护旧记录');
assert.match(h3rScan.message, /没扫到/);
// H4：同工作区同预设、不同 dataDir 的两条鱼不共享会话；无预设默认不收；配置坏了也不取消过滤
const h4rBase = extraDir('fish-pond-h4-scope-');
const h4rHome = path.join(h4rBase, 'home');
const h4rCwd = path.join(h4rBase, 'ws');
const h4rA = path.join(h4rCwd, 'pond-a');
const h4rB = path.join(h4rCwd, 'pond-b');
fs.mkdirSync(h4rA, { recursive: true });
fs.mkdirSync(h4rB, { recursive: true });
write(h4rA, 'fish.json', JSON.stringify({ name: '阿甲', presetId: 'fish-pond', pondId: 'pond-aaaa', dataDir: 'pond-a' }));
write(h4rB, 'fish.json', JSON.stringify({ name: '阿乙', presetId: 'fish-pond', pondId: 'pond-bbbb', dataDir: 'pond-b' }));
const h4rDir = path.join(h4rHome, 'sessions', sessionsDirName(h4rCwd));
const h4rT = h3rNow - 3600000;
putSession(h4rDir, 'h4-a', jsonl({ type: 'session', agentPreset: 'fish-pond' }, [
  mkUser('只属于阿甲鱼窝的鲸鱼故事 pond-aaaa', h4rT), mkBot('阿甲记住了', h4rT + 1000),
]), 'session.v4.jsonl', h4rT + 2000);
putSession(h4rDir, 'h4-b', jsonl({ type: 'session', agentPreset: 'fish-pond' }, [
  mkUser('只属于阿乙鱼窝的海獭故事 pond-bbbb', h4rT + 60000), mkBot('阿乙记住了', h4rT + 61000),
]), 'session.v4.jsonl', h4rT + 62000);
putSession(h4rDir, 'h4-old', jsonl({ type: 'session' }, [
  mkUser('没有预设的老会话：企鹅故事 pond-aaaa', h4rT + 120000), mkBot('老会话的回答', h4rT + 121000),
]), 'session.v4.jsonl', h4rT + 122000);
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = h4rHome;
try {
  const aChat = recentChat(h4rA, h4rCwd, { rounds: 20, digestRounds: 0, presetId: 'fish-pond' });
  const aWords = aChat.rounds.map((r) => r.user).join('\n');
  assert.match(aWords, /鲸鱼故事/);
  assert.doesNotMatch(aWords, /海獭故事/);
  assert.doesNotMatch(aWords, /企鹅故事/, '无预设旧会话默认不收');
  const bChat = recentChat(h4rB, h4rCwd, { rounds: 20, digestRounds: 0, presetId: 'fish-pond' });
  assert.doesNotMatch(bChat.rounds.map((r) => r.user).join('\n'), /鲸鱼故事/);
  assert.match(bChat.rounds.map((r) => r.user).join('\n'), /海獭故事/);
  const withOld = recentChat(h4rA, h4rCwd, { rounds: 20, digestRounds: 0, presetId: 'fish-pond', includeUnpreset: true });
  assert.match(withOld.rounds.map((r) => r.user).join('\n'), /企鹅故事/);
  // 配置读坏：presetId 不能回落成空串（取消过滤）
  const h4rBad = path.join(h4rCwd, 'pond-broken');
  fs.mkdirSync(h4rBad, { recursive: true });
  write(h4rBad, 'fish.json', '{坏掉的 JSON');
  const badChat = recentChat(h4rBad, h4rCwd, { rounds: 20, digestRounds: 0 });
  const badWords = badChat.rounds.map((r) => r.user).join('\n');
  assert.doesNotMatch(badWords, /企鹅故事/);
  assert.doesNotMatch(badWords, /海獭故事/);
} finally {
  process.env.DSH_HOME = prevHome;
}
// M13：尾帧截断有标记，解密文本仍可读；M15：正文提到自动消息标记不算自动轮
const truncFile = path.join(h4rBase, 'trunc.v4.jsonl.zstd');
const truncFrames = [zstdCompressSync(Buffer.from('{"type":"session","agentPreset":"fish-pond"}\n')), Buffer.from('garbage-tail')];
fs.writeFileSync(truncFile, Buffer.concat(truncFrames));
const truncRes = readSessionTextResult(truncFile);
assert.equal(truncRes.truncated, true);
assert.match(truncRes.text, /agentPreset/);
assert.equal(isAutoUserText('聊聊 [SCHEDULE REMINDER] 这个系统吧'), false);
assert.equal(isAutoUserText('[SCHEDULE REMINDER]\n【鱼塘心跳】'), true);
// M14：会话头跨 zstd 帧也能读到预设，正常参与归属
const hdrBase = extraDir('fish-pond-hdr-');
const hdrHome = path.join(hdrBase, 'home');
const hdrCwd = path.join(hdrBase, 'ws');
const hdrRoot = path.join(hdrBase, 'pond');
fs.mkdirSync(hdrRoot, { recursive: true });
write(hdrRoot, 'fish.json', JSON.stringify({ name: '阿帧', presetId: 'fish-pond', pondId: 'pond-frame' }));
const hdrDir = path.join(hdrHome, 'sessions', sessionsDirName(hdrCwd));
const hdrLine = JSON.stringify({ type: 'session', agentPreset: 'fish-pond' });
const hdrSession = path.join(hdrDir, 'hdr-1');
fs.mkdirSync(hdrSession, { recursive: true });
fs.writeFileSync(path.join(hdrSession, 'session.v4.jsonl.zstd'), Buffer.concat([
  zstdCompressSync(Buffer.from(hdrLine.slice(0, 15))),
  zstdCompressSync(Buffer.from(`${hdrLine.slice(15)}\n${JSON.stringify(mkUser('跨帧头部的海豚', h3rNow - 60000))}\n${JSON.stringify(mkBot('看到了', h3rNow - 59000))}\n`)),
]));
process.env.DSH_HOME = hdrHome;
try {
  const hdrChat = recentChat(hdrRoot, hdrCwd, { rounds: 5, digestRounds: 0, presetId: 'fish-pond' });
  assert.match(hdrChat.rounds.map((r) => r.user).join('\n'), /跨帧头部的海豚/);
} finally {
  process.env.DSH_HOME = prevHome;
}
// M18：过期的临时状态不参与搜索；L4：导入标记不进搜索正文
const stRoot = extraDir('fish-pond-stale-');
write(stRoot, 'memory/temp-state.json', JSON.stringify({ expiresAt: Date.now() - 1000 }));
write(stRoot, 'memory/temp-state.md', '# 临时状态\n\n已经过期的独角兽话题\n');
write(stRoot, 'memory/imported-sessions.md', '# 旧会话导入\n\n## 旧会话 abc\n\n真对话：海龟。\n\n<!-- fish-import: {"key":"x/y","cursor":3} -->\n');
assert.equal(searchMemory(stRoot, '独角兽', { limit: 5 }).total, 0);
assert.equal(searchMemory(stRoot, 'fish-import', { limit: 5 }).total, 0);
write(stRoot, 'memory/temp-state.json', JSON.stringify({ expiresAt: Date.now() + 60000 }));
assert.equal(searchMemory(stRoot, '独角兽', { limit: 5 }).total, 1);
// P1 mitigation: conservative synonym expansion should find common paraphrases.
write(stRoot, 'memory/topics/shopping.md', '# 购物记录\n\n主人买了一只蓝色水杯，打算每天带去上班。\n');
const synonymSearch = searchMemory(stRoot, '下单', { limit: 5 });
assert.ok(synonymSearch.hits.some((hit) => hit.rel === 'memory/topics/shopping.md'));
write(stRoot, 'memory/topics/shopping.md', '# 购物记录\n\n主人购买了一只蓝色水杯，打算每天带去上班。\n');
const refreshedSearch = searchMemory(stRoot, '下单', { limit: 5 });
assert.ok(refreshedSearch.hits.some((hit) => hit.snippet.includes('购买')));
// L1/L9/M17：null JSON 报坏，过期临时状态不算异常，拿不到定时服务不报“都正常”
const chkRoot = extraDir('fish-pond-check-null-');
write(chkRoot, 'fish.json', 'null');
write(chkRoot, 'state.json', '{}');
write(chkRoot, 'persona.md', '# 我是谁\n');
write(chkRoot, 'memory/long-term.md', '# long-term\n');
write(chkRoot, 'memory/details.md', '# details\n');
write(chkRoot, 'memory/corrections.md', '# 更正\n');
write(chkRoot, 'wake.md', '# wake\n');
write(chkRoot, 'thread.md', '# thread\n');
write(chkRoot, 'half.md', '# half\n');
write(chkRoot, 'interest.md', '# interest\n');
write(chkRoot, 'feed/inbox.md', '# 投喂\n');
write(chkRoot, 'brief.md', 'brief');
write(chkRoot, 'memory/temp-state.json', JSON.stringify({ expiresAt: 1 }));
const chkNull = await checkPond(chkRoot, { now: new Date() });
assert.match(chkNull, /fish\.json：JSON 是 null/);
assert.doesNotMatch(chkNull, /\[!\] 临时状态已过期/);
assert.doesNotMatch(chkNull, /体检完：都正常/);
assert.match(chkNull, /\[--\] 拿不到定时服务/);
// 没有别的毛病、只缺定时服务时，也不能报“都正常”
const chkClean = extraDir('fish-pond-check-clean-');
for (const rel of ['persona.md', 'memory/long-term.md', 'memory/details.md', 'memory/corrections.md', 'wake.md', 'thread.md', 'half.md', 'interest.md', 'feed/inbox.md', 'brief.md', 'state.json']) write(chkClean, rel, rel.endsWith('.json') ? '{}' : '# ok\n');
write(chkClean, 'fish.json', '{"name":"小蓝"}');
write(chkClean, 'memory/imported-sessions.md', '# 旧会话导入\n');
const chkNoSched = await checkPond(chkClean, { now: new Date() });
assert.match(chkNoSched, /拿不到定时服务/);
assert.doesNotMatch(chkNoSched, /体检完：都正常/);
// M6：没有 xxx 时 adult 上下文不触发 xxx 命中
assert.equal(scanText('成年人也可以看 AV 接口文档').blocked, false);
assert.equal(scanText('xxx 视频').blocked, true);

// M17：有定时服务但 fish.json 坏了，必须明说核对不了，不能报“都正常”
const chkBadFish = extraDir('fish-pond-check-badfish-');
for (const rel of ['persona.md', 'memory/long-term.md', 'memory/details.md', 'memory/corrections.md', 'wake.md', 'thread.md', 'half.md', 'interest.md', 'feed/inbox.md', 'brief.md', 'state.json', 'memory/imported-sessions.md']) {
  write(chkBadFish, rel, rel.endsWith('.json') ? '{}' : '# ok\n');
}
write(chkBadFish, 'fish.json', '{坏掉的');
const chkBadFishOut = await checkPond(chkBadFish, {
  schedule: { async list() { return { items: [], total: 0 }; } },
  workspaceCwd: chkBadFish,
});
assert.match(chkBadFishOut, /\[--\] fish\.json 读不出来/);
assert.doesNotMatch(chkBadFishOut, /体检完：都正常/);

// M13：会话尾帧截断时，读聊天轮与导入都要带出提示，不静默只读前半截
const m13Base = extraDir('fish-pond-m13trunc-');
const m13Home = path.join(m13Base, 'home');
const m13Cwd = path.join(m13Base, 'ws');
const m13Root = path.join(m13Base, 'pond');
const m13Dir = path.join(m13Home, 'sessions', sessionsDirName(m13Cwd));
try {
  process.env.DSH_HOME = m13Home;
  write(m13Root, 'fish.json', JSON.stringify({ name: '阿截', presetId: 'fish-pond', pondId: 'pond-m13' }));
  const m13Frame = zstdCompressSync(Buffer.from(jsonl({ type: 'session', agentPreset: 'fish-pond' }, [
    mkUser('截断会话里的海鸥', Date.now() - 60000),
    mkBot('看到海鸥了', Date.now() - 59000),
  ])));
  const m13Sess = path.join(m13Dir, 'session-m13trunc');
  fs.mkdirSync(m13Sess, { recursive: true });
  fs.writeFileSync(path.join(m13Sess, 'session.v4.jsonl.zstd'), Buffer.concat([m13Frame, Buffer.from('garbage-tail')]));
  const m13Chat = recentChat(m13Root, m13Cwd, { rounds: 5, digestRounds: 0 });
  assert.ok(m13Chat.rounds.some((r) => r.user.includes('截断会话里的海鸥')));
  assert.match(m13Chat.warning, /有 1 场会话记录末尾不完整/);

  const m13ImpRoot = path.join(m13Base, 'impPond');
  const m13Frame2 = zstdCompressSync(Buffer.from(jsonl({ type: 'session' }, [
    mkUser('截断导入的松鼠', Date.now() - 30000),
    mkBot('看到松鼠了', Date.now() - 29000),
  ])));
  const m13ImpSess = path.join(m13Dir, 'session-m13imp');
  fs.mkdirSync(m13ImpSess, { recursive: true });
  fs.writeFileSync(path.join(m13ImpSess, 'session.v4.jsonl.zstd'), Buffer.concat([m13Frame2, Buffer.from('garbage-tail')]));
  const m13Imp = importSessions(m13ImpRoot, { dshHome: m13Home, workspaceCwd: m13Cwd, presetId: '' });
  assert.match(m13Imp.message, /末尾不完整/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M8：摘要里的空占位（上次没回完）后补的回复要补进摘要
const m8pWs = extraDir('fish-pond-m8p-');
const m8pHome = path.join(m8pWs, 'home');
const m8pCwd = path.join(m8pWs, 'ws');
const m8pRoot = path.join(m8pWs, 'pond');
const m8pDir = path.join(m8pHome, 'sessions', sessionsDirName(m8pCwd));
try {
  process.env.DSH_HOME = m8pHome;
  putSession(m8pDir, 'm8p', jsonl({ type: 'session' }, mkRounds(20, 'P')), 'session.v4.jsonl', Date.now());
  const pMs = (i) => m10Base + i * 60000;
  const pId = (user, ms) => `${Math.round(ms)}|${crypto.createHash('sha1').update(String(user)).digest('hex').slice(0, 10)}`;
  const digestSeed = { version: 1, rounds: {} };
  for (let i = 0; i < 10; i++) {
    const u = `P第${i + 1}轮的话`;
    digestSeed.rounds[pId(u, pMs(i))] = { ms: pMs(i), u, a: i === 2 ? '' : `P第${i + 1}轮的回`, sessionId: '' };
  }
  write(m8pRoot, 'memory/rolling-summary.json', JSON.stringify(digestSeed));
  const m8pRoll = rollRecentChat(m8pRoot, m8pCwd, { presetId: '' });
  assert.match(m8pRoll.message, /补全 1 轮/);
  const m8pDigest = JSON.parse(fs.readFileSync(path.join(m8pRoot, 'memory', 'rolling-summary.json'), 'utf8'));
  const m8pEntry = Object.values(m8pDigest.rounds).find((r) => r.u === 'P第3轮的话');
  assert.equal(m8pEntry.a, 'P第3轮的回');
  const m8pMd = fs.readFileSync(path.join(m8pRoot, 'memory', 'rolling-summary.md'), 'utf8');
  assert.match(m8pMd, /P第3轮的话.*P第3轮的回/);
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M16：旧鱼窝（没有 pondId）认领同名旧心跳——多条分不清时都不动，唯一时才认领
const m16LegacyWs = extraDir('fish-pond-m16legacy-');
const m16LegacySched = makeSchedule();
for (const id of ['old-1', 'old-2']) {
  m16LegacySched.tasks.push({
    id,
    title: '鱼塘心跳 · 阿旧',
    prompt: '旧版心跳提示，没有鱼窝标识',
    kind: 'rrule',
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T093000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
    target: { kind: 'new', create: { cwd: m16LegacyWs, agentPreset: 'fish-pond' } },
    status: 'active',
    scheduledAt: '2026-12-21T01:30:00.000Z',
  });
}
const m16LegacyTools = toolsFor(m16LegacySched, m16LegacyWs, 'dafeiyu', 'fish-pond');
write(path.join(m16LegacyWs, 'dafeiyu'), 'fish.json', JSON.stringify({ name: '阿旧', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond' }));
const m16LegacyOut = await m16LegacyTools.get('fish_init').execute({ name: '阿旧', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m16LegacyOut, /没登记成：发现 2 条同名的旧心跳任务/);
assert.equal(m16LegacySched.tasks.length, 2);
assert.deepEqual(m16LegacySched.tasks.map((t) => t.id).sort(), ['old-1', 'old-2']);
// M39/H24-B-R：出现过同名多条歧义后要人工确认；旧任务没清理完不能建新心跳，免得重复醒来
assert.equal(readFish(path.join(m16LegacyWs, 'dafeiyu')).legacyWakeName, '阿旧');
assert.equal(readFish(path.join(m16LegacyWs, 'dafeiyu')).legacyWakeState, 'needsReview');
const m16LegacyRetry = await m16LegacyTools.get('fish_init').execute({ name: '阿旧', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m16LegacyRetry, /心跳迁移还需要人工确认/);
assert.equal(m16LegacySched.tasks.length, 2, '歧义未清理前不能建新心跳');
assert.deepEqual(m16LegacySched.tasks.map((t) => t.id).sort(), ['old-1', 'old-2']);
// 用户删掉多余一条后只剩一条同名旧任务，仍不能自动认领，也不能建新心跳
m16LegacySched.tasks = m16LegacySched.tasks.filter((t) => t.id !== 'old-1');
const m16LegacyRetry2 = await m16LegacyTools.get('fish_init').execute({ name: '阿旧', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m16LegacyRetry2, /心跳迁移还需要人工确认/);
assert.equal(m16LegacySched.tasks.length, 1);
assert.ok(m16LegacySched.tasks.some((t) => t.id === 'old-2'), '歧义后不能再自动认领剩下的同名旧任务');
assert.equal(readFish(path.join(m16LegacyWs, 'dafeiyu')).legacyWakeState, 'needsReview');
// 人工把旧任务清理干净后，才允许新建
m16LegacySched.tasks = [];
const m16LegacyDone = await m16LegacyTools.get('fish_init').execute({ name: '阿旧', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m16LegacyDone, /已登记：每天/);
assert.equal(m16LegacySched.tasks.length, 1);
assert.equal(readFish(path.join(m16LegacyWs, 'dafeiyu')).legacyWakeName, undefined);
assert.equal(readFish(path.join(m16LegacyWs, 'dafeiyu')).legacyWakeState, undefined);

// H2：关闭心跳时若有分不清的无标识旧任务，不能报关闭成功
const m16CloseWs = extraDir('fish-pond-m16close-');
const m16CloseSched = makeSchedule();
for (const id of ['old-a', 'old-b']) {
  m16CloseSched.tasks.push({
    id,
    title: '鱼塘心跳 · 阿关',
    prompt: '旧版心跳提示，没有鱼窝标识',
    kind: 'rrule',
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T093000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
    target: { kind: 'new', create: { cwd: m16CloseWs, agentPreset: 'fish-pond' } },
    status: 'active',
    scheduledAt: '2026-12-21T01:30:00.000Z',
  });
}
const m16CloseTools = toolsFor(m16CloseSched, m16CloseWs, 'dafeiyu', 'fish-pond');
write(path.join(m16CloseWs, 'dafeiyu'), 'fish.json', JSON.stringify({ name: '阿关', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond' }));
const m16CloseOut = await m16CloseTools.get('fish_init').execute({ name: '阿关', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: false }, instExec);
assert.match(m16CloseOut, /没登记成：想关心跳，但发现 2 条同名的旧心跳任务/);
assert.equal(m16CloseSched.tasks.length, 2, '分不清的旧任务不能报关闭成功');
m16CloseSched.tasks = [];
const m16CloseDone = await m16CloseTools.get('fish_init').execute({ name: '阿关', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: false }, instExec);
assert.match(m16CloseDone, /已关闭/);
assert.equal(readFish(path.join(m16CloseWs, 'dafeiyu')).legacyWakeName, undefined);
assert.equal(readFish(path.join(m16CloseWs, 'dafeiyu')).wakeEnabled, false);

const m16AdoptWs = extraDir('fish-pond-m16adopt-');
const m16AdoptSched = makeSchedule();
m16AdoptSched.tasks.push({
  id: 'old-u',
  title: '鱼塘心跳 · 阿旧',
  prompt: '【鱼塘心跳】\n先调用 fish_brief',
  kind: 'rrule',
  rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T093000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
  target: { kind: 'new', create: { cwd: m16AdoptWs, agentPreset: 'fish-pond' } },
  status: 'active',
  scheduledAt: '2026-12-21T01:30:00.000Z',
});
const m16AdoptTools = toolsFor(m16AdoptSched, m16AdoptWs, 'dafeiyu', 'fish-pond');
write(path.join(m16AdoptWs, 'dafeiyu'), 'fish.json', JSON.stringify({ name: '阿旧', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond' }));
const m16AdoptOut = await m16AdoptTools.get('fish_init').execute({ name: '阿旧', user_name: '阿明', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m16AdoptOut, /已登记：每天/);
assert.equal(m16AdoptSched.tasks.length, 1);
assert.notEqual(m16AdoptSched.tasks[0].id, 'old-u');
assert.ok(m16AdoptSched.tasks[0].prompt.includes(`〔鱼窝标识：${readFish(path.join(m16AdoptWs, 'dafeiyu')).pondId}〕`));

// M16：id 命中也不能跨工作区或认成别的鱼
const m16OwnCwd = extraDir('fish-pond-m16own-');
const mkOwnTask = (cwd, marker) => ({
  id: 't-x', title: '鱼塘心跳 · 小鱼', prompt: `【鱼塘心跳】\n〔鱼窝标识：${marker}〕`,
  target: { kind: 'new', create: { cwd, agentPreset: 'fish-pond' } },
});
assert.equal(isPondWakeTask(mkOwnTask(m16OwnCwd, 'pond-1'), { wakeTaskId: 't-x', pondId: 'pond-1', workspaceCwd: m16OwnCwd }), true);
assert.equal(isPondWakeTask(mkOwnTask(m16OwnCwd, 'pond-2'), { wakeTaskId: 't-x', pondId: 'pond-1', workspaceCwd: m16OwnCwd }), false);
assert.equal(isPondWakeTask(mkOwnTask(`${m16OwnCwd}-other`, 'pond-1'), { wakeTaskId: 't-x', pondId: 'pond-1', workspaceCwd: m16OwnCwd }), false);

// H3：新心跳核对不通过时，旧心跳不能被提前删掉
const h3wRoot = extraDir('fish-pond-h3wake-');
const h3wSched = makeSchedule();
h3wSched.tasks.push({
  id: 'old-own',
  title: '鱼塘心跳 · 小蓝',
  prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-keep〕旧心跳',
  kind: 'rrule',
  rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T093000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
  target: { kind: 'new', create: { cwd: tmp, agentPreset: 'fish-pond' } },
  status: 'active',
  scheduledAt: '2026-12-21T01:30:00.000Z',
});
const h3wCreate = h3wSched.create.bind(h3wSched);
h3wSched.create = async function (request) {
  const t = await h3wCreate(request);
  t.target = { kind: 'new', create: { cwd: `${tmp}-wrong`, agentPreset: 'fish-pond' } };
  return t;
};
write(h3wRoot, 'fish.json', '{}');
const h3wRes = await syncWakeSchedule(h3wSched, {
  workspaceCwd: tmp,
  root: h3wRoot,
  fish: { name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-keep', wakeTaskId: 'old-own' },
  actorSessionId: 'session-h3w',
});
assert.equal(h3wRes.ok, false);
assert.match(h3wRes.message, /旧心跳没动/);
assert.deepEqual(h3wSched.tasks.map((t) => t.id), ['old-own'], '核对失败后旧心跳必须还在、坏的新任务要删掉');

// 第一版归属门槛：同工作区、同 pondId 但不同预设的任务不能被关闭误删。
const presetFenceWs = extraDir('fish-pond-preset-fence-');
const presetFenceRoot = path.join(presetFenceWs, 'dafeiyu');
fs.mkdirSync(presetFenceRoot, { recursive: true });
fs.writeFileSync(path.join(presetFenceRoot, 'fish.json'), JSON.stringify({
  wakeTaskId: 'mine-fence', name: '隔离鱼', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00',
  wakeEnabled: false, presetId: 'fish-pond', pondId: 'pond-fence',
}));
const presetFenceSchedule = makeSchedule();
presetFenceSchedule.tasks.push(
  { id: 'mine-fence', title: '改过名字', prompt: '〔鱼窝标识：pond-fence〕',
    target: { kind: 'new', create: { cwd: presetFenceWs, agentPreset: 'fish-pond' } }, status: 'active' },
  { id: 'other-fence', title: '另一个任务', prompt: '〔鱼窝标识：pond-fence〕',
    target: { kind: 'new', create: { cwd: presetFenceWs, agentPreset: 'other-preset' } }, status: 'active' },
);
const presetFenceResult = await syncWakeSchedule(presetFenceSchedule, {
  workspaceCwd: presetFenceWs, root: presetFenceRoot,
  fish: { name: '隔离鱼', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: false, presetId: 'fish-pond', pondId: 'pond-fence' },
  presetId: 'fish-pond',
});
assert.equal(presetFenceResult.ok, true);
assert.deepEqual(presetFenceSchedule.tasks.map((t) => t.id), ['other-fence']);

// 0.8.4 中项回归
// M1：fish_init 锁内先重放遗留 WAL，再更新长期记忆里的身份句
const m1rWs = extraDir('fish-pond-m1rec-');
const m1rSched = makeSchedule();
const m1rTools = toolsFor(m1rSched, m1rWs, 'dafeiyu', 'fish-pond');
const m1rRootDir = path.join(m1rWs, 'dafeiyu');
fs.mkdirSync(path.join(m1rRootDir, 'memory'), { recursive: true });
fs.writeFileSync(path.join(m1rRootDir, 'memory', '.commit-txn.json'), JSON.stringify({
  version: 2,
  txid: 'tx-m1r',
  files: [{ rel: 'memory/long-term.md', text: '# 长期\n\n## 我是谁\n\n- 小旧，住在旧主人电脑里的一条鱼。\n' }],
}));
const m1rOut = await m1rTools.get('fish_init').execute({ name: '小新', user_name: '新主人', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
assert.match(m1rOut, /初始化前：上次中断的提交已补齐/);
assert.ok(!fs.existsSync(path.join(m1rRootDir, 'memory', '.commit-txn.json')), '初始化后 WAL 应已清掉');
const m1rLong = fs.readFileSync(path.join(m1rRootDir, 'memory', 'long-term.md'), 'utf8');
assert.match(m1rLong, /- 小新，住在新主人电脑里的一条鱼。/);

// M2：同一鱼窝两个 fish_init 并发，心跳串行后只留一条
const m2rWs = extraDir('fish-pond-m2rec-');
const m2rSched = makeSchedule();
const m2rCreate = m2rSched.create.bind(m2rSched);
m2rSched.create = async function (request) {
  await new Promise((r) => setTimeout(r, 30));
  return m2rCreate(request);
};
const m2rTools = toolsFor(m2rSched, m2rWs, 'dafeiyu', 'fish-pond');
await Promise.all([
  m2rTools.get('fish_init').execute({ name: '小蓝', sleep_start: '01:00', sleep_end: '09:00' }, instExec),
  m2rTools.get('fish_init').execute({ name: '小蓝', sleep_start: '01:00', sleep_end: '09:00' }, instExec),
]);
assert.equal(m2rSched.tasks.length, 1, '并发 fish_init 后只能有一条心跳');
assert.equal(readFish(path.join(m2rWs, 'dafeiyu')).wakeTaskId, m2rSched.tasks[0].id);

// M5：多行人设含空行/#标题/带冒号子项仍能自动更新；手改后同一块跳过
const m5rWs = extraDir('fish-pond-m5rec-');
const m5rSched = makeSchedule();
const m5rTools = toolsFor(m5rSched, m5rWs, 'dafeiyu', 'fish-pond');
const m5rTricky = '第一行\n\n- 子项：内容\n# 小标题\n最后一行';
await m5rTools.get('fish_init').execute({ name: '小灰', personality: m5rTricky, sleep_start: '01:00', sleep_end: '09:00' }, instExec);
const m5rPersonaFile = path.join(m5rWs, 'dafeiyu', 'persona.md');
await m5rTools.get('fish_init').execute({ name: '小灰', personality: '换过的性格', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
const m5rPersona = fs.readFileSync(m5rPersonaFile, 'utf8');
assert.match(m5rPersona, /- 性格：换过的性格/);
assert.ok(!m5rPersona.includes('第一行'), '整段旧值一致时应整体替换，包括中间的空行和标题');
const m5rEdited = m5rPersona.replace('换过的性格', '手改性格');
fs.writeFileSync(m5rPersonaFile, m5rEdited);
const m5rOut = await m5rTools.get('fish_init').execute({ name: '小灰', personality: '又换性格', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
assert.match(m5rOut, /手改过的字段没动：性格/);
assert.equal(fs.readFileSync(m5rPersonaFile, 'utf8'), m5rEdited, '手改过的人设不能被动');

// M8：旧摘要条目带 sessionId，另一场同 ms 同用户消息不能被误配
const m8rWs = extraDir('fish-pond-m8rec-');
const m8rHome = path.join(m8rWs, 'home');
const m8rCwd = path.join(m8rWs, 'ws');
const m8rRoot = path.join(m8rWs, 'pond');
const m8rDir = path.join(m8rHome, 'sessions', sessionsDirName(m8rCwd));
try {
  process.env.DSH_HOME = m8rHome;
  const m8rMs = Date.parse('2026-12-20T10:00:00');
  putSession(m8rDir, 'saaa', jsonl({ type: 'session' }, [mkUser('同一句话', m8rMs), mkBot('A回复', m8rMs + 500)]), 'session.v4.jsonl', Date.now() - 2000);
  putSession(m8rDir, 'sbbb', jsonl({ type: 'session' }, [mkUser('同一句话', m8rMs), mkBot('B回复', m8rMs + 500)]), 'session.v4.jsonl', Date.now() - 1000);
  putSession(m8rDir, 'snewest', jsonl({ type: 'session' }, [mkUser('最新的一句话', m8rMs + 300000), mkBot('最新回复', m8rMs + 300500)]), 'session.v4.jsonl', Date.now());
  const m8rLegacy = `${Math.round(m8rMs)}|${crypto.createHash('sha1').update('同一句话').digest('hex').slice(0, 10)}`;
  fs.mkdirSync(path.join(m8rRoot, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(m8rRoot, 'memory', 'rolling-summary.json'), JSON.stringify({
    version: 1,
    rounds: { [m8rLegacy]: { ms: m8rMs, u: '同一句话', a: 'A回复', sessionId: 'session-saaa' } },
  }));
  rollRecentChat(m8rRoot, m8rCwd, { rounds: 1, digestRounds: 10, presetId: '' });
  const m8rDigest = JSON.parse(fs.readFileSync(path.join(m8rRoot, 'memory', 'rolling-summary.json'), 'utf8'));
  const m8rEntries = Object.values(m8rDigest.rounds).filter((r) => r.u === '同一句话');
  assert.ok(m8rEntries.some((r) => r.sessionId === 'session-sbbb' && r.a === 'B回复'), '另一场的回复不能被旧 legacy 条目吞掉');
  assert.ok(m8rEntries.some((r) => r.sessionId === 'session-saaa' && r.a === 'A回复'));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M13：已导完且没变化的会话直接跳过，不占 maxScan 额度
const m13rWs = extraDir('fish-pond-m13rec-');
const m13rHome = path.join(m13rWs, 'home');
const m13rCwd = path.join(m13rWs, 'ws');
const m13rRoot = path.join(m13rWs, 'pond');
const m13rDir = path.join(m13rHome, 'sessions', sessionsDirName(m13rCwd));
try {
  process.env.DSH_HOME = m13rHome;
  const m13rBase = Date.parse('2026-12-20T10:00:00');
  putSession(m13rDir, 'ra', jsonl({ type: 'session' }, [mkUser('A消息', m13rBase), mkBot('A回', m13rBase + 500)]), 'session.v4.jsonl', m13rBase);
  putSession(m13rDir, 'rb', jsonl({ type: 'session' }, [mkUser('B消息', m13rBase + 1000), mkBot('B回', m13rBase + 1500)]), 'session.v4.jsonl', m13rBase + 1000);
  const m13rFirst = importSessions(m13rRoot, { workspaceCwd: m13rCwd, presetId: '', limit: 10, maxScan: 2000 });
  assert.equal(m13rFirst.ok, true);
  assert.match(m13rFirst.message, /捞了 2 场/);
  putSession(m13rDir, 'rc', jsonl({ type: 'session' }, [mkUser('C消息', m13rBase + 5000), mkBot('C回', m13rBase + 5500)]), 'session.v4.jsonl', m13rBase + 5000);
  const m13rSecond = importSessions(m13rRoot, { workspaceCwd: m13rCwd, presetId: '', limit: 10, maxScan: 1 });
  assert.equal(m13rSecond.ok, true);
  assert.match(m13rSecond.message, /捞了 1 场/);
  assert.match(m13rSecond.message, /旧会话 rc/);
  const m13rBody = fs.readFileSync(path.join(m13rRoot, 'memory', 'imported-sessions.md'), 'utf8');
  assert.ok(m13rBody.includes('C消息') && m13rBody.includes('A消息') && m13rBody.includes('B消息'));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M14：老清单没有 cursor 时按 messages/imported 条数续导，不能整场当已导
const m14rWs = extraDir('fish-pond-m14rec-');
const m14rHome = path.join(m14rWs, 'home');
const m14rCwd = path.join(m14rWs, 'ws');
const m14rRoot = path.join(m14rWs, 'pond');
const m14rDir = path.join(m14rHome, 'sessions', sessionsDirName(m14rCwd));
try {
  process.env.DSH_HOME = m14rHome;
  const m14rT = Date.parse('2026-12-19T10:00:00');
  putSession(m14rDir, 'm14old01', jsonl({ type: 'session' }, [
    mkUser('旧消息一', m14rT), mkBot('旧回复一', m14rT + 500),
    mkUser('新消息二', m14rT + 1000), mkBot('新回复二', m14rT + 1500),
    mkUser('新消息三', m14rT + 2000), mkBot('新回复三', m14rT + 2500),
  ]), 'session.v4.jsonl', m14rT + 2500);
  fs.mkdirSync(path.join(m14rRoot, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(m14rRoot, 'memory', 'imported-sessions.md'), '# 旧会话导入\n\n## 旧会话 m14old01 · 2026-12-19\n\n旧内容。\n');
  const m14rWsName = sessionsDirName(m14rCwd);
  fs.writeFileSync(path.join(m14rRoot, '.imported-sessions.json'), JSON.stringify({
    version: 2,
    sessions: { [`${m14rWsName}/session-m14old01`]: { imported: 1, messages: 1, mtimeMs: 0 } },
  }));
  const m14rRes = importSessions(m14rRoot, { workspaceCwd: m14rCwd, presetId: '', limit: 10, maxScan: 2000 });
  assert.equal(m14rRes.ok, true);
  assert.match(m14rRes.message, /捞了 1 场/);
  const m14rBody = fs.readFileSync(path.join(m14rRoot, 'memory', 'imported-sessions.md'), 'utf8');
  assert.ok(m14rBody.includes('旧回复一') && m14rBody.includes('新消息二') && m14rBody.includes('新消息三'));
} finally {
  process.env.DSH_HOME = savedDshHome;
}

// M15：系统消息过滤只在行首/整行结构上认，普通聊天提到这些词不算
assert.equal(isSystemText('今天聊了 time sampled while preparing 这个词'), false);
assert.equal(isSystemText('我还以为 browser time zone 是浏览器时区'), false);
assert.equal(isSystemText('Time sampled while preparing turn 1, step 1: 2026-12-20T10:00:00+08:00'), true);
assert.equal(isSystemText('[SCHEDULE REMINDER]\n【鱼塘心跳】'), true);

// M17：关闭心跳且拿不到定时服务时，不能报体检都正常
const mqPond = (wsDir, fishObj) => {
  const r = path.join(wsDir, 'dafeiyu');
  fs.mkdirSync(path.join(r, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(r, 'feed'), { recursive: true });
  const base = {
    'persona.md': '# 人设\n', 'state.json': '{}',
    'memory/long-term.md': '# 长期\n', 'memory/details.md': '# 细节\n', 'memory/corrections.md': '# 更正\n',
    'wake.md': '# 便条\n', 'thread.md': '# 线\n', 'half.md': '# 半\n', 'interest.md': '# 兴趣\n',
    'feed/inbox.md': '# 投喂\n', 'brief.md': '# 此刻\n',
  };
  for (const [rel, text] of Object.entries(base)) fs.writeFileSync(path.join(r, rel), text);
  fs.writeFileSync(path.join(r, 'fish.json'), JSON.stringify(fishObj));
  return r;
};
const m17rWs = extraDir('fish-pond-m17rec-');
const m17rRoot = mqPond(m17rWs, { name: '小蓝', presetId: 'fish-pond', wakeEnabled: false });
const m17rReport = await checkPond(m17rRoot, {});
assert.match(m17rReport, /拿不到定时服务/);
assert.doesNotMatch(m17rReport, /体检完：都正常/);

// M18：DTSTART 生效时间/合法性/presetId 缺失都要报
const m18rWs = extraDir('fish-pond-m18rec-');
const m18rNow = new Date('2026-12-20T16:30:00.000Z'); // 上海 2026-12-21 00:30，醒着的小时 09:00-23:00+00:00，下一次唤醒应是当天 09:00
const m18rFish = { name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-m18', wakeTaskId: 't-m18', timeZone: 'Asia/Shanghai' };
const m18rRuleLine = buildWakeRRule(m18rFish, { now: m18rNow }).rrule.split('\n')[1];
const m18rSchedFor = (rrule) => ({
  async list({ limit = 100, offset = 0 } = {}) {
    const items = [{
      id: 't-m18', title: '鱼塘心跳 · 小蓝', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-m18〕',
      target: { kind: 'new', create: { cwd: m18rWs, agentPreset: 'fish-pond' } },
      status: 'active', timing: { kind: 'rrule', rrule },
    }];
    return { items: items.slice(offset, offset + limit), total: items.length, shown: items.length, limit, offset };
  },
});
const m18rRoot = mqPond(m18rWs, m18rFish);
const m18rFuture = await checkPond(m18rRoot, {
  schedule: m18rSchedFor(`DTSTART;TZID=Asia/Shanghai:20261221T090000\n${m18rRuleLine}`), workspaceCwd: m18rWs, now: m18rNow,
});
assert.match(m18rFuture, /生效时间还没到/);
assert.match(m18rFuture, /\[OK\] 心跳任务的生效时间还没到/);
assert.doesNotMatch(m18rFuture, /\[!\] 心跳任务的生效时间还没到/);
// M23（0.8.7）：未来时间必须正好是鱼窝作息算出的下一次唤醒；同一天但被写错的小时也要报出来
const m18rWrongFuture = await checkPond(m18rRoot, {
  schedule: m18rSchedFor(`DTSTART;TZID=Asia/Shanghai:20261221T150000\n${m18rRuleLine}`), workspaceCwd: m18rWs, now: m18rNow,
});
assert.match(m18rWrongFuture, /不是按鱼窝作息算出的正常唤醒时间/);
assert.doesNotMatch(m18rWrongFuture, /\[OK\] 心跳任务的生效时间还没到/);
// M23（0.8.6）：生效时间被推到遥远的未来不是「首次唤醒前的正常等待」，要报出来
const m18rFarFuture = await checkPond(m18rRoot, {
  schedule: m18rSchedFor(`DTSTART;TZID=Asia/Shanghai:20991231T010000\n${m18rRuleLine}`), workspaceCwd: m18rWs, now: m18rNow,
});
assert.match(m18rFarFuture, /不是按鱼窝作息算出的正常唤醒时间/);
assert.doesNotMatch(m18rFarFuture, /\[OK\] 心跳任务的生效时间还没到/);
const m18rBad = await checkPond(m18rRoot, {
  schedule: m18rSchedFor(`DTSTART;TZID=Asia/Shanghai:20261240T016000\n${m18rRuleLine}`), workspaceCwd: m18rWs, now: m18rNow,
});
assert.match(m18rBad, /DTSTART 日期时间不合法/);
fs.writeFileSync(path.join(m18rRoot, 'fish.json'), JSON.stringify({ ...m18rFish, presetId: undefined }));
const m18rNoPreset = await checkPond(m18rRoot, {
  schedule: m18rSchedFor(`DTSTART;TZID=Asia/Shanghai:20261221T010000\n${m18rRuleLine}`), workspaceCwd: m18rWs, now: m18rNow,
});
assert.match(m18rNoPreset, /没记预设/);

// M19：唯一同名旧任务但 wakeTaskId 指向别的 id 时，不认领也不动它
const m19rWs = extraDir('fish-pond-m19rec-');
const m19rSched = makeSchedule();
m19rSched.tasks.push({
  id: 'old-x', title: '鱼塘心跳 · 阿旧', prompt: '旧版心跳，无标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: m19rWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const m19rFishDir = path.join(m19rWs, 'dafeiyu');
fs.mkdirSync(m19rFishDir, { recursive: true });
fs.writeFileSync(path.join(m19rFishDir, 'fish.json'), JSON.stringify({
  name: '阿旧', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', wakeTaskId: 'other-id',
}));
const m19rTools = toolsFor(m19rSched, m19rWs, 'dafeiyu', 'fish-pond');
const m19rOut = await m19rTools.get('fish_init').execute({ name: '阿旧', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
assert.match(m19rOut, /没登记成：.*对不上/);
assert.deepEqual(m19rSched.tasks.map((t) => t.id), ['old-x']);

// M21：清洗后只剩一个实字就不清洗（避免「网吧」变「网」）
const m21rRoot = extraDir('fish-pond-m21rec-');
fs.mkdirSync(path.join(m21rRoot, 'memory'), { recursive: true });
fs.writeFileSync(path.join(m21rRoot, 'memory', 'long-term.md'), '# 长期\n\n今天去网吧了。\n');
const m21rRes = searchMemory(m21rRoot, '网吧', { limit: 3 });
assert.equal(m21rRes.cleanedQuery, '网吧');

// 0.8.5 高优先回归（H1-H4/M21/M23）
// H1：获取锁失败不能让同一鱼窝的初始化队列永久卡死
const h1rWs = extraDir('fish-pond-h1rec-');
const h1rSched = makeSchedule();
const h1rTools = toolsFor(h1rSched, h1rWs, 'dafeiyu', 'fish-pond');
const h1rRootDir = path.join(h1rWs, 'dafeiyu');
fs.mkdirSync(h1rRootDir, { recursive: true });
fs.writeFileSync(path.join(h1rRootDir, 'memory'), '不是目录');
let h1rFirst;
try {
  h1rFirst = await h1rTools.get('fish_init').execute({ name: '小锁', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
} catch (e) {
  h1rFirst = `错误：${e.message}`;
}
assert.match(String(h1rFirst), /错误：/);
fs.rmSync(path.join(h1rRootDir, 'memory'));
const h1rSecond = await Promise.race([
  h1rTools.get('fish_init').execute({ name: '小锁', sleep_start: '01:00', sleep_end: '09:00' }, instExec),
  new Promise((r) => setTimeout(() => r('超时'), 3000)),
]);
assert.notEqual(h1rSecond, '超时', '获取锁失败后后续 fish_init 不能卡死');
assert.match(String(h1rSecond), /已登记：每天/);

// H3：旧心跳（无标识但 id 被记着）删失败时保留认领依据，下次还能清掉
const h3sWs = extraDir('fish-pond-h3stale-');
const h3sSched = makeSchedule();
h3sSched.tasks.push({
  id: 'old-h3s', title: '鱼塘心跳 · 阿旧', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3sWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const h3sEdit = h3sSched.edit.bind(h3sSched);
let h3sFailOld = true;
h3sSched.edit = async function (request, actor, signal) {
  if (h3sFailOld && request && request.id === 'old-h3s') throw new Error('模拟删旧失败');
  return h3sEdit(request, actor, signal);
};
const h3sTools = toolsFor(h3sSched, h3sWs, 'dafeiyu', 'fish-pond');
write(path.join(h3sWs, 'dafeiyu'), 'fish.json', JSON.stringify({ name: '阿旧', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', wakeTaskId: 'old-h3s' }));
const h3sOut = await h3sTools.get('fish_init').execute({ name: '阿旧', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(h3sOut, /没登记成/);
assert.equal(h3sSched.tasks.length, 1);
assert.match(h3sOut, /旧心跳有 1 个没删掉/);
const h3sFishAfter = readFish(path.join(h3sWs, 'dafeiyu'));
assert.equal(h3sFishAfter.legacyWakeName, '阿旧', '旧心跳没删掉时不能清掉迁移名字');
assert.ok(h3sSched.tasks.some((t) => t.id === 'old-h3s'), '旧任务删不掉时仍在列表里');
assert.equal(h3sFishAfter.wakeTaskId, 'old-h3s');
h3sFailOld = false;
const h3sRetry = await h3sTools.get('fish_init').execute({ name: '阿旧', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(h3sRetry, /已登记：每天/);
assert.ok(!h3sSched.tasks.some((t) => t.id === 'old-h3s'), '下次 fish_init 要接着把旧任务清掉');
assert.equal(h3sSched.tasks.length, 1);
assert.equal(readFish(path.join(h3sWs, 'dafeiyu')).legacyWakeName, undefined);

// H4：新建后定时列表查询失败时，不能删旧心跳
const h4vWs = extraDir('fish-pond-h4verify-');
const h4vSched = makeSchedule();
h4vSched.tasks.push({
  id: 'old-h4v', title: '鱼塘心跳 · 小蓝', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-h4v〕',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: tmp, agentPreset: 'fish-pond' } }, status: 'active',
});
const h4vList = h4vSched.list.bind(h4vSched);
let h4vListCalls = 0;
h4vSched.list = async function (...args) {
  h4vListCalls++;
  if (h4vListCalls >= 2) throw new Error('列表暂时查不了');
  return h4vList(...args);
};
write(h4vWs, 'fish.json', '{}');
const h4vRes = await syncWakeSchedule(h4vSched, {
  workspaceCwd: tmp, root: h4vWs,
  fish: { name: '小蓝', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-h4v', wakeTaskId: 'old-h4v' },
  actorSessionId: 'session-h4v',
});
assert.equal(h4vRes.ok, false);
assert.match(h4vRes.message, /查不了定时任务/);
assert.match(h4vRes.message, /旧心跳没动/);
assert.deepEqual(h4vSched.tasks.map((t) => t.id), ['old-h4v'], '列表查不了时旧心跳必须还在');

// H4：新任务状态不是 active 时，也不能删旧心跳
const h4pWs = extraDir('fish-pond-h4pause-');
const h4pSched = makeSchedule();
h4pSched.tasks.push({
  id: 'old-h4p', title: '鱼塘心跳 · 小绿', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-h4p〕',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: tmp, agentPreset: 'fish-pond' } }, status: 'active',
});
const h4pCreate = h4pSched.create.bind(h4pSched);
h4pSched.create = async function (request) {
  const t = await h4pCreate(request);
  t.status = 'paused';
  return t;
};
write(h4pWs, 'fish.json', '{}');
const h4pRes = await syncWakeSchedule(h4pSched, {
  workspaceCwd: tmp, root: h4pWs,
  fish: { name: '小绿', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-h4p', wakeTaskId: 'old-h4p' },
  actorSessionId: 'session-h4p',
});
assert.equal(h4pRes.ok, false);
assert.match(h4pRes.message, /核对不上/);
assert.match(h4pRes.message, /旧心跳没动/);
assert.deepEqual(h4pSched.tasks.map((t) => t.id), ['old-h4p'], '新任务没在运行旧心跳必须还在');

// M21：旧心跳迁移未完成时，体检要报出来
const m21cWs = extraDir('fish-pond-m21check-');
const m21cRootDir = mqPond(m21cWs, { name: '阿迁', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-mig', wakeTaskId: 't-mig-new', legacyWakeName: '阿迁', timeZone: 'Asia/Shanghai' });
const m21cSched = makeSchedule();
m21cSched.tasks.push({
  id: 't-mig-old', title: '鱼塘心跳 · 阿迁', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: m21cWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const m21cReport = await checkPond(m21cRootDir, { schedule: m21cSched, workspaceCwd: m21cWs });
assert.match(m21cReport, /旧心跳迁移还没完成/);
assert.doesNotMatch(m21cReport, /体检完：都正常/);

// ===== 0.8.6 回归（GPT 0.8.5 复审：H1-R/H3-A/H3-B/H5/H6/M16/M18/M19/M22/M24/M29/M32） =====

// H6-B/H1-R：同进程写锁只允许同一异步调用链重入，释放锁重复调用不抛
const h6rDir = extraDir('fish-pond-h6rec-');
fs.mkdirSync(path.join(h6rDir, 'memory'), { recursive: true });
const h6rLockFile = path.join(h6rDir, 'memory', '.commit.lock');
const h6rHold = acquireLock(h6rLockFile, { timeoutMs: 300 });
assert.throws(() => acquireLock(h6rLockFile, { timeoutMs: 80 }), /记忆写入正忙/);
const h6rInner = runWithLock(h6rHold, () => acquireLock(h6rLockFile, { timeoutMs: 80 }));
assert.ok(h6rInner);
releaseLock(h6rInner);
releaseLock(h6rHold);
releaseLock(h6rHold);
assert.ok(!fs.existsSync(h6rLockFile), '同一条调用链重入后释放两层要清掉锁');
if (process.platform === 'win32') assert.equal(normalizeLockKey('C:\\A\\B'), normalizeLockKey('c:\\a\\b'));

// M32：定时列表查询卡住要超时报错，不能无限占住初始化队列/写锁
await assert.rejects(
  () => listAllScheduleTasks({ list: () => new Promise(() => {}) }, { timeoutMs: 40 }),
  /超时/,
);

// H3-A：同名无标识旧心跳有歧义时先停止，不删除也不增建。
const h3aWs = extraDir('fish-pond-h3a-');
const h3aSched = makeSchedule();
h3aSched.tasks.push({
  id: 'old-h3a-a', title: '鱼塘心跳 · 阿花', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3aWs, agentPreset: 'fish-pond' } }, status: 'active',
}, {
  id: 'old-h3a-b', title: '鱼塘心跳 · 阿花', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3aWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const h3aDir = path.join(h3aWs, 'dafeiyu');
fs.mkdirSync(h3aDir, { recursive: true });
fs.writeFileSync(path.join(h3aDir, 'fish.json'), JSON.stringify({
  name: '阿花', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', wakeTaskId: 'old-h3a-a',
}));
const h3aTools = toolsFor(h3aSched, h3aWs, 'dafeiyu', 'fish-pond');
const h3aOut = await h3aTools.get('fish_init').execute({ name: '阿花', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(h3aOut, /人工确认/);
assert.ok(h3aSched.tasks.some((t) => t.id === 'old-h3a-b'), '同名但没被记 id 的旧心跳不能删');
assert.ok(h3aSched.tasks.some((t) => t.id === 'old-h3a-a'), '有歧义先不动任务');
assert.equal(readFish(h3aDir).legacyWakeIds, undefined);
assert.equal(readFish(h3aDir).legacyWakeState, 'needsReview');

// H3-B/M24/H24-A：关闭心跳删旧失败时保留用户明确的关闭意图和待清理旧任务 id，下次初始化接着关
const h3bWs = extraDir('fish-pond-h3b-');
const h3bSched = makeSchedule();
h3bSched.tasks.push({
  id: 't-h3b-new', title: '鱼塘心跳 · 阿关', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-h3b〕',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3bWs, agentPreset: 'fish-pond' } }, status: 'active',
}, {
  id: 'old-h3b-pend', title: '鱼塘心跳 · 阿关', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3bWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const h3bEdit = h3bSched.edit.bind(h3bSched);
let h3bFailOld = true;
h3bSched.edit = async function (request, actor, signal) {
  if (h3bFailOld && request && request.id === 'old-h3b-pend' && request.action === 'delete') throw new Error('模拟旧心跳关闭时删不掉');
  return h3bEdit(request, actor, signal);
};
const h3bDir = path.join(h3bWs, 'dafeiyu');
fs.mkdirSync(h3bDir, { recursive: true });
fs.writeFileSync(path.join(h3bDir, 'fish.json'), JSON.stringify({
  name: '阿关', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond',
  pondId: 'pond-h3b', wakeTaskId: 't-h3b-new', legacyWakeIds: ['old-h3b-pend'], legacyWakeName: '阿关',
}));
const h3bTools = toolsFor(h3bSched, h3bWs, 'dafeiyu', 'fish-pond');
const h3bOut = await h3bTools.get('fish_init').execute({ name: '阿关', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: false }, instExec);
assert.match(h3bOut, /没登记成/);
assert.match(h3bOut, /旧心跳没删干净/);
assert.match(h3bOut, /写成关闭/);
assert.match(h3bOut, /接着关/);
assert.equal(readFish(h3bDir).wakeEnabled, false, '要保留用户明确的关闭意图，下次 fish_init 接着关');
assert.equal(readFish(h3bDir).wakePending, 'disable');
assert.deepEqual(readFish(h3bDir).legacyWakeIds, ['old-h3b-pend']);
assert.ok(h3bSched.tasks.some((t) => t.id === 'old-h3b-pend'));
h3bFailOld = false;
const h3bRetry = await h3bTools.get('fish_init').execute({ name: '阿关', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00' }, instExec);
assert.match(h3bRetry, /已关闭/);
assert.equal(h3bSched.tasks.length, 0);
assert.equal(readFish(h3bDir).wakeEnabled, false);
assert.equal(readFish(h3bDir).wakePending, undefined);
assert.equal(readFish(h3bDir).legacyWakeIds, undefined);
assert.equal(readFish(h3bDir).legacyWakeName, undefined);

// M22：清理核对失败的新任务后要复查，删不掉不能谎报「已把它删掉」
const m22Ws = extraDir('fish-pond-m22rec-');
const m22Sched = makeSchedule();
m22Sched.tasks.push({
  id: 'old-m22', title: '鱼塘心跳 · 小巷', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-m22〕',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: m22Ws, agentPreset: 'fish-pond' } }, status: 'active',
});
let m22CreatedId = '';
const m22Create = m22Sched.create.bind(m22Sched);
m22Sched.create = async function (request) {
  const t = await m22Create(request);
  m22CreatedId = t.id;
  t.status = 'paused';
  return t;
};
const m22Edit = m22Sched.edit.bind(m22Sched);
m22Sched.edit = async function (request, actor, signal) {
  if (request && request.action === 'delete' && request.id === m22CreatedId) return; // 假装删了其实没删
  return m22Edit(request, actor, signal);
};
write(path.join(m22Ws, 'dafeiyu'), 'fish.json', '{}');
const m22Res = await syncWakeSchedule(m22Sched, {
  workspaceCwd: m22Ws, root: path.join(m22Ws, 'dafeiyu'),
  fish: { name: '小巷', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond', pondId: 'pond-m22', wakeTaskId: 'old-m22' },
  actorSessionId: 'session-m22',
});
assert.equal(m22Res.ok, false);
assert.match(m22Res.message, /核对不上/);
assert.match(m22Res.message, /还在列表里/);
assert.match(m22Res.message, /旧心跳没动/);
assert.ok(m22Sched.tasks.some((t) => t.id === 'old-m22'));

// H5：多鱼窝隔离（递归扫描/词边界/认领冲突/重建不继承认领/坏 claims 拒绝）
const h5OldHome = process.env.DSH_HOME;
const h5Home = extraDir('fish-pond-h5home-');
process.env.DSH_HOME = h5Home;
const h5Ws = extraDir('fish-pond-h5ws-');
const h5RootA = mqPond(path.join(h5Ws, 'p1'), { name: '鱼甲', presetId: 'fish-pond', pondId: 'pond-h5-a', dataDir: 'dafeiyu', wakeEnabled: false });
const h5RootB = mqPond(path.join(h5Ws, 'p2'), { name: '鱼乙', presetId: 'fish-pond', pondId: 'pond-h5-b', dataDir: 'dafeiyu', wakeEnabled: false });
const h5ScopeA = createSessionScope({ root: h5RootA, cwd: h5Ws, presetId: 'fish-pond' });
const h5DecideA = (dirName, text) => h5ScopeA.decide({ wsName: 'ws-h5', dirName, headerId: dirName, headerPreset: 'fish-pond', getText: () => text });
assert.equal(h5DecideA('session-h5', '随便聊聊，没提别的鱼').include, false, '同工作区有两个鱼窝，没标识要拒绝');
assert.equal(h5DecideA('session-h5', '聊聊 dafeiyu-b 目录里的东西').include, false, 'dafeiyu 不能子串命中 dafeiyu-b');
assert.equal(h5DecideA('session-h5', '这里记着 pond-h5-a 标识').include, true);
const h5ScopeB = createSessionScope({ root: h5RootB, cwd: h5Ws, presetId: 'fish-pond' });
const h5DecideB = h5ScopeB.decide({ wsName: 'ws-h5', dirName: 'session-h5', headerId: 'session-h5', headerPreset: 'fish-pond', getText: () => '这里写 pond-h5-b 也不让抢' });
assert.equal(h5DecideB.include, false);
assert.equal(h5DecideB.reason, 'other-pond');
fs.writeFileSync(path.join(h5Ws, 'p1', 'dafeiyu', 'fish.json'), JSON.stringify({ name: '鱼甲', presetId: 'fish-pond', pondId: 'pond-h5-a2', dataDir: 'dafeiyu', wakeEnabled: false }));
const h5ScopeRebuild = createSessionScope({ root: h5RootA, cwd: h5Ws, presetId: 'fish-pond' });
const h5DecideRebuild = h5ScopeRebuild.decide({ wsName: 'ws-h5', dirName: 'session-h5', headerId: 'session-h5', headerPreset: 'fish-pond', getText: () => 'pond-h5-a2 也是新鱼了' });
assert.equal(h5DecideRebuild.include, false, '删窝重建不能继承旧认领');
fs.mkdirSync(path.dirname(claimsFilePath()), { recursive: true });
fs.writeFileSync(claimsFilePath(), '{坏掉的认领表');
const h5DecideBad = h5ScopeA.decide({ wsName: 'ws-h5', dirName: 'session-h5-bad', headerId: 'session-h5-bad', headerPreset: 'fish-pond', getText: () => 'pond-h5-a 标识' });
assert.equal(h5DecideBad.include, false);
assert.equal(h5DecideBad.reason, 'claims-unavailable');
process.env.DSH_HOME = h5OldHome;

// M29：无预设会话就算曾经被 include_unpreset 收进来，默认过滤也不能再放行
const m29Ws = extraDir('fish-pond-m29rec-');
const m29Root = mqPond(m29Ws, { name: '鱼二九', presetId: 'fish-pond', pondId: 'pond-m29', dataDir: 'dafeiyu', wakeEnabled: false });
const m29OldHome = process.env.DSH_HOME;
process.env.DSH_HOME = extraDir('fish-pond-m29home-');
const m29ScopeIn = createSessionScope({ root: m29Root, cwd: m29Ws, presetId: 'fish-pond', includeUnpreset: true });
const m29In = m29ScopeIn.decide({ wsName: 'ws-m29', dirName: 'session-m29', headerId: 'session-m29', headerPreset: '', getText: () => '普通聊天' });
assert.equal(m29In.include, true);
const m29ScopeDefault = createSessionScope({ root: m29Root, cwd: m29Ws, presetId: 'fish-pond', includeUnpreset: false });
const m29Default = m29ScopeDefault.decide({ wsName: 'ws-m29', dirName: 'session-m29', headerId: 'session-m29', headerPreset: '', getText: () => '普通聊天' });
assert.equal(m29Default.include, false);
process.env.DSH_HOME = m29OldHome;

// M18：导入正文中间块丢了，后面累计标记还在也必须发现并补回
const m18bOldHome = process.env.DSH_HOME;
const m18bHome = extraDir('fish-pond-m18bodyhome-');
process.env.DSH_HOME = m18bHome;
const m18bWs = extraDir('fish-pond-m18bodyws-');
const m18bSessDir = path.join(m18bHome, 'sessions', sessionsDirName(m18bWs));
fs.mkdirSync(m18bSessDir, { recursive: true });
const m18bRows = [];
for (let i = 1; i <= 85; i++) m18bRows.push(mkUser(`第${i}条消息`, `2026-12-18T10:${String(i % 60).padStart(2, '0')}:00+08:00`));
putSession(m18bSessDir, 'm18body', jsonl({ type: 'session', id: 'session-m18body', agentPreset: 'fish-pond' }, m18bRows));
const m18bRoot = extraDir('fish-pond-m18body-');
const m18bImp1 = importSessions(m18bRoot, { dshHome: m18bHome, workspaceCwd: m18bWs, presetId: 'fish-pond' });
assert.equal(m18bImp1.ok, true);
const m18bFile = path.join(m18bRoot, 'memory', 'imported-sessions.md');
const m18bText1 = fs.readFileSync(m18bFile, 'utf8');
const m18bFirst = m18bText1.indexOf('\n## 旧会话');
const m18bSecond = m18bText1.indexOf('\n## 旧会话', m18bFirst + 1);
assert.ok(m18bFirst > 0 && m18bSecond > m18bFirst, '85 条消息应切成两块');
fs.writeFileSync(m18bFile, m18bText1.slice(0, m18bFirst) + m18bText1.slice(m18bSecond));
const m18bImp2 = importSessions(m18bRoot, { dshHome: m18bHome, workspaceCwd: m18bWs, presetId: 'fish-pond' });
assert.match(m18bImp2.message, /捞了 1 场/);
const m18bText2 = fs.readFileSync(m18bFile, 'utf8');
assert.match(m18bText2, /第1条消息/);
assert.match(m18bText2, /第85条消息/);
assert.equal((m18bText2.match(/第1条消息/g) || []).length, 1);
process.env.DSH_HOME = m18bOldHome;

// M16：旧导入清单读不出来（非 ENOENT）必须进 errors，force 重导不能悄悄覆盖
const m16eOldHome = process.env.DSH_HOME;
const m16eHome = extraDir('fish-pond-m16ehome-');
process.env.DSH_HOME = m16eHome;
const m16eWs = extraDir('fish-pond-m16ews-');
const m16eSessDir = path.join(m16eHome, 'sessions', sessionsDirName(m16eWs));
fs.mkdirSync(m16eSessDir, { recursive: true });
putSession(m16eSessDir, 'm16e', jsonl({ type: 'session', id: 'session-m16e', agentPreset: 'fish-pond' }, [mkUser('可以被导入的新消息', '2026-12-18T10:00:00+08:00')]));
const m16eRoot = extraDir('fish-pond-m16e-');
fs.mkdirSync(path.join(m16eRoot, 'memory'), { recursive: true });
fs.writeFileSync(path.join(m16eRoot, 'memory', 'imported-sessions.md'), '# 旧会话导入记录\n\n旧内容要留着\n');
fs.mkdirSync(path.join(m16eRoot, '.imported-sessions.json'));
const m16eRes = importSessions(m16eRoot, { dshHome: m16eHome, workspaceCwd: m16eWs, presetId: 'fish-pond', force: true });
assert.equal(m16eRes.ok, false);
assert.match(m16eRes.message, /旧导入清单读不出来/);
assert.match(fs.readFileSync(path.join(m16eRoot, 'memory', 'imported-sessions.md'), 'utf8'), /旧内容要留着/);
process.env.DSH_HOME = m16eOldHome;

// M19：多行真实用户消息第二行像是系统计时信息，也不能整轮丢掉
const m19pMsgs = parseSessionMessages(jsonl({ type: 'session', id: 'session-m19p', agentPreset: 'fish-pond' }, [
  mkUser('第一行真的话\nTime sampled while preparing turn 1, step 1: 2026-12-20T10:00:00+08:00', '2026-12-20T10:00:00+08:00'),
  mkBot('正常的回复', '2026-12-20T10:00:01+08:00'),
]));
assert.equal(m19pMsgs.length, 2);
assert.match(m19pMsgs[0].text, /第一行真的话/);
assert.equal(m19pMsgs[1].text, '正常的回复');

// 0.8.7 H6-A：自动续期真的更新锁文件、手动 touch 有效、释放失败留墓碑且能立即重新拿锁
const h6aDir = extraDir('fish-pond-h6a-');
const h6aLock = path.join(h6aDir, '.lock');
const h6aHold = acquireLock(h6aLock, { timeoutMs: 300 });
const h6aBeat1 = JSON.parse(fs.readFileSync(h6aLock, 'utf8')).beatAt;
await new Promise((r) => setTimeout(r, 16500));
const h6aBeat2 = JSON.parse(fs.readFileSync(h6aLock, 'utf8')).beatAt;
assert.ok(h6aBeat2 > h6aBeat1, '自动续期必须真的更新锁文件');
assert.equal(h6aHold.touch(), true);
assert.equal(h6aHold.isOwner(), true);
const h6aRealRm = fs.rmSync;
fs.rmSync = () => { throw new Error('busy'); };
try { h6aHold.release(); } finally { fs.rmSync = h6aRealRm; }
const h6aTomb = JSON.parse(fs.readFileSync(h6aLock, 'utf8'));
assert.equal(h6aTomb.released, true, '删锁失败要留下 released 墓碑');
const h6aAgain = acquireLock(h6aLock, { timeoutMs: 300 });
assert.equal(h6aAgain.isOwner(), true);
h6aAgain.release();
assert.ok(!fs.existsSync(h6aLock));

// H6-C：业务事务失去锁后，原子写入必须立即停止，不能覆盖接管者的事务。
const h6cDir = extraDir('fish-pond-h6c-');
const h6cLock = path.join(h6cDir, '.lock');
const h6cHandle = acquireLock(h6cLock, { timeoutMs: 300 });
let h6cError;
await runWithLock(h6cHandle, async () => {
  fs.rmSync(h6cLock, { force: true });
  try { writeTextAtomic(path.join(h6cDir, 'should-not-write.md'), '失锁后不应落盘'); } catch (error) { h6cError = error; }
});
h6cHandle.release();
assert.equal(h6cError?.code, 'LOCK_LOST');
assert.equal(fs.existsSync(path.join(h6cDir, 'should-not-write.md')), false);

// 0.8.7 H3-A-R：已确认过迁移身份、新任务又消失时，只剩旧名字也绝不能按名删同名旧任务 B
const h3arWs = extraDir('fish-pond-h3ar-');
const h3arSched = makeSchedule();
h3arSched.tasks.push({
  id: 'old-h3ar-b', title: '鱼塘心跳 · 阿花', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: h3arWs, agentPreset: 'fish-pond' } }, status: 'active',
});
const h3arDir = path.join(h3arWs, 'dafeiyu');
fs.mkdirSync(h3arDir, { recursive: true });
fs.writeFileSync(path.join(h3arDir, 'fish.json'), JSON.stringify({
  name: '阿花', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond',
  pondId: 'pond-h3ar', wakeTaskId: 'gone-h3ar', legacyWakeName: '阿花', legacyWakeState: 'confirmed',
}));
const h3arTools = toolsFor(h3arSched, h3arWs, 'dafeiyu', 'fish-pond');
await h3arTools.get('fish_init').execute({ name: '阿花', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.ok(h3arSched.tasks.some((t) => t.id === 'old-h3ar-b'), 'confirmed 后只剩旧名绝不能再按名字删 B');

// 0.8.7 H3-C：复制/搬走鱼窝要清掉全部迁移与待同步字段
const h3cWs = extraDir('fish-pond-h3c-');
const h3cSched = makeSchedule();
const h3cDir = path.join(h3cWs, 'dafeiyu');
fs.mkdirSync(h3cDir, { recursive: true });
fs.writeFileSync(path.join(h3cDir, 'fish.json'), JSON.stringify({
  name: '阿迁', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond',
  pondId: 'pond-oldcopy', pondRoot: 'R:\\elsewhere\\dafeiyu', wakeTaskId: 't-oldcopy',
  legacyWakeIds: ['old-copy-x'], legacyWakeName: '阿迁', legacyWakeState: 'confirmed',
  wakePending: 'enable', wakeConfirmedEnabled: true,
}));
const h3cTools = toolsFor(h3cSched, h3cWs, 'dafeiyu', 'fish-pond');
const h3cOut = await h3cTools.get('fish_init').execute({ name: '阿迁', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(h3cOut, /复制\/搬过来/);
const h3cF = readFish(h3cDir);
assert.notEqual(h3cF.pondId, 'pond-oldcopy');
assert.equal(h3cF.legacyWakeIds, undefined);
assert.equal(h3cF.legacyWakeName, undefined);
assert.equal(h3cF.legacyWakeState, undefined);
assert.equal(h3cF.wakePending, undefined);

// 0.8.7 M33：只有旧名字没有旧 id 的遗留状态，不自动删同名任务，提示人工确认
const m33Ws = extraDir('fish-pond-m33-');
const m33Sched = makeSchedule();
m33Sched.tasks.push({
  id: 't-m33-new', title: '鱼塘心跳 · 阿旧', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-m33〕',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: m33Ws, agentPreset: 'fish-pond' } }, status: 'active',
}, {
  id: 'old-m33-b', title: '鱼塘心跳 · 阿旧', prompt: '旧版心跳提示，没有鱼窝标识',
  kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261221T010000\nRRULE:FREQ=DAILY;BYHOUR=4;BYMINUTE=0',
  target: { kind: 'new', create: { cwd: m33Ws, agentPreset: 'fish-pond' } }, status: 'active',
});
const m33Dir = path.join(m33Ws, 'dafeiyu');
fs.mkdirSync(m33Dir, { recursive: true });
fs.writeFileSync(path.join(m33Dir, 'fish.json'), JSON.stringify({
  name: '阿旧', userName: '主人', sleepStart: '01:00', sleepEnd: '09:00', wakeEnabled: true, presetId: 'fish-pond',
  pondId: 'pond-m33', wakeTaskId: 't-m33-new', legacyWakeName: '阿旧',
}));
const m33Tools = toolsFor(m33Sched, m33Ws, 'dafeiyu', 'fish-pond');
const m33Out = await m33Tools.get('fish_init').execute({ name: '阿旧', user_name: '主人', sleep_start: '01:00', sleep_end: '09:00', wake_enabled: true }, instExec);
assert.match(m33Out, /人工确认/);
assert.ok(m33Sched.tasks.some((t) => t.id === 'old-m33-b'), 'needsReview 不能自动删同名旧任务');
assert.equal(readFish(m33Dir).legacyWakeName, '阿旧');

// 0.8.7 M24：首次初始化明确关心跳且没有定时服务，关闭配置要保留，不能删掉字段变回默认开启
const m24nWs = extraDir('fish-pond-m24n-');
const m24nTools = toolsFor(null, m24nWs, 'dafeiyu', 'fish-pond');
const m24nOut = await m24nTools.get('fish_init').execute({ name: '阿新', wake_enabled: false }, instExec);
assert.match(m24nOut, /没登记成/);
assert.match(m24nOut, /写成关闭/);
const m24nF = readFish(path.join(m24nWs, 'dafeiyu'));
assert.equal(m24nF.wakeEnabled, false);
assert.equal(m24nF.wakePending, 'disable');

// 0.8.7 M35：认领表坏掉时体检要报出来；H5-C：未初始化不写永久认领；M34：已认领 unchanged
const m35OldHome = process.env.DSH_HOME;
process.env.DSH_HOME = extraDir('fish-pond-m35home-');
const m35Ws = extraDir('fish-pond-m35ws-');
fs.mkdirSync(path.dirname(claimsFilePath()), { recursive: true });
fs.writeFileSync(claimsFilePath(), '{坏认领表');
const m35Report = await checkPond(root, { schedule: null, workspaceCwd: m35Ws, sessionId: 'session-m35' });
assert.match(m35Report, /会话认领表有问题/);
assert.doesNotMatch(m35Report, /体检完：都正常/);
fs.rmSync(claimsFilePath(), { force: true });
const m35UninitRoot = path.join(m35Ws, 'dafeiyu');
fs.mkdirSync(m35UninitRoot, { recursive: true });
const m35Scope = createSessionScope({ root: m35UninitRoot, cwd: m35Ws, presetId: 'fish-pond' });
const m35Decide = m35Scope.decide({ wsName: 'ws-m35', dirName: 'session-u', headerId: 'session-u', headerPreset: 'fish-pond', getText: () => '普通' });
assert.equal(m35Decide.reason, 'uninitialized');
assert.equal(fs.existsSync(claimsFilePath()), false, '未初始化不得写认领');
const m34Ws = extraDir('fish-pond-m34ws-');
const m34Root = mqPond(m34Ws, { name: '鱼三四', presetId: 'fish-pond', pondId: 'pond-m34', dataDir: 'dafeiyu', wakeEnabled: false });
const m34A = claimSession({ root: m34Root, cwd: m34Ws, sessionId: 'session-m34', dataDir: 'dafeiyu', presetId: 'fish-pond' });
const m34B = claimSession({ root: m34Root, cwd: m34Ws, sessionId: 'session-m34', dataDir: 'dafeiyu', presetId: 'fish-pond' });
assert.equal(m34A.claimed, true);
assert.equal(m34B.unchanged, true, '已认领且内容没变不能反复重写');
process.env.DSH_HOME = m35OldHome;

// 0.8.7 M10：会话记录中间坏行要计入 badLines 并告警，不静默跳过
const m10File = path.join(extraDir('fish-pond-m10-'), 'session.v4.jsonl');
fs.writeFileSync(m10File, [
  JSON.stringify({ type: 'session', id: 'session-m10', agentPreset: 'fish-pond' }),
  JSON.stringify(mkUser('第一条', '2026-12-18T10:00:00+08:00')),
  '{中间坏行',
  JSON.stringify(mkUser('第二条', '2026-12-18T10:01:00+08:00')),
  JSON.stringify(mkBot('回复', '2026-12-18T10:01:01+08:00')),
].join('\n'));
const m10Read = readSessionTextResult(m10File);
assert.ok(m10Read.badLines >= 1, '中间坏行要计入 badLines');
assert.equal(parseSessionMessages(m10Read.text).length, 3);

// 0.8.8 H3-D：心跳工作区路径按规范化路径比较（Windows 大小写变化也要认得）
assert.equal(sameWorkspacePath(path.join(tmp, 'same-a'), path.join(tmp, 'same-a')), true);
if (process.platform === 'win32') {
  const h3dCase = path.join(tmp, 'Same-Case');
  assert.equal(sameWorkspacePath(h3dCase, h3dCase.toLowerCase()), true);
  assert.equal(isOwnWakeTask({
    id: 't-h3d', title: '鱼塘心跳 · 小蓝', prompt: '【鱼塘心跳】\n〔鱼窝标识：pond-h3d〕\n调用 fish_brief',
    kind: 'rrule', rrule: 'RRULE:FREQ=DAILY;BYHOUR=10',
    target: { kind: 'new', create: { cwd: h3dCase.toUpperCase(), agentPreset: 'fish-pond' } },
  }, { pondId: 'pond-h3d', workspaceCwd: h3dCase.toLowerCase() }), true);
}

// 0.8.8 H5-A-R2：已有正式鱼窝遇到会话归属冲突时，fish_init 必须整体停手，不能改配置/记忆/心跳
const h5a2OldHome = process.env.DSH_HOME;
process.env.DSH_HOME = extraDir('fish-pond-h5a2-home-');
const h5a2Ws = extraDir('fish-pond-h5a2-ws-');
const h5a2RootA = path.join(h5a2Ws, 'dafeiyu');
const h5a2RootB = path.join(h5a2Ws, 'otherfish');
fs.mkdirSync(h5a2RootA, { recursive: true });
fs.mkdirSync(h5a2RootB, { recursive: true });
const h5a2Fish = {
  name: '甲鱼', userName: '主人', personality: '安静', sleepStart: '01:00', sleepEnd: '09:00',
  wakeEnabled: true, presetId: 'fish-pond', dataDir: 'dafeiyu', pondId: 'pond-h5a2-a',
  pondRoot: h5a2RootA, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};
const h5a2Before = JSON.stringify(h5a2Fish);
fs.writeFileSync(path.join(h5a2RootA, 'fish.json'), h5a2Before);
fs.writeFileSync(path.join(h5a2RootB, 'fish.json'), JSON.stringify({ ...h5a2Fish, name: '乙鱼', pondId: 'pond-h5a2-b', pondRoot: h5a2RootB }));
const h5a2Claim = claimSession({ root: h5a2RootB, cwd: h5a2Ws, sessionId: 'session-h5a2', dataDir: 'otherfish', presetId: 'fish-pond' });
assert.equal(h5a2Claim.claimed, true);
const h5a2Sched = makeSchedule();
const h5a2Tools = toolsFor(h5a2Sched, h5a2Ws, 'dafeiyu', 'fish-pond');
const h5a2Out = await h5a2Tools.get('fish_init').execute(
  { name: '改名甲', wake_enabled: false },
  { agent: { session: { id: 'session-h5a2' } } },
);
assert.match(h5a2Out, /不能初始化/);
assert.match(h5a2Out, /另一个鱼窝/);
assert.equal(fs.readFileSync(path.join(h5a2RootA, 'fish.json'), 'utf8'), h5a2Before, '归属冲突时 fish.json 不能改');
assert.equal(h5a2Sched.tasks.length, 0, '归属冲突时不能登记心跳');
process.env.DSH_HOME = h5a2OldHome;

// 0.8.8 H5-D-R：force 重导遇到会话中间坏行时必须拒绝，不能拿不完整结果覆盖旧正文
const h5drOldHome = process.env.DSH_HOME;
const h5drHome = extraDir('fish-pond-h5d-home-');
const h5drWs = extraDir('fish-pond-h5d-ws-');
const h5drRoot = path.join(h5drWs, 'dafeiyu');
fs.mkdirSync(path.join(h5drRoot, 'memory'), { recursive: true });
fs.writeFileSync(path.join(h5drRoot, 'memory', 'imported-sessions.md'), '# 旧会话导入\n\n旧正文不能丢\n');
const h5drDir = path.join(h5drHome, 'sessions', sessionsDirName(h5drWs), 'session-h5dr');
fs.mkdirSync(h5drDir, { recursive: true });
fs.writeFileSync(path.join(h5drDir, 'session.v4.jsonl'), [
  JSON.stringify({ type: 'session', id: 'session-h5dr', agentPreset: 'fish-pond' }),
  JSON.stringify(mkUser('第一句', '2026-12-18T10:00:00+08:00')),
  '{坏行',
  JSON.stringify(mkUser('第二句', '2026-12-18T10:01:00+08:00')),
  JSON.stringify(mkBot('回复', '2026-12-18T10:01:01+08:00')),
].join('\n'));
const h5drRes = importSessions(h5drRoot, { dshHome: h5drHome, workspaceCwd: h5drWs, presetId: 'fish-pond', force: true });
assert.equal(h5drRes.ok, false);
assert.match(h5drRes.message, /行读不懂/);
assert.match(fs.readFileSync(path.join(h5drRoot, 'memory', 'imported-sessions.md'), 'utf8'), /旧正文不能丢/);
process.env.DSH_HOME = h5drOldHome;

// P2: explicitly report long messages clipped by the import character limit.
const clipWs = extraDir('fish-pond-import-clip-');
const clipHome = path.join(clipWs, 'home');
const clipCwd = path.join(clipWs, 'workspace');
const clipRoot = path.join(clipWs, 'pond');
const clipDir = path.join(clipHome, 'sessions', sessionsDirName(clipCwd));
putSession(clipDir, 'long-message', jsonl({ type: 'session' }, [
  mkUser(`long ${'x'.repeat(180)}`, Date.now() - 2000),
  mkBot('已记下', Date.now() - 1000),
]), 'session.v4.jsonl', Date.now());
const clippedImport = importSessions(clipRoot, {
  dshHome: clipHome,
  workspaceCwd: clipCwd,
  presetId: '',
  maxMessageChars: 100,
});
assert.equal(clippedImport.ok, true);
assert.match(clippedImport.message, /长消息按每条 100 字截断/);

// H5-D-R4/R5：普通增量不能降低 force 的历史保护基准。
const protectOldHome = process.env.DSH_HOME;
const protectHome = extraDir('fish-pond-protect-home-');
process.env.DSH_HOME = protectHome;
const protectWs = extraDir('fish-pond-protect-ws-');
const protectRoot = path.join(protectWs, 'dafeiyu');
const protectSess = path.join(protectHome, 'sessions', sessionsDirName(protectWs));
const protectRows = [
  mkUser('历史消息一', '2026-12-18T10:00:00+08:00'),
  mkBot('历史回复二', '2026-12-18T10:01:00+08:00'),
  mkUser('历史消息三', '2026-12-18T10:02:00+08:00'),
];
const protectDir = putSession(protectSess, 'protect', jsonl({ type: 'session', id: 'session-protect', agentPreset: 'fish-pond' }, protectRows));
const protectFirst = importSessions(protectRoot, { dshHome: protectHome, workspaceCwd: protectWs, presetId: 'fish-pond' });
assert.equal(protectFirst.ok, true);
const protectManifestFile = path.join(protectRoot, '.imported-sessions.json');
const protectManifest1 = JSON.parse(fs.readFileSync(protectManifestFile, 'utf8'));
assert.equal(protectManifest1.sessions[`${sessionsDirName(protectWs)}/session-protect`]?.protectedKeys?.length, 3);
// 源会话缩短后先跑普通增量，旧正文仍然保留，保护基准也必须保留三条。
fs.writeFileSync(path.join(protectDir, 'session.v4.jsonl'), jsonl(
  { type: 'session', id: 'session-protect', agentPreset: 'fish-pond' },
  protectRows.slice(1),
));
const protectIncrement = importSessions(protectRoot, { dshHome: protectHome, workspaceCwd: protectWs, presetId: 'fish-pond' });
assert.equal(protectIncrement.ok, true);
const protectManifest2 = JSON.parse(fs.readFileSync(protectManifestFile, 'utf8'));
assert.equal(protectManifest2.sessions[`${sessionsDirName(protectWs)}/session-protect`]?.protectedKeys?.length, 3);
const protectBeforeForce = fs.readFileSync(path.join(protectRoot, 'memory', 'imported-sessions.md'), 'utf8');
const protectForce = importSessions(protectRoot, { dshHome: protectHome, workspaceCwd: protectWs, presetId: 'fish-pond', force: true });
assert.equal(protectForce.ok, false);
assert.match(protectForce.message, /找不到|缩水/);
assert.equal(fs.readFileSync(path.join(protectRoot, 'memory', 'imported-sessions.md'), 'utf8'), protectBeforeForce);
process.env.DSH_HOME = protectOldHome;

// 包元数据：版本与 locale Markdown 导出
const pkgExports = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(pkgExports.version, '0.10.0');
assert.equal(pkgExports.exports['./locale/*.md'], './locale/*.md');

// 工程约束：engines 与 locale 里不作出绝对“不联网”承诺
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(pkg.engines?.node, '>=22.15.0 <23.0.0 || >=23.8.0');
const zhDetail = fs.readFileSync(new URL('../locale/detail.zh.md', import.meta.url), 'utf8');
assert.doesNotMatch(zhDetail, /不联网、不上传/);
assert.match(zhDetail, /模型/);
const enDetail = fs.readFileSync(new URL('../locale/detail.en.md', import.meta.url), 'utf8');
assert.doesNotMatch(enDetail, /Nothing leaves your machine/);
assert.match(enDetail, /model provider/i);

for (const d of extraDirs) fs.rmSync(d, { recursive: true, force: true });
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(tmp2, { recursive: true, force: true });
fs.rmSync(tmp3, { recursive: true, force: true });
if (oldDshHomeEnv === undefined) delete process.env.DSH_HOME;
else process.env.DSH_HOME = oldDshHomeEnv;
fs.rmSync(smokeHome, { recursive: true, force: true });
console.log('smoke: all passed');
