import fs from 'node:fs';
import path from 'node:path';
import {
  assertWriteAllowed,
  dshHomeDir,
  hasZstd,
  localParts,
  readJsonMaybe,
  sessionsDirName,
  writeTextAtomic,
  zstdHint,
} from './util.js';
import {
  SESSION_FILE_NAMES,
  parseSessionMessages,
  readSessionTextResult,
  sessionHeader,
  onlyScheduledMessages,
  sessionPreset,
} from './session-io.js';
import { withPondLock } from './lock.js';
import { createSessionScope, decodeSessionsDirName } from './pond-scope.js';

const TARGET_REL = 'memory/imported-sessions.md';
const MANIFEST_NAME = '.imported-sessions.json';
const MAX_MESSAGE_CHARS = 1200;
const MAX_MESSAGES_PER_BLOCK = 80;
const MAX_BLOCK_CHARS = 14000;
const MAX_SESSIONS_DEFAULT = 20;
const MAX_SCAN_DEFAULT = 2000;
const MARKER_RE = /^<!-- fish-import: (.+) -->$/gm;

export function defaultDshHome() {
  return dshHomeDir();
}

function discoverSessions(dshHome, { workspaceCwd, workspace, allWorkspaces = false } = {}) {
  const base = path.join(dshHome, 'sessions');
  const sessions = [];
  const errors = [];
  let workspaces = [];
  try {
    workspaces = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch (e) {
    errors.push(`会话目录读不出来：${e && e.message ? e.message : e}`);
    return { base, sessions, errors };
  }
  // 默认只看当前工作区的会话；跨工作区必须传 allWorkspaces:true 或显式 workspace。
  const targetWorkspace = workspace || workspaceCwd || process.cwd();
  const wantedDir = sessionsDirName(targetWorkspace);
  // Windows 工作区目录名大小写不敏感（H5-A-R）：比对时统一小写。
  const sameWsName = (a, b) => a === b || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase());
  const scoped = workspaces.filter((ws) => allWorkspaces || sameWsName(ws.name, wantedDir));
  for (const ws of scoped) {
    const wsPath = path.join(base, ws.name);
    let entries = [];
    try {
      entries = fs.readdirSync(wsPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch (e) {
      errors.push(`会话工作区 ${ws.name} 读不出来：${e && e.message ? e.message : e}`);
      continue;
    }
    for (const entry of entries) {
      if (/^mnemon[-_]/.test(entry.name)) continue; // Mnemon 内部整理/评审会话，不是人跟鱼的聊天
      const dir = path.join(wsPath, entry.name);
      let file = '';
      let st = null;
      for (const name of SESSION_FILE_NAMES) {
        const p = path.join(dir, name);
        try {
          const sst = fs.statSync(p);
          if (sst.isFile()) {
            file = p;
            st = sst;
            break;
          }
        } catch (e) {
          // M16：要区分「这个文件名不存在」和「访问不了」。后者要记进错误，
          // 否则 force 重导保护会被直接绕过，把不完整的历史当成全量替换掉。
          // 即使后面低优先级格式能读出来，前面高优先级格式的读取错误也要保留在 errors 里（M16-R）。
          if (e && e.code === 'ENOENT') continue;
          errors.push(`旧会话 ${entry.name} 的 ${name} 状态读不出来：${e && e.message ? e.message : e}`);
        }
      }
      if (!file) continue;
      sessions.push({
        key: `${ws.name}/${entry.name}`,
        short: entry.name.replace(/^session-/, '').slice(0, 8),
        file,
        mtimeMs: st.mtimeMs,
      });
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { base, sessions, scope: allWorkspaces ? 'all' : wantedDir, errors };
}

function messageRows(raw, maxChars = MAX_MESSAGE_CHARS) {
  const rows = [];
  for (const m of parseSessionMessages(raw)) {
    if (!Number.isFinite(m.ms)) continue;
    const who = m.role === 'user' ? '主人' : '鱼';
    let text = String(m.text || '').replace(/\r\n/g, '\n').trim();
    if (!text) continue;
    const truncated = Boolean(maxChars && text.length > maxChars);
    if (truncated) text = `${text.slice(0, maxChars).trimEnd()}…`;
    rows.push({ ms: m.ms, who, text, truncated });
  }
  return rows;
}

// 这是导入保护用的稳定消息身份。它不依赖数组下标，源会话前面新增消息时
// 不会把整场历史误判成另一批。相同分钟内的重复消息再用出现序号区分。
function messageKeys(rows) {
  const counts = new Map();
  return rows.map((row) => {
    const p = localParts(new Date(row.ms));
    const base = `${p.date} ${p.time} · ${row.who}`;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    return `${base} #${n}`;
  });
}

function mergeProtectedKeys(oldEntry, rows, ranges, picked) {
  const kept = Array.isArray(oldEntry?.protectedKeys) ? oldEntry.protectedKeys.filter((x) => typeof x === 'string' && x) : [];
  const keys = messageKeys(rows);
  const add = new Set(kept);
  for (const [start, end] of normRanges([...ranges, ...picked.map((i) => [i, i + 1])])) {
    for (let i = start; i < end; i++) if (keys[i]) add.add(keys[i]);
  }
  return [...add];
}

function rangeOf(messages) {
  const first = localParts(new Date(messages[0].ms));
  const last = localParts(new Date(messages[messages.length - 1].ms));
  return first.date === last.date ? first.date : `${first.date} ~ ${last.date}`;
}

// 进度按「已导入的行区间」记：被 since 过滤掉的早期行不算已导，之后把 since 提前或取消还能补回来（M11）。
function normRanges(input, limit = Infinity) {
  const raw = [];
  if (Array.isArray(input)) {
    for (const it of input) {
      if (!Array.isArray(it) || it.length < 2) continue;
      let s = Math.floor(Number(it[0]));
      let e = Math.floor(Number(it[1]));
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      s = Math.max(0, s);
      e = Math.min(Number.isFinite(limit) ? limit : Infinity, e);
      if (e > s) raw.push([s, e]);
    }
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [s, e] of raw) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function inRanges(ranges, index) {
  return ranges.some(([s, e]) => index >= s && index < e);
}

function maxRangeEnd(ranges) {
  return ranges.reduce((max, [, e]) => Math.max(max, e), 0);
}

function countRanges(ranges) {
  return ranges.reduce((n, [s, e]) => n + (e - s), 0);
}

// 正文里每组末尾的标记是“已经写到哪几条源消息”的真凭据；清单坏了也能靠它恢复，正文丢了就从头重导。
// M18：新版标记额外记 added（本块新增的行区间）。多个块合并时按「正文里还真实存在的 added」并起来，
// 中间某块丢了，最后一块的累计 rows 再全也不能把丢掉的块当成还在。
function parseMarkers(text) {
  const acc = new Map();
  const re = new RegExp(MARKER_RE.source, 'gm');
  let m;
  while ((m = re.exec(String(text || '')))) {
    try {
      const o = JSON.parse(m[1]);
      const hasRows = Array.isArray(o?.rows);
      const cursorRaw = Number(o?.cursor);
      if (o && typeof o.key === 'string' && (hasRows || Number.isFinite(cursorRaw))) {
        const rows = hasRows
          ? normRanges(o.rows)
          : (cursorRaw > 0 ? [[0, Math.max(0, Math.floor(cursorRaw))]] : []);
        const added = Array.isArray(o.added) ? normRanges(o.added) : null;
        let st = acc.get(o.key);
        if (!st) {
          st = { hasAdded: true, addedRows: [], cumulativeRows: [], imported: 0, short: '', range: '' };
          acc.set(o.key, st);
        }
        if (added) st.addedRows = normRanges([...st.addedRows, ...added]);
        else st.hasAdded = false;
        st.cumulativeRows = rows;
        st.imported = Math.max(st.imported, Math.max(0, Math.floor(Number(o.imported) || countRanges(rows))));
        if (typeof o.short === 'string') st.short = o.short;
        if (typeof o.range === 'string') st.range = o.range;
      }
    } catch {
      // 坏标记跳过
    }
  }
  const map = new Map();
  for (const [key, st] of acc) {
    const useAdded = st.hasAdded && st.addedRows.length > 0;
    const rows = useAdded ? st.addedRows : st.cumulativeRows;
    map.set(key, {
      rows,
      cursor: maxRangeEnd(rows),
      imported: useAdded ? countRanges(rows) : st.imported,
      short: st.short,
      range: st.range,
      marker: true,
      hasAdded: useAdded,
    });
  }
  return map;
}

// M18：正文才是「哪些消息真的导过」的最终依据。标记/清单都可能丢块、被删、新旧混写，
// 所以按「正文里真实存在的消息条目」逐条对回源会话行，只把确实还在的行当成已导。
// 这样中间块丢了会补、正文删了会补、老累计标记/无标记旧标题也不会重复导。
const BLOCK_HEADING_RE = /^## 旧会话 (.+?)\s*$/;
const MESSAGE_HEADING_RE = /^### (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · (主人|鱼)\s*$/;
const UNCERTAIN_REASONS = new Set(['claims-unavailable', 'lock-busy', 'claim-failed', 'no-session']);
const SKIP_LABELS = {
  'other-pond': '属于别的鱼窝',
  'other-preset': '不是当前预设',
  unpreset: '没有预设',
  ambiguous: '多鱼窝且无法确认归属',
  'ambiguous-unpreset': '多鱼窝且无预设无法确认归属',
};

function skipSummary(skippedByReason) {
  const parts = Object.entries(skippedByReason || {})
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => `${SKIP_LABELS[reason] || reason} ${n} 场`);
  return parts.length ? `；跳过：${parts.join('、')}` : '';
}

function parseBodyBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const hm = BLOCK_HEADING_RE.exec(line);
    if (hm) {
      const raw = hm[1].trim();
      const sep = raw.indexOf(' · ');
      let short = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
      if (short.endsWith('（续）')) short = short.slice(0, -'（续）'.length).trim();
      cur = { short, range: sep >= 0 ? raw.slice(sep + 3).trim() : '', body: '' };
      blocks.push(cur);
      continue;
    }
    if (cur) cur.body += `${line}\n`;
  }
  return blocks;
}

function blockMarkerKey(body) {
  const re = new RegExp(MARKER_RE.source, 'gm');
  let key = '';
  let m;
  while ((m = re.exec(body))) {
    try {
      const o = JSON.parse(m[1]);
      if (o && typeof o.key === 'string') key = o.key;
    } catch {
      // 坏标记跳过
    }
  }
  return key;
}

function parseBlockEntries(body) {
  const entries = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const text = cur.lines.join('\n').replace(/\s+$/, '').trim();
    entries.push({ date: cur.date, time: cur.time, who: cur.who, text });
    cur = null;
  };
  for (const line of String(body || '').split('\n')) {
    const mm = MESSAGE_HEADING_RE.exec(line);
    if (mm) {
      flush();
      cur = { date: mm[1], time: mm[2], who: mm[3], lines: [] };
      continue;
    }
    if (!cur) continue;
    if (/^<!--\s*fish-import:/.test(line)) {
      flush();
      continue;
    }
    cur.lines.push(line);
  }
  flush();
  return entries;
}

function buildBodyIndex(text) {
  const entriesByKey = new Map();
  const entriesByShort = new Map();
  const contentByKey = new Set();
  const contentByShort = new Set();
  const addEntries = (map, k, entries) => {
    if (!k || !entries.length) return;
    let arr = map.get(k);
    if (!arr) {
      arr = [];
      map.set(k, arr);
    }
    for (const e of entries) arr.push(e);
  };
  for (const block of parseBodyBlocks(text)) {
    const markerKey = blockMarkerKey(block.body);
    const entries = parseBlockEntries(block.body);
    const hasContent = block.body.split('\n').some((l) => {
      const t = l.trim();
      return t && !/^<!--\s*fish-import:/.test(t);
    });
    if (markerKey) {
      // 带标记的块按完整 key 归属，避免两个会话 short 撞名时互相把对方的正文当成已导入。
      addEntries(entriesByKey, markerKey, entries);
      if (hasContent) contentByKey.add(markerKey);
    } else if (block.short) {
      // 没有标记的老块只能按标题 short 归属。
      addEntries(entriesByShort, block.short, entries);
      if (hasContent) contentByShort.add(block.short);
    }
  }
  const forSession = (key, short) => {
    const seen = new Set();
    const entries = [];
    for (const e of [...(entriesByKey.get(key) || []), ...(entriesByShort.get(short) || [])]) {
      if (seen.has(e)) continue;
      seen.add(e);
      entries.push(e);
    }
    return { entries, hasContent: contentByKey.has(key) || contentByShort.has(short) };
  };
  const entryCount = (key, short) => forSession(key, short).entries.filter((e) => String(e.text || '').trim()).length;
  return { forSession, entryCount, contentByKey, contentByShort };
}

function normalizeMsgText(s) {
  return String(s || '').replace(/\r\n/g, '\n').trim();
}

function textCompatible(a, b) {
  const na = normalizeMsgText(a);
  const nb = normalizeMsgText(b);
  if (na === nb) return true;
  const strip = (s) => (s.endsWith('…') ? s.slice(0, -1).trimEnd() : s);
  const sa = strip(na);
  const sb = strip(nb);
  if (sa === sb) return true;
  // maxMessageChars 改过时，正文里的旧截断文本和当前 rows 可能互为前缀；只在至少一边是截断文本且足够长时认，避免误配。
  return (na.endsWith('…') || nb.endsWith('…'))
    && Math.min(sa.length, sb.length) >= 12
    && (sa.startsWith(sb) || sb.startsWith(sa));
}

function matchBodyRanges(entries, rows, strict = false) {
  const buckets = new Map();
  for (let i = 0; i < rows.length; i++) {
    const p = localParts(new Date(rows[i].ms));
    const k = `${p.date} ${p.time} ${rows[i].who}`;
    let arr = buckets.get(k);
    if (!arr) {
      arr = [];
      buckets.set(k, arr);
    }
    arr.push(i);
  }
  const used = new Set();
  const matched = [];
  for (const e of entries) {
    const bucket = buckets.get(`${e.date} ${e.time} ${e.who}`);
    if (!bucket) continue;
    for (const idx of bucket) {
      if (used.has(idx)) continue;
      // 强制重导只能扩展旧截断内容，不能把完整旧正文换成更短的前缀。
      const text = rows[idx].text;
      const preserved = e.text === text || (e.text.endsWith('…') && text.length >= e.text.length
        && text.startsWith(e.text.slice(0, -1)));
      if (strict ? preserved : textCompatible(e.text, text)) {
        used.add(idx);
        matched.push(idx);
        break;
      }
    }
  }
  matched.sort((a, b) => a - b);
  return { ranges: normRanges(matched.map((i) => [i, i + 1])), count: matched.length };
}

function formatBlock(row, { continuation, msgs, endIndex, imported, rows, added }) {
  const range = rangeOf(msgs);
  const lines = ['', `## 旧会话 ${row.short}${continuation ? '（续）' : ''} · ${range}`, ''];
  for (const m of msgs) {
    const p = localParts(new Date(m.ms));
    lines.push(`### ${p.date} ${p.time} · ${m.who}`, '', m.text, '');
  }
  lines.push(`<!-- fish-import: ${JSON.stringify({
    key: row.key,
    short: row.short,
    cursor: endIndex,
    imported,
    range,
    rows,
    added: added || [],
  })} -->`);
  lines.push('');
  return lines.join('\n');
}

// 挑中的消息按条数和字数切成若干块，每块标记带累计导入过的行区间和本块新增区间；不再只留最后 80 条/14000 字。
function blockRows(row, picked, importedBefore, rangesBefore = []) {
  const out = [];
  let p = 0;
  let imported = importedBefore;
  let continuation = row.priorBlocks;
  let rows = normRanges(rangesBefore);
  while (p < picked.length) {
    const chunk = [];
    const chunkIdx = [];
    let chars = 0;
    while (p < picked.length && chunk.length < MAX_MESSAGES_PER_BLOCK) {
      const idx = picked[p];
      const m = row.msgs[idx];
      if (!m) { p++; continue; }
      if (chunk.length && chars + m.text.length > MAX_BLOCK_CHARS) break;
      chunk.push(m);
      chunkIdx.push(idx);
      chars += m.text.length;
      p++;
    }
    if (!chunk.length) break;
    imported += chunk.length;
    const added = normRanges(chunkIdx.map((i) => [i, i + 1]));
    rows = normRanges([...rows, ...added]);
    const endIndex = maxRangeEnd(rows);
    out.push({
      msgs: chunk,
      endIndex,
      imported,
      rows,
      text: formatBlock(row, { continuation, msgs: chunk, endIndex, imported, rows, added }),
    });
    continuation = true;
  }
  return out;
}

const FORCE_BACKUP_KEEP = 5;

function pruneForceBackups(backupDir, keep = FORCE_BACKUP_KEEP) {
  const prefix = 'imported-sessions.force-bak-';
  let names;
  try {
    names = fs.readdirSync(backupDir).filter((n) => n.startsWith(prefix) && n.endsWith('.md')).sort();
  } catch {
    return;
  }
  for (const oldName of names.slice(0, Math.max(0, names.length - keep))) {
    const base = oldName.slice(0, -3);
    for (const f of [oldName, `${base}.json`]) {
      assertWriteAllowed();
      try { fs.unlinkSync(path.join(backupDir, f)); } catch {}
    }
  }
}

function importSessionsUnlocked(root, opts = {}) {
  const force = Boolean(opts.force);
  const allowShrink = opts.allowShrink === true;
  const limitExplicit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0;
  // force 且没显式给 limit 时不设 20 场上限，避免清空后只重导 20 场造成历史缩水；
  // 非 force 时每次最多 20 场，进度写回清单，下次调用继续补后面的。
  const limit = limitExplicit
    ? Math.max(1, Math.min(200, Math.floor(Number(opts.limit))))
    : (force ? Infinity : MAX_SESSIONS_DEFAULT);
  const maxScan = Math.max(1, Math.min(50000, Math.floor(Number(opts.maxScan) || MAX_SCAN_DEFAULT)));
  const maxMessageChars = Math.max(100, Math.min(20000, Math.floor(Number(opts.maxMessageChars) || MAX_MESSAGE_CHARS)));
  const dshHome = opts.dshHome || defaultDshHome();
  const allWorkspaces = opts.allWorkspaces === true;
  const workspaceCwd = opts.workspaceCwd || opts.cwd || process.cwd();
  const workspace = opts.workspace ? String(opts.workspace).trim() : '';
  let sinceMs = NaN;
  if (opts.since) {
    const t = Date.parse(`${String(opts.since)}T00:00:00`);
    if (!Number.isFinite(t)) {
      return { ok: false, message: `since 不是有效日期：${opts.since}（写成 YYYY-MM-DD）` };
    }
    sinceMs = t;
  }
  const { base, sessions: found, scope, errors: discoverErrors = [] } = discoverSessions(dshHome, {
    allWorkspaces,
    workspaceCwd,
    workspace,
  });
  if (!found.length) {
    const discoverNote = discoverErrors.length
      ? `；有 ${discoverErrors.length} 个地方读不出来：${discoverErrors.slice(0, 3).join('；')}`
      : '';
    return {
      ok: false,
      message: `没找到 DSH 的旧会话（范围：${allWorkspaces || workspace ? (allWorkspaces ? '全部工作区' : scope) : `当前工作区（${scope}）`}；看的是 ${base}）。`
        + ' 要跨工作区导入，请显式传 all_workspaces=true 或 workspace=<工作区路径>。'
        + discoverNote,
    };
  }
  // 归属判断与最近对话/摘要共用同一套规则：同工作区同预设不同鱼窝不共享会话；
  // 无预设旧会话默认不收，includeUnpreset=true 才放行。presetId:'' 表示显式关闭过滤。
  const scopeEngine = createSessionScope({
    root,
    cwd: workspaceCwd,
    presetId: opts.presetId,
    includeUnpreset: opts.includeUnpreset === true,
  });
  const presetId = String(scopeEngine.targetPreset || '').trim();
  if (!hasZstd() && found.some((s) => s.file.endsWith('.zstd'))) {
    return { ok: false, message: `${zstdHint()} 旧会话现在读不了，请升级 Node 后再试。` };
  }

  const manifestPath = path.join(root, MANIFEST_NAME);
  const target = path.join(root, TARGET_REL);
  const dataDir = String(opts.dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  let manifestRaw = '';
  let manifestReadIssue = '';
  try {
    manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) manifestReadIssue = `旧导入清单读不出来：${e && e.message ? e.message : e}`;
  }
  const oldManifest = readJsonMaybe(manifestPath, null);
  const oldSessions = oldManifest && oldManifest.sessions && typeof oldManifest.sessions === 'object' && !Array.isArray(oldManifest.sessions)
    ? oldManifest.sessions
    : {};
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  // H5-D-R3：非空旧正文必须配一份可信旧清单，否则 force 没有历史基准、无法证明不是缩水。
  const manifestTrusted = !manifestReadIssue && Boolean(manifestRaw.trim())
    && Boolean(oldManifest && typeof oldManifest === 'object' && !Array.isArray(oldManifest)
      && oldManifest.sessions && typeof oldManifest.sessions === 'object' && !Array.isArray(oldManifest.sessions))
    && (Object.keys(oldSessions).length > 0 || !existing.trim());
  const manifest = { version: 2, sessions: force ? {} : { ...oldSessions } };
  const markers = force ? new Map() : parseMarkers(existing);
  // force 也读取旧正文的消息身份，用来证明会话原来导入过的消息仍然存在。
  // 这只是校验，不会沿用旧正文生成新正文。
  const bodyIndex = buildBodyIndex(existing);

  const chosen = [];
  const errors = [...discoverErrors];
  if (manifestReadIssue) errors.push(manifestReadIssue);
  const truncSessions = [];
  const badLineSessions = [];
  const shrinkSessions = [];
  let badLinesTotal = 0;
  let ambiguousSkips = 0;
  const skippedByReason = {};
  let scanned = 0;
  let stoppedEarly = false;
  const sinceKey = Number.isFinite(sinceMs) ? sinceMs : null;
  for (const s of found) {
    if (chosen.length >= limit) { stoppedEarly = true; break; }
    // M13：文件没变、上次已经导完整（且正文里还留着自己的标记）的会话直接跳过，
    // 不再读内容，也不占 maxScan 额度，避免老会话把扫描上限吃光变成永久盲区。
    const oldQuick = force ? null : oldSessions[s.key];
    const quickMarker = oldQuick ? markers.get(s.key) : null;
    if (!force && oldQuick && oldQuick.complete === true && Array.isArray(oldQuick.rows)
      && quickMarker && quickMarker.hasAdded === true && Array.isArray(quickMarker.rows)
      && JSON.stringify(quickMarker.rows) === JSON.stringify(oldQuick.rows)
      && oldQuick.mtimeMs === s.mtimeMs && (oldQuick.sinceMs ?? null) === sinceKey
      && (oldQuick.preset ?? '') === (presetId || '')
      // M18：正文里的消息块必须真的还在（连同标记一起丢失的块不能让清单把它当成导过了）。
      && bodyIndex.entryCount(s.key, s.short) >= countRanges(quickMarker.rows)) {
      manifest.sessions[s.key] = oldQuick;
      continue;
    }
    if (scanned >= maxScan) { stoppedEarly = true; break; }
    let raw = '';
    let truncated = false;
    let badLines = 0;
    try {
      const read = readSessionTextResult(s.file);
      raw = read.text;
      truncated = read.truncated === true;
      badLines = Number(read.badLines) || 0;
    } catch (e) {
      errors.push(`旧会话 ${s.short} 读不出来：${e && e.message ? e.message : e}`);
      continue;
    }
    const header = sessionHeader(raw);
    if (!header && (badLines || truncated || force)) {
      errors.push(`旧会话 ${s.short} 缺少有效会话头，无法确认归属`);
      continue;
    }
    if (!truncated && !badLines && onlyScheduledMessages(raw)) continue;
    const preset = sessionPreset(header);
    const slash = s.key.indexOf('/');
    const wsName = slash >= 0 ? s.key.slice(0, slash) : '';
    const dirName = slash >= 0 ? s.key.slice(slash + 1) : s.key;
    const verdict = scopeEngine.decide({
      wsName,
      dirName,
      headerId: header && header.id,
      headerPreset: preset,
      getText: () => raw,
      // H5-B：按每个会话自己的来源工作区判断归属；all_workspaces 时来源目录解不出来就交给
      // decide 按「来源未知」的保守规则处理，不能拿接收方工作区去猜。
      // 导入是只读复制：writeClaim=false，绝不在这里永久改写来源会话的认领（避免抢别的鱼窝）。
      sourceCwd: allWorkspaces
        ? decodeSessionsDirName(wsName)
        : (workspace || workspaceCwd || process.cwd()),
      writeClaim: false,
    });
    if (!verdict.include) {
      if (force && Object.hasOwn(oldSessions, s.key)
        && ['other-pond', 'other-preset', 'unpreset'].includes(verdict.reason)) {
        errors.push(`旧会话 ${s.short} 已导入过，但归属与当前记录冲突`);
      }
      // H5-D：无法确认（锁忙/认领表读不出来）必须算错误，force 时不能静默缩水；
      // 确认不属于（别的鱼窝/别的预设）才是正常跳过。
      if (UNCERTAIN_REASONS.has(verdict.reason)) {
        errors.push(`旧会话 ${s.short} 无法确认归属（${verdict.reason}）`);
      } else {
        const reason = verdict.reason || 'unknown';
        skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
        if (reason === 'ambiguous' || reason === 'ambiguous-unpreset') ambiguousSkips++;
      }
      continue;
    }
    // M44：坏行/截断只统计真正属于本鱼窝的会话，别让无关会话坏行拦住正常重导。
    if (truncated) truncSessions.push(s.short);
    if (badLines > 0) {
      badLineSessions.push(s.short);
      badLinesTotal += badLines;
    }
    // 不算被过滤掉的会话，扫描上限不会被别的预设/别的鱼窝耗光（M12）。
    scanned++;
    const rows = messageRows(raw, maxMessageChars);
    if (!rows.length) continue;

    const marker = markers.get(s.key);
    const oldEntry = oldSessions[s.key];
    // force 时完全忽略旧正文标题/旧清单，按当前会话内容全量重导（H3）。
    // 老块标题是「## 旧会话 <short> · 日期」或「## 旧会话 <short>（续）· 日期」；
    // short 可能互为前缀（h3-1 / h3-10），必须按标题边界匹配，不能 includes 前缀。
    const legacyInBody = !force && new RegExp(`^## 旧会话 ${s.short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:（续）)? · `, 'm').test(existing);
    const oldBody = bodyIndex.forSession(s.key, s.short);
    const body = force ? { entries: [], hasContent: false } : oldBody;
    let ranges = [];
    let imported = 0;
    let priorBlocks = false;
    if (body.entries.length > 0) {
      // M18：以正文里真实存在的消息条目为准，逐条对回源行；不依赖新旧标记格式。
      const matched = matchBodyRanges(body.entries, rows);
      ranges = matched.ranges;
      imported = matched.count;
      priorBlocks = true;
    } else if (marker) {
      // 有标记但正文这一场的消息块没了（被删）：从 0 重导补回来，标记留着不影响下次判定。
      ranges = [];
      imported = 0;
      priorBlocks = true;
    } else if (oldEntry && legacyInBody) {
      // 旧清单（v2 带 cursor；0.6 及更早只有 messages）配合正文老块：沿用旧进度，之后新消息增量补。
      if (Array.isArray(oldEntry.rows)) {
        ranges = normRanges(oldEntry.rows, rows.length);
      } else {
        let oldCursor = Number(oldEntry.cursor);
        // M14：老清单没有有效 cursor 时回退到 messages/imported 条数；再没有就从 0 重导，不能把整场当已导。
        if (!Number.isFinite(oldCursor) || oldCursor < 0) oldCursor = Number(oldEntry.messages ?? oldEntry.imported);
        const c = Number.isFinite(oldCursor) && oldCursor >= 0 ? Math.min(Math.floor(oldCursor), rows.length) : 0;
        ranges = c > 0 ? [[0, c]] : [];
      }
      imported = Math.max(0, Math.floor(Number(oldEntry.imported ?? oldEntry.messages) || 0));
      priorBlocks = true;
    } else if (!oldEntry && legacyInBody) {
      // 正文有老块（但没有可解析的消息条目，比如更早的手写/旧格式）且清单没了：
      // 有正文内容就保守当作已导入以免重复；空块则从 0 开始。
      ranges = body.hasContent && rows.length ? [[0, rows.length]] : [];
      imported = countRanges(ranges);
      priorBlocks = true;
    }
    // 其余情况（没有标记也没有旧清单、或清单说导过但正文里这一场已经没了）一律从 0 开始重导。

    // 按消息时间过滤：早于 since 的消息这次不导，也不记成已导，之后把 since 提前/取消还能补（M11）。
    const picked = [];
    for (let i = 0; i < rows.length; i++) {
      if (inRanges(ranges, i)) continue;
      if (Number.isFinite(sinceMs) && rows[i].ms < sinceMs) continue;
      picked.push(i);
    }
    if (force && (oldEntry || oldBody.hasContent)) {
      // 校验最终会写出的子集。旧清单即使过期或经由增量改写，也必须逐条保留磁盘正文。
      const selected = picked.map(i => rows[i]);
      const matched = matchBodyRanges(oldBody.entries, selected, true);
      const oldKeys = oldEntry?.protectedKeys || [];
      const current = new Set(messageKeys(selected));
      if (!oldBody.entries.length || matched.count !== oldBody.entries.length
        || !Array.isArray(oldKeys) || oldKeys.some(key => !current.has(key))) {
        shrinkSessions.push(`${s.short}（旧消息找不到、正文变化或截短）`);
      }
    }
    // H5-D-R2：force 默认不允许会话内部消息缩水（源变短、删消息、换更晚 since、降截断上限）。
    if (force && oldEntry) {
      const oldImported = Array.isArray(oldEntry.rows)
        ? countRanges(oldEntry.rows)
        : Math.max(0, Math.floor(Number(oldEntry.imported ?? oldEntry.messages ?? oldEntry.cursor) || 0));
      const oldCursor = Number(oldEntry.cursor);
      const oldMessageCount = Number(oldEntry.messageCount);
      const oldMaxChars = Number(oldEntry.maxMessageChars);
      const oldSince = Number(oldEntry.sinceMs);
      const why = [];
      if (oldImported > 0 && picked.length < oldImported) why.push(`上次导过 ${oldImported} 条、这次只有 ${picked.length} 条`);
      if (Number.isFinite(oldCursor) && oldCursor > 0 && rows.length < oldCursor) why.push(`源会话少到 ${rows.length} 条（上次已导到第 ${oldCursor} 条）`);
      if (Number.isFinite(oldMessageCount) && oldMessageCount > 0 && rows.length < oldMessageCount) why.push(`源会话从 ${oldMessageCount} 条缩到 ${rows.length} 条`);
      if (Number.isFinite(oldMaxChars) && oldMaxChars > 0 && maxMessageChars < oldMaxChars) why.push(`单条消息截断上限从 ${oldMaxChars} 降到 ${maxMessageChars}`);
      if (Number.isFinite(sinceMs) && oldImported > 0 && (!Number.isFinite(oldSince) || sinceMs > oldSince)) why.push('这次的 since 比上次晚，可能漏掉旧消息');
      if (why.length) shrinkSessions.push(`${s.short}（${why.join('；')}）`);
    }

    if (picked.length) {
      chosen.push({
        ...s,
        msgs: rows,
        picked,
        importedBefore: imported,
        doneBefore: ranges,
        priorBlocks: !force && priorBlocks,
        truncated: Boolean(truncated),
        oldEntry,
      });
    } else if (!force && (marker || oldEntry || legacyInBody || body.entries.length > 0)) {
      // 没有新消息但已有进度：把进度写回 v2 清单（兼容老的 v1 清单迁移）。
      manifest.sessions[s.key] = {
        cursor: maxRangeEnd(ranges),
        imported,
        rows: ranges,
        mtimeMs: s.mtimeMs,
        sinceMs: sinceKey,
        complete: countRanges(ranges) >= rows.length,
        truncated: Boolean(truncated),
        messageCount: rows.length,
        maxMessageChars: Math.max(Number(oldEntry?.maxMessageChars) || 0, maxMessageChars),
        preset: presetId || '',
        importedAt: (oldEntry && oldEntry.importedAt) || (marker ? new Date().toISOString() : undefined),
        range: (oldEntry && oldEntry.range) || (marker ? marker.range : undefined),
        short: s.short,
        protectedKeys: mergeProtectedKeys(oldEntry, rows, ranges, []),
      };
    }
  }

  const oldKeySet = new Set(Object.keys(oldSessions));
  const newKeySet = new Set([...Object.keys(manifest.sessions), ...chosen.map((c) => c.key)]);
  const oldMissingCount = [...oldKeySet].filter((k) => !newKeySet.has(k)).length;
  if (force) {
    // M43：allow_shrink 只放行「确认要变小」的缩水；读取/归属/扫描出问题时照样拦。
    const hardReasons = [];
    if (errors.length) {
      const detail = errors.slice(0, 3).join('；');
      hardReasons.push(`${errors.length} 处读取有问题（${detail}${errors.length > 3 ? '…' : ''}）`);
    }
    if (truncSessions.length) hardReasons.push(`${truncSessions.length} 场会话记录末尾不完整`);
    if (badLineSessions.length) hardReasons.push(`${badLineSessions.length} 场会话记录里有 ${badLinesTotal} 行读不懂`);
    if (ambiguousSkips) hardReasons.push(`${ambiguousSkips} 场会话归属不明，没法确认是不是本鱼窝的`);
    if (stoppedEarly) hardReasons.push('还有会话没扫到（到了扫描/条数上限）');
    if (existing.trim()) {
      const keys = Object.keys(oldSessions);
      if (!manifestTrusted || !keys.every(k => oldSessions[k] && typeof oldSessions[k] === 'object'
        && !Array.isArray(oldSessions[k]))) hardReasons.push('旧导入清单缺失或损坏');
      if ((!bodyIndex.contentByKey.size && !bodyIndex.contentByShort.size)
        || [...bodyIndex.contentByKey].some(k => !Object.hasOwn(oldSessions, k))
        || [...bodyIndex.contentByShort].some(short => keys.filter(k =>
          k.split('/').at(-1).replace(/^session-/, '').slice(0, 8) === short).length !== 1)) {
        hardReasons.push('旧正文与清单不一致或无法唯一核对');
      }
    }
    if (hardReasons.length) {
      return {
        ok: false,
        message: `这次没重导成：${hardReasons.join('、')}。为了不把以前导过的旧记录弄丢，旧正文和清单原样留着，没动。把会话文件修好、确认归属后再 force=true 重试。`,
      };
    }
    if (!allowShrink) {
      const shrinkReasons = [];
      if (oldMissingCount) shrinkReasons.push(`${oldMissingCount} 场以前导过的会话这次没选中（源会话缺失、跳过或范围变小）`);
      if (shrinkSessions.length) shrinkReasons.push(`会话内部消息有缩水：${shrinkSessions.slice(0, 3).join('；')}${shrinkSessions.length > 3 ? '…' : ''}`);
      if (shrinkReasons.length) {
        return {
          ok: false,
          message: `这次没重导成：${shrinkReasons.join('、')}。为了不把以前导过的旧记录弄丢，旧正文和清单原样留着，没动。把会话文件修好、确认归属后再 force=true 重试；如果确实要接受这次范围变小，可以加 allow_shrink=true。`,
        };
      }
    }
  }
  // M17：force 重导如果一条都没选中（空会话/全被过滤），不能把旧清单清空、旧正文留着。
  if (force && !chosen.length) {
    const hasOld = Boolean(existing.trim() || Object.keys(oldSessions).length);
    if (hasOld) {
      return {
        ok: false,
        message: '这次没重导成：没有选中任何可导入的消息（可能都是空的、系统消息或被过滤掉了）。为了不把以前导过的旧记录弄丢，旧正文和清单原样留着，没动。检查会话归属或过滤条件后再 force=true 重试。',
      };
    }
  }
  scopeEngine.flushAdoptions();
  const scopeText = allWorkspaces ? '全部工作区' : scope;
  // 文件 mtime 早于 since 的会话上面已经读过内容（按消息时间判断），不会漏掉今天新追加的消息。
  if (!chosen.length) {
    const already = Object.keys(manifest.sessions).length;
    const errText = errors.length ? `；有 ${errors.length} 场读不出来：${errors.slice(0, 3).join('；')}` : '';
    const truncText = truncSessions.length ? `；有 ${truncSessions.length} 场会话记录末尾不完整，只读了能解析的部分` : '';
    const stopText = stoppedEarly ? '；还有会话没扫到（到了扫描/条数上限），下次再 fish_import 会接着扫' : '';
    const skipText = skipSummary(skippedByReason);
    const message = (already || errors.length
      ? `没有新的旧会话可导入（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；之前已导入 ${already} 场；想按最新重来可以传 force=true${errText}${truncText}${stopText}${skipText}）。`
      : `旧会话目录里没找到能导入的对话（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；都是空的、系统消息或不是这个预设的）${errText}${truncText}${stopText}${skipText}。`);
    // 清单与正文标记对不上时（比如清单丢了/坏了），即使没新消息也把 v2 清单补回去。
    const nextManifest = `${JSON.stringify(manifest, null, 2)}\n`;
    if (nextManifest !== manifestRaw && (markers.size || Object.keys(manifest.sessions).length || oldManifest)) {
      try { writeTextAtomic(manifestPath, nextManifest); } catch (e) {
        return { ok: false, imported: 0, message: `清单没写成：${e.message}。正文保留，请重新导入。` };
      }
    }
    return { ok: true, imported: 0, message };
  }

  chosen.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const blocks = [];
  const now = new Date().toISOString();
  let totalMsgs = 0;
  let totalChars = 0;
  for (const s of chosen) {
    const row = {
      key: s.key,
      short: s.short,
      priorBlocks: s.priorBlocks,
      msgs: s.msgs,
    };
    const sub = blockRows(row, s.picked, s.importedBefore, s.doneBefore);
    for (const b of sub) {
      blocks.push(b.text);
      totalMsgs += b.msgs.length;
      totalChars += b.text.length;
    }
    const last = sub[sub.length - 1];
    if (!last) continue;
    const pickedMsgs = s.picked.map((i) => s.msgs[i]);
    manifest.sessions[s.key] = {
      cursor: last.endIndex,
      imported: last.imported,
      rows: last.rows,
      mtimeMs: s.mtimeMs,
      sinceMs: sinceKey,
      complete: countRanges(last.rows) >= s.msgs.length,
      truncated: Boolean(s.truncated),
      truncatedMessages: s.picked.reduce((count, index) => count + (s.msgs[index].truncated ? 1 : 0), 0),
      messageCount: s.msgs.length,
      maxMessageChars: force ? maxMessageChars : Math.max(Number(s.oldEntry?.maxMessageChars) || 0, maxMessageChars),
      preset: presetId || '',
      importedAt: now,
      range: rangeOf(pickedMsgs),
      short: s.short,
      protectedKeys: mergeProtectedKeys(force ? null : s.oldEntry, s.msgs, last.rows, s.picked),
    };
  }
  const header = [
    '# 旧会话导入',
    '',
    '从 DSH 以前的会话里抄下来的对话。用 fish_search 搜这里面的词也能找到。',
    '',
  ].join('\n');
  // 强制重导替换旧正文前先留一份备份（旧清单也备份），万一原会话后来没了或坏了，旧记录还能找回（GPT 复审 H1）。
  // H2：备份放到 memory/backups/ 下，不进正常记忆检索；只保留最近 5 份（M27）。
  let backupNote = '';
  if (force && existing.trim()) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(root, 'memory', 'backups');
    const backupBody = path.join(backupDir, `imported-sessions.force-bak-${stamp}.md`);
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      writeTextAtomic(backupBody, existing);
      if (fs.existsSync(manifestPath)) {
        writeTextAtomic(path.join(backupDir, `imported-sessions.force-bak-${stamp}.json`), manifestRaw);
      }
      pruneForceBackups(backupDir);
    } catch (e) {
      return { ok: false, message: `强制重导前没能备份旧记录（${e && e.message ? e.message : e}），这次没动旧文件。` };
    }
    backupNote = `旧正文备份在 ${dataDir}/memory/backups/${path.basename(backupBody)}。`;
  }
  const text = force || !existing.trim()
    ? `${header}${blocks.join('\n')}`
    : `${existing.trimEnd()}\n${blocks.join('\n')}\n`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeTextAtomic(target, text);

  let manifestError = '';
  try {
    writeTextAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (e) {
    manifestError = e && e.message ? e.message : String(e);
  }

  const names = chosen.map((s) => {
    const pickedMsgs = s.picked.map((i) => s.msgs[i]);
    return `旧会话 ${s.short}（${rangeOf(pickedMsgs)}，${pickedMsgs.length} 条）`;
  }).join('、');
  const truncatedMessages = chosen.reduce((count, session) => count
    + session.picked.reduce((n, index) => n + (session.msgs[index].truncated ? 1 : 0), 0), 0);
  const lines = [
    `从旧会话里捞了 ${chosen.length} 场（共 ${totalMsgs} 条，约 ${Math.max(1, Math.round(totalChars / 1000))}K 字），写进了 ${dataDir}/${TARGET_REL}。`,
    ...(backupNote ? [backupNote] : []),
    `范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}。`,
    names,
    ...(truncatedMessages ? [`有 ${truncatedMessages} 条长消息按每条 ${maxMessageChars} 字截断；需要保留更多内容时可用更大的 max_message_chars 重新导入。`] : []),
    '以后想翻旧事用 fish_search 搜这里面的词就能找到。',
  ];
  if (badLinesTotal) lines.push(`有 ${badLinesTotal} 行读不懂，仅导入可解析内容。`);
  if (truncSessions.length) lines.push(`有 ${truncSessions.length} 场会话记录末尾不完整（可能被截断），只读了能解析的部分：${truncSessions.slice(0, 3).join('、')}${truncSessions.length > 3 ? ' 等' : ''}。`);
  if (errors.length) lines.push(`有 ${errors.length} 场没读成或无法确认归属：${errors.slice(0, 3).join('；')}`);
  const skipText = skipSummary(skippedByReason);
  if (skipText) lines.push(`跳过了一些不属于当前鱼窝的旧会话（${skipText.replace(/^；/, '')}）。`);
  if (stoppedEarly) lines.push('这次到了每场导入上限，后面还有没导的会话；再调一次 fish_import 可以接着导入。');
  if (manifestError) lines.push(`（清单没写成：${manifestError}；正文里有进度标记，下次会据此恢复）`);
  return {
    ok: !manifestError,
    imported: chosen.length,
    messages: totalMsgs,
    chars: totalChars,
    file: `${dataDir}/${TARGET_REL}`,
    message: lines.join('\n'),
  };
}

// 导入的读清单/读正文/写正文和标记都在同一把鱼窝锁里，避免与提交/摘要/初始化互相覆盖（M4）。
export function importSessions(root, opts = {}) {
  return withPondLock(root, () => importSessionsUnlocked(root, opts));
}
