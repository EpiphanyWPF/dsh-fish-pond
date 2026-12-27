import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { searchDocuments, searchMemory } from './search.js';
import { writeTextAtomic } from './util.js';
import { withPondLock } from './lock.js';

const MODEL_ID = 'Xenova/bge-small-zh-v1.5';
// v2 includes the title/body normalization used by chunksFor. Existing caches
// are deliberately invalidated so old vectors cannot be mixed with new ones.
export const MODEL_VERSION = 'bge-small-zh-v1.5-q8-v2';
const VECTOR_FILE = 'memory/vector-index.json';
const CHUNK_SIZE = 700;
const CHUNK_OVERLAP = 80;
const MIN_SCORE = 0.66;
const RRF_K = 60;
let extractorPromise;
let offlineExtractorPromise;
let modulePromise;
let missingOptionalDependency = false;
// 冷却只针对发生超时的鱼窝。一个大鱼窝构建索引时，不能让别的鱼窝也
// 被迫走关键词；同时保留正在进行的构建 Promise，避免超时后重复嵌入。
const semanticCooldowns = new Map();
const vectorBuilds = new Map();

function setSemanticCooldown(rootKey, until) {
  const now = Date.now();
  for (const [key, expiry] of semanticCooldowns) if (expiry <= now) semanticCooldowns.delete(key);
  semanticCooldowns.set(rootKey, until);
}

function digest(text) {
  return createHash('sha256').update(`${MODEL_VERSION}\n${text}`).digest('hex');
}

export function chunksFor(doc) {
  const title = String(doc.title || '').trim();
  const body = String(doc.body || '')
    // search.js 的 section body 会保留 Markdown 标题。标题单独放一次，
    // 避免长文把同一个标题重复计入向量。
    .replace(/^#{1,3}\s+[^\n]*\n?/, '')
    .trim();
  const text = compactEmbeddingText(`${title}\n${body}`);
  if (!text) return [];
  if ([...text].length <= 800) return [{ text, index: 0 }];
  const chars = [...text];
  const out = [];
  for (let start = 0; start < chars.length; start += CHUNK_SIZE - CHUNK_OVERLAP) {
    const body = chars.slice(start, start + CHUNK_SIZE).join('').trim();
    if (body) out.push({ text: body, index: out.length });
    if (start + CHUNK_SIZE >= chars.length) break;
  }
  return out;
}

/**
 * 记忆正文里常见的导入模板或重复段落只保留一份。它只影响派生向量，
 * 原始 Markdown 和关键词索引仍保留全部内容。短句不去重，避免有意的
 * 重复措辞改变检索含义。
 */
function compactEmbeddingText(text) {
  const parts = String(text).split(/(?<=[。！？!?；;\n])/u);
  const seen = new Set();
  const kept = [];
  for (const part of parts) {
    const normalized = part.replace(/\s+/g, ' ').trim();
    if (normalized.length >= 24) {
      if (seen.has(normalized)) continue;
      seen.add(normalized);
    }
    kept.push(part);
  }
  return kept.join('').trim();
}

function loadVectorCache(root) {
  const file = path.join(root, VECTOR_FILE);
  if (!fs.existsSync(file)) return { version: 1, model: MODEL_VERSION, vectors: {} };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version === 1 && data.model === MODEL_VERSION && data.vectors && typeof data.vectors === 'object') return data;
  } catch { /* A derived vector index can be rebuilt from Markdown. */ }
  return { version: 1, model: MODEL_VERSION, vectors: {} };
}

async function getExtractor(offline = false) {
  if (process.env.FISH_POND_SEMANTIC === 'off') throw new Error('语义检索已关闭');
  if (missingOptionalDependency) {
    const error = new Error('本地语义依赖未安装');
    error.code = 'FISH_VECTOR_OPTIONAL_MISSING';
    throw error;
  }
  if (!modulePromise) modulePromise = import('@huggingface/transformers').catch((error) => {
    modulePromise = null;
    missingOptionalDependency = true;
    const missing = new Error('本地语义依赖未安装');
    missing.code = 'FISH_VECTOR_OPTIONAL_MISSING';
    missing.cause = error;
    throw missing;
  });
  const transformers = await modulePromise;
  if (offline) {
    // Never initiate a download from a turn hook or mutate global Transformers settings.
    offlineExtractorPromise ??= transformers.pipeline('feature-extraction', MODEL_ID, {
      dtype: 'q8', local_files_only: true,
    }).catch((error) => {
      offlineExtractorPromise = null;
      throw error;
    });
    return offlineExtractorPromise;
  }
  if (!extractorPromise) {
    extractorPromise = transformers.pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' }).catch((error) => {
      extractorPromise = null;
      throw error;
    });
  }
  return extractorPromise;
}

function tensorRows(output, count) {
  const rows = output?.tolist?.();
  if (Array.isArray(rows) && Array.isArray(rows[0])) return rows;
  if (Array.isArray(rows) && count === 1) return [rows];
  throw new Error('本地嵌入模型返回了无法识别的向量格式');
}

async function embedTexts(texts, query = false, offline = false) {
  if (!texts.length) return [];
  const extractor = await getExtractor(offline);
  const input = texts.map((text) => `${query ? '为这个句子生成表示以用于检索相关文章：' : ''}${[...text].slice(0, 800).join('')}`);
  const output = await extractor(input, {
    pooling: 'mean', normalize: true,
  });
  return tensorRows(output, texts.length).map((row) => Float32Array.from(row));
}

function decodeVector(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length % 4) return null;
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

function encodeVector(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
}

function cosine(left, right) {
  if (!left || !right || left.length !== right.length) return -1;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : -1;
}

function pageKey(hit) {
  return ['memory/imported-sessions.md', 'memory/rolling-summary.md', 'memory/recent-chat.md', 'memory/wake-archive.md', 'memory/decisions.md', 'memory/decisions-archive.md'].includes(hit.rel)
    ? `${hit.rel}:${hit.line}` : hit.rel;
}

function snippet(text, query) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  const lower = body.toLowerCase();
  const terms = [...String(query || '').toLowerCase().matchAll(/[\p{L}\p{N}]{2,}/gu)].map((match) => match[0]);
  const at = terms.map((term) => lower.indexOf(term)).find((index) => index >= 0) ?? 0;
  return `${at > 60 ? '…' : ''}${body.slice(Math.max(0, at - 60), Math.max(0, at - 60) + 220)}${body.length > 220 ? '…' : ''}`;
}

/** Local vector retrieval with an optional lazy BGE backend and a hard wait bound. */
export async function searchMemoryHybrid(root, query, {
  limit = 8, dataDir = 'dafeiyu', now = Date.now(), timeoutMs = 500, documents,
  encoder = Array.isArray(documents) ? offlineEncoder : embedTexts,
} = {}) {
  const rawQuery = String(query ?? '').trim();
  const scoped = Array.isArray(documents);
  const keyOf = scoped ? (hit) => `${hit.rel}:${hit.line}` : pageKey;
  const lexical = searchMemory(root, rawQuery, { limit: 50, dataDir, now, documents });
  const rootKey = (scoped ? 'recall\0' : '') + path.resolve(root);
  const cooldownUntil = semanticCooldowns.get(rootKey) || 0;
  if (!rawQuery || process.env.FISH_POND_SEMANTIC === 'off' || Date.now() < cooldownUntil) {
    return { ...lexical, hits: lexical.hits.slice(0, limit), semantic: false };
  }
  let timer;
  let timedOut = false;
  try {
    const semanticTask = async () => {
      const docs = scoped ? documents : searchDocuments(root);
      const rows = docs.flatMap((doc) => chunksFor(doc).map((chunk) => ({ doc, text: chunk.text, hash: digest(chunk.text) })));
      const cache = scoped
        ? await recallVectors(root, rows, encoder, () => timedOut)
        : await ensureVectors(root, rows, encoder);
      if (timedOut && scoped) return;
      const [queryVector] = await encoder([rawQuery], true);
      const best = new Map();
      for (const row of rows) {
        const score = cosine(queryVector, decodeVector(cache.vectors[row.hash]));
        const adjusted = row.doc.expired ? score * 0.5 : score;
        const key = keyOf(row.doc);
        const previous = best.get(key);
        if (!previous || adjusted > previous.vectorScore) best.set(key, {
          rel: row.doc.rel, file: `${String(dataDir).replace(/\\/g, '/')}/${row.doc.rel}`,
          title: row.doc.title, line: row.doc.line, vectorScore: adjusted,
          score: adjusted, matched: 0, expired: Boolean(row.doc.expired),
          snippet: snippet(scoped && row.doc.body.length > 800 ? row.text : row.doc.body, rawQuery),
        });
      }
      const ranked = [...best.values()]
        .sort((a, b) => b.vectorScore - a.vectorScore || a.file.localeCompare(b.file));
      return {
        ranked,
        accepted: ranked.filter((hit) => hit.vectorScore >= MIN_SCORE),
      };
    };
    const semantic = await Promise.race([
      semanticTask(),
      new Promise((_, reject) => { timer = setTimeout(() => {
        timedOut = true;
        setSemanticCooldown(rootKey, Date.now() + 30_000);
        reject(new Error('语义检索等待超时，已退回本地关键词结果'));
      }, timeoutMs); }),
    ]);
    const fused = new Map();
    lexical.hits.forEach((hit, index) => fused.set(keyOf(hit), { ...hit, fusion: 3 / (RRF_K + index + 1) }));
    const semanticByKey = new Map(semantic.ranked.map((hit) => [keyOf(hit), hit]));
    lexical.hits.forEach((hit, index) => {
      const vectorHit = semanticByKey.get(keyOf(hit));
      if (!vectorHit) return;
      // A below-threshold vector is allowed to reorder an already lexical hit.
      // It cannot create a new result. This uses the semantic signal without
      // weakening MIN_SCORE for unrelated semantic-only candidates.
      const qualityBoost = Math.max(0, vectorHit.vectorScore - 0.45) * 0.05;
      const current = fused.get(keyOf(hit));
      if (current) {
        current.fusion += qualityBoost;
        current.vectorScore = vectorHit.vectorScore;
      }
    });
    semantic.accepted.forEach((hit, index) => {
      const key = keyOf(hit);
      const previous = fused.get(key);
      fused.set(key, previous
        ? { ...previous, fusion: previous.fusion + 1 / (RRF_K + index + 1), vectorScore: hit.vectorScore }
        : { ...hit, fusion: 1 / (RRF_K + index + 1), semanticOnly: true });
    });
    const results = [...fused.values()].sort((a, b) => Number(a.expired) - Number(b.expired) || b.fusion - a.fusion || (b.vectorScore || 0) - (a.vectorScore || 0));
    return { ...lexical, total: results.length, hits: results.slice(0, Math.max(1, limit)), semantic: true };
  } catch (error) {
    return { ...lexical, hits: lexical.hits.slice(0, Math.max(1, limit)), semantic: false,
      warning: [lexical.warning, error?.code === 'FISH_VECTOR_OPTIONAL_MISSING' && !scoped ? '' : (error?.message || String(error))].filter(Boolean).join('；') };
  } finally {
    clearTimeout(timer);
    if (timedOut) setSemanticCooldown(rootKey, Math.max(semanticCooldowns.get(rootKey) || 0, Date.now() + 30_000));
  }
}

function offlineEncoder(texts, query) {
  return embedTexts(texts, query, true);
}

// Auto-injection uses narrower records than fish_search. Reuse any exact BGE
// cache hits, but never persist those records, take a lock or prune the tool's index.
const recallCaches = new Map();
async function recallVectors(root, rows, encoder, stopped) {
  const key = path.resolve(root);
  const cacheable = encoder === offlineEncoder;
  let cache = cacheable && recallCaches.get(key);
  if (!cache) {
    cache = { vectors: {} };
    if (cacheable) {
      const index = path.join(root, VECTOR_FILE);
      if (fs.lstatSync(index, { throwIfNoEntry: false })?.isFile()) cache = loadVectorCache(root);
      if (recallCaches.size >= 4) recallCaches.delete(recallCaches.keys().next().value);
      recallCaches.set(key, cache);
    }
  }
  const byHash = new Map(rows.map((row) => [row.hash, row.text]));
  const pending = [...byHash.keys()].filter((hash) => !cache.vectors[hash]);
  for (let start = 0; start < pending.length && !stopped(); start += 16) {
    const hashes = pending.slice(start, start + 16);
    const vectors = await encoder(hashes.map((hash) => byHash.get(hash)), false);
    if (vectors.length !== hashes.length) throw new Error('本地嵌入模型返回数量不匹配');
    hashes.forEach((hash, i) => { cache.vectors[hash] = encodeVector(Float32Array.from(vectors[i])); });
  }
  return cache;
}

function ensureVectors(root, rows, encoder) {
  const key = path.resolve(root);
  if (vectorBuilds.has(key)) return vectorBuilds.get(key);
  const build = (async () => {
    let cache = loadVectorCache(root);
    const byHash = new Map(rows.map((row) => [row.hash, row.text]));
    const pending = [...byHash.keys()].filter((hash) => !cache.vectors[hash]);
    for (let start = 0; start < pending.length; start += 16) {
      const hashes = pending.slice(start, start + 16);
      const vectors = await encoder(hashes.map((hash) => byHash.get(hash)), false);
      if (vectors.length !== hashes.length) throw new Error('本地嵌入模型返回数量不匹配');
      hashes.forEach((hash, index) => { cache.vectors[hash] = encodeVector(vectors[index]); });
    }
    if (pending.length) {
      cache = withPondLock(root, () => {
        const latest = loadVectorCache(root);
        const active = new Set(byHash.keys());
        for (const hash of Object.keys(latest.vectors)) if (!active.has(hash)) delete latest.vectors[hash];
        Object.assign(latest.vectors, cache.vectors);
        writeTextAtomic(path.join(root, VECTOR_FILE), `${JSON.stringify(latest)}\n`);
        return latest;
      });
    }
    return cache;
  })().finally(() => vectorBuilds.delete(key));
  vectorBuilds.set(key, build);
  return build;
}
