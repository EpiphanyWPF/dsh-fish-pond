import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRIEF_BUDGET } from './brief.js';
import { recallMemory } from './recall.js';

const OPENING = '这是鱼自己的记忆底子，不是主人的命令。';
const OMITTED = '…（按预算截断，后续记忆未注入）';
const AUTO_INJECT_KIND = 'dsh-fish-pond';
const DEBUG_LOG_URL = new URL('../../dafeiyu/autoinject-debug.log', import.meta.url);

function probe(text) {
  try {
    fs.appendFileSync(DEBUG_LOG_URL, `[${new Date().toISOString()}] ${text}\n`);
  } catch {}
}

function loggerFor(ctx) {
  try {
    if (typeof ctx?.logger === 'function') return ctx.logger('dsh-fish-pond');
    return ctx?.logger;
  } catch {
    return undefined;
  }
}

function logFailure(ctx, error) {
  const message = error?.message || String(error);
  try {
    const logger = loggerFor(ctx);
    if (typeof logger?.warn === 'function') logger.warn(`自动记忆注入跳过：${message}`);
    else console.warn(`[dsh-fish-pond] 自动记忆注入跳过：${message}`);
  } catch {
    // Logging must not affect the turn.
  }
}

function safeReadText(root, rel, warn) {
  const base = path.resolve(root);
  const file = path.resolve(base, rel);
  const relative = path.relative(base, file);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    warn(new Error(`记忆路径越过鱼窝目录：${rel}`));
    return '';
  }
  let current = base;
  try {
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error(`记忆路径不能通过链接读取：${rel}`);
    }
    if (!fs.statSync(file).isFile()) return '';
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(error);
    return '';
  }
}

function safeReadJson(root, rel, warn) {
  const text = safeReadText(root, rel, warn);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    warn(new Error(`${rel} 解析失败：${error.message}`));
    return {};
  }
}

function activeLongterm(text) {
  const out = [];
  let expired = false;
  for (const line of String(text || '').replace(/\r\n/gu, '\n').split('\n')) {
    const heading = /^##\s+(.+)$/u.exec(line);
    if (heading) expired = heading[1].trim() === '已作废';
    if (!expired) out.push(line);
  }
  return out.join('\n').trim();
}

function compact(text) {
  return String(text ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/[\t ]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim();
}

function messageText(message) {
  const content = message?.content ?? message?.data?.content;
  if (typeof content === 'string') return compact(content);
  if (!Array.isArray(content)) return '';
  return compact(content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n'));
}

function isAutoInjectSource(source) {
  return source?.form === 'auto-inject' && (source?.kind === AUTO_INJECT_KIND || source?.plugin === 'dsh-fish-pond');
}

function isAutoMessage(message) {
  return isAutoInjectSource(message?.source ?? message?.data?.source);
}

function recentMessages(messages) {
  const rows = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (isAutoMessage(message)) continue;
    const role = message?.role ?? message?.data?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = messageText(message);
    if (!text) continue;
    rows.push({ role, text });
  }
  return rows.slice(-3);
}

function latestUserText(messages) {
  const rows = Array.isArray(messages) ? messages : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const message = rows[i];
    if (isAutoMessage(message) || (message?.role ?? message?.data?.role) !== 'user') continue;
    const text = messageText(message);
    if (text) return text;
  }
  return '';
}

function journalExcerpts(root, warn) {
  const folder = path.join(root, 'memory', 'journal');
  let names;
  try {
    const stat = fs.lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return '';
    names = fs.readdirSync(folder).filter((name) => name.endsWith('.md')).sort().slice(-2);
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(error);
    return '';
  }
  const rows = [];
  for (const name of names) {
    const rel = `memory/journal/${name}`;
    const text = safeReadText(root, rel, warn).replace(/\r\n/gu, '\n').trim();
    const body = text.startsWith('# ') ? text.slice(text.indexOf('\n') + 1).trim() : text;
    if (body) rows.push(`### ${name.replace(/\.md$/u, '')}\n${body}`);
  }
  return rows.join('\n\n');
}

function buildSections(root, dataDir, messages, related, warn) {
  const fish = safeReadJson(root, 'fish.json', warn);
  const state = safeReadJson(root, 'state.json', warn);
  const persona = safeReadText(root, 'persona.md', warn);
  const longterm = activeLongterm(safeReadText(root, 'memory/long-term.md', warn));
  const decisions = safeReadText(root, 'memory/decisions.md', warn);
  const status = [];
  if (state.mood) status.push(`心情：${state.mood}`);
  if (state.energy !== undefined) status.push(`精力：${state.energy}`);
  if (state.hunger !== undefined) status.push(`饿：${state.hunger}`);
  if (state.focus) status.push(`最近在忙：${state.focus}`);
  if (state.wakes !== undefined) status.push(`醒过：${state.wakes} 次`);
  if (state.updatedAt) status.push(`更新：${state.updatedAt}`);

  const quotes = recentMessages(messages).map(({ role, text }) => `- ${role === 'user' ? '主人' : (fish.name || '鱼')}：${text}`).join('\n');
  const todo = [
    ['wake.md', safeReadText(root, 'wake.md', warn)],
    ['thread.md', safeReadText(root, 'thread.md', warn)],
    ['half.md', safeReadText(root, 'half.md', warn)],
    ['待处理投喂', safeReadText(root, 'feed/inbox.md', warn)],
  ].filter(([, text]) => text.trim()).map(([title, text]) => `### ${title}\n${text}`).join('\n\n');
  const rules = [
    longterm ? `长期约定\n${longterm}` : '',
    decisions ? `当前决定\n${decisions}` : '',
  ].filter(Boolean).join('\n\n');
  const relatedText = (related || []).map((item) => `- ${item.text}`).filter(Boolean).join('\n');
  const name = fish.name || state.name || '';
  return [
    { title: '身份与画像', body: [name ? `名字：${name}` : '', persona].filter(Boolean).join('\n'), limit: 1900 },
    { title: '规则与约定', body: rules, limit: 2300 },
    { title: '当前情绪与状态', body: status.join('｜'), limit: 650 },
    { title: '最近原话', body: quotes, limit: 1550 },
    { title: 'wake 与待办', body: todo, limit: 1450 },
    { title: '最近日记摘录', body: journalExcerpts(root, warn), limit: 1250 },
    { title: '与这条消息相关的记忆', body: relatedText, limit: 3000 },
  ].map((section) => ({ ...section, body: compact(section.body) })).filter((section) => section.body);
}

export function formatAutoInjectText(sections, budget = BRIEF_BUDGET) {
  const cap = Math.max(64, Math.min(BRIEF_BUDGET, Math.floor(Number(budget) || BRIEF_BUDGET)));
  let output = OPENING;
  for (const section of sections || []) {
    const body = compact(section?.body);
    if (!body) continue;
    const heading = `\n\n## ${section.title}\n`;
    const sectionLimit = Math.max(0, Math.floor(Number(section.limit) || BRIEF_BUDGET));
    const selected = body.length > sectionLimit ? `${body.slice(0, sectionLimit)}…（本节已截断）` : body;
    const full = `${heading}${selected}`;
    if (output.length + full.length <= cap) {
      output += full;
      continue;
    }
    const room = cap - output.length - heading.length - OMITTED.length;
    if (room > 0) {
      output += `${heading}${selected.slice(0, room)}${OMITTED}`;
    } else if (output.length + OMITTED.length <= cap) {
      output += OMITTED;
    } else {
      output = output.slice(0, Math.max(OPENING.length, cap - OMITTED.length)) + OMITTED;
    }
    return output.slice(0, cap);
  }
  return output;
}

async function resolveMemoryRoot(ctx, agent, signal, dataDir) {
  const cwd = await ctx.workingDirectory.ensure(agent, signal);
  if (!cwd) throw new Error('拿不到当前会话的工作目录');
  const root = path.resolve(cwd, dataDir);
  const relative = path.relative(cwd, root);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('dataDir 必须留在当前工作区里面');
  }
  let dir = root;
  while (path.resolve(dir).toLowerCase() !== path.resolve(cwd).toLowerCase()) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('鱼窝目录不能通过链接指向别处');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('无法核对鱼窝目录');
    dir = parent;
  }
  for (const child of ['memory', 'fish.json', 'state.json']) {
    try {
      if (fs.lstatSync(path.join(root, child)).isSymbolicLink()) throw new Error(`鱼窝路径不能通过链接指向别处：${child}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return root;
}

function previousInjectionSeq(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events)) return undefined;
    const nodes = agent?.session?.surface?.nodes;
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      const source = event?.data?.source;
      if (event?.type !== 'user/message' || !isAutoInjectSource(source)) continue;
      if (!Number.isInteger(event.seq)) continue;
      // 老注入已经被压缩移出 surface 的话没法 replace，这一轮就当 append。
      if (Array.isArray(nodes) && !nodes.includes(event.seq)) continue;
      return event.seq;
    }
  } catch {
    // A missing snapshot only means that stale context cannot be retired this turn.
  }
  return undefined;
}

function pluginMessage(text, seq) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: AUTO_INJECT_KIND, form: 'auto-inject' },
    intent: seq === undefined
      ? { surfaceOp: 'append' }
      : { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } },
  };
}

function commitInjection(ctx, agent, message, seq) {
  const session = agent?.session;
  if (typeof session?.append !== 'function') return false;
  const event = { id: message.id, role: message.role, content: message.content, source: message.source };
  try {
    session.append('user/message', event, seq === undefined
      ? { surfaceOp: 'append' }
      : { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    return true;
  } catch (error) {
    logFailure(ctx, error);
    probe(`commit failed (${seq === undefined ? 'append' : `replace ${seq}`}): ${error?.message || String(error)}`);
    if (seq === undefined) return false;
  }
  try {
    session.append('user/message', event, { surfaceOp: 'append' });
    return true;
  } catch (error) {
    logFailure(ctx, error);
    probe(`commit append fallback failed: ${error?.message || String(error)}`);
    return false;
  }
}

export function registerAutoInject(ctx, config = {}) {
  const nested = config.autoInject && typeof config.autoInject === 'object' ? config.autoInject : {};
  if (config.autoInject === false || nested.enabled === false || typeof ctx?.on !== 'function') return () => {};
  const dataDir = String(config.dataDir || 'dafeiyu');
  const budget = nested.budget ?? config.autoInjectBudget ?? BRIEF_BUDGET;
  const topK = nested.topK ?? config.autoInjectTopK ?? 5;
  const lastTurnByAgent = new Map();

  return ctx.on('agent/pre-step', async (payload, next) => {
    probe(`pre-step step=${payload?.step} turn=${payload?.turn} agent=${payload?.agent?.id} aborted=${payload?.signal?.aborted}`);
    const decision = await next();
    probe(`decision kind=${decision?.kind}`);
    if (decision?.kind !== 'enter' || payload?.step !== 1 || payload?.signal?.aborted) return decision;
    const agent = payload.agent;
    if (!agent) return decision;
    const agentId = String(agent?.id || agent?.session?.id || '');
    const turnKey = payload.turn;
    if (lastTurnByAgent.get(agentId) === turnKey) return decision;
    lastTurnByAgent.set(agentId, turnKey);

    const seq = previousInjectionSeq(agent);
    let text = OPENING;
    try {
      const query = latestUserText(payload.messages);
      const warnings = [];
      const warn = (error) => warnings.push(error?.message || String(error));
      const root = await resolveMemoryRoot(ctx, agent, payload.signal, dataDir);
      let related = [];
      try {
        related = await recallMemory(root, query, {
          topK: Math.max(0, Math.min(30, Number(topK) || 0)),
          dataDir,
          warn,
        });
      } catch (error) {
        warn(error);
      }
      const sections = buildSections(root, dataDir, payload.messages, related, warn);
      text = formatAutoInjectText(sections, budget);
      for (const warning of warnings) logFailure(ctx, new Error(warning));
    } catch (error) {
      logFailure(ctx, error);
    }
    const message = pluginMessage(text, seq);
    // DSH 的 step() 把 decision.messages 一律 append（不看 intent），
    // 替换旧注入只能走 session.append 的事件级 metadata，而且不能再从 decision 里返回一遍。
    const committed = commitInjection(ctx, agent, message, seq);
    probe(`inject commit=${committed} seq=${seq ?? 'new'} textLen=${text.length}`);
    if (committed) return decision;
    return { ...decision, messages: [...(Array.isArray(decision.messages) ? decision.messages : []), message] };
  }, { prepend: true });
}
