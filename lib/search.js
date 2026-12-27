import fs from 'node:fs';
import path from 'node:path';
import { readJsonMaybe, readTextMaybe, readTextOrNull, systemTimeZone } from './util.js';
import { ensureDecisionIndex } from './memory-system.js';

const ROOT_FILES = ['persona.md', 'wake.md', 'thread.md', 'half.md', 'interest.md'];
const MEMORY_DIRS = ['memory/journal', 'memory/topics', 'memory/layers'];
const corpusCache = new Map();
const CORPUS_CACHE_ROOTS = 16;
const AUTO_GENERIC_TERMS = new Set((
  '我 你 您 他 她 它 我们 你们 他们 这个 那个 这些 那些 这里 那里 这样 那样 什么 怎么 为何 是否 ' +
  '的 了 着 过 吗 呢 吧 啊 呀 嘛 哦 唉 是 有 在 就 都 还 又 和 与 跟 对 从 到 把 被 给 为 以 而 ' +
  '并 且 然 如 等 其 此 么 什 谁 哪 个 些 怎 许 能 可 想 要 请 帮 问 告诉 记得 记住 之前 以后 最近 ' +
  '时候 当时 哪次 哪个 一下 一些 一个 一直 现在 然后 因为 所以 但是 不过 以及 关于 有关 可以 ' +
  '事情 东西 内容 方面 相关 记忆 回忆 说过 提过 聊过 主人 鱼窝 插件 对话 上次 前面 那次 ' +
  '你好 哈喽 继续 刚才 今天 昨天 是不是 哪里 怎么样 讲讲 聊聊 说说 那天 之前的 还有 ' +
  '你还 还记得 我想 问问 放在 在哪 那 次 说 说的 给我 查查 看看 帮我 有没有 那个 ' +
  'what how why when where who and the you me we do did remember tell please about that this'
).split(/\s+/u));

// Small, deliberately conservative lexical groups. Terms are expansion hints,
// so they receive less weight than words the user actually typed.
const SYNONYM_GROUPS = [
  ['喜欢', '偏好', '爱好'],
  ['购买', '买', '下单', '购入'],
  ['取消', '撤销', '作废'],
  ['决定', '确定', '定下'],
  ['工作', '上班', '职业'],
  ['家人', '家庭', '亲属'],
  ['朋友', '好友', '友人'],
  ['搬家', '迁居', '搬迁'],
  ['旅行', '旅游', '出游'],
  ['休息', '睡觉', '睡眠'],
  ['生病', '不舒服', '患病'],
  ['开心', '高兴', '愉快'],
  ['难过', '伤心', '低落'],
  ['计划', '打算', '安排'],
  ['价格', '价钱', '费用'],
  ['项目', '工程', '计划'],
  ['安全', '风险', '保护', '隐私'],
  ['焦虑', '担心', '紧张', '不安'],
  ['安心', '放心', '踏实', '安全感'],
  ['陪伴', '在身边', '支持', '陪着'],
  ['得意', '自豪', '骄傲', '满意'],
  ['犹豫', '拿不准', '不确定', '纠结'],
  ['原因', '理由', '依据', '证据'],
  ['改变主意', '改主意', '修正决定', '重新考虑'],
  ['预算', '花费', '成本', '开销'],
  ['目标', '目的', '想达到', '预期'],
  ['记忆', '回忆', '旧事', '经历'],
  ['偏好', '喜好', '习惯', '喜欢'],
  ['限制', '规则', '约定', '要求'],
  ['冲突', '矛盾', '不一致', '相反'],
  ['决定', '决策', '选择', '定下来'],
  ['旅行', '出行', '行程', '旅游'],
  ['饮食', '吃饭', '食物', '口味'],
  ['工作', '项目', '任务', '职责'],
  // 这些是同一概念在记忆问句里常见的具体说法。组保持短小，避免把
  // 一个泛词扩成一大片候选，影响 BM25 的区分度。
  ['水边', '河边', '河畔', '江边', '湖边'],
  ['钥匙', '门钥匙', '开门用的金属物'],
  ['钥匙', '开门', '门锁', '金属物'],
  ['车票', '船票', '交通凭证'],
  ['出门', '出行', '旅行'],
  ['香菜', '芫荽', '调味叶'],
  ['绿色调味叶', '香菜', '芫荽'],
  ['雷雨', '雷声', '轰隆', '打雷'],
  ['办公室', '单位', '公司现场'],
];
const synonymMap = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const previous = synonymMap.get(term) || [];
    synonymMap.set(term, [...new Set([...previous, ...group.filter((candidate) => candidate !== term)])]);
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

function expandTerms(terms) {
  const expanded = new Map(terms);
  for (const [term, weight] of terms) {
    for (const synonym of synonymMap.get(term) || []) {
      const hintWeight = Math.max(0.5, weight * 0.55);
      if (hintWeight > (expanded.get(synonym) || 0)) expanded.set(synonym, hintWeight);
    }
  }
  // 中文问句通常没有空格，一个概念会嵌在整句 token 里（例如“绿色
  // 调味叶”）。识别这种短语时仍使用较低提示权重，避免它压过原词。
  for (const [term, weight] of terms) {
    if ([...term].length < 4) continue;
    for (const [needle, synonyms] of synonymMap) {
      if ([...needle].length < 3 || term === needle || !term.includes(needle)) continue;
      const hintWeight = Math.max(0.5, weight * 0.35);
      for (const synonym of synonyms) {
        if (hintWeight > (expanded.get(synonym) || 0)) expanded.set(synonym, hintWeight);
      }
    }
  }
  return [...expanded.entries()];
}

// Strip conversational phrases *before* generating overlapping Chinese pairs,
// otherwise “你还记得那次…” matches unrelated “你还…” or “得那…”. Keep short
// concepts inside long questions (their original termsOf weight is only 1).
const fillerPhrases = new RegExp([...AUTO_GENERIC_TERMS]
  .filter((term) => /^[\u4e00-\u9fff]{2,}$/.test(term))
  .sort((a, b) => b.length - a.length).join('|'), 'gu');
const weakTopics = new Set(['喜欢', '偏好', '习惯', '项目', '工作', '计划', '决定', '安排', '规则', '约定']);
function recallTerms(query) {
  const words = query.replace(fillerPhrases, ' ').split(/\s+/u).map((word) => {
    const chars = [...word];
    while (chars.length && AUTO_GENERIC_TERMS.has(chars[0])) chars.shift();
    while (chars.length && AUTO_GENERIC_TERMS.has(chars.at(-1))) chars.pop();
    return chars.join('');
  });
  const usable = ([term]) => [...term].length >= 2 && !AUTO_GENERIC_TERMS.has(term);
  const terms = termsOf(words.join(' ')).filter(usable);
  const strong = terms.filter(([term]) => !weakTopics.has(term));
  return expandTerms(strong.length ? strong : terms).filter(usable);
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

function corpusFor(root, scope) {
  const rootPath = path.resolve(root);
  const key = scope ? `recall\0${rootPath}` : rootPath;
  let cache = corpusCache.get(key);
  if (!cache) {
    cache = { files: new Map(), docs: [], dirty: true };
    corpusCache.set(key, cache);
    if (corpusCache.size > CORPUS_CACHE_ROOTS) corpusCache.delete(corpusCache.keys().next().value);
  }
  const active = new Set();
  for (const rel of scope?.files ?? listFiles(rootPath)) {
    const abs = path.join(rootPath, rel);
    let stat, text;
    try {
      stat = scope ? fs.lstatSync(abs) : fs.statSync(abs);
      if (scope && !stat.isFile()) continue;
      const prev = cache.files.get(abs);
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.ctimeMs === stat.ctimeMs && prev.size === stat.size) {
        active.add(abs);
        continue;
      }
      text = scope ? readTextOrNull(abs) : readTextMaybe(abs);
    } catch (error) {
      if (scope && error.code !== 'ENOENT') scope.warn(error.message);
      continue;
    }
    active.add(abs);
    const sections = text?.trim() ? (scope ? scope.parse(rel, text) : splitSections(text)) : [];
    const docs = sections.map((section) => ({
      rel,
      title: section.title,
      titleLower: section.title.toLowerCase(),
      line: section.line,
      body: section.body,
      bodyLower: section.body.toLowerCase(),
      expired: section.title.includes('已作废'),
    }));
    cache.files.set(abs, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, docs });
    cache.dirty = true;
  }
  for (const file of cache.files.keys()) {
    if (!active.has(file)) {
      cache.files.delete(file);
      cache.dirty = true;
    }
  }
  if (cache.dirty) {
    cache.docs = [...cache.files.values()].flatMap((file) => file.docs);
    cache.dirty = false;
  }
  return cache;
}

/** Return the parsed local corpus used by keyword and optional vector search. */
export function searchDocuments(root, scope) {
  return corpusFor(root, scope).docs;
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

export function searchMemory(root, query, { limit = 8, dataDir = 'dafeiyu', now = Date.now(), documents } = {}) {
  const rawQuery = String(query ?? '').trim();
  if (!rawQuery) return { query: '', total: 0, hits: [] };
  // Supplied corpora are scoped by the caller and must stay read-only.
  const supplied = Array.isArray(documents);
  const decisionIndex = supplied ? { warning: '' } : ensureDecisionIndex(root);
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
  const terms = supplied ? recallTerms(q) : expandTerms([...termMap]);
  const phrases = [...new Set([q, rawLower].filter(Boolean))];
  const prefix = String(dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  const fish = readJsonMaybe(path.join(root, 'fish.json'), null);
  const timeZone = fish && typeof fish.timeZone === 'string' && fish.timeZone.trim()
    ? fish.timeZone.trim()
    : systemTimeZone();

  // Reuse parsed sections across searches. corpusFor refreshes files whose
  // modification time or size changed, and drops files that left the corpus.
  const docs = (supplied ? documents : corpusFor(root).docs).map((doc) => ({
    ...doc,
    file: `${prefix}/${doc.rel.split(path.sep).join('/')}`,
  }));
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
      // 标题是这一节的短索引。长文的正文长度不能把标题中的明确命中
      // 压到泛词下面，所以给标题单独一个小的、饱和的加分。
      if (cTitle) {
        const titleSat = Math.min(1, cTitle / 2);
        score += weight * idfOf(term) * titleSat * 1.5;
      }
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

  // A decision can point to related or conflicting decisions. Follow one edge
  // from a directly matched decision so a search can expose its reasoning trail.
  const directlyHitDecisionIds = new Set();
  for (const hit of hits) {
    if (!['memory/decisions.md', 'memory/decisions-archive.md'].includes(hit.rel)) continue;
    const id = /^(D-[\w-]+)\s*·/u.exec(hit.title)?.[1];
    if (id) directlyHitDecisionIds.add(id);
  }
  if (directlyHitDecisionIds.size) {
    const linkedIds = new Set();
    for (const doc of docs) {
      if (!['memory/decisions.md', 'memory/decisions-archive.md'].includes(doc.rel)) continue;
      const id = /^(D-[\w-]+)\s*·/u.exec(doc.title)?.[1];
      if (!id || !directlyHitDecisionIds.has(id)) continue;
      for (const match of doc.body.matchAll(/(?:相关|冲突)：([^\n]+)/gu)) {
        for (const linked of match[1].match(/D-[\w-]+/gu) || []) linkedIds.add(linked);
      }
    }
    for (const doc of docs) {
      if (!['memory/decisions.md', 'memory/decisions-archive.md'].includes(doc.rel)) continue;
      const id = /^(D-[\w-]+)\s*·/u.exec(doc.title)?.[1];
      if (!id || !linkedIds.has(id) || directlyHitDecisionIds.has(id)) continue;
      hits.push({ rel: doc.rel, file: doc.file, title: doc.title, line: doc.line,
        score: 0.01, matched: 0, expired: false, related: true,
        snippet: makeSnippet(doc.body, doc.bodyLower, terms, []) });
    }
  }

  hits.sort((a, b2) => Number(a.expired) - Number(b2.expired)
    || b2.score - a.score || b2.matched - a.matched || a.file.localeCompare(b2.file) || a.line - b2.line);
  // 页聚合（学财报检索的 pagesFromChunkList）：一个文件算一页，同一文件多节命中只留最相关的一节。
  // 合集文件（导入会话、滚动摘要、最近对话、旧便条存档）一节就是一段独立记录，不并。
  const SECTION_PAGED = new Set(['memory/imported-sessions.md', 'memory/rolling-summary.md', 'memory/recent-chat.md', 'memory/wake-archive.md', 'memory/decisions.md', 'memory/decisions-archive.md']);
  const seenPages = new Set();
  const pages = [];
  for (const hit of hits) {
    const key = supplied || SECTION_PAGED.has(hit.rel) ? `${hit.file}:${hit.line}` : hit.file;
    if (seenPages.has(key)) continue;
    seenPages.add(key);
    pages.push(hit);
  }
  const total = pages.length;
  const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 8)));
  return { query: rawQuery, cleanedQuery, total, hits: pages.slice(0, max), warning: decisionIndex.warning };
}

export function formatSearchResult(result, dataDir = 'dafeiyu') {
  if (!result.query) return '给个词再搜。';
  if (!result.total) {
    return [`没找到「${result.query}」。换个近一点的词再搜，或者直接翻 ${dataDir}/memory/ 里的文件。`, result.warning].filter(Boolean).join('\n');
  }
  const lines = [
    `搜「${result.query}」找到 ${result.total} 条（命中 ${result.total} 个文件/分段，每个只展示最佳片段${result.total > result.hits.length ? `；只列前 ${result.hits.length} 条` : ''}）：`,
  ];
  if (result.warning) lines.push(`注意：${result.warning}`);
  result.hits.forEach((hit, i) => {
    lines.push(`${i + 1}. ${hit.file}:${hit.line}${hit.title ? ` · ${hit.semanticOnly ? '语义关联：' : hit.related ? '关联记忆：' : ''}${hit.title}` : ''}`);
    lines.push(`   ${hit.snippet}`);
  });
  return lines.join('\n');
}
