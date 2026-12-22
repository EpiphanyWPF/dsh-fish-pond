// 最近对话留痕 + 滚动摘要 + 临时状态：从本机 DSH 会话记录里读回最近的对话。
// 纯 Node，无外部依赖；写进鱼窝 root/memory/ 下的 recent-chat.md、rolling-summary.md，
// 以及 temp-state.json / temp-state.md。工具调用时现算，不占后台进程。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertWriteAllowed, expiresAtMs, hasZstd, sessionsDirName, shortHash, zstdHint, writeTextAtomic } from './util.js';
import {
  countBadSessionLines,
  decodeSpanBuffer,
  findSessionFile,
  frameSpans,
  groupRounds,
  parseSessionMessages,
  readSessionText,
  readSessionTextResult,
  sessionHeader,
  onlyScheduledMessages,
  sessionPreset,
  SESSION_FILE_NAMES,
} from './session-io.js';
import { withPondLock } from './lock.js';
import { createSessionScope, sessionsRootDir } from './pond-scope.js';

const pad2 = (n) => String(n).padStart(2, '0');
export const DEFAULT_RECENT_ROUNDS = 15;
export const DEFAULT_DIGEST_ROUNDS = 50;
export const TEMP_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_CACHED_ROUNDS = 4000; // 常规缓存上限；单次要更多时会随 want 放宽
const BATCH_FRAMES = 40;
const TEMP_ROUNDS = 12;
const KEYWORD_ROUNDS = 10;
const MAX_SESSIONS_DEFAULT = 100;
const BACKFILL_PER_ROLL = 500;
const MAX_SCAN_PER_SESSION = 3000;

export function fmtClock(ms) {
  const d = new Date(ms || Date.now());
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtDate(ms) {
  const d = new Date(ms || Date.now());
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtDay(ms) {
  const d = new Date(ms || 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function fmtHm(ms) {
  const d = new Date(ms || 0);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
export function clipText(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

const presetCache = new Map();

// 读完整会话文本再取头（M14：头可能跨 zstd 帧，不能只解第一帧）。
// 头里没写预设的老会话返回空串，归属交给 pond-scope 判断（H4）。
function sessionHeaderInfo(file, st) {
  const hit = presetCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let preset = '';
  let id = '';
  let errorText = '';
  let scheduledOnly = false;
  try {
    const raw = readSessionText(file);
    const header = sessionHeader(raw);
    scheduledOnly = onlyScheduledMessages(raw);
    preset = sessionPreset(header);
    id = header && header.id ? String(header.id) : '';
  } catch (error) {
    preset = '';
    id = '';
    errorText = error?.message || String(error);
  }
  const info = { mtimeMs: st.mtimeMs, size: st.size, preset, id, errorText, scheduledOnly };
  presetCache.set(file, info);
  return info;
}

function listSessions(cwd, scope) {
  const dir = path.join(sessionsRootDir(), sessionsDirName(cwd));
  let dirs = [];
  try { dirs = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return { sessions: [], warnings: [] };
    return { sessions: [], warnings: [`DSH 会话目录读不出来（${dir}）：${error?.message || error}`] };
  }
  const wsName = path.basename(dir);
  const out = [];
  const warnings = [];
  for (const entry of dirs) {
    // 真实 DSH 会话目录名是裸 UUID，也兼容旧的 session-* 目录；跳过 mnemon/隐藏目录。
    if (!entry.isDirectory() || entry.name.startsWith('.') || /^mnemon[-_]/i.test(entry.name)) continue;
    const sessionDir = path.join(dir, entry.name);
    const file = findSessionFile(sessionDir);
    if (!file) {
      for (const name of SESSION_FILE_NAMES) {
        try { fs.statSync(path.join(sessionDir, name)); } catch (error) {
          if (error?.code !== 'ENOENT') warnings.push(`会话 ${entry.name} 的 ${name} 无法检查：${error?.message || error}`);
        }
      }
      continue;
    }
    try {
      const st = fs.statSync(file);
      if (!scope || !scope.filterActive) {
        out.push({ id: entry.name, file, mtime: st.mtimeMs, size: st.size });
        continue;
      }
      // 没有 zstd 解压能力时读不了头，先保留这场会话，让上层报 zstd 警告而不是悄悄当成没记录。
      if (/\.zstd$/i.test(file) && !hasZstd()) {
        out.push({ id: entry.name, file, mtime: st.mtimeMs, size: st.size });
        continue;
      }
      const info = sessionHeaderInfo(file, st);
      if (info.scheduledOnly) continue;
      if (info.errorText) warnings.push(`会话 ${entry.name} 的头部读不出来：${info.errorText}`);
      let text = null;
      const verdict = scope.decide({
        wsName,
        dirName: entry.name,
        headerId: info.id,
        headerPreset: info.preset,
        getText: () => {
          if (text === null) {
            try { text = readSessionText(file); } catch { text = ''; }
          }
          return text;
        },
      });
      if (!verdict.include) continue;
      out.push({ id: entry.name, file, mtime: st.mtimeMs, size: st.size });
    } catch (error) {
      warnings.push(`会话 ${entry.name} 的文件信息或归属检查失败：${error?.message || error}`);
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return { sessions: out, warnings };
}

const cache = new Map();

function zstdMissingError() {
  const e = new Error(zstdHint());
  e.code = 'ZSTD_MISSING';
  return e;
}

// 整段解码再整体解析：同一行跨帧、autoTurn 跨批清空的问题都不存在了。
function readSessionRounds(sess, want) {
  const st = fs.statSync(sess.file);
  let hit = cache.get(sess.file);
  if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
    hit = { mtimeMs: st.mtimeMs, size: st.size, rounds: null, complete: false, truncated: false, badLines: 0 };
    cache.set(sess.file, hit);
    if (cache.size > 100) cache.delete(cache.keys().next().value);
  }
  if (hit.rounds && (hit.rounds.length >= want || hit.complete)) {
    const rounds = hit.rounds.slice(-want);
    return {
      rounds,
      truncated: hit.truncated,
      complete: hit.complete && rounds.length === hit.rounds.length,
      badLines: hit.badLines || 0,
    };
  }
  if (/\.zstd$/i.test(sess.file) && !hasZstd()) throw zstdMissingError();

  const finish = (rounds, decodedAll, truncated = false, badLines = 0) => {
    const keep = Math.max(MAX_CACHED_ROUNDS, want);
    hit.rounds = rounds.slice(-keep);
    hit.complete = decodedAll && rounds.length <= keep;
    hit.truncated = truncated === true;
    hit.badLines = badLines || 0;
    const out = hit.rounds.slice(-want);
    return {
      rounds: out,
      truncated: hit.truncated,
      complete: hit.complete && out.length === hit.rounds.length,
      badLines: hit.badLines,
    };
  };

  if (!/\.zstd$/i.test(sess.file)) {
    const read = readSessionTextResult(sess.file);
    const rounds = groupRounds(parseSessionMessages(read.text), st.mtimeMs);
    return finish(rounds, true, read.truncated === true, read.badLines || 0);
  }
  const buf = fs.readFileSync(sess.file);
  let spans = [];
  try { spans = frameSpans(buf); } catch { spans = []; }
  if (!spans.length) {
    const read = readSessionTextResult(sess.file);
    const rounds = groupRounds(parseSessionMessages(read.text), st.mtimeMs);
    return finish(rounds, true, read.truncated === true, read.badLines || 0);
  }
  const truncated = Boolean(spans.truncated);
  let start = spans.length;
  let chunksBuf = [];
  let rounds = [];
  let complete = false;
  let badLines = 0;
  while (start > 0) {
    const next = Math.max(0, start - BATCH_FRAMES);
    // M13/M9：同一批帧先拼 Buffer；跨批也只用 Buffer 拼接后整体解码一次，
    // 这样 UTF-8 字符即使跨帧、跨批也不会被截坏。
    const parts = [];
    for (let k = next; k < start; k++) parts.push(decodeSpanBuffer(buf, spans[k]));
    chunksBuf.unshift(Buffer.concat(parts));
    start = next;
    let combined = Buffer.concat(chunksBuf).toString('utf8');
    if (start > 0) {
      // 帧边界可能把一条 JSON 切两半；从非文件开头读时，第一条不完整就先丢掉。
      const nl = combined.indexOf('\n');
      const first = nl >= 0 ? combined.slice(0, nl) : combined;
      let valid = false;
      try { JSON.parse(first); valid = true; } catch {}
      if (!valid) combined = nl >= 0 ? combined.slice(nl + 1) : '';
    }
    badLines = countBadSessionLines(combined);
    rounds = groupRounds(parseSessionMessages(combined), st.mtimeMs);
    if (start === 0) { complete = true; break; }
    if (rounds.length >= want) break;
  }
  return finish(rounds, complete, truncated, badLines);
}

export function recentChat(root, cwd, { rounds = DEFAULT_RECENT_ROUNDS, digestRounds = DEFAULT_DIGEST_ROUNDS, maxSessions = MAX_SESSIONS_DEFAULT, presetId, includeUnpreset = false } = {}) {
  const totalWant = Math.max(1, rounds) + Math.max(0, digestRounds);
  // H4：归属判断与导入共用 scope；presetId:'' 表示显式关闭过滤（兼容旧调用）。
  const scope = createSessionScope({ root, cwd, presetId, includeUnpreset: includeUnpreset === true });
  const targetPreset = String(scope.targetPreset || '');
  const listed = listSessions(cwd, scope);
  const sessions = listed.sessions;
  const warnings = [...listed.warnings];
  let zstdWarned = false;
  if (!hasZstd()) {
    warnings.push(`${zstdHint()} 最近对话这一轮没读出来（升级 Node 后会自动恢复）。`);
    zstdWarned = true;
  }
  const collectError = (e) => {
    if (e && (e.code === 'ZSTD_MISSING' || /没有 zstd 解压能力/.test(e.message || ''))) {
      if (!zstdWarned) {
        warnings.push(`${zstdHint()} 最近对话这一轮没读出来（升级 Node 后会自动恢复）。`);
        zstdWarned = true;
      }
      return;
    }
    warnings.push(`有一场会话没读出来：${e && e.message ? e.message : e}`);
  };
  if (!sessions.length) {
    scope.flushAdoptions();
    const empty = { rounds: [], older: [], olderLines: [], lastUser: '', lastAssistant: '', sessionCount: 0 };
    if (warnings.length) {
      empty.warnings = warnings;
      empty.warning = warnings.join('；');
    }
    return empty;
  }
  // 多场会话按消息时间归并，不再按文件修改时间把整场会话拼在一起。
  const collected = [];
  const seen = new Set();
  let scanned = 0;
  let truncatedSessions = 0;
  let badLineSessions = 0;
  let badLinesTotal = 0;
  for (const s of sessions) {
    if (scanned >= maxSessions) break;
    if (collected.length) {
      collected.sort((a, b) => a.ms - b.ms);
      if (collected.length > totalWant) collected.splice(0, collected.length - totalWant);
      // 后面会话的最后修改时间比已收集的最早一轮还早，就不可能有更新的消息了。
      if (collected.length >= totalWant && s.mtime < collected[0].ms) break;
    }
    scanned++;
    let rs = [];
    try {
      const read = readSessionRounds(s, totalWant);
      rs = read.rounds;
      if (read.truncated) truncatedSessions++;
      if (read.badLines > 0) { badLineSessions++; badLinesTotal += read.badLines; }
    } catch (e) { collectError(e); continue; }
    for (const r of rs) {
      const key = `${s.id}\u0001${roundId(r, s.id)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({ ...r, _sid: s.id });
    }
  }
  if (truncatedSessions) {
    warnings.push(`有 ${truncatedSessions} 场会话记录末尾不完整（可能被截断），只读了能解析的部分。`);
  }
  if (badLineSessions) {
    warnings.push(`有 ${badLineSessions} 场会话记录里有 ${badLinesTotal} 行读不懂（可能坏了），已跳过这些行。`);
  }
  if (scanned >= maxSessions && scanned < sessions.length) {
    warnings.push(`最近对话扫描达到每次 ${maxSessions} 场的上限，还有 ${sessions.length - scanned} 场未检查；下次刷新会继续按近期会话排序扫描。`);
  }
  collected.sort((a, b) => a.ms - b.ms);
  const all = collected.length > totalWant ? collected.slice(-totalWant) : collected;
  const recent = all.slice(-Math.max(1, rounds));
  const older = all.slice(0, Math.max(0, all.length - recent.length));
  const olderLines = older.map((r) => {
    const a = r.assistant ? clipText(r.assistant, 80) : '（还没回）';
    return `- ${fmtClock(r.ms)} 主人：「${clipText(r.user, 48)}」→ 鱼：「${a}」`;
  });
  const last = recent.length ? recent[recent.length - 1] : null;
  scope.flushAdoptions();
  const out = {
    rounds: recent,
    older,
    olderLines,
    lastUser: last?.user || '',
    lastAssistant: last?.assistant || '',
    sessionCount: scanned,
  };
  if (warnings.length) {
    out.warnings = warnings;
    out.warning = warnings.join('；');
  }
  return out;
}

function writeIfChanged(file, text) {
  let old = '';
  try { old = fs.readFileSync(file, 'utf8'); } catch {}
  if (old === text) return false;
  writeTextAtomic(file, text);
  return true;
}

function formatRecentFile(rounds) {
  const head = [
    '# 最近对话原话（自动滚动保存，最近 ' + rounds.length + ' 轮；别手改）',
    '',
    '从会话记录里原样摘回来的最近几轮，主人和鱼分开写，越往下越新。更早的压在 rolling-summary.md 里。',
  ];
  const body = [];
  for (const r of rounds) {
    body.push(`\n## ${fmtClock(r.ms)} 主人\n${r.user}`);
    if (r.assistant) body.push(`\n## ${fmtClock(r.ms)} 鱼\n${r.assistant}`);
    else body.push('\n（这条还没回完）');
  }
  return head.join('\n') + '\n' + body.join('\n') + '\n';
}

// M8：摘要身份带上会话 ID，不同会话里同一秒同一句话不会互相顶掉。
function roundId(r, sessionId = '') {
  const base = `${Math.round(r.ms || 0)}|${crypto.createHash('sha1').update(String(r.user || '')).digest('hex').slice(0, 10)}`;
  return sessionId ? `${sessionId}|${base}` : base;
}

function mdEntryCount(text) {
  if (!text) return 0;
  return (String(text).match(/^- \d{2}:\d{2} 主人：「/gm) || []).length;
}

function backupCorrupt(file) {
  try {
    // 备份名按内容 hash 固定：同一份损坏文件反复触发时不会越攒越多副本。
    const content = fs.readFileSync(file, 'utf8');
    const dest = `${file}.corrupt-${shortHash(content)}.bak`;
    assertWriteAllowed();
    if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
    return path.relative(path.dirname(path.dirname(file)), dest).split(path.sep).join('/');
  } catch {
    return '';
  }
}

/** 只读检查滚动摘要有没有问题；不备份、不改文件。给 brief / check 提示用。 */
export function digestIssue(root) {
  const dir = path.join(root, 'memory');
  const jsonFile = path.join(dir, 'rolling-summary.json');
  const mdFile = path.join(dir, 'rolling-summary.md');
  let raw;
  try {
    raw = fs.readFileSync(jsonFile, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return `滚动摘要读不出来（memory/rolling-summary.json：${error?.message || error}），这次不会改写摘要。`;
    }
    let md = '';
    try { md = fs.readFileSync(mdFile, 'utf8'); } catch {}
    const n = mdEntryCount(md);
    return n
      ? `memory/rolling-summary.json 不见了，但 rolling-summary.md 里还有 ${n} 轮摘要；摘要暂时停写，请检查 JSON 是否被删或改名。`
      : '';
  }
  let d;
  try {
    d = JSON.parse(raw);
  } catch (error) {
    return `滚动摘要损坏（memory/rolling-summary.json 解析失败：${error?.message || error}）；这次不改写摘要，原文件副本在 memory/ 下的 .corrupt-*.bak。请修复或从备份恢复该 JSON。`;
  }
  if (!d || typeof d !== 'object' || !d.rounds || typeof d.rounds !== 'object' || Array.isArray(d.rounds)) {
    return '滚动摘要格式不对（memory/rolling-summary.json 里没有 rounds 对象），这次不改写摘要。';
  }
  if (Object.keys(d.rounds).length === 0) {
    let md = '';
    try { md = fs.readFileSync(mdFile, 'utf8'); } catch {}
    const n = mdEntryCount(md);
    if (n > 0) {
      return `memory/rolling-summary.json 是空的，但 rolling-summary.md 里还有 ${n} 轮摘要；为免清空旧摘要，这次不改写摘要。`;
    }
  }
  return '';
}

function loadDigest(root) {
  const dir = path.join(root, 'memory');
  const jsonFile = path.join(dir, 'rolling-summary.json');
  const mdFile = path.join(dir, 'rolling-summary.md');
  let raw;
  try {
    raw = fs.readFileSync(jsonFile, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`读取滚动摘要失败（memory/rolling-summary.json）：${error?.message || error}`);
    }
    // JSON 不在：如果 Markdown 里还有真内容，不能当“首次创建”再拿空摘要把它覆盖掉。
    let md = null;
    try { md = fs.readFileSync(mdFile, 'utf8'); } catch (e2) {
      if (e2?.code !== 'ENOENT') throw new Error(`读取滚动摘要失败（memory/rolling-summary.md）：${e2?.message || e2}`);
    }
    const oldCount = mdEntryCount(md);
    if (oldCount > 0) {
      const bak = backupCorrupt(mdFile);
      const err = new Error(
        `memory/rolling-summary.json 不见了，但 rolling-summary.md 里还有 ${oldCount} 轮摘要；`
        + `为免覆盖旧摘要，这次不改写摘要${bak ? `，已保留副本 ${bak}` : ''}。请检查 JSON 是否被删或改名。`,
      );
      err.code = 'ROLLING_SUMMARY_MISSING_JSON';
      throw err;
    }
    // 首次创建（或只有空占位文件）才允许从空摘要开始。
    return { version: 1, rounds: {} };
  }
  let d;
  try {
    d = JSON.parse(raw);
  } catch (error) {
    const bak = backupCorrupt(jsonFile);
    const err = new Error(
      `滚动摘要损坏（memory/rolling-summary.json 解析失败：${error?.message || error}）；`
      + `这次不改写摘要${bak ? `，原文件副本已保留在 ${bak}` : ''}。请修复或从备份恢复该 JSON。`,
    );
    err.code = 'ROLLING_SUMMARY_CORRUPT';
    throw err;
  }
  if (!d || typeof d !== 'object' || !d.rounds || typeof d.rounds !== 'object' || Array.isArray(d.rounds)) {
    const bak = backupCorrupt(jsonFile);
    const err = new Error(
      `滚动摘要格式不对（memory/rolling-summary.json 里没有 rounds 对象）；`
      + `这次不改写摘要${bak ? `，原文件副本已保留在 ${bak}` : ''}。`,
    );
    err.code = 'ROLLING_SUMMARY_INVALID';
    throw err;
  }
  const count = Object.keys(d.rounds).length;
  if (count === 0) {
    let md = null;
    try { md = fs.readFileSync(mdFile, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`读取滚动摘要失败（memory/rolling-summary.md）：${error?.message || error}`);
    }
    const oldCount = mdEntryCount(md);
    if (oldCount > 0) {
      const bak = backupCorrupt(mdFile);
      const err = new Error(
        `memory/rolling-summary.json 是空的，但 rolling-summary.md 里还有 ${oldCount} 轮摘要；`
        + `为免清空旧摘要，这次不改写摘要${bak ? `，已保留副本 ${bak}` : ''}。`,
      );
      err.code = 'ROLLING_SUMMARY_INCONSISTENT';
      throw err;
    }
  }
  return d;
}

function saveDigest(root, data) {
  const file = path.join(root, 'memory', 'rolling-summary.json');
  writeTextAtomic(file, JSON.stringify(data));
}

function formatDigestFile(data) {
  const entries = Object.values(data.rounds).sort((a, b) => (a.ms || 0) - (b.ms || 0));
  const head = [
    '# 滚动会话摘要（自动，一句一轮，按天累计；这不是原话）',
    '',
    '更早的每一次对话压成一句门牌，越往下越新。想细看原话，用 fish_search 或翻 ~/.dsh/sessions 里的会话记录。',
    `（当前累计 ${entries.length} 轮）`,
  ];
  const lines = [];
  let day = '';
  for (const e of entries) {
    const nextDay = fmtDay(e.ms);
    if (nextDay !== day) { day = nextDay; lines.push(`\n## ${day}`); }
    const a = e.a ? `鱼：「${e.a}」` : '鱼：「（还没回）」';
    lines.push(`- ${fmtHm(e.ms)} 主人：「${e.u}」→ ${a}`);
  }
  return head.join('\n') + '\n' + (lines.length ? lines.join('\n') : '（还没有更早的对话）') + '\n';
}

// 早先只存了主人那句、鱼还没回完的占位，后来回复补上了就把 a 补进摘要（M8）。
function placeholderNeedsReply(entry, round) {
  return Boolean(entry && !String(entry.a || '').trim() && round && round.assistant && String(round.assistant).trim());
}

// M8：旧摘要里不带会话身份的条目，只和同一场会话的轮次算匹配，避免两场同时间同句串轮。
function digestEntryFor(data, id, legacy, sid) {
  const direct = data.rounds[id];
  if (direct) return direct;
  const old = data.rounds[legacy];
  if (!old) return null;
  const oldSid = typeof old.sessionId === 'string' ? old.sessionId : '';
  return !oldSid || oldSid === (sid || '') ? old : null;
}

function mergeOlderIntoDigest(root, rounds) {
  const data = loadDigest(root);
  let added = 0;
  let updated = 0;
  for (const r of rounds) {
    const id = r.id || roundId(r, r._sid || '');
    const legacy = roundId(r);
    // 旧摘要里没有会话 ID 的条目也算已存在，但只在同一场会话里才算同一轮（M8）。
    const existing = digestEntryFor(data, id, legacy, r._sid || '');
    if (existing) {
      if (placeholderNeedsReply(existing, r)) {
        existing.a = clipText(r.assistant, 70);
        updated++;
      }
      continue;
    }
    data.rounds[id] = {
      ms: r.ms,
      u: clipText(r.user, 44),
      a: r.assistant ? clipText(r.assistant, 70) : '',
      sessionId: r._sid || '',
    };
    added++;
  }
  const summaryFile = path.join(root, 'memory', 'rolling-summary.md');
  if (!added && !updated) {
    const changed = writeIfChanged(summaryFile, formatDigestFile(data));
    return { added: 0, updated: 0, total: Object.keys(data.rounds).length, changed };
  }
  saveDigest(root, data);
  const changed = writeIfChanged(summaryFile, formatDigestFile(data));
  return { added, updated, total: Object.keys(data.rounds).length, changed };
}

function newestDigestMs(data) {
  let max = 0;
  for (const r of Object.values((data && data.rounds) || {})) {
    const ms = Number(r && r.ms) || 0;
    if (ms > max) max = ms;
  }
  return max;
}

// 补摘要不能只看最近 65 轮：从摘要游标往后把所有还没进摘要的轮次都捞出来。
// M6：单场会话要一直往前读完整场（不再因全局摘要时间提前停止）；
// M7：会话按 id 轮转扫描（游标存 rolling-summary.json 的 backfill.sessionCursor），
// 每次最多扫 maxSessions 场，扫完自动接着下一批，较老的会话不会被永久漏掉。
function collectRoundsAfter(root, cwd, cursorMs, { maxSessions = MAX_SESSIONS_DEFAULT, presetId, includeUnpreset = false, capPerSession = Infinity, sessionCursor = '' } = {}) {
  const scope = createSessionScope({ root, cwd, presetId, includeUnpreset: includeUnpreset === true });
  const listed = listSessions(cwd, scope);
  const sessions = listed.sessions;
  // 固定按 id 排序，游标才不会因为 mtime 变化而乱跳。
  sessions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const warnings = [...listed.warnings];
  let zstdWarned = false;
  let truncatedSessions = 0;
  let badLineSessions = 0;
  let badLinesTotal = 0;
  let cappedSessions = 0;
  const seen = new Set();
  const rounds = [];
  let scanned = 0;
  let startIndex = 0;
  if (sessionCursor) {
    startIndex = sessions.findIndex((s) => s.id > sessionCursor);
    if (startIndex < 0) startIndex = 0;
  }
  let nextSessionCursor = '';
  for (let i = 0; i < sessions.length; i++) {
    if (scanned >= maxSessions) break;
    const s = sessions[(startIndex + i) % sessions.length];
    nextSessionCursor = s.id;
    scanned++;
    let want = 200;
    let rs = [];
    let decodedAll = false;
    let truncated = false;
    let badLines = 0;
    try {
      while (true) {
        const read = readSessionRounds(s, want);
        rs = read.rounds;
        if (read.truncated) truncated = true;
        badLines = read.badLines || 0;
        if (read.complete) { decodedAll = true; break; }
        if (rs.length < want) break;
        if (want >= capPerSession) break;
        want = Math.min(capPerSession, want * 2);
      }
    } catch (e) {
      if (e && (e.code === 'ZSTD_MISSING' || /没有 zstd 解压能力/.test(e.message || ''))) {
        if (!zstdWarned) {
          warnings.push(`${zstdHint()} 更早的对话没补进摘要（升级 Node 后会自动恢复）。`);
          zstdWarned = true;
        }
      } else {
        warnings.push(`有一场会话没读出来：${e && e.message ? e.message : e}`);
      }
      continue;
    }
    if (truncated) truncatedSessions++;
    if (badLines > 0) { badLineSessions++; badLinesTotal += badLines; }
    if (!decodedAll && capPerSession !== Infinity && rs.length >= capPerSession) cappedSessions++;
    for (const r of rs) {
      if (!r) continue;
      const id = roundId(r, s.id);
      const key = `${s.id}\u0001${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rounds.push({ ...r, _id: id, _legacyId: roundId(r), _sid: s.id });
    }
  }
  if (truncatedSessions) {
    warnings.push(`更早的对话里有 ${truncatedSessions} 场会话记录末尾不完整（可能被截断），只读了能解析的部分。`);
  }
  if (badLineSessions) {
    warnings.push(`更早的对话里有 ${badLineSessions} 场会话记录有 ${badLinesTotal} 行读不懂（可能坏了），已跳过这些行。`);
  }
  if (cappedSessions) {
    warnings.push(`有 ${cappedSessions} 场会话太长，只看了最近 ${capPerSession} 轮，更早的还没补进摘要。`);
  }
  const unscannedSessions = Math.max(0, sessions.length - scanned);
  if (unscannedSessions > 0) {
    warnings.push(`还有 ${unscannedSessions} 场较老的会话这次没扫到，下次继续补。`);
  }
  scope.flushAdoptions();
  rounds.sort((a, b) => a.ms - b.ms);
  return { rounds, warnings, sessionCount: scanned, nextSessionCursor, unscannedSessions };
}

export function rollRecentChat(root, cwd, opts = {}) {
  return withPondLock(root, () => rollRecentChatUnlocked(root, cwd, opts));
}

function rollRecentChatUnlocked(root, cwd, opts = {}) {
  const chat = recentChat(root, cwd, opts);
  if (!chat.rounds.length) {
    return {
      ...chat,
      changed: [],
      backlog: 0,
      digestError: '',
      message: '没读到最近的对话记录，先不动文件' + (chat.warning ? `（${chat.warning}）` : ''),
    };
  }
  const changed = [];
  if (writeIfChanged(path.join(root, 'memory', 'recent-chat.md'), formatRecentFile(chat.rounds))) changed.push('memory/recent-chat.md');
  let digestAdded = 0;
  let digestUpdated = 0;
  let digestTotal = 0;
  let backlog = 0;
  let digestError = '';
  let unscannedSessions = 0;
  const extraWarnings = [];
  try {
    const data = loadDigest(root);
    const cursor = newestDigestMs(data);
    const prevSessionCursor = data.backfill && typeof data.backfill.sessionCursor === 'string' ? data.backfill.sessionCursor : '';
    const collected = collectRoundsAfter(root, cwd, cursor, {
      presetId: opts.presetId,
      includeUnpreset: opts.includeUnpreset,
      maxSessions: opts.maxSessions,
      sessionCursor: prevSessionCursor,
    });
    extraWarnings.push(...collected.warnings);
    unscannedSessions = collected.unscannedSessions || 0;
    const recentIds = new Set(chat.rounds.map((r) => roundId(r, r._sid || '')));
    // M8：旧版不带会话身份的 id 只在同一场会话里才算同一轮。
    const recentLegacy = new Map();
    for (const r of chat.rounds) {
      const legacy = roundId(r);
      if (!recentLegacy.has(legacy)) recentLegacy.set(legacy, new Set());
      recentLegacy.get(legacy).add(r._sid || '');
    }
    const isRecent = (id, legacy, sid) => recentIds.has(id) || Boolean(recentLegacy.get(legacy)?.has(sid || ''));
    const findBy = (id, legacy, sid) => digestEntryFor(data, id, legacy, sid);
    const byId = new Map();
    for (const r of collected.rounds) byId.set(r._id, { user: r.user, assistant: r.assistant, ms: r.ms, _sid: r._sid, _legacyId: r._legacyId });
    // older 里若有还没进摘要的（比如摘要游标之后、今天窗口之前的），也一并补上，免得留下空洞。
    // M8：摘要里已有占位（鱼还没回完）而这次有回复的，也放进来补全。
    for (const r of chat.older) {
      const id = roundId(r, r._sid || '');
      const legacy = roundId(r);
      if (byId.has(id)) continue;
      const existing = findBy(id, legacy, r._sid || '');
      if (existing) {
        if (placeholderNeedsReply(existing, r)) {
          byId.set(id, { user: r.user, assistant: r.assistant, ms: r.ms, _sid: r._sid || '', _legacyId: legacy });
        }
      } else if (!isRecent(id, legacy, r._sid || '')) {
        byId.set(id, { user: r.user, assistant: r.assistant, ms: r.ms, _sid: r._sid || '', _legacyId: legacy });
      }
    }
    let candidates = [...byId.entries()]
      .filter(([id, r]) => {
        const legacy = r._legacyId || roundId(r);
        const existing = findBy(id, legacy, r._sid || '');
        if (existing) return placeholderNeedsReply(existing, r);
        return !isRecent(id, legacy, r._sid || '');
      })
      .map(([id, r]) => ({ ...r, id }))
      .sort((a, b) => a.ms - b.ms);
    if (candidates.length > BACKFILL_PER_ROLL) {
      backlog = candidates.length - BACKFILL_PER_ROLL;
      candidates = candidates.slice(0, BACKFILL_PER_ROLL);
    }
    const u = mergeOlderIntoDigest(root, candidates);
    digestAdded = u.added;
    digestUpdated = u.updated || 0;
    digestTotal = u.total;
    if (u.changed) changed.push('memory/rolling-summary.md');
    if (collected.nextSessionCursor && collected.nextSessionCursor !== prevSessionCursor) {
      const fresh = loadDigest(root);
      fresh.backfill = { ...(fresh.backfill || {}), sessionCursor: collected.nextSessionCursor };
      saveDigest(root, fresh);
      if (!changed.includes('memory/rolling-summary.json')) changed.push('memory/rolling-summary.json');
    }
  } catch (e) {
    digestError = (e && e.message) || String(e);
  }
  // 注：mergeOlderIntoDigest 对损坏/缺失的摘要会抛错并且不改文件；这里只把它记进 changed，brief 其余部分照常。
  if (digestError) changed.push('（摘要没写成：' + digestError + '）');
  let what = `最近对话已滚动：${chat.rounds.length} 轮原话；总摘要累计 ${digestTotal} 轮（这次新增 ${digestAdded} 轮${digestUpdated ? `，补全 ${digestUpdated} 轮` : ''}）`;
  if (backlog > 0) what += `；还有 ${backlog} 轮更早的对话排在后面，下次继续补`;
  if (unscannedSessions > 0) what += `；还有 ${unscannedSessions} 场较老的会话排在后面，下次继续扫`;
  const warnings = [...(chat.warnings || []), ...extraWarnings];
  return {
    ...chat,
    warnings,
    warning: warnings.length ? warnings.join('；') : undefined,
    changed,
    backlog,
    digestError,
    digestUpdated,
    message: what + (changed.length ? '（更新了 ' + changed.join('、') + '）' : '（没变化）'),
  };
}

// --- 临时状态：从最近几轮现算，会过期；不是定稿 ---
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const STOP_WORDS = new Set([
  '我们', '你们', '他们', '她们', '咱们', '大家', '自己', '我的', '你的', '他的', '她的',
  '这个', '那个', '这些', '那些', '这样', '那样', '这种', '那种', '这边', '那边', '这里', '那里',
  '什么', '怎么', '怎样', '怎么样', '为什么', '是不是', '哪里', '哪个',
  '可以', '可能', '应该', '已经', '还是', '就是', '然后', '但是', '因为', '所以', '如果', '虽然',
  '而且', '不过', '其实', '真的', '感觉', '觉得', '知道', '不是', '没有', '有点', '一些', '一下',
  '一个', '一样', '时候', '现在', '今天', '明天', '昨天', '刚才', '以前', '后来', '起来', '出来',
  '回来', '进去', '下去', '上来', '部分', '东西', '事情', '意思', '问题', '告诉', '回复', '回答',
  '聊天', '比如', '还有', '只是', '只能', '不能', '不会', '不要', '不用', '需要', '开始', '进行',
  '发现', '看到', '看看', '说说', '主人', '大肥鱼', '迟迟', '我哥', '哥哥', '图片',
  '一次', '两次', '几个', '很多', '好多', '比较', '直接', '目前', '那种',
]);

function keywordTokens(text) {
  const out = [];
  const s = String(text || '').replace(/\s+/g, ' ');
  for (const seg of segmenter.segment(s)) {
    if (!seg.isWordLike) continue;
    const w = seg.segment.toLowerCase().trim();
    if (w.length < 2) continue;
    if (/^\d+$/.test(w)) continue;
    if (!/[\u4e00-\u9fff]/.test(w) && !/^[a-z]/.test(w)) continue;
    if (STOP_WORDS.has(w)) continue;
    out.push(w);
  }
  return out;
}

function extractKeywords(rounds) {
  const score = new Map();
  const count = new Map();
  const n = rounds.length;
  rounds.forEach((r, i) => {
    const rec = n > 1 ? 1 + 0.5 * (i / (n - 1)) : 1;
    const add = (text, weight) => {
      for (const w of keywordTokens(text)) {
        score.set(w, (score.get(w) || 0) + rec * weight);
        count.set(w, (count.get(w) || 0) + 1);
      }
    };
    add(r.user, 1);
    if (r.assistant) add(r.assistant, 0.3);
  });
  return [...score.entries()]
    .filter(([w, s]) => (count.get(w) || 0) >= 2 && s >= 2.2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
    .slice(0, 6)
    .map(([w]) => w);
}

export function computeTempState(root, cwd, { now = Date.now(), rounds = TEMP_ROUNDS, presetId, includeUnpreset = false } = {}) {
  const chat = recentChat(root, cwd, { rounds, digestRounds: 0, presetId, includeUnpreset });
  const rs = chat.rounds || [];
  const last = rs[rs.length - 1];
  if (!last) return null;
  const latestMs = Math.max(...rs.map((r) => r.ms || 0));
  const keywords = extractKeywords(rs.slice(-KEYWORD_ROUNDS));
  const lastUser = clipText(last.user, 120);
  const lastAssistant = clipText(last.assistant || '', 160) || '（还没回）';
  const sourceKey = crypto
    .createHash('sha1')
    .update([Math.round(latestMs), lastUser, lastAssistant, rs.length, keywords.join(',')].join('\u0001'))
    .digest('hex')
    .slice(0, 16);
  return {
    version: 1,
    source: 'chat-roll',
    sourceKey,
    latestMs,
    generatedAt: now,
    expiresAt: latestMs + TEMP_TTL_MS,
    ttlMs: TEMP_TTL_MS,
    rounds: rs.length,
    keywords,
    lastUser,
    lastAssistant,
    recentLines: rs.slice(-5).map((r) => {
      const a = r.assistant ? clipText(r.assistant, 70) : '（还没回）';
      return `- ${fmtClock(r.ms)} 主人：「${clipText(r.user, 70)}」→ 鱼：「${a}」`;
    }),
  };
}

export function formatTempMd(s) {
  const head = [
    '# 临时状态（自动从最近对话重算，会过期；不是定稿）',
    '',
    `生成 ${fmtDate(s.generatedAt)} · 有效到 ${fmtDate(s.expiresAt)}（最后一轮 ${fmtClock(s.latestMs)}；有新对话就重算）`,
  ];
  if (s.keywords && s.keywords.length) head.push(`这几轮反复出现的词：${s.keywords.join(' · ')}`);
  head.push(`最近主人说：「${s.lastUser}」`);
  head.push(`最近鱼说：「${s.lastAssistant}」`);
  head.push('最近几轮：');
  for (const l of s.recentLines || []) head.push(l);
  return head.join('\n') + '\n';
}

export function tempStateLines(s, { full = false } = {}) {
  if (!s) return [];
  const lines = [
    `生成 ${fmtDate(s.generatedAt)} · 有效到 ${fmtDate(s.expiresAt)}（最后一轮 ${fmtClock(s.latestMs)}；一有新对话就重算）`,
  ];
  if (s.keywords && s.keywords.length) lines.push(`这几轮反复出现的词：${s.keywords.join(' · ')}`);
  lines.push(`最近主人说：「${s.lastUser}」`);
  lines.push(`最近鱼说：「${s.lastAssistant}」`);
  if (full) for (const l of s.recentLines || []) lines.push(l);
  return lines;
}

function readTempJson(root) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(root, 'memory', 'temp-state.json'), 'utf8'));
    if (d && typeof d === 'object') return d;
  } catch {}
  return null;
}

export function refreshTempState(root, cwd, opts = {}) {
  return withPondLock(root, () => refreshTempStateUnlocked(root, cwd, opts));
}

function refreshTempStateUnlocked(root, cwd, { now = Date.now(), rounds = TEMP_ROUNDS, presetId, includeUnpreset = false } = {}) {
  const fresh = computeTempState(root, cwd, { now, rounds, presetId, includeUnpreset });
  if (!fresh) return { state: null, changed: false, active: false };
  const old = readTempJson(root);
  if (old && old.sourceKey === fresh.sourceKey) {
    // JSON 和 Markdown 是两份文件，同一份来源也要互相校对：Markdown 丢了或旧了，按 JSON 写回来。
    const changedJson = writeIfChanged(path.join(root, 'memory', 'temp-state.json'), JSON.stringify(old, null, 2) + '\n');
    const changedMd = writeIfChanged(path.join(root, 'memory', 'temp-state.md'), formatTempMd(old));
    return { state: old, changed: changedJson || changedMd, active: now < expiresAtMs(old.expiresAt) };
  }
  const changedJson = writeIfChanged(path.join(root, 'memory', 'temp-state.json'), JSON.stringify(fresh, null, 2) + '\n');
  const changedMd = writeIfChanged(path.join(root, 'memory', 'temp-state.md'), formatTempMd(fresh));
  return { state: fresh, changed: changedJson || changedMd, active: now < expiresAtMs(fresh.expiresAt) };
}

export function readTempState(root, { now = Date.now() } = {}) {
  const state = readTempJson(root);
  return { state, active: !!state && now < expiresAtMs(state.expiresAt) };
}
