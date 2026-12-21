import fs from 'node:fs';
import path from 'node:path';
import { readJsonMaybe, systemTimeZone } from './util.js';

const ROOT_FILES = ['persona.md', 'wake.md', 'thread.md', 'half.md', 'interest.md'];
const MEMORY_DIRS = ['memory/journal', 'memory/topics'];

function readTextMaybe(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function tempStateActive(root) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(root, 'memory', 'temp-state.json'), 'utf8'));
    return Boolean(d && Number.isFinite(Number(d.expiresAt)) && Date.now() < Number(d.expiresAt));
  } catch {
    return false;
  }
}

function listFiles(root) {
  const out = [];
  for (const rel of ROOT_FILES) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) out.push(rel);
  }
  const memDir = path.join(root, 'memory');
  try {
    for (const name of fs.readdirSync(memDir)) {
      // M18：过期的临时状态不再参与搜索，免得旧话题被当成现在的事。
      if (name === 'temp-state.md' && !tempStateActive(root)) continue;
      // H2：强制重导的旧版备份不是正常记忆；新备份已移到 memory/backups/，这里也挡住旧位置的。
      if (/^imported-sessions\.force-bak-/.test(name)) continue;
      if (name.endsWith('.md')) out.push(`memory/${name}`);
    }
  } catch {
    // 还没建窝时没有 memory 目录。
  }
  for (const dir of MEMORY_DIRS) {
    const absDir = path.join(root, dir);
    let names = [];
    try {
      names = fs.readdirSync(absDir).filter((n) => n.endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const name of names) out.push(`${dir}/${name}`);
  }
  return out;
}

function splitSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let cur = null;
  const push = () => {
    if (!cur) return;
    // L4：导入进度标记是机器噪声，不进索引/摘要；否则搜 key、cursor 之类会命中它们。
    const body = cur.lines.join('\n').replace(/<!--\s*fish-import:[\s\S]*?-->\n?/g, '').trim();
    if (body) sections.push({ title: cur.title, line: cur.line, body });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{1,3}\s+/.test(line)) {
      push();
      cur = { title: line.replace(/^#+\s*/, '').trim(), line: i + 1, lines: [line] };
    } else {
      if (!cur) cur = { title: '', line: 1, lines: [] };
      cur.lines.push(line);
    }
  }
  push();
  return sections;
}

function termsOf(query) {
  const q = String(query || '').toLowerCase().trim();
  const map = new Map();
  const add = (term, weight) => {
    if (!term) return;
    const prev = map.get(term) || 0;
    if (weight > prev) map.set(term, weight);
  };
  // 版本号（0.5.0）要整体当词，不能按句点拆成 0/5/0 这种单字噪声。
  const versions = q.match(/\d+(?:\.\d+)+/g) || [];
  for (const v of versions) add(v, 4);
  const rest = versions.length ? q.replace(/\d+(?:\.\d+)+/g, ' ') : q;
  const tokens = rest.split(/[\s,，。.!！?？、;；:：'"“”‘’()（）\[\]【】]+/).filter(Boolean);
  for (const token of tokens) {
    // 按 Unicode 码点算字数：emoji / 扩展汉字在 UTF-16 里是两个单位，不能当“两个字”的词。
    const tokenLen = [...token].length;
    add(token, tokenLen >= 2 ? Math.min(4, tokenLen) : 1);
    for (const seg of token.match(/[\u4e00-\u9fff]+/g) || []) {
      for (let i = 0; i + 1 < seg.length; i++) add(seg.slice(i, i + 2), 1);
    }
    for (const seg of token.match(/[a-z0-9]+/g) || []) {
      const segLen = [...seg].length;
      if (segLen >= 2) add(seg, Math.min(3, segLen / 2));
    }
  }
  return [...map.entries()];
}

// 查询清洗（学财报检索 idf_page_meta 的 stripReportMeta，但只洗问句两头，不动词中间）：
// 「请问……」「……吗」「……是多少」这些问句词不是要找的词，先去两头的；专名、原话、
// 版本号（「十万个为什么」「的士司机」「0.5.0」）不动。洗空了就退回原查询。
const Q_PREFIX = /^(请问|想知道|告诉我|帮我查一下|查一下|搜一下|找一下|还记得|记不记得|什么时候)/;
const Q_SUFFIX = /(吗|呢|吧|啊|呀|是多少|多少|是什么|(?<!为)什么|有没有|是不是)$/;
function cleanQuery(raw) {
  const original = String(raw ?? '').trim();
  if (!original) return '';
  let out = original;
  for (let i = 0; i < 4; i++) {
    const before = out;
    out = out
      .replace(/[，。！？、；：,!?;:()（）\[\]【】“”"'‘’]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(Q_PREFIX, '')
      .trim()
      .replace(Q_SUFFIX, '')
      .trim();
    if (out === before) break;
  }
  const core = [...out].filter((ch) => !/[\s\p{P}\p{S}]/u.test(ch)).length;
  // M21：清洗后只剩一个字（网吧→网、天啊→天）会扩出一堆噪声，宁可退回原查询。
  return core >= 2 ? out : original;
}

function countOccurrences(hay, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = hay.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

function makeSnippet(body, bodyLower, terms, phrases = []) {
  let pos = -1;
  let phraseLen = 0;
  // 先找完整短语（清洗后的查询或原查询），取最长的；没有短语命中再按词权重挑最高的词。
  for (const phrase of phrases) {
    if (!phrase) continue;
    const i = bodyLower.indexOf(phrase);
    if (i === -1) continue;
    if (phrase.length > phraseLen || (phrase.length === phraseLen && (pos === -1 || i < pos))) {
      pos = i;
      phraseLen = phrase.length;
    }
  }
  if (pos < 0) {
    let bestWeight = -1;
    for (const [term, weight] of terms) {
      const i = bodyLower.indexOf(term);
      if (i === -1) continue;
      if (weight > bestWeight || (weight === bestWeight && (pos === -1 || i < pos))) {
        bestWeight = weight;
        pos = i;
      }
    }
  }
  if (pos < 0) pos = 0;
  const start = Math.max(0, pos - 60);
  const end = Math.min(body.length, pos + 110);
  let snippet = body.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < body.length) snippet = `${snippet}…`;
  return snippet;
}

function localDateKey(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms));
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const key = `${get('year')}-${get('month')}-${get('day')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
  } catch {
    return null;
  }
}

function dayNumber(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  if (!y || !m || !d) return NaN;
  return Date.UTC(y, m - 1, d) / 86400000;
}

function recencyFactor(file, title, now, timeZone) {
  const m = String(file).match(/(\d{4}-\d{2}-\d{2})/) || String(title).match(/(\d{4}-\d{2}-\d{2})/);
  if (!m) return 1;
  // “今天”按鱼的时区算，再和记录上的日历日相减；不再固定写死 +08:00。
  const todayKey = localDateKey(Number(now), timeZone);
  let ageDays = NaN;
  if (todayKey) ageDays = Math.max(0, dayNumber(todayKey) - dayNumber(m[1]));
  if (!Number.isFinite(ageDays)) {
    const t = Date.parse(`${m[1]}T12:00:00Z`);
    if (!Number.isFinite(t)) return 1;
    ageDays = Math.max(0, (Number(now) - t) / 86400000);
  }
  return 1 + 0.12 * Math.exp(-ageDays / 45);
}

export function searchMemory(root, query, { limit = 8, dataDir = 'dafeiyu', now = Date.now() } = {}) {
  const rawQuery = String(query ?? '').trim();
  if (!rawQuery) return { query: '', total: 0, hits: [] };
  const cleanedQuery = cleanQuery(rawQuery);
  const q = cleanedQuery.toLowerCase();
  const rawLower = rawQuery.toLowerCase();
  // 清洗后的查询和原始查询都作为匹配依据：清洗掉的问句尾巴/标点如果原话里真有，
  // 原始完整短语仍能命中（且词权重更高）；原查询独有的词条降权参与打分。
  const termMap = new Map(termsOf(cleanedQuery));
  if (rawLower !== q) {
    for (const [term, weight] of termsOf(rawQuery)) {
      if (!termMap.has(term)) termMap.set(term, Math.max(0.5, weight * 0.5));
    }
  }
  const terms = [...termMap.entries()];
  const phrases = [...new Set([q, rawLower].filter(Boolean))];
  const prefix = String(dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  const fish = readJsonMaybe(path.join(root, 'fish.json'), null);
  const timeZone = fish && typeof fish.timeZone === 'string' && fish.timeZone.trim()
    ? fish.timeZone.trim()
    : systemTimeZone();

  // 先把所有分节读出来：算文档频率（df）和平均长度，给 IDF+BM25 用。
  const docs = [];
  for (const rel of listFiles(root)) {
    const text = readTextMaybe(path.join(root, rel));
    if (!text.trim()) continue;
    for (const section of splitSections(text)) {
      docs.push({
        rel,
        file: `${prefix}/${rel.split(path.sep).join('/')}`,
        title: section.title,
        titleLower: section.title.toLowerCase(),
        line: section.line,
        body: section.body,
        bodyLower: section.body.toLowerCase(),
        expired: section.title.includes('已作废'),
      });
    }
  }
  const N = docs.length || 1;
  let totalLen = 0;
  const df = new Map();
  for (const doc of docs) {
    totalLen += doc.body.length;
    for (const [term, weight] of terms) {
      if (doc.bodyLower.includes(term) || doc.titleLower.includes(term)) {
        df.set(term, (df.get(term) || 0) + 1);
      }
    }
  }
  const avgdl = totalLen / N || 1;
  const k1 = 1.2;
  const b = 0.75;
  const idfOf = (term) => Math.log(1 + (N - (df.get(term) || 0) + 0.5) / ((df.get(term) || 0) + 0.5));
  let idfSum = 0;
  for (const [term] of terms) idfSum += idfOf(term);
  const avgIdf = idfSum / Math.max(1, terms.length);

  const hits = [];
  for (const doc of docs) {
    const dl = doc.body.length || 1;
    let score = 0;
    let matched = 0;
    for (const [term, weight] of terms) {
      const cBody = Math.min(200, countOccurrences(doc.bodyLower, term));
      const cTitle = countOccurrences(doc.titleLower, term);
      const c = cBody + cTitle * 2;
      if (!c) continue;
      matched++;
      // 少见词更值钱（idf），长节里堆次数会饱和（BM25）。
      const sat = (c * (k1 + 1)) / (c + k1 * (1 - b + b * dl / avgdl));
      score += weight * idfOf(term) * sat;
    }
    if (!score) continue;
    for (const phrase of phrases) {
      if (doc.bodyLower.includes(phrase)) score += 6 * avgIdf;
      if (doc.titleLower.includes(phrase)) score += 12 * avgIdf;
    }
    // 已作废的旧说法还能搜到，但降权，排序时永远排在现行条目后面。
    if (doc.expired) score *= 0.5;
    score *= recencyFactor(doc.file, doc.title, now, timeZone);
    hits.push({
      rel: doc.rel,
      file: doc.file,
      title: doc.title,
      line: doc.line,
      score,
      matched,
      expired: doc.expired,
      snippet: makeSnippet(doc.body, doc.bodyLower, terms, phrases),
    });
  }

  hits.sort((a, b2) => Number(a.expired) - Number(b2.expired)
    || b2.score - a.score || b2.matched - a.matched || a.file.localeCompare(b2.file) || a.line - b2.line);
  // 页聚合（学财报检索的 pagesFromChunkList）：一个文件算一页，同一文件多节命中只留最相关的一节。
  // 合集文件（导入会话、滚动摘要、最近对话、旧便条存档）一节就是一段独立记录，不并。
  const SECTION_PAGED = new Set(['memory/imported-sessions.md', 'memory/rolling-summary.md', 'memory/recent-chat.md', 'memory/wake-archive.md']);
  const seenPages = new Set();
  const pages = [];
  for (const hit of hits) {
    const key = SECTION_PAGED.has(hit.rel) ? `${hit.file}:${hit.line}` : hit.file;
    if (seenPages.has(key)) continue;
    seenPages.add(key);
    pages.push(hit);
  }
  const total = pages.length;
  const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 8)));
  return { query: rawQuery, cleanedQuery, total, hits: pages.slice(0, max) };
}

export function formatSearchResult(result, dataDir = 'dafeiyu') {
  if (!result.query) return '给个词再搜。';
  if (!result.total) {
    return `没找到「${result.query}」。换个近一点的词再搜，或者直接翻 ${dataDir}/memory/ 里的文件。`;
  }
  const lines = [
    `搜「${result.query}」找到 ${result.total} 条（命中 ${result.total} 个文件/分段，每个只展示最佳片段${result.total > result.hits.length ? `；只列前 ${result.hits.length} 条` : ''}）：`,
  ];
  result.hits.forEach((hit, i) => {
    lines.push(`${i + 1}. ${hit.file}:${hit.line}${hit.title ? ` · ${hit.title}` : ''}`);
    lines.push(`   ${hit.snippet}`);
  });
  return lines.join('\n');
}
