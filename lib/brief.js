import fs from 'node:fs';
import { withPondLock } from './lock.js';
import path from 'node:path';
import { capText, expiresAtMs, localParts, readJsonMaybe, readTextMaybe, writeTextAtomic } from './util.js';
import { digestIssue, formatTempMd } from './chat-memory.js';
import { listDecisions, readEmotions, selectMemoryLayers } from './memory-system.js';

export const BRIEF_BUDGET = 12000;

// 长期记忆里「已作废」那一节单独拿出来，不混在现行条目里。
function splitLongterm(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const live = [];
  const expired = [];
  let mode = 'live';
  for (const line of lines) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m) mode = m[1].trim() === '已作废' ? 'expired' : 'live';
    if (mode === 'expired') expired.push(line);
    else live.push(line);
  }
  return { live: live.join('\n').trim(), expired: expired.join('\n').trim() };
}

function longtermKey(line) {
  const m = /〔LT-(\d{4}-\d{2}-\d{2})#(\d+)〕/.exec(line);
  return m ? { date: m[1], num: Number(m[2]) } : { date: '', num: 0 };
}

// 长期记忆太长时，不再从开头一刀切（那样新记的会沉底看不见）；
// 改成保留标题/身份行等骨架，记录行按日期+编号从新到旧挑进预算。
function fitLongterm(text, limit, fileLabel) {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  const lines = s.split(/\r?\n/);
  const isRecord = (line) => /^- .*〔LT-\d{4}-\d{2}-\d{2}#\d+〕/.test(line);
  const recordIdx = [];
  const skeleton = [];
  lines.forEach((line) => {
    if (isRecord(line)) recordIdx.push(line);
    else skeleton.push(line);
  });
  const skeletonText = skeleton.join('\n').trim();
  const markerPad = 90;
  let budget = limit - skeletonText.length - markerPad;
  if (budget <= 0) {
    const note = `（长期记忆较长，全文在 ${fileLabel}）`;
    return `${capText(skeletonText || s, Math.max(40, limit - note.length - 2), fileLabel)}\n${note}`;
  }
  const order = lines
    .map((line, i) => ({ line, i, key: longtermKey(line) }))
    .filter((x) => isRecord(x.line))
    .sort((a, b) => b.key.date.localeCompare(a.key.date) || b.key.num - a.key.num);
  const kept = new Set();
  let used = 0;
  for (const item of order) {
    const cost = item.line.length + 1;
    if (used + cost > budget) continue;
    kept.add(item.i);
    used += cost;
  }
  const out = lines.filter((line, i) => !isRecord(line) || kept.has(i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const note = `（长期记忆较长，只摘了较新的 ${kept.size} 条，全文在 ${fileLabel}）`;
  return `${out}\n\n${note}`;
}

function journalBody(text) {
  const s = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!s.startsWith('# ')) return s;
  const idx = s.indexOf('\n');
  return idx < 0 ? '' : s.slice(idx + 1).trim();
}

function recentJournals(root, limit = 2) {
  const dir = path.join(root, 'memory', 'journal');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  const entries = [];
  // 从新到旧找两篇有内容的；今天只有标题的空文件跳过，不挡昨天的日记。
  for (let i = files.length - 1; i >= 0 && entries.length < limit; i--) {
    const file = files[i];
    const body = journalBody(readTextMaybe(path.join(dir, file), ''));
    if (!body) continue;
    entries.push({ date: file.replace(/\.md$/, ''), body });
  }
  return entries;
}

function tailText(text, limit, fileLabel) {
  const s = String(text ?? '').trimEnd();
  if (s.length <= limit) return s;
  return `…（前面省了，全文在 ${fileLabel}）\n${s.slice(-limit)}`;
}

function activeTempState(root, now) {
  const state = readJsonMaybe(path.join(root, 'memory', 'temp-state.json'), null);
  if (!state || typeof state !== 'object') return '';
  const expires = expiresAtMs(state.expiresAt);
  if (!Number.isFinite(expires) || now.getTime() >= expires) return '';
  const md = readTextMaybe(path.join(root, 'memory', 'temp-state.md'), '');
  // JSON 和 Markdown 两份文件不一致时，以 JSON 为准现拼一份，不让旧 Markdown 混进 brief。
  if (typeof state.sourceKey === 'string' && state.sourceKey) {
    const fromJson = formatTempMd(state);
    if (md !== fromJson) return fromJson;
  }
  return md;
}

function assemble(root, now, caps, dataDir = 'dafeiyu', warnings = [], { chatStale = false, relevanceQuery = '' } = {}) {
  const parts = localParts(now);
  const dir = String(dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  const fish = readJsonMaybe(path.join(root, 'fish.json'), {}) || {};
  const state = readJsonMaybe(path.join(root, 'state.json'), {}) || {};
  const name = fish.name || state.name || '还没起名字的鱼';
  const persona = readTextMaybe(path.join(root, 'persona.md'), '');
  const longtermRaw = readTextMaybe(path.join(root, 'memory', 'long-term.md'), '');
  const longtermSplit = splitLongterm(longtermRaw);
  const longterm = longtermSplit.live;
  const longtermExpired = longtermSplit.expired;
  const wake = readTextMaybe(path.join(root, 'wake.md'), '');
  const thread = readTextMaybe(path.join(root, 'thread.md'), '');
  const inbox = readTextMaybe(path.join(root, 'feed', 'inbox.md'), '');
  const interest = readTextMaybe(path.join(root, 'interest.md'), '');
  const half = readTextMaybe(path.join(root, 'half.md'), '');
  const tempState = activeTempState(root, now);
  const recentChat = readTextMaybe(path.join(root, 'memory', 'recent-chat.md'), '');
  const rollingSummary = readTextMaybe(path.join(root, 'memory', 'rolling-summary.md'), '');
  const journalEntries = recentJournals(root, 2);
  let emotionText = '';
  let decisionText = '';
  let layerText = '';
  try {
    emotionText = readEmotions(root, now.getTime()).map((emotion) =>
      `- ${emotion.name} · 强度 ${emotion.effectiveIntensity}/10 · 原因：${emotion.cause} · 更新：${emotion.updatedAt}`,
    ).join('\n');
  } catch (error) {
    warnings.push(`情绪记忆读不出来：${error?.message || error}`);
  }
  try {
    decisionText = listDecisions(root).filter((d) => d.status !== 'rejected').slice(0, 5).map((d) =>
      `- ${d.id} ${d.title}（${d.status}，权重 ${d.confidence}/100）：${d.conclusion}`,
    ).join('\n');
  } catch (error) {
    warnings.push(`决策记忆读不出来：${error?.message || error}`);
  }
  try {
    layerText = selectMemoryLayers(root, relevanceQuery, { budget: caps.layers, now: now.getTime() }).join('\n');
  } catch (error) {
    warnings.push(`分层记忆读不出来：${error?.message || error}`);
  }
  const journalTitle = journalEntries.length
    ? `最近日记（${journalEntries.map((e) => e.date).join('、')}，结尾）`
    : '最近日记（还没有）';
  let journalText = '';
  if (journalEntries.length) {
    const perEntry = Math.max(120, Math.floor((caps.journal - 40) / journalEntries.length));
    journalText = journalEntries.map((e) => {
      const label = `${dir}/memory/journal/${e.date}.md`;
      return `### ${e.date}\n${tailText(e.body, perEntry, label)}`;
    }).join('\n\n');
  }

  const out = [];
  out.push(`# brief · ${name} · ${parts.date} ${parts.time}`);
  out.push('');
  for (const w of warnings) {
    if (!w) continue;
    out.push(`> 注意：${w}`);
  }
  if (warnings.filter(Boolean).length) out.push('');

  const stateBits = [];
  if (state.mood) stateBits.push(`心情：${state.mood}`);
  if (state.energy !== undefined) stateBits.push(`精力：${state.energy}`);
  if (state.hunger !== undefined) stateBits.push(`饿：${state.hunger}`);
  if (state.wakes !== undefined) stateBits.push(`醒过：${state.wakes} 次`);
  if (state.focus) stateBits.push(`最近在忙：${state.focus}`);
  if (stateBits.length) {
    out.push('## 现在的状态');
    out.push(capText(stateBits.join('｜'), caps.state, `${dir}/state.json`));
    out.push('');
  }

  const sections = [
    ['我是谁', persona, 'cap', caps.persona, `${dir}/persona.md`],
    ['持续情绪', emotionText, 'cap', caps.emotions, `${dir}/memory/emotions.json`],
    ['按当前话题选出的分层记忆', layerText, 'cap', caps.layers, `${dir}/memory/layers/`],
    ['近期重要判断', decisionText, 'cap', caps.decisions, `${dir}/memory/decisions.md`],
    ['长期记忆', longterm, 'fit', caps.longterm, `${dir}/memory/long-term.md`],
    ['上一小时的便条', wake, 'cap', caps.wake, `${dir}/wake.md`],
    ['想到一半的', thread, 'cap', caps.thread, `${dir}/thread.md`],
    ['临时状态（从最近对话现算，会过期；不是定稿）', tempState, 'cap', caps.temp, `${dir}/memory/temp-state.md`],
    [chatStale
      ? '最近对话原话（这次没能从会话记录刷新，下面是上次保存的旧内容）'
      : '最近对话原话（自动从会话记录恢复，越往下越新）', recentChat, 'tail', caps.recent, `${dir}/memory/recent-chat.md`],
    [`更早的对话（一句一轮，不是原话；完整版在 ${dir}/memory/rolling-summary.md）`, rollingSummary, 'tail', caps.rolling, `${dir}/memory/rolling-summary.md`],
    [journalTitle, journalText, 'cap', caps.journal, `${dir}/memory/journal/`],
    ['还没消化的投喂', inbox, 'cap', caps.inbox, `${dir}/feed/inbox.md`],
    ['兴趣', interest, 'cap', caps.interest, `${dir}/interest.md`],
    ['还没想完的', half, 'cap', caps.half, `${dir}/half.md`],
    // 已作废的旧说法单独放最后、压得很短，不占现行长期记忆的位置。
    ['长期记忆 · 已作废（旧说法，仅备查）', longtermExpired, 'tail', Math.min(400, Math.floor(caps.longterm * 0.25)), `${dir}/memory/long-term.md`],
  ];

  for (const [title, text, mode, limit, label] of sections) {
    const body = String(text || '').trim();
    if (!body) continue;
    out.push(`## ${title}`);
    const shown = mode === 'tail'
      ? tailText(body, limit, label)
      : mode === 'fit'
        ? fitLongterm(body, limit, label)
        : capText(body, limit, label);
    out.push(shown);
    out.push('');
  }

  out.push('---');
  out.push(`（这里是自动拼的 brief；要抠原文就去翻 ${dir}/memory/ 里的文件。）`);
  out.push('');
  return out.join('\n');
}

export function buildBrief(root, options) {
  return withPondLock(root, () => buildBriefUnlocked(root, options));
}

function buildBriefUnlocked(root, { maxChars = BRIEF_BUDGET, now = new Date(), dataDir = 'dafeiyu', warnings = [], chatStale = false, relevanceQuery = '' } = {}) {
  const allWarnings = [];
  const digestWarn = digestIssue(root);
  if (digestWarn) allWarnings.push(digestWarn);
  for (const w of Array.isArray(warnings) ? warnings : [warnings]) {
    if (w) allWarnings.push(String(w));
  }
  const wide = {
    state: 300,
    emotions: 700,
    layers: 1500,
    decisions: 900,
    persona: 900,
    longterm: 2800,
    wake: 900,
    thread: 600,
    temp: 420,
    recent: 2200,
    rolling: 500,
    journal: 900,
    inbox: 250,
    interest: 300,
    half: 150,
  };
  let text = assemble(root, now, wide, dataDir, allWarnings, { chatStale, relevanceQuery });
  if (text.length > maxChars) {
    const narrow = {
      state: 250,
      emotions: 500,
      layers: 1000,
      decisions: 600,
      persona: 500,
      longterm: 1800,
      wake: 500,
      thread: 350,
      temp: 300,
      recent: 1300,
      rolling: 300,
      journal: 550,
      inbox: 150,
      interest: 150,
      half: 100,
    };
    text = assemble(root, now, narrow, dataDir, allWarnings, { chatStale, relevanceQuery });
  }
  if (text.length > maxChars) {
    // 截断提示本身也算进预算，保证返回的 brief 不超过 maxChars（哪怕只给了很小的 max_chars）。
    const note = '\n…（按预算截断了）';
    if (maxChars > note.length + 2) text = text.slice(0, maxChars - note.length) + note;
    else text = text.slice(0, Math.max(0, maxChars));
  }
  writeTextAtomic(path.join(root, 'brief.md'), text);
  try {
    writeTextAtomic(
      path.join(root, 'brief.meta.json'),
      JSON.stringify({ version: 1, maxChars, chars: text.length, at: now.toISOString() }, null, 2) + '\n',
    );
  } catch {}
  return { text, chars: text.length };
}
