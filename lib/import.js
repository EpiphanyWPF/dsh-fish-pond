import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
  readSessionText,
  sessionHeader,
  sessionPreset,
} from './session-io.js';
import { withPondLock } from './lock.js';
import { createSessionScope } from './pond-scope.js';

const TARGET_REL = 'memory/imported-sessions.md';
const MANIFEST_NAME = '.imported-sessions.json';
const MAX_MESSAGE_CHARS = 1200;
const MAX_MESSAGES_PER_BLOCK = 80;
const MAX_BLOCK_CHARS = 14000;
const MAX_SESSIONS_DEFAULT = 20;
const MAX_SCAN_DEFAULT = 2000;
const MARKER_RE = /^<!-- fish-import: (.+) -->$/gm;

export function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function discoverSessions(dshHome, { workspaceCwd, workspace, allWorkspaces = false } = {}) {
  const base = path.join(dshHome, 'sessions');
  const sessions = [];
  let workspaces = [];
  try {
    workspaces = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return { base, sessions };
  }
  // 默认只看当前工作区的会话；跨工作区必须传 allWorkspaces:true 或显式 workspace。
  const targetWorkspace = workspace || workspaceCwd || process.cwd();
  const wantedDir = sessionsDirName(targetWorkspace);
  const scoped = workspaces.filter((ws) => allWorkspaces || ws.name === wantedDir);
  for (const ws of scoped) {
    const wsPath = path.join(base, ws.name);
    let entries = [];
    try {
      entries = fs.readdirSync(wsPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (/^mnemon[-_]/.test(entry.name)) continue; // Mnemon 内部整理/评审会话，不是人跟鱼的聊天
      const dir = path.join(wsPath, entry.name);
      let file = '';
      for (const name of SESSION_FILE_NAMES) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) {
          file = p;
          break;
        }
      }
      if (!file) continue;
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      sessions.push({
        key: `${ws.name}/${entry.name}`,
        short: entry.name.replace(/^session-/, '').slice(0, 8),
        file,
        mtimeMs: st.mtimeMs,
      });
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { base, sessions, scope: allWorkspaces ? 'all' : wantedDir };
}

function messageRows(raw, maxChars = MAX_MESSAGE_CHARS) {
  const rows = [];
  for (const m of parseSessionMessages(raw)) {
    if (!Number.isFinite(m.ms)) continue;
    const who = m.role === 'user' ? '主人' : '鱼';
    let text = String(m.text || '').replace(/\r\n/g, '\n').trim();
    if (!text) continue;
    if (maxChars && text.length > maxChars) text = `${text.slice(0, maxChars).trimEnd()}…`;
    rows.push({ ms: m.ms, who, text });
  }
  return rows;
}

function rangeOf(messages) {
  const first = localParts(new Date(messages[0].ms));
  const last = localParts(new Date(messages[messages.length - 1].ms));
  return first.date === last.date ? first.date : `${first.date} ~ ${last.date}`;
}

// 正文里每组末尾的标记是“已经写到第几条源消息”的真凭据；清单坏了也能靠它恢复，正文丢了就从头重导。
function parseMarkers(text) {
  const map = new Map();
  const re = new RegExp(MARKER_RE.source, 'gm');
  let m;
  while ((m = re.exec(String(text || '')))) {
    try {
      const o = JSON.parse(m[1]);
      if (o && typeof o.key === 'string' && Number.isFinite(Number(o.cursor))) {
        map.set(o.key, {
          cursor: Math.max(0, Math.floor(Number(o.cursor))),
          imported: Math.max(0, Math.floor(Number(o.imported) || 0)),
          short: typeof o.short === 'string' ? o.short : '',
          range: typeof o.range === 'string' ? o.range : '',
          marker: true,
        });
      }
    } catch {
      // 坏标记跳过
    }
  }
  return map;
}

function formatBlock(row, { continuation, msgs, endIndex, imported }) {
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
  })} -->`);
  lines.push('');
  return lines.join('\n');
}

// 一个会话的新消息按条数和字数切成若干块，每块都带累计游标；不再只留最后 80 条/14000 字。
function blockRows(row, startIndex, importedBefore) {
  const out = [];
  let i = startIndex;
  let imported = importedBefore;
  let continuation = row.priorBlocks;
  while (i < row.msgs.length) {
    const chunk = [];
    let chars = 0;
    while (i < row.msgs.length && chunk.length < MAX_MESSAGES_PER_BLOCK) {
      const m = row.msgs[i];
      if (chunk.length && chars + m.text.length > MAX_BLOCK_CHARS) break;
      chunk.push(m);
      chars += m.text.length;
      i++;
    }
    imported += chunk.length;
    out.push({
      msgs: chunk,
      endIndex: i,
      imported,
      text: formatBlock(row, { continuation, msgs: chunk, endIndex: i, imported }),
    });
    continuation = true;
  }
  return out;
}

function importSessionsUnlocked(root, opts = {}) {
  const force = Boolean(opts.force);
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
  const { base, sessions: found, scope } = discoverSessions(dshHome, {
    allWorkspaces,
    workspaceCwd,
    workspace,
  });
  if (!found.length) {
    return {
      ok: false,
      message: `没找到 DSH 的旧会话（范围：${allWorkspaces || workspace ? (allWorkspaces ? '全部工作区' : scope) : `当前工作区（${scope}）`}；看的是 ${base}）。`
        + ' 要跨工作区导入，请显式传 all_workspaces=true 或 workspace=<工作区路径>。',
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
  try { manifestRaw = fs.readFileSync(manifestPath, 'utf8'); } catch {}
  const oldManifest = readJsonMaybe(manifestPath, null);
  const oldSessions = oldManifest && oldManifest.sessions && typeof oldManifest.sessions === 'object' && !Array.isArray(oldManifest.sessions)
    ? oldManifest.sessions
    : {};
  const manifest = { version: 2, sessions: force ? {} : { ...oldSessions } };
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const markers = force ? new Map() : parseMarkers(existing);

  const chosen = [];
  const errors = [];
  let scanned = 0;
  let stoppedEarly = false;
  for (const s of found) {
    if (chosen.length >= limit) { stoppedEarly = true; break; }
    if (scanned >= maxScan) { stoppedEarly = true; break; }
    let raw;
    try {
      raw = readSessionText(s.file);
    } catch (e) {
      errors.push(`旧会话 ${s.short} 读不出来：${e && e.message ? e.message : e}`);
      continue;
    }
    const header = sessionHeader(raw);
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
    });
    if (!verdict.include) continue;
    // 不算被过滤掉的会话，扫描上限不会被别的预设/别的鱼窝耗光（M12）。
    scanned++;
    const rows = messageRows(raw, maxMessageChars);
    if (!rows.length) continue;

    const marker = markers.get(s.key);
    const oldEntry = force ? null : oldSessions[s.key];
    // force 时完全忽略旧正文标题/旧清单，按当前会话内容全量重导（H3）。
    // 老块标题是「## 旧会话 <short> · 日期」或「## 旧会话 <short>（续）· 日期」；
    // short 可能互为前缀（h3-1 / h3-10），必须按标题边界匹配，不能 includes 前缀。
    const legacyInBody = !force && new RegExp(`^## 旧会话 ${s.short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:（续）)? · `, 'm').test(existing);
    let cursor = 0;
    let imported = 0;
    let priorBlocks = false;
    if (marker) {
      cursor = Math.min(marker.cursor, rows.length);
      imported = marker.imported;
      priorBlocks = true;
    } else if (oldEntry && legacyInBody) {
      // 旧清单（v2 带 cursor；0.6 及更早只有 messages）配合正文老块：沿用清单游标，之后新消息增量补。
      const oldCursor = Number(oldEntry.cursor);
      cursor = Number.isFinite(oldCursor) && oldCursor >= 0 ? Math.min(Math.floor(oldCursor), rows.length) : rows.length;
      imported = Math.max(0, Math.floor(Number(oldEntry.imported ?? oldEntry.messages) || 0));
      priorBlocks = true;
    } else if (!oldEntry && legacyInBody) {
      // 正文有老块但清单没了：为了不重复，也当作已导入，游标同样记到当前长度。
      cursor = rows.length;
      priorBlocks = true;
    }
    // 其余情况（没有标记也没有旧清单、或清单说导过但正文里这一场已经没了）一律从 0 开始重导。

    let startIndex = cursor;
    if (Number.isFinite(sinceMs)) {
      const firstEligible = rows.findIndex((m) => m.ms >= sinceMs);
      // 按消息时间过滤，不看文件 mtime；早于 since 的消息不导。
      startIndex = firstEligible < 0 ? rows.length : Math.max(cursor, firstEligible);
    }

    const hasNew = startIndex < rows.length;
    if (hasNew) {
      chosen.push({
        ...s,
        msgs: rows,
        startIndex,
        importedBefore: imported,
        priorBlocks: !force && priorBlocks,
      });
    } else if (marker || oldEntry || legacyInBody) {
      // 没有新消息但已有进度：把进度写回 v2 清单（兼容老的 v1 清单迁移）。
      manifest.sessions[s.key] = {
        cursor: marker ? marker.cursor : cursor,
        imported: marker ? marker.imported : imported,
        mtimeMs: s.mtimeMs,
        importedAt: (oldEntry && oldEntry.importedAt) || (marker ? new Date().toISOString() : undefined),
        range: (oldEntry && oldEntry.range) || (marker ? marker.range : undefined),
        short: s.short,
      };
    }
  }

  scopeEngine.flushAdoptions();
  const scopeText = allWorkspaces ? '全部工作区' : scope;
  // 文件 mtime 早于 since 的会话上面已经读过内容（按消息时间判断），不会漏掉今天新追加的消息。
  if (!chosen.length) {
    const already = Object.keys(manifest.sessions).length;
    const errText = errors.length ? `；有 ${errors.length} 场读不出来：${errors.slice(0, 3).join('；')}` : '';
    const message = (already || errors.length
      ? `没有新的旧会话可导入（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；之前已导入 ${already} 场；想按最新重来可以传 force=true${errText}）。`
      : `旧会话目录里没找到能导入的对话（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；都是空的、系统消息或不是这个预设的）${errText}。`);
    // 清单与正文标记对不上时（比如清单丢了/坏了），即使没新消息也把 v2 清单补回去。
    const nextManifest = `${JSON.stringify(manifest, null, 2)}\n`;
    if (nextManifest !== manifestRaw && (markers.size || Object.keys(manifest.sessions).length || oldManifest)) {
      try { writeTextAtomic(manifestPath, nextManifest); } catch (e) {
        errors.push(`清单没写成：${e && e.message ? e.message : e}`);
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
    const sub = blockRows(row, s.startIndex, s.importedBefore);
    for (const b of sub) {
      blocks.push(b.text);
      totalMsgs += b.msgs.length;
      totalChars += b.text.length;
    }
    const last = sub[sub.length - 1];
    manifest.sessions[s.key] = {
      cursor: last.endIndex,
      imported: last.imported,
      mtimeMs: s.mtimeMs,
      importedAt: now,
      range: rangeOf(s.msgs.slice(s.startIndex)),
      short: s.short,
    };
  }
  const header = [
    '# 旧会话导入',
    '',
    '从 DSH 以前的会话里抄下来的对话。用 fish_search 搜这里面的词也能找到。',
    '',
  ].join('\n');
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
    const count = s.msgs.length - s.startIndex;
    return `旧会话 ${s.short}（${rangeOf(s.msgs.slice(s.startIndex))}，${count} 条）`;
  }).join('、');
  const lines = [
    `从旧会话里捞了 ${chosen.length} 场（共 ${totalMsgs} 条，约 ${Math.max(1, Math.round(totalChars / 1000))}K 字），写进了 ${dataDir}/${TARGET_REL}。`,
    `范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}。`,
    names,
    '以后想翻旧事用 fish_search 搜这里面的词就能找到。',
  ];
  if (errors.length) lines.push(`有 ${errors.length} 场没读成：${errors.slice(0, 3).join('；')}`);
  if (stoppedEarly) lines.push('这次到了每场导入上限，后面还有没导的会话；再调一次 fish_import 可以接着导入。');
  if (manifestError) lines.push(`（清单没写成：${manifestError}；正文里有进度标记，下次会据此恢复）`);
  return {
    ok: true,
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
