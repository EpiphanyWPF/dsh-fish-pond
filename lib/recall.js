import fs from 'node:fs';
import path from 'node:path';
import { searchDocuments } from './search.js';
import { searchMemoryHybrid } from './vector-search.js';

// Use a positive list. Candidate layers, expired temporary state, backups and
// unrelated Markdown under memory/ are not an automatic source of context.
function recallFiles(root, warn) {
  const files = [];
  for (const dir of ['memory', 'memory/layers', 'memory/topics', 'memory/journal']) {
    const folder = path.join(root, dir);
    try {
      if (!fs.lstatSync(folder).isDirectory()) {
        if (dir === 'memory') return [];
        continue;
      }
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const name = entry.name;
        const file = path.join(folder, name);
        if (!name.endsWith('.md')) continue;
        let stat;
        try { stat = fs.lstatSync(file); } catch (error) {
          if (error.code !== 'ENOENT') warn(error.message);
          continue;
        }
        if (!stat.isFile()) continue;
        if (dir === 'memory' && !['long-term.md', 'decisions.md', 'imported-sessions.md', 'rolling-summary.md'].includes(name)) continue;
        if (dir === 'memory/layers' && !['episodes.md', 'work.md'].includes(name)) continue;
        files.push(dir + '/' + name);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') warn(error.message);
      if (dir === 'memory') return [];
    }
  }
  return files;
}

// Index individual records: matching one line in episodes.md must never
// bring the surrounding unrelated memories into a model request.
function records(rel, text) {
  const docs = [];
  let title = '';
  let expiredAt = 0;
  let decision = '';
  const lines = text.split(/\r?\n/);
  let pendingLayer = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('<!--')) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const depth = heading[1].length;
      if (expiredAt && depth > expiredAt) continue;
      title = heading[2].trim();
      expiredAt = title.includes('已作废') ? depth : 0;
      decision = '';
      continue;
    }
    if (expiredAt || line.includes('｜作废：')) continue;
    if (rel === 'memory/layers/episodes.md' || rel === 'memory/layers/work.md') {
      if (!line.startsWith('- ')) continue;
      pendingLayer = line;
    }
    if (rel === 'memory/decisions.md') {
      if (line.startsWith('- 状态：active｜')) decision = title.replace(/^D-[\w-]+\s*·\s*/, '');
      if (decision && line.startsWith('- 结论：')) {
        docs.push({ title: decision, line: i + 1, body: decision + ' · ' + line.slice(5) });
      }
      continue;
    }
    if (rel === 'memory/rolling-summary.md' && !line.startsWith('- ')) continue;
    const body = (pendingLayer || line).replace(/^[-*]\s+/, '')
      .replace(/^\[[^\]]+\]\[weight=[\d.]+\]\[source=[^\]]+\]\s*/, '')
      .replace(/^\[[^\]]+\]〔LT-[\d-]+#\d+〕[\d-]+：/, '')
      .replace(/｜(?:来源|依据)：.*$/, '').trim();
    if (!body) continue;
    const label = /^(?:episodes|work|long-term|决策记录|现行|我记得的事|我在追的东西)$/i.test(title) ? '' : title;
    docs.push({ title: label, line: i + 1, body });
  }
  return docs;
}

export async function recallMemory(root, query, {
  topK = 5, dataDir = 'dafeiyu', now = Date.now(), warn = () => {}, encoder, timeoutMs = 350,
} = {}) {
  const relevanceQuery = String(query ?? '').trim().slice(0, 800);
  if (!relevanceQuery || topK <= 0) return [];
  const documents = searchDocuments(root, { files: recallFiles(root, warn), parse: records, warn });
  if (!documents.length) return [];
  let result;
  try {
    result = await searchMemoryHybrid(root, relevanceQuery, {
    limit: 50, dataDir, now, documents, encoder, timeoutMs,
    });
  } catch (error) {
    warn(error?.message || String(error));
    return [];
  }
  if (result.warning) warn(result.warning);
  const seen = new Set();
  const selected = [];
  for (const hit of result.hits) {
    const text = hit.snippet.trim();
    const key = text.toLowerCase().replace(/[\s\p{P}]+/gu, '');
    if (!key || seen.has(key) || hit.expired || hit.related) continue;
    seen.add(key);
    selected.push({ text, file: hit.file, line: hit.line, score: hit.fusion ?? hit.score });
    if (selected.length >= topK) break;
  }
  return selected;
}
