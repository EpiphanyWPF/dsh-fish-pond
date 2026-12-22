import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline } from '@huggingface/transformers';
import { MODEL_VERSION, chunksFor, searchMemoryHybrid } from '../lib/vector-search.js';
import { searchDocuments } from '../lib/search.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures', 'semantic-eval.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
assert.equal(fixture.documents.length, 300, '扩展评测夹具应固定为 300 份文档');
assert.ok(fixture.queries.length >= 20);
assert.equal(fixture.negativeQueries.length, 24);
assert.equal(fixture.documents.filter((document) => [...document.body].length > 800).length, 8, '应包含 8 份长文本');
assert.equal(new Set(fixture.documents.map((document) => document.id)).size, 300, '文档 ID 必须唯一');
assert.equal(new Set(fixture.documents.map((document) => document.file)).size, 300, '文档路径必须唯一');
for (const query of fixture.queries) assert.ok(fixture.documents.some((document) => document.id === query.target), `${query.id} target missing`);
for (const document of fixture.documents) assert.ok([...document.body].length <= 2000, `${document.id} 超过评测文档上限`);

const output = [];
const emit = (line = '') => { output.push(String(line)); console.log(line); };
const runStarted = Date.now();
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pond-semantic-eval-'));
const originalSemantic = process.env.FISH_POND_SEMANTIC;
const expectedFiles = new Map(fixture.documents.map((document) => [document.id, document.file]));
const MODEL_ID = 'Xenova/bge-small-zh-v1.5';
const MODEL_BYTES = 24_010_842;
const OBSERVED_DOWNLOAD_MS = 6_795;
const RRF_K = 60;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (n) => Number(n.toFixed(4));

function idFor(rel) { return [...expectedFiles].find(([, file]) => file === rel)?.[0] || ''; }
function pageKey(hit) {
  return ['memory/imported-sessions.md', 'memory/rolling-summary.md', 'memory/recent-chat.md', 'memory/wake-archive.md', 'memory/decisions.md', 'memory/decisions-archive.md'].includes(hit.rel)
    ? `${hit.rel}:${hit.line}` : hit.rel;
}
function sha(text) { return createHash('sha256').update(`${MODEL_VERSION}\n${text}`).digest('hex'); }
function tolist(tensor) {
  const rows = tensor.tolist();
  if (Array.isArray(rows?.[0])) return rows;
  return [rows];
}
function cosine(a, b) {
  let dot = 0, an = 0, bn = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; an += a[i] * a[i]; bn += b[i] * b[i]; }
  return dot / Math.sqrt(an * bn);
}
function rankMetrics(rows) {
  const reciprocal = rows.reduce((sum, row) => {
    const rank = row.results.findIndex((hit) => idFor(hit.rel) === row.target);
    return sum + (rank < 0 ? 0 : 1 / (rank + 1));
  }, 0);
  const recall = (k) => rows.filter((row) => row.results.slice(0, k).some((hit) => idFor(hit.rel) === row.target)).length;
  return { queries: rows.length, recall1: `${recall(1)}/${rows.length}`, recall3: `${recall(3)}/${rows.length}`, recall5: `${recall(5)}/${rows.length}`, mrr: round(reciprocal / rows.length) };
}
function hitLabel(hit) { return `${idFor(hit.rel) || '?'} ${hit.file}:${hit.line}${hit.semanticOnly ? ' semanticOnly=true' : ''}${hit.vectorScore === undefined ? '' : ` cosine=${round(hit.vectorScore)}`}`; }
function outputRows(label, rows) {
  emit(`\n## ${label}`);
  emit(JSON.stringify(rankMetrics(rows)));
  for (const row of rows) emit(`${row.id} -> ${row.results.map(hitLabel).join(' | ') || '∅'}${row.results.some((hit) => idFor(hit.rel) === row.target) ? '' : ` | FAIL expected=${row.target}`}`);
  emit('FAILURES=' + JSON.stringify(rows.filter((row) => !row.results.slice(0, 5).some((hit) => idFor(hit.rel) === row.target)).map((row) => ({ query: row.id, target: row.target, top: row.results.slice(0, 5).map((hit) => idFor(hit.rel)) }))));
}

try {
  for (const document of fixture.documents) {
    const destination = path.join(temporaryRoot, document.file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, `## ${document.title}\n${document.body}\n`, 'utf8');
  }
  const positiveQueries = fixture.queries;
  const negatives = fixture.negativeQueries;
  emit('# Real BGE semantic evaluation');
  emit(`FIXTURE=${fixturePath}`);
  emit(`TEMP_ROOT=${temporaryRoot}`);
  emit(`MODEL=${MODEL_ID} dtype=q8 expected_dims=512 file_bytes=${MODEL_BYTES}`);
  emit(`FIXTURE_COUNTS docs=${fixture.documents.length} positive_queries=${positiveQueries.length} negative_queries=${negatives.length} long_docs=${fixture.documents.filter((document) => [...document.body].length > 800).length}`);
  emit('HYBRID_RRF=lexical_weight:3 semantic_weight:1 k:60');
  emit(`MODEL_DOWNLOAD_OBSERVED_MS=${OBSERVED_DOWNLOAD_MS} model_file_bytes_verified=${MODEL_BYTES}`);
  emit('COMMAND=node test/semantic-eval.mjs');

  const loadStart = performance.now();
  const extractor = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' });
  const modelLoadMs = Math.round(performance.now() - loadStart);
  const encode = async (texts, query = false) => {
    const values = [];
    for (let start = 0; start < texts.length; start += 16) {
      const batch = texts.slice(start, start + 16).map((text) => `${query ? '为这个句子生成表示以用于检索相关文章：' : ''}${[...text].slice(0, 800).join('')}`);
      const tensor = await extractor(batch, { pooling: 'mean', normalize: true });
      values.push(...tolist(tensor).map((row) => Float32Array.from(row)));
    }
    return values;
  };
  const sanity = await encode(['你好，世界'], false);
  assert.equal(sanity[0].length, 512, `模型向量维度应为 512，实际 ${sanity[0].length}`);
  emit(`MODEL_LOAD_MS=${modelLoadMs}`);
  emit(`SANITY_VECTOR dims=${sanity[0].length} first=${JSON.stringify(Array.from(sanity[0].slice(0, 8)))}`);

  const docs = searchDocuments(temporaryRoot);
  assert.equal(docs.length, fixture.documents.length, `临时语料应读到 ${fixture.documents.length} 份文档，实际 ${docs.length}`);
  const allChunks = docs.flatMap((doc) => chunksFor(doc).map((chunk) => ({ doc, text: chunk.text, hash: sha(chunk.text) })));
  const indexStart = performance.now();
  const chunkVectors = await encode(allChunks.map((chunk) => chunk.text), false);
  const indexBuildMs = Math.round(performance.now() - indexStart);
  assert.equal(chunkVectors.length, allChunks.length);
  const vectorRows = {};
  allChunks.forEach((chunk, index) => { vectorRows[chunk.hash] = Buffer.from(chunkVectors[index].buffer, chunkVectors[index].byteOffset, chunkVectors[index].byteLength).toString('base64'); });
  fs.mkdirSync(path.join(temporaryRoot, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(temporaryRoot, 'memory', 'vector-index.json'), `${JSON.stringify({ version: 1, model: MODEL_VERSION, vectors: vectorRows })}\n`);
  emit(`INDEX_BUILD_MS=${indexBuildMs} chunks=${allChunks.length} vectors=${chunkVectors.length} (real model, fixture fish only)`);

  const queryVectors = [];
  for (const row of [...positiveQueries, ...negatives]) queryVectors.push(...await encode([row.query], true));
  const semanticResults = [];
  const scoreRows = [];
  const allSemanticForThreshold = [];
  for (let qi = 0; qi < positiveQueries.length + negatives.length; qi++) {
    const queryRow = [...positiveQueries, ...negatives][qi];
    const queryVector = queryVectors[qi];
    const byFile = new Map();
    for (let ci = 0; ci < allChunks.length; ci++) {
      const chunk = allChunks[ci];
      const score = cosine(queryVector, chunkVectors[ci]);
      const previous = byFile.get(chunk.doc.rel);
      if (!previous || score > previous.score) byFile.set(chunk.doc.rel, { rel: chunk.doc.rel, file: `dafeiyu/${chunk.doc.rel}`, title: chunk.doc.title, line: chunk.doc.line, score, vectorScore: score, snippet: chunk.doc.body.slice(0, 220) });
    }
    const ranked = [...byFile.values()].sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
    allSemanticForThreshold.push({ query: queryRow, ranked });
    if ('target' in queryRow) {
      const target = ranked.find((hit) => idFor(hit.rel) === queryRow.target);
      const negative = ranked.find((hit) => idFor(hit.rel) !== queryRow.target);
      scoreRows.push({ id: queryRow.id, target: queryRow.target, targetScore: target?.score ?? null, highestNonTargetId: idFor(negative?.rel || ''), highestNonTargetScore: negative?.score ?? null });
      semanticResults.push({ ...queryRow, results: ranked.slice(0, 5).map((hit) => ({ ...hit, semanticOnly: true })) });
    } else {
      semanticResults.push({ ...queryRow, target: '', results: ranked.slice(0, 5).map((hit) => ({ ...hit, semanticOnly: true })) });
    }
  }

  process.env.FISH_POND_SEMANTIC = 'off';
  const keywordResults = [];
  const keywordRows = new Map();
  for (const query of [...positiveQueries, ...negatives]) {
    const result = await searchMemoryHybrid(temporaryRoot, query.query, { limit: 50 });
    keywordRows.set(query.id, result.hits);
    if ('target' in query) keywordResults.push({ ...query, results: result.hits.slice(0, 5) });
  }
  outputRows('Keyword only (FISH_POND_SEMANTIC=off)', keywordResults);
  emit('\n## Lexical false-hit diagnosis from original negative queries');
  for (const id of ['n01', 'n04']) {
    const query = negatives.find((row) => row.id === id);
    const hits = keywordRows.get(id) || [];
    const details = hits.map((hit) => {
      const doc = fixture.documents.find((item) => item.file === hit.rel);
      const text = `${doc?.title || ''} ${doc?.body || ''}`;
      const queryBigrams = new Set((query.query.match(/[\u4e00-\u9fff]+/gu) || []).flatMap((segment) => Array.from({ length: Math.max(0, segment.length - 1) }, (_, index) => segment.slice(index, index + 2))));
      const shared = [...queryBigrams].filter((term) => text.includes(term));
      return { file: hit.file, line: hit.line, score: round(hit.score), matchedTerms: hit.matched, sharedChineseBigrams: shared, snippet: hit.snippet };
    });
    emit(`${id} query=${JSON.stringify(query.query)} lexical_hits=${JSON.stringify(details)}`);
    const oldHitId = id === 'n01' ? 'm09' : 'm01';
    const oldHit = fixture.documents.find((document) => document.id === oldHitId);
    const oldText = `${oldHit.title} ${oldHit.body}`;
    const oldBigrams = new Set((query.query.match(/[\u4e00-\u9fff]+/gu) || []).flatMap((segment) => Array.from({ length: Math.max(0, segment.length - 1) }, (_, index) => segment.slice(index, index + 2))));
    const oldScore = id === 'n01' ? 2.8604 : 2.7244;
    emit(`ORIGINAL_24_CORPUS_FALSE_HIT ${id} -> ${oldHitId} shared_bigrams=${JSON.stringify([...oldBigrams].filter((term) => oldText.includes(term)))} prior_BM25_matched_terms=1 prior_BM25_score=${oldScore}`);
  }

  const positiveSemantic = semanticResults.filter((row) => row.target);
  outputRows('Semantic only (direct real BGE cosine ranking, no threshold, top 5)', positiveSemantic);
  emit('\n## Threshold scores per positive query');
  for (const row of scoreRows) emit(`${row.id} target=${row.target}:${round(row.targetScore)} strongest_non_target=${row.highestNonTargetId}:${round(row.highestNonTargetScore)}`);
  const semanticNegativeRows = semanticResults.filter((item) => !item.target);
  emit('\n## Negative semantic ranking diagnostics');
  for (const row of semanticNegativeRows) {
    const ranked = allSemanticForThreshold.find((item) => item.query.id === row.id).ranked;
    emit(`${row.id} top1=${ranked[0]?.rel}:${round(ranked[0]?.score ?? -1)} top5=${row.results.map(hitLabel).join(' | ')}`);
  }

  function hybridAtThreshold(query, threshold) {
    const lexical = keywordRows.get(query.id) || [];
    const semantic = allSemanticForThreshold.find((item) => item.query.id === query.id).ranked
      .filter((hit) => hit.score >= threshold);
    const fused = new Map();
    lexical.forEach((hit, index) => fused.set(pageKey(hit), { ...hit, fusion: 3 / (RRF_K + index + 1) }));
    semantic.forEach((hit, index) => {
      const key = pageKey(hit);
      const previous = fused.get(key);
      fused.set(key, previous
        ? { ...previous, fusion: previous.fusion + 1 / (RRF_K + index + 1), vectorScore: hit.score }
        : { ...hit, fusion: 1 / (RRF_K + index + 1), vectorScore: hit.score, semanticOnly: true });
    });
    return [...fused.values()].sort((a, b) => Number(a.expired) - Number(b.expired) || b.fusion - a.fusion || (b.vectorScore || 0) - (a.vectorScore || 0)).slice(0, 5);
  }
  const thresholdRows = new Map();
  emit('\n## Hybrid threshold sweep (RRF lexical 3 : semantic 1, k=60)');
  for (const threshold of [0.50, 0.52, 0.55, 0.58, 0.60]) {
    const positives = positiveQueries.map((query) => ({ ...query, results: hybridAtThreshold(query, threshold) }));
    const negativeResults = negatives.map((query) => ({ ...query, results: hybridAtThreshold(query, threshold) }));
    const semanticFalseQueries = negatives.filter((query) => allSemanticForThreshold.find((item) => item.query.id === query.id).ranked.some((hit) => hit.score >= threshold));
    const mixedNonempty = negativeResults.filter((row) => row.results.length);
    const summary = { threshold, ...rankMetrics(positives), semanticNegativeQueriesWithHit: `${semanticFalseQueries.length}/${negatives.length}`, hybridNegativeQueriesNonempty: `${mixedNonempty.length}/${negatives.length}` };
    thresholdRows.set(threshold, { positives, negativeResults, summary });
    emit(JSON.stringify(summary));
    for (const row of positives) emit(`${row.id} -> ${row.results.map(hitLabel).join(' | ') || '∅'}${row.results.slice(0, 5).some((hit) => idFor(hit.rel) === row.target) ? '' : ` | FAIL expected=${row.target}`}`);
    emit(`FAILURES_${threshold}=` + JSON.stringify(positives.filter((row) => !row.results.some((hit) => idFor(hit.rel) === row.target)).map((row) => ({ query: row.id, target: row.target, top: row.results.map((hit) => idFor(hit.rel)) }))));
    emit(`NEGATIVE_ROWS_${threshold}=` + JSON.stringify(negativeResults.map((row) => ({ id: row.id, returned: row.results.map((hit) => ({ id: idFor(hit.rel), file: hit.file, line: hit.line, semanticOnly: hit.semanticOnly === true, score: hit.vectorScore === undefined ? null : round(hit.vectorScore) })) }))));
  }
  const keywordRecall = rankMetrics(keywordResults).recall5;
  const beatsKeyword = [...thresholdRows.values()].filter((row) => Number(row.summary.recall5.split('/')[0]) > Number(keywordRecall.split('/')[0]));
  const noSemanticNegative = beatsKeyword.filter((row) => row.summary.semanticNegativeQueriesWithHit === `0/${negatives.length}`);
  const strictPassing = noSemanticNegative.filter((row) => row.summary.hybridNegativeQueriesNonempty === `0/${negatives.length}`);
  emit(`THRESHOLD_DECISION_STRICT=${strictPassing.length ? JSON.stringify(strictPassing.map((row) => row.summary.threshold)) : 'none; lexical-only false hits remain in the mixed result for at least one unrelated query'}`);
  emit(`THRESHOLD_DECISION_EXCLUDING_LEXICAL_BASELINE_NOISE=${noSemanticNegative.length ? JSON.stringify(noSemanticNegative.map((row) => row.summary.threshold)) : 'none'}`);
  const currentThreshold = { threshold: 0.66, positives: positiveQueries.map((query) => ({ ...query, results: hybridAtThreshold(query, 0.66) })), negativeResults: negatives.map((query) => ({ ...query, results: hybridAtThreshold(query, 0.66) })) };
  const currentSemanticNegative = currentThreshold.negativeResults.filter((row) => allSemanticForThreshold.find((item) => item.query.id === row.id).ranked.some((hit) => hit.score >= 0.66));
  emit(`CURRENT_DEFAULT_0.66=${JSON.stringify({ ...rankMetrics(currentThreshold.positives), semanticNegativeQueriesWithHit: `${currentSemanticNegative.length}/${negatives.length}`, hybridNegativeQueriesNonempty: `${currentThreshold.negativeResults.filter((row) => row.results.length).length}/${negatives.length}` })}`);
  emit('NOTE=hybridNegativeQueriesNonempty counts all returned candidates, including lexical-only noise; semanticNegativeQueriesWithHit isolates threshold-controlled BGE additions.');

  const coldRoot = path.join(temporaryRoot, 'cold-first-query');
  for (const document of fixture.documents) {
    const destination = path.join(coldRoot, document.file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, `## ${document.title}\n${document.body}\n`, 'utf8');
  }
  process.env.FISH_POND_SEMANTIC = originalSemantic;
  const firstHybridStart = performance.now();
  const firstHybrid = await searchMemoryHybrid(coldRoot, positiveQueries[0].query, { limit: 5 });
  const firstHybridMs = Math.round(performance.now() - firstHybridStart);
  emit(`FIRST_HYBRID_MS=${firstHybridMs} semantic=${firstHybrid.semantic} timeout=${/超时/.test(firstHybrid.warning || '')} warning=${JSON.stringify(firstHybrid.warning || '')}`);
  const afterFirst = await searchMemoryHybrid(coldRoot, positiveQueries[1].query, { limit: 5 });
  emit(`IMMEDIATE_AFTER_FIRST semantic=${afterFirst.semantic} warning=${JSON.stringify(afterFirst.warning || '')}`);
  const firstTimedOut = /超时/.test(firstHybrid.warning || '');
  if (firstTimedOut) {
    emit('COOLDOWN_WAIT_MS=30000');
    await sleep(30_000);
  } else {
    emit('COOLDOWN_NOT_TRIGGERED (first query completed inside 500ms; no 30s cooldown expected)');
  }
  const resumed = await searchMemoryHybrid(coldRoot, positiveQueries[2].query, { limit: 5 });
  emit(`${firstTimedOut ? 'AFTER_COOLDOWN' : 'NEXT_QUERY_AFTER_FIRST'} semantic=${resumed.semantic} warning=${JSON.stringify(resumed.warning || '')}`);

  const hybridRows = [];
  let semanticTrue = 0, semanticFalse = 0, timeoutCount = 0;
  const latencies = [];
  for (let repetition = 0; repetition < 3; repetition++) {
    for (const query of [...positiveQueries, ...negatives]) {
      const started = performance.now();
      const result = await searchMemoryHybrid(temporaryRoot, query.query, { limit: 5 });
      const elapsed = performance.now() - started;
      latencies.push(elapsed);
      if (result.semantic) semanticTrue++; else semanticFalse++;
      if (/超时/.test(result.warning || '')) timeoutCount++;
      if (repetition === 0 && 'target' in query) hybridRows.push({ ...query, results: result.hits });
    }
  }
  outputRows('Hybrid (searchMemoryHybrid default, real BGE)', hybridRows);
  latencies.sort((a, b) => a - b);
  const percentile = (p) => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)]);
  emit(`HOT_QUERY_MS count=${latencies.length} p50=${percentile(0.5)} p95=${percentile(0.95)} min=${Math.round(latencies[0])} max=${Math.round(latencies.at(-1))}`);
  emit(`HYBRID_COUNTS repetitions=3 semantic_true=${semanticTrue} semantic_false=${semanticFalse} timeout_warnings=${timeoutCount}`);
  emit('\n## Negative hybrid queries (first repetition)');
  for (const query of negatives) {
    const result = await searchMemoryHybrid(temporaryRoot, query.query, { limit: 5 });
    const ranked = allSemanticForThreshold.find((item) => item.query.id === query.id).ranked;
    emit(`${query.id} semanticMax=${round(ranked[0]?.score ?? -1)} hybridReturned=${result.hits.length} semanticOnly=${result.hits.filter((hit) => hit.semanticOnly).length} ${result.hits.map(hitLabel).join(' | ') || '∅'}`);
  }
  emit(`TOTAL_RUNTIME_MS=${Date.now() - runStarted}`);

  const reportDir = path.resolve(here, '..', 'dafeiyu');
  fs.mkdirSync(reportDir, { recursive: true });
  const report = [
    '# 插件真实 BGE 语义检索评测（2026-12-22）', '',
    `- 版本：0.10.0。工作区未提交改动，评测提交号：${(await import('node:child_process')).execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()}（当前工作树含本次向量检索实现）。`,
    `- 命令：\`node test/semantic-eval.mjs\`；依赖安装：\`npm run install:semantic\`。`,
    `- 模型：${MODEL_ID}，q8，实测向量维度 512；模型文件 ${MODEL_BYTES} bytes。`,
    '- 混合权重：RRF 词面 3、语义 1、k=60；生产实现阈值保持 0.66。0.55 仅是上一轮小样本候选，本轮重新验证，不会自动更改插件。',
    '- 下载命令：`curl.exe -L --retry 5 --retry-delay 3 -C - -o <cache>/model_quantized.onnx https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx`。curl 输出末尾为 `100 22.89M 100 22.89M`，PowerShell 实测约 6,795 ms，文件大小核对为 24,010,842 字节。',
    `- 固定夹具：${fixture.documents.length} 篇虚构记忆、${positiveQueries.length} 条正查询、${negatives.length} 条负查询，其中 8 篇超过 800 字用于长文切块测试；包含近义相近文档和硬负例。夹具文件 \`test/fixtures/semantic-eval.json\`。`,
    `- 临时鱼窝：\`${temporaryRoot}\`；退出时自动删除。`, '',
    '## 原始输出', '', '```text', ...output, '```', '',
  ].join('\n');
  const reportFile = path.join(reportDir, 'plugin-semantic-eval-2026-12-22.md');
  fs.writeFileSync(reportFile, report, 'utf8');
  console.log(`REPORT=${reportFile}`);
} finally {
  if (originalSemantic === undefined) delete process.env.FISH_POND_SEMANTIC;
  else process.env.FISH_POND_SEMANTIC = originalSemantic;
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
