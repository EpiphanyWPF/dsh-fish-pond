import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertWriteAllowed, localParts, readTextOrNull, shortHash, writeTextAtomic } from './util.js';
import { scanText } from './content-filter.js';
import { withPondLock, pondLockFile } from './lock.js';

const SOURCE_LABELS = {
  user: '亲口',
  relayed: '转述',
  web: '网上',
  session: '会话',
  agent: '我推的',
};
const LONGTERM_FILE = 'memory/long-term.md';
const CORRECTIONS_FILE = 'memory/corrections.md';
const TOPICS_DIR = 'memory/topics';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const LT_ID_TARGET = /^LT-\d{4}-\d{2}-\d{2}#\d+$/;

function singleLine(value, label) {
  const s = String(value ?? '').trim();
  if (/[\r\n]/.test(s)) {
    throw new Error(`${label} 不能换行（单条记录的结构字段只占一行；要写多段文字请用 kind=journal）`);
  }
  return s;
}

function normSource(rec) {
  const raw = rec?.source;
  if (typeof raw === 'string') return { type: raw.trim(), ref: '' };
  if (raw && typeof raw === 'object') {
    return {
      type: String(raw.type || '').trim(),
      ref: singleLine(raw.ref || '', 'source.ref'),
    };
  }
  return { type: '', ref: '' };
}

function checkDate(value, label) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${label} 要写成 YYYY-MM-DD`);
  const [y, m, d] = s.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth) {
    throw new Error(`${label} 不是真实日期：${s}（月份 1-12，日期要符合当月天数）`);
  }
  return s;
}

function checkTime(value) {
  const s = String(value || '').trim();
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error('time 要写成 HH:mm');
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`time 超出范围：${s}（小时 00-23，分钟 00-59）`);
  return s;
}

function checkTopic(value) {
  const s = String(value || '').trim();
  if (!s) throw new Error('topic 要写一个短名字（小写字母、数字、-、_，比如 projects）');
  if (s.length > 64) throw new Error(`topic 太长了（${s.length} 个字符，最多 64 个）`);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(s)) {
    throw new Error('topic 要写一个短名字（小写字母、数字、-、_，比如 projects）');
  }
  if (WINDOWS_RESERVED.test(s)) {
    throw new Error(`topic 不能用 Windows 保留名：${s}（con/nul/com1 这类名字没法当文件名）`);
  }
  return s;
}

export function validateRecord(rec, { now = new Date() } = {}) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new Error('每条记录必须是一个对象');
  }
  const kind = String(rec.kind || '').trim();
  if (!['journal', 'longterm', 'topic', 'correction'].includes(kind)) {
    throw new Error('kind 只能是 journal / longterm / topic / correction');
  }
  const src = normSource(rec);
  if (!SOURCE_LABELS[src.type]) {
    throw new Error('source 必须是 user(亲口) / relayed(转述) / web(网上) / session(会话) / agent(我推的)');
  }
  const scanTextAll = ['body', 'evidence', 'target', 'keyword', 'old', 'current']
    .map((k) => rec[k])
    .filter((v) => typeof v === 'string')
    .join('\n');
  if (scanTextAll) {
    const scan = scanText(scanTextAll);
    if (scan.blocked) throw new Error(`碰到 18+ 关键词，整条不写：${scan.hits.join('、')}`);
  }
  const parts = localParts(now);
  const out = { kind, source: src };

  if (kind === 'journal') {
    // 日记本身是分块的叙述正文，允许换行；标题行上的来源/依据必须单行。
    const body = String(rec.body || '').replace(/\r\n/g, '\n').trim();
    if (!body) throw new Error('journal 要写 body');
    out.action = 'insert';
    out.date = rec.date ? checkDate(rec.date, 'date') : parts.date;
    out.time = rec.time ? checkTime(rec.time) : parts.time;
    out.body = body;
    out.evidence = rec.evidence ? singleLine(rec.evidence, 'evidence') : '';
    return out;
  }

  if (kind === 'correction') {
    for (const k of ['keyword', 'old', 'current', 'evidence']) {
      if (!singleLine(rec[k], k)) throw new Error(`correction 要写 ${k}`);
    }
    out.action = 'append';
    out.keyword = singleLine(rec.keyword, 'keyword');
    out.old = singleLine(rec.old, 'old');
    out.current = singleLine(rec.current, 'current');
    out.evidence = singleLine(rec.evidence, 'evidence');
    out.date = rec.date ? checkDate(rec.date, 'date') : parts.date;
    return out;
  }

  const action = String(rec.action || 'insert').trim();
  if (!['insert', 'expire', 'supersede'].includes(action)) {
    throw new Error('action 只能是 insert / expire / supersede');
  }
  out.action = action;
  out.date = rec.date ? checkDate(rec.date, 'date') : parts.date;
  const evidence = singleLine(rec.evidence || src.ref || '', 'evidence');
  if (!evidence) throw new Error('长期/专题的记录要有 evidence（依据）或 source.ref');
  out.evidence = evidence;

  if (kind === 'topic') {
    out.topic = checkTopic(rec.topic);
  } else {
    out.section = singleLine(rec.section || '', 'section');
    if (action === 'insert' && !out.section) {
      throw new Error('longterm insert 要写 section（长期记忆里的那一节，比如 我记得的事）');
    }
    if (action === 'insert' && out.section === '已作废') {
      throw new Error('「已作废」是保留章节，新增长期记忆不能写进去；请换一个 section（比如 我记得的事）');
    }
  }

  if (action === 'expire' || action === 'supersede') {
    out.target = singleLine(rec.target || '', 'target');
    if (!out.target) throw new Error('expire / supersede 要写 target（旧条目的 LT 编号或原话片段）');
  }
  const body = String(rec.body || '').trim();
  if (action !== 'expire') {
    if (!body) throw new Error('要写 body');
    out.body = singleLine(body, 'body');
  } else if (body) {
    out.body = singleLine(body, 'body');
  }
  return out;
}

function sourceLabel(source) {
  return SOURCE_LABELS[source.type] + (source.ref ? `（${source.ref}）` : '');
}

function makeCtx(root, now) {
  const files = new Map();
  const originals = new Map();
  const load = (abs) => {
    if (!files.has(abs)) {
      // 只有 ENOENT 才算空文件；其他读取错误直接抛出，整批中止，避免覆盖原文件。
      const text = readTextOrNull(abs);
      files.set(abs, text === null ? '' : text);
      originals.set(abs, text);
    }
    return files.get(abs);
  };
  const set = (abs, text) => {
    if (!files.has(abs)) load(abs);
    files.set(abs, text);
  };
  return { root, now, files, originals, load, set };
}

function joinLines(lines) {
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

function findSection(lines, name) {
  const start = lines.findIndex((l) => l.trim() === `## ${name}`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

function insertUnderSection(lines, name, newLines) {
  const range = findSection(lines, name);
  if (!range) return false;
  let at = range.end;
  while (at > range.start + 1 && lines[at - 1].trim() === '') at--;
  lines.splice(at, 0, ...newLines);
  const after = at + newLines.length;
  if (after < lines.length && lines[after].trim() !== '') lines.splice(after, 0, '');
  return true;
}

function appendToExpired(lines, line) {
  let range = findSection(lines, '已作废');
  if (!range) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '## 已作废', '');
    range = findSection(lines, '已作废');
  }
  let at = range.end;
  while (at > range.start + 1 && lines[at - 1].trim() === '') at--;
  lines.splice(at, 0, line);
}

function parseLongtermLine(line) {
  const m = /^- \[([^\]]*)\]〔(LT-\d{4}-\d{2}-\d{2}#\d+)〕(\d{4}-\d{2}-\d{2})：(.*)$/.exec(String(line).trim());
  if (!m) return null;
  let rest = m[4];
  const evidenceMarker = '｜依据：';
  const idx = rest.lastIndexOf(evidenceMarker);
  const body = idx >= 0 ? rest.slice(0, idx) : rest;
  const evidence = idx >= 0 ? rest.slice(idx + evidenceMarker.length) : '';
  return { source: m[1], id: m[2], date: m[3], body, evidence };
}

function parseTopicLine(line) {
  const s = String(line).trim();
  if (!s.startsWith('- ')) return null;
  const rest = s.slice(2);
  const marker = '｜来源：';
  const idx = rest.indexOf(marker);
  if (idx < 0) return { body: rest, source: '', date: '', evidence: '' };
  const meta = rest.slice(idx + marker.length);
  const parts = meta.split('｜');
  const map = {};
  for (const p of parts) {
    const i = p.indexOf('：');
    if (i > 0) map[p.slice(0, i)] = p.slice(i + 1);
  }
  return { body: rest.slice(0, idx), source: map['来源'] || '', date: map['生效'] || '', evidence: map['依据'] || '' };
}

function parseCorrectionLine(line) {
  const s = String(line).trim();
  if (!s.startsWith('- ')) return null;
  const m = /^关键词：(.*?)｜旧说法：(.*?)｜现行：(.*?)｜证据：(.*?)｜日期：(.*?)(?:｜来源：(.*))?$/.exec(s.slice(2));
  if (!m) return null;
  return { keyword: m[1], old: m[2], current: m[3], evidence: m[4], date: m[5], source: m[6] || '' };
}

function journalBodies(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const bodies = [];
  let cur = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (cur !== null) bodies.push(cur.join('\n').trim());
      cur = [];
      continue;
    }
    if (cur !== null) cur.push(line);
  }
  if (cur !== null) bodies.push(cur.join('\n').trim());
  return bodies;
}

function currentEntries(lines, parser) {
  const expired = findSection(lines, '已作废');
  const inExpired = (i) => Boolean(expired && i >= expired.start && i < expired.end);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('-')) continue;
    if (inExpired(i)) continue;
    const parsed = parser(lines[i]);
    if (parsed) out.push({ index: i, parsed, line: lines[i] });
  }
  return out;
}

function locateEntry(lines, target, parser) {
  const expired = findSection(lines, '已作废');
  const inExpired = (i) => Boolean(expired && i >= expired.start && i < expired.end);
  const t = String(target || '').trim();
  const isId = LT_ID_TARGET.test(t);
  // 只匹配记录正文或完整 LT 编号；来源、依据、日期、模板身份行都不算命中。
  const matchesLine = (line) => {
    if (!line.trim().startsWith('-')) return false;
    const parsed = parser(line);
    if (!parsed) return false;
    if (isId && parsed.id) return parsed.id === t;
    return String(parsed.body || '').includes(t);
  };
  const current = [];
  let expiredHit = false;
  for (let i = 0; i < lines.length; i++) {
    if (!matchesLine(lines[i])) continue;
    if (inExpired(i)) { expiredHit = true; continue; }
    current.push(i);
  }
  if (current.length > 1) {
    const samples = current.slice(0, 3).map((i) => {
      const parsed = parser(lines[i]);
      return `${parsed?.id ? `〔${parsed.id}〕` : ''}${String(lines[i].trim()).slice(0, 72)}`;
    }).join('；');
    throw new Error(`「${t}」同时匹配到 ${current.length} 条现行记录（${samples}），请改用 LT 编号或更完整的片段指定`);
  }
  return { index: current.length ? current[0] : -1, expiredHit };
}

function sectionOf(lines, index) {
  for (let i = index; i >= 0; i--) {
    const m = lines[i].match(/^##\s+(.+)$/);
    if (m) return m[1].trim();
  }
  return '';
}

function nextLtId(text, date) {
  const re = new RegExp(`LT-${date}#(\\d+)`, 'g');
  let max = 0;
  let m;
  while ((m = re.exec(text))) max = Math.max(max, Number(m[1]));
  return `LT-${date}#${String(max + 1).padStart(2, '0')}`;
}

function longtermLine(rec, id) {
  return `- [${sourceLabel(rec.source)}]〔${id}〕${rec.date}：${rec.body}｜依据：${rec.evidence}`;
}

function topicLine(rec) {
  return `- ${rec.body}｜来源：${sourceLabel(rec.source)}｜生效：${rec.date}｜依据：${rec.evidence}`;
}

function applyJournal(rec, ctx) {
  const rel = `memory/journal/${rec.date}.md`;
  const abs = path.join(ctx.root, 'memory', 'journal', `${rec.date}.md`);
  let text = ctx.load(abs);
  if (journalBodies(text).includes(rec.body)) return { action: 'skip', rel, note: '已有同样内容' };
  if (!text.trim()) text = `# ${rec.date}\n`;
  if (!text.endsWith('\n')) text += '\n';
  const meta = sourceLabel(rec.source) + (rec.evidence ? `｜依据：${rec.evidence}` : '');
  text += `\n## ${rec.date} ${rec.time} · ${meta}\n${rec.body}\n`;
  ctx.set(abs, text);
  return { action: 'append', rel, note: `${rec.date} ${rec.time}` };
}

function applyLongterm(rec, ctx) {
  const abs = path.join(ctx.root, LONGTERM_FILE);
  let text = ctx.load(abs);
  if (!text.trim()) text = '# long-term\n';
  const lines = text.replace(/\r\n/g, '\n').split('\n');

  if (rec.action === 'insert') {
    if (rec.section === '已作废') {
      throw new Error('「已作废」是保留章节，新增长期记忆不能写进去；请换一个 section（比如 我记得的事）');
    }
    if (currentEntries(lines, parseLongtermLine).some((e) => e.parsed.body === rec.body)) {
      return { action: 'skip', rel: LONGTERM_FILE, note: '已有同样内容' };
    }
    if (!findSection(lines, rec.section)) throw new Error(`长期记忆里没有「${rec.section}」这一节`);
    const id = nextLtId(lines.join('\n'), rec.date);
    const line = longtermLine(rec, id);
    if (!insertUnderSection(lines, rec.section, [line])) throw new Error(`长期记忆里没有「${rec.section}」这一节`);
    ctx.set(abs, joinLines(lines));
    return { action: 'insert', rel: LONGTERM_FILE, id, note: `${rec.section} · ${id}` };
  }

  const loc = locateEntry(lines, rec.target, parseLongtermLine);
  if (loc.index < 0) {
    if (loc.expiredHit) return { action: 'skip', rel: LONGTERM_FILE, note: '已经作废过了' };
    throw new Error(`没找到要处理的条目：${rec.target}`);
  }
  const oldLine = lines[loc.index];
  const oldSection = sectionOf(lines, loc.index);
  const oldParsed = parseLongtermLine(oldLine);

  if (rec.action === 'supersede') {
    const section = rec.section || oldSection;
    if (!section || section === '已作废') throw new Error('要替换的条目找不到所在章节');
    if (!findSection(lines, section)) throw new Error(`长期记忆里没有「${section}」这一节`);
    if (oldParsed && oldParsed.body === rec.body) {
      return { action: 'skip', rel: LONGTERM_FILE, note: '新旧正文相同，不用替换' };
    }
    const existing = currentEntries(lines, parseLongtermLine)
      .find((e) => e.index !== loc.index && e.parsed.body === rec.body);
    if (existing) {
      // 新正文已经存在：把旧条作废并指向已有条目，不能留着旧条不动。
      lines.splice(loc.index, 1);
      appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜被：已存在条目〔${existing.parsed.id}〕｜依据：${rec.evidence}`);
      ctx.set(abs, joinLines(lines));
      return {
        action: 'supersede',
        rel: LONGTERM_FILE,
        id: existing.parsed.id,
        note: `新正文已存在〔${existing.parsed.id}〕，旧条作废并指向它`,
      };
    }
    // 先分配新编号（此时旧条还在），再动旧条，避免新旧 LT 编号撞车。
    const id = nextLtId(lines.join('\n'), rec.date);
    lines.splice(loc.index, 1);
    insertUnderSection(lines, section, [longtermLine(rec, id)]);
    appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜被：${rec.body.slice(0, 40)}｜依据：${rec.evidence}`);
    ctx.set(abs, joinLines(lines));
    return { action: 'supersede', rel: LONGTERM_FILE, id, note: `${section} · 旧条进了已作废` };
  }

  lines.splice(loc.index, 1);
  appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜依据：${rec.evidence}`);
  ctx.set(abs, joinLines(lines));
  return { action: 'expire', rel: LONGTERM_FILE, note: '移进了已作废' };
}

function applyTopic(rec, ctx) {
  const rel = `${TOPICS_DIR}/${rec.topic}.md`;
  const abs = path.join(ctx.root, 'memory', 'topics', `${rec.topic}.md`);
  let text = ctx.load(abs);
  if (!text.trim()) text = `# ${rec.topic}\n`;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (!findSection(lines, '现行')) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '## 现行', '');
  }

  if (rec.action === 'insert') {
    if (currentEntries(lines, parseTopicLine).some((e) => e.parsed.body === rec.body)) {
      return { action: 'skip', rel, note: '已有同样内容' };
    }
    insertUnderSection(lines, '现行', [topicLine(rec)]);
    ctx.set(abs, joinLines(lines));
    return { action: 'insert', rel, note: '现行' };
  }

  const loc = locateEntry(lines, rec.target, parseTopicLine);
  if (loc.index < 0) {
    if (loc.expiredHit) return { action: 'skip', rel, note: '已经作废过了' };
    throw new Error(`没找到要处理的条目：${rec.target}`);
  }
  const oldLine = lines[loc.index];
  const oldParsed = parseTopicLine(oldLine);

  if (rec.action === 'supersede') {
    if (oldParsed && oldParsed.body === rec.body) {
      return { action: 'skip', rel, note: '新旧正文相同，不用替换' };
    }
    const existing = currentEntries(lines, parseTopicLine)
      .find((e) => e.index !== loc.index && e.parsed.body === rec.body);
    if (existing) {
      lines.splice(loc.index, 1);
      appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜被：已存在条目｜依据：${rec.evidence}`);
      ctx.set(abs, joinLines(lines));
      return {
        action: 'supersede',
        rel,
        note: `新正文已存在（${existing.parsed.source || '已有条目'}），旧条作废并指向它`,
      };
    }
    lines.splice(loc.index, 1);
    insertUnderSection(lines, '现行', [topicLine(rec)]);
    appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜被：${rec.body.slice(0, 40)}｜依据：${rec.evidence}`);
    ctx.set(abs, joinLines(lines));
    return { action: 'supersede', rel, note: '旧条进了已作废' };
  }

  lines.splice(loc.index, 1);
  appendToExpired(lines, `${oldLine}｜作废：${rec.date}｜依据：${rec.evidence}`);
  ctx.set(abs, joinLines(lines));
  return { action: 'expire', rel, note: '移进了已作废' };
}

function applyCorrection(rec, ctx) {
  const abs = path.join(ctx.root, CORRECTIONS_FILE);
  let text = ctx.load(abs);
  if (!text.trim()) text = '# 更正台账\n';
  const line = `- 关键词：${rec.keyword}｜旧说法：${rec.old}｜现行：${rec.current}｜证据：${rec.evidence}｜日期：${rec.date}｜来源：${sourceLabel(rec.source)}`;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const duplicate = lines.some((l) => {
    const p = parseCorrectionLine(l);
    return Boolean(p) && p.keyword === rec.keyword && p.old === rec.old
      && p.current === rec.current && p.evidence === rec.evidence;
  });
  if (duplicate) {
    return { action: 'skip', rel: CORRECTIONS_FILE, note: '已有同样的更正' };
  }
  if (!text.endsWith('\n')) text += '\n';
  text += `${line}\n`;
  ctx.set(abs, text);
  return { action: 'append', rel: CORRECTIONS_FILE, note: '更正台账' };
}

const LOCK_NAME = '.commit.lock';
const WAL_NAME = '.commit-txn.json';

// 锁统一走 lib/lock.js（owner token + 心跳 + 释放核对 owner，与 fish_init/导入/摘要共用）。
function removeOwned(file, options = { force: true }) {
  assertWriteAllowed();
  fs.rmSync(file, options);
}

function safeRel(rel) {
  return typeof rel === 'string' && rel && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
}

// 把流水里缺的记录补上：按“整行”判断（同 txid 多行时不会因为看见 txid 就跳过），
// 崩溃留下的半截行（末尾没有换行）安全丢弃，补完 fsync。
function appendMissingLog(logFile, text) {
  let before = '';
  try {
    before = fs.readFileSync(logFile, 'utf8');
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  let clean = before;
  if (clean && !clean.endsWith('\n')) clean = clean.slice(0, clean.lastIndexOf('\n') + 1);
  const haveLines = clean.split('\n').filter(Boolean);
  const have = new Set(haveLines);
  const txidOf = (line) => {
    try {
      const o = JSON.parse(line);
      return o && typeof o.txid === 'string' ? o.txid : '';
    } catch {
      return '';
    }
  };
  const existingByTxid = new Map();
  for (const line of haveLines) {
    const id = txidOf(line);
    if (id) existingByTxid.set(id, (existingByTxid.get(id) || 0) + 1);
  }
  // M2：同一个 txid 可能对应多条流水。按“该 txid 已落了几行”判断还差几行，
  // 差几行就补几行；旧 WAL 里只有 txid、没有完整记录的，一行已存在就不再重复追加。
  const newLines = String(text).split('\n').filter(Boolean);
  const budget = new Map();
  for (const line of newLines) {
    const id = txidOf(line);
    if (id) budget.set(id, (budget.get(id) || 0) + 1);
  }
  for (const [id, n] of [...budget.entries()]) {
    budget.set(id, Math.max(0, n - (existingByTxid.get(id) || 0)));
  }
  const missing = [];
  for (const line of newLines) {
    if (have.has(line)) continue;
    const id = txidOf(line);
    if (id) {
      const left = budget.get(id) || 0;
      if (left <= 0) continue;
      budget.set(id, left - 1);
    }
    missing.push(line);
  }
  if (clean !== before) {
    // 末尾有半截行（崩溃留下）：丢掉半行再整份原子重写，不会先截断到一半让日志丢失（M3）。
    writeTextAtomic(logFile, clean + (missing.length ? `${missing.join('\n')}\n` : ''));
  } else if (missing.length) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    // 正常追加走 appendFileSync（旧测试和外部行为都认这个入口），补完立刻 fsync。
    assertWriteAllowed();
    fs.appendFileSync(logFile, `${missing.join('\n')}\n`, 'utf8');
    const fd = fs.openSync(logFile, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  return missing.length;
}

// 进程如果在写文件到一半时挂了，下次提交先把 WAL 里那次交换做完（重放是幂等的）。
function pruneBackups(root, keep) {
  try {
    const dir = path.join(root, 'memory', 'backups');
    const names = fs.readdirSync(dir).filter((n) => n.startsWith('commit-')).sort();
    while (names.length > keep) {
      const oldest = names.shift();
      removeOwned(path.join(dir, oldest), { recursive: true, force: true });
    }
  } catch { /* 清理失败不影响本次提交 */ }
}

export function recoverPending(root) {
  const walFile = path.join(root, 'memory', WAL_NAME);
  let raw;
  try {
    raw = fs.readFileSync(walFile, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return '';
    throw e;
  }
  let tx = null;
  try { tx = JSON.parse(raw); } catch { /* 下面按坏记录处理 */ }
  const valid = tx && (tx.version === 1 || tx.version === 2) && Array.isArray(tx.files)
    && tx.files.every((f) => f && safeRel(f.rel) && typeof f.text === 'string');
  if (!valid) {
    const rel = `memory/${WAL_NAME}.corrupt-${shortHash(raw)}.bak`;
    try {
      const bak = path.join(root, rel);
      assertWriteAllowed();
      if (!fs.existsSync(bak)) fs.renameSync(walFile, bak);
      else removeOwned(walFile, { force: true });
    } catch { /* 坏 WAL 留不留都不影响本次新事务 */ }
    return `上次没写完的提交记录坏了，已另存为 ${rel}，这次没有重放`;
  }
  for (const f of tx.files) writeTextAtomic(path.join(root, f.rel), f.text);
  let logDone = false;
  if (tx.log && typeof tx.log === 'object' && safeRel(tx.log.rel) && typeof tx.log.text === 'string' && typeof tx.log.txid === 'string') {
    appendMissingLog(path.join(root, tx.log.rel), tx.log.text);
    logDone = true;
  }
  removeOwned(walFile, { force: true });
  return `上次中断的提交已补齐${logDone ? '（文件和流水都恢复了）' : ''}`;
}

export function commitRecords(root, records, { dryRun = false, now = new Date(), lockTimeoutMs = 5000, lockRetryMs = 40 } = {}) {
  if (!Array.isArray(records) || records.length === 0) throw new Error('records 要是非空数组');
  const errors = [];
  const recs = [];
  records.forEach((r, i) => {
    try {
      recs.push(validateRecord(r, { now }));
    } catch (e) {
      errors.push(`第 ${i + 1} 条：${e.message}`);
    }
  });
  if (errors.length) throw new Error(errors.join('\n'));

  const applyAll = () => {
    const ctx = makeCtx(root, now);
    const actions = [];
    const applyErrors = [];
    recs.forEach((rec, i) => {
      try {
        let a;
        if (rec.kind === 'journal') a = applyJournal(rec, ctx);
        else if (rec.kind === 'longterm') a = applyLongterm(rec, ctx);
        else if (rec.kind === 'topic') a = applyTopic(rec, ctx);
        else a = applyCorrection(rec, ctx);
        actions.push({
          ...a,
          index: i + 1,
          kind: rec.kind,
          body: rec.body || rec.target || rec.keyword || '',
          source: rec.source.type,
          evidence: rec.evidence || '',
        });
      } catch (e) {
        applyErrors.push(`第 ${i + 1} 条：${e.message}`);
      }
    });
    if (applyErrors.length) throw new Error(applyErrors.join('\n'));
    return { ctx, actions };
  };

  const parts = localParts(now);
  const stamp = `${parts.date}-${parts.time.replace(':', '')}-${String(now.getSeconds()).padStart(2, '0')}`;
  let backupRel = null;
  let recoveryNote = '';
  const changed = [];
  let actions = [];

  if (!dryRun) {
    // 先拿锁、恢复 WAL，再读原文件、分配编号、生成变更；整个读改写周期都在锁里。
    try {
      withPondLock(root, () => {
        recoveryNote = recoverPending(root);
        let ctx;
        ({ ctx, actions } = applyAll());
        const pending = [];
        for (const [abs, text] of ctx.files) {
          const before = ctx.originals.get(abs);
          if (before === text) continue;
          pending.push({ abs, before, text, rel: path.relative(root, abs).split(path.sep).join('/') });
        }
        const needsBackup = pending.some((p) => typeof p.before === 'string' && p.before.length > 0);
        let backupRoot = null;
        if (needsBackup) {
          // 同一秒内连着写两次时，备份目录不能互相盖掉。
          let dirName = `commit-${stamp}`;
          let n = 1;
          while (fs.existsSync(path.join(root, 'memory', 'backups', dirName))) {
            n++;
            dirName = `commit-${stamp}-${n}`;
          }
          backupRoot = path.join(root, 'memory', 'backups', dirName);
          backupRel = `memory/backups/${dirName}/`;
        }

        const txid = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        const logLines = actions
          .filter((a) => a.action !== 'skip')
          .map((a) => JSON.stringify({
            at: now.toISOString(),
            txid,
            index: a.index,
            kind: a.kind,
            action: a.action,
            file: a.rel,
            id: a.id || '',
            body: String(a.body || '').slice(0, 80),
            source: a.source,
            evidence: String(a.evidence || '').slice(0, 120),
          }));
        const logFile = path.join(root, 'memory', 'commit-log.jsonl');
        const logPending = logLines.length > 0;
        let logBefore = null;
        if (logPending) {
          try {
            logBefore = readTextOrNull(logFile);
          } catch (error) {
            throw new Error(`提交日志读不了，整批没写：${error.message}`);
          }
        }

        const walFile = path.join(root, 'memory', WAL_NAME);
        let walWritten = false;
        if (pending.length || logPending) {
          // 先写 WAL：之后无论哪一步断电/崩溃，下一次提交都能照它把这次交换补齐。
          writeTextAtomic(walFile, JSON.stringify({
            version: 2,
            txid,
            files: pending.map((p) => ({ rel: p.rel, text: p.text })),
            log: logPending ? { rel: 'memory/commit-log.jsonl', txid, text: `${logLines.join('\n')}\n` } : null,
          }));
          walWritten = true;
        }

        const written = [];
        try {
          for (const item of pending) {
            if (backupRoot && typeof item.before === 'string' && item.before.length > 0) {
              const bFile = path.join(backupRoot, item.rel);
              fs.mkdirSync(path.dirname(bFile), { recursive: true });
              writeTextAtomic(bFile, item.before);
            }
            writeTextAtomic(item.abs, item.text);
            written.push(item);
            changed.push(item.rel);
          }
          if (logPending) {
            appendMissingLog(logFile, `${logLines.join('\n')}\n`);
          }
          if (walWritten) {
            try { removeOwned(walFile, { force: true }); } catch { /* 下次提交重放是幂等的 */ }
          }
        } catch (error) {
          assertWriteAllowed(); // 失锁后不得回滚新持有者的文件，保留 WAL。
          // 写入中途失败：尽量把本次改过的文件、日志恢复原样，再如实报告。
          const rollbackFailed = [];
          if (logPending) {
            try {
              if (typeof logBefore === 'string') writeTextAtomic(logFile, logBefore);
              else if (fs.existsSync(logFile)) removeOwned(logFile, { force: true });
            } catch {
              rollbackFailed.push('memory/commit-log.jsonl');
            }
          }
          for (const item of written.slice().reverse()) {
            try {
              if (typeof item.before === 'string') writeTextAtomic(item.abs, item.before);
              else removeOwned(item.abs, { force: true });
            } catch {
              rollbackFailed.push(item.rel);
            }
          }
          if (walWritten) {
            if (rollbackFailed.length) {
              // 回滚没全成：WAL 必须留着，下次提交才能按它补齐，不能丢。
            } else {
              // 回滚干净了：WAL 要清掉，否则下次会把失败事务又重放回去；
              // 清不掉就改写成空事务，绝不留下会让旧改动复活的 WAL。
              try {
                removeOwned(walFile, { force: true });
              } catch {
                try {
                  writeTextAtomic(walFile, JSON.stringify({ version: 2, txid: 'rollback', files: [], log: null }));
                } catch {
                  rollbackFailed.push(`memory/${WAL_NAME}`);
                }
              }
            }
          }
          const priorNote = recoveryNote ? `（另外：${recoveryNote}）` : '';
          if (!rollbackFailed.length) {
            const rolled = new Error(`写入中途出错，已回滚，一条都没写：${error?.message || error}${priorNote}`);
            rolled.rolledBack = true;
            throw rolled;
          }
          const partial = new Error(
            `写入中途失败，回滚也没全成（${rollbackFailed.join('、')}）。本次已写：${written.map((i) => i.rel).join('、') || '无'}；`
            + `备份在：${backupRel || '（没有旧版本可备份）'}。原因：${error?.message || error}${priorNote}`,
          );
          partial.partial = { written: written.map((i) => i.rel), rollbackFailed, backup: backupRel };
          throw partial;
        }
        // M22：备份只留最近 20 份，老的不无限堆积。
        pruneBackups(root, 20);
      }, { timeoutMs: lockTimeoutMs, retryMs: lockRetryMs });
    } catch (error) {
      if (recoveryNote && error && typeof error === 'object' && !error.rolledBack && !error.partial
        && !String(error.message || '').includes(recoveryNote)) {
        error.message = `${error.message}（另外：${recoveryNote}）`;
      }
      throw error;
    }
  } else {
    ({ actions } = applyAll());
  }

  const changedCount = actions.filter((a) => a.action !== 'skip').length;
  const skipped = actions.length - changedCount;
  const head = dryRun
    ? `试写通过（dry_run，只校验没写文件）：共 ${actions.length} 条`
    : `已经记下 ${changedCount} 条${skipped ? `（跳过 ${skipped} 条重复）` : ''}`;
  const actionLines = actions.map((a, i) => {
    const verb = a.action === 'skip' ? '跳过' : ({ insert: '新增', append: '追加', expire: '作废', supersede: '替换' }[a.action] || a.action);
    return `${i + 1}. ${verb} · ${a.rel}${a.note ? ` · ${a.note}` : ''}`;
  });
  const tail = dryRun
    ? '没问题的话，把 dry_run 去掉再调一次就会写进去。'
    : changed.length
      ? backupRel
        ? `写前备份在 ${backupRel}，流水记在 memory/commit-log.jsonl。`
        : '只新增了文件，没有旧版本可备份；流水记在 memory/commit-log.jsonl。'
      : '没有要写的内容（都是重复），没有改文件。';
  const lines = [head, ...actionLines, tail];
  if (!dryRun && recoveryNote) lines.push(`（${recoveryNote}）`);
  return {
    ok: true,
    dryRun,
    actions,
    written: changed,
    backup: dryRun ? null : backupRel,
    message: lines.join('\n'),
  };
}
