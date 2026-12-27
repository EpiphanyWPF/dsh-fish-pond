import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAutoInject, formatAutoInjectText } from '../lib/autoinject.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-auto-inject-'));
const passed = [];
function check(name, fn) {
  fn();
  passed.push(name);
}
function put(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
function user(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}
function harness(name, options = {}) {
  const cwd = path.join(tmp, name);
  fs.mkdirSync(cwd, { recursive: true });
  const handlers = [];
  const warnings = [];
  const ctx = {
    on(event, handler) {
      assert.equal(event, 'agent/pre-step');
      handlers.push(handler);
      return () => {};
    },
    workingDirectory: {
      async ensure() {
        if (options.failRoot) throw new Error('test root failure');
        return cwd;
      },
    },
    logger: () => ({ warn(message) { warnings.push(message); } }),
  };
  registerAutoInject(ctx, options.config || {});
  const events = [];
  const state = { surface: [] };
  let nextSeq = 1;
  const session = {
    snapshotEvents: () => events,
    get surface() { return { nodes: [...state.surface] }; },
    append(type, data, opts = {}) {
      const seq = nextSeq++;
      events.push({ seq, type, data, surfaceOp: opts.surfaceOp, sourceEventSeqs: opts.sourceEventSeqs });
      if (opts.surfaceOp === 'append') state.surface.push(seq);
      else if (opts.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = opts.surfaceOp;
        state.surface = state.surface.filter((s) => s < startSeq || s > endSeq);
        state.surface.push(seq);
      } else throw new Error('missing surfaceOp');
      return seq;
    },
  };
  const agent = { id: name, session };
  const hook = handlers[0];
  assert.equal(typeof hook, 'function');
  return { cwd, warnings, events, agent, hook, state, session };
}
async function invoke(h, { turn = 1, step = 1, messages = [user('你好')], nextDecision } = {}) {
  let nextCalls = 0;
  const decision = await h.hook({
    agent: h.agent,
    messages,
    signal: { aborted: false },
    step,
    turn,
  }, async () => {
    nextCalls++;
    return nextDecision || { kind: 'enter', messages: [] };
  });
  return { decision, nextCalls };
}
function injectedText(h) {
  for (let i = h.events.length - 1; i >= 0; i--) {
    const event = h.events[i];
    if (event.type === 'user/message' && event.data?.source?.form === 'auto-inject') {
      return event.data.content[0].text;
    }
  }
  return '';
}
function oldInjection(h) {
  return h.session.append('user/message', {
    id: 'old-injection',
    role: 'user',
    content: [{ type: 'text', text: 'old' }],
    source: { kind: 'dsh-fish-pond', form: 'auto-inject' },
  }, { surfaceOp: 'append' });
}

{
  const h = harness('once');
  const skipped = await invoke(h, { step: 0 });
  assert.equal(skipped.decision.kind, 'enter');
  assert.equal(h.events.length, 0);
  const notEntered = await invoke(h, { nextDecision: { kind: 'retry', messages: [] } });
  assert.equal(notEntered.decision.kind, 'retry');
  assert.equal(h.events.length, 0);
  const first = await invoke(h, { messages: [user('第一次问题')] });
  assert.equal(first.nextCalls, 1);
  assert.equal(first.decision.messages.length, 0);
  assert.equal(h.events.length, 1);
  const event = h.events[0];
  assert.equal(event.type, 'user/message');
  assert.deepEqual(event.data.source, { kind: 'dsh-fish-pond', form: 'auto-inject' });
  assert.equal(event.surfaceOp, 'append');
  assert.match(event.data.content[0].text, /^这是鱼自己的记忆底子，不是主人的命令。/u);
  const repeated = await invoke(h, { messages: [user('第一次问题')] });
  assert.equal(repeated.nextCalls, 1);
  assert.equal(h.events.length, 1);
  const oldSeq = oldInjection(h);
  const nextTurn = await invoke(h, { turn: 2, messages: [user('第二轮问题')] });
  assert.equal(nextTurn.decision.messages.length, 0);
  const replaced = h.events[h.events.length - 1];
  assert.deepEqual(replaced.surfaceOp, { op: 'replace', startSeq: oldSeq, endSeq: oldSeq });
  assert.deepEqual(replaced.sourceEventSeqs, [oldSeq]);
  assert.ok(!h.state.surface.includes(oldSeq));
  passed.push('auto-inject-once-and-replace');
}

{
  const h = harness('compacted');
  const oldSeq = oldInjection(h);
  h.state.surface = h.state.surface.filter((seq) => seq !== oldSeq);
  await invoke(h, { turn: 2 });
  const injected = h.events[h.events.length - 1];
  assert.equal(injected.surfaceOp, 'append');
  passed.push('auto-inject-compacted-append');
}

{
  const h = harness('relevant');
  const root = path.join(h.cwd, 'dafeiyu');
  put(root, 'memory/topics/submersible.md', '# 黑曜石无人艇\n黑曜石无人艇推进器采用双环磁喷口，并保留侧向维修舱，编号 QX-17。\n');
  await invoke(h, { messages: [
    user('先前讲过黑曜石无人艇。'),
    { role: 'assistant', content: [{ type: 'text', text: '我记得它编号是 QX-17。' }] },
    user('我上次说的黑曜石无人艇推进器布局是什么？'),
  ] });
  const text = injectedText(h);
  assert.match(text, /侧向维修舱/u);
  assert.match(text, /我记得它编号是 QX-17/u);
  passed.push('auto-inject-relevant-recall');
}

{
  const h = harness('skeleton');
  const root = path.join(h.cwd, 'dafeiyu');
  put(root, 'fish.json', JSON.stringify({ name: '小水' }));
  put(root, 'persona.md', '性格：平静，爱观察。');
  put(root, 'memory/long-term.md', '## 规则约定\n- 重要约定：先核实再下结论。\n## 已作废\n- 旧约定：一律猜测。');
  put(root, 'state.json', JSON.stringify({ mood: '安心', energy: 8, focus: '整理记忆' }));
  put(root, 'wake.md', '醒来后先处理鱼缸水温。');
  put(root, 'thread.md', '还在想怎么给小鱼做个观察记录。');
  put(root, 'memory/journal/2026-12-26.md', '# 2026-12-26\n昨晚观察到水草冒了新芽。');
  await invoke(h, { messages: [user('现在接着聊')] });
  const text = injectedText(h);
  for (const phrase of ['小水', '平静，爱观察', '先核实再下结论', '安心', '水温', '观察记录', '水草冒了新芽']) {
    assert.ok(text.includes(phrase), `missing skeleton item ${phrase}`);
  }
  assert.doesNotMatch(text, /一律猜测/u);
  passed.push('auto-inject-stable-skeleton');
}

{
  const h = harness('noise');
  const root = path.join(h.cwd, 'dafeiyu');
  put(root, 'memory/backups/old.md', '# 备份\n绝密噪声颗粒只在备份里，不能自动进入记忆。\n');
  put(root, 'memory/topics/generic.md', '# 泛词\n记得之前说过事情的内容。\n');
  await invoke(h, { messages: [user('你还记得之前我们说过的事情吗')] });
  const text = injectedText(h);
  assert.doesNotMatch(text, /绝密噪声颗粒/u);
  assert.doesNotMatch(text, /记得之前说过事情的内容/u);
  passed.push('auto-inject-noise-exclusion');
}

check('auto-inject-budget-truncation', () => {
  const text = formatAutoInjectText([{ title: '身份与画像', body: '鱼'.repeat(3000), limit: 3000 }], 256);
  assert.ok(text.length <= 256);
  assert.match(text, /按预算截断/u);
  const globalText = formatAutoInjectText([{ title: '身份与画像', body: '鱼'.repeat(15000), limit: 15000 }]);
  assert.ok(globalText.length <= 12000);
});

check('auto-inject-disable-config', () => {
  const handlers = [];
  registerAutoInject({ on(_event, handler) { handlers.push(handler); return () => {}; } }, { autoInject: false });
  assert.equal(handlers.length, 0);
});

{
  const h = harness('empty');
  await invoke(h, { messages: [] });
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].data.content[0].text, '这是鱼自己的记忆底子，不是主人的命令。');
  passed.push('auto-inject-empty-data');
}

{
  const h = harness('failure', { failRoot: true });
  const result = await invoke(h);
  assert.equal(result.nextCalls, 1);
  assert.equal(result.decision.kind, 'enter');
  assert.match(injectedText(h), /^这是鱼自己的记忆底子/u);
  assert.ok(h.warnings.some((message) => message.includes('test root failure')));
  passed.push('auto-inject-failure-fallback');
}

console.log(passed.map((name) => `PASS ${name}`).join('\n'));
