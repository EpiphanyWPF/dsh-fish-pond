import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  hasZstd,
  localParts,
  readJsonMaybe,
  sessionsDirName,
  writeTextAtomic,
  zstdHint,
} from './util.js';

const TARGET_REL = 'memory/imported-sessions.md';
const MANIFEST_NAME = '.imported-sessions.json';
const MAX_MESSAGE_CHARS = 1200;
const MAX_MESSAGES_PER_SESSION = 80;
const MAX_SESSION_CHARS = 14000;
const MAX_SESSIONS_DEFAULT = 20;

const SYS_FILTER = [
  /time sampled while preparing/i,
  /browser time zone/i,
  /mnemon runtime memory snapshot/i,
  /^\[MNEMON\]/i,
  /^\[SCHEDULE REMINDER\]/i,
  /this is a scheduled message from the user/i,
  /schedule_id_json/i,
  /^\[Compressed conversation section\]/i,
  /^<system-reminder>/i,
  /^【[^】]*心跳】/,
];

export function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function decompressFrames(buf) {
  const MAGIC = 0xFD2FB528;
  const fcsSizes = [0, 2, 4, 8];
  const didSizes = [0, 1, 2, 4];
  const texts = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    if (buf.readUInt32LE(off) !== MAGIC) break;
    const start = off;
    off += 4;
    const fhd = buf[off++];
    const fcsFlag = fhd >> 6;
    const single = (fhd >> 5) & 1;
    const checksum = (fhd >> 2) & 1;
    const didFlag = fhd & 3;
    if (!single) off += 1;
    off += didSizes[didFlag];
    off += fcsFlag === 0 ? (single ? 1 : 0) : fcsSizes[fcsFlag];
    while (true) {
      if (off + 3 > buf.length) throw new Error('truncated block');
      const bh = buf.readUIntLE(off, 3);
      off += 3;
      const last = bh & 1;
      const type = (bh >> 1) & 3;
      const size = bh >>> 3;
      if (type === 0) off += size;
      else if (type === 1) off += 1;
      else if (type === 2) off += size;
      else throw new Error('reserved block type');
      if (last) break;
    }
    if (checksum) off += 4;
    texts.push(zlib.zstdDecompressSync(buf.subarray(start, off)).toString('utf8'));
  }
  return texts.join('');
}

function readSessionFile(file) {
  const buf = fs.readFileSync(file);
  if (file.endsWith('.zstd')) {
    if (!hasZstd()) throw new Error(zstdHint());
    try {
      return decompressFrames(buf);
    } catch {
      // 有些版本只写了一帧。
    }
    try {
      return zlib.zstdDecompressSync(buf).toString('utf8');
    } catch {
      return '';
    }
  }
  return buf.toString('utf8');
}

function sessionHeader(raw) {
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && o.type === 'session') return o;
    } catch {
      // 跳过坏行继续找头
    }
  }
  return null;
}

function sessionPreset(header) {
  if (!header) return '';
  return String(header.agentPreset || header.presetId || header.preset || '').trim();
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
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd']) {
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

function textOfParts(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((x) => x && typeof x === 'object' && ['text', 'input_text', 'output_text'].includes(x.type))
      .map((x) => x.text || '')
      .join('\n');
  }
  if (typeof content === 'object' && content.text) return String(content.text);
  return '';
}

function parseMessages(raw) {
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    let who = '';
    let text = '';
    if (o.type === 'user/message') {
      const d = o.data || {};
      if (!d.source || d.source.kind !== 'user') continue;
      who = '主人';
      text = textOfParts(d.content);
    } else if (o.type === 'assistant/message') {
      const m = o.data && o.data.message;
      if (!m) continue;
      who = '鱼';
      text = textOfParts(m.content);
    } else {
      continue;
    }
    text = String(text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (SYS_FILTER.some((r) => r.test(text))) continue;
    const ms = typeof o.time === 'number' ? o.time : Date.parse(o.time);
    if (!Number.isFinite(ms)) continue;
    if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS).trimEnd()}…`;
    rows.push({ ms, who, text });
  }
  return rows;
}

function trimMessages(messages) {
  const out = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (out.length >= MAX_MESSAGES_PER_SESSION) break;
    if (chars + m.text.length > MAX_SESSION_CHARS && out.length >= 6) break;
    out.push(m);
    chars += m.text.length;
  }
  out.reverse();
  return out;
}

function rangeOf(messages) {
  const first = localParts(new Date(messages[0].ms));
  const last = localParts(new Date(messages[messages.length - 1].ms));
  return first.date === last.date ? first.date : `${first.date} ~ ${last.date}`;
}

function formatSession(session, range) {
  const lines = ['', `## 旧会话 ${session.short} · ${range}`, ''];
  for (const m of session.msgs) {
    const p = localParts(new Date(m.ms));
    lines.push(`### ${p.date} ${p.time} · ${m.who}`, '', m.text, '');
  }
  return lines.join('\n');
}

export function importSessions(root, opts = {}) {
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || MAX_SESSIONS_DEFAULT)));
  const force = Boolean(opts.force);
  const dshHome = opts.dshHome || defaultDshHome();
  const allWorkspaces = opts.allWorkspaces === true;
  const workspaceCwd = opts.workspaceCwd || opts.cwd || process.cwd();
  const workspace = opts.workspace ? String(opts.workspace).trim() : '';
  const presetId = String(opts.presetId || '').trim();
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
  if (!hasZstd() && found.some((s) => s.file.endsWith('.zstd'))) {
    return { ok: false, message: `${zstdHint()} 旧会话现在读不了，请升级 Node 后再试。` };
  }

  const manifestPath = path.join(root, MANIFEST_NAME);
  const target = path.join(root, TARGET_REL);
  const dataDir = String(opts.dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  const oldManifest = readJsonMaybe(manifestPath, null) || { version: 1, sessions: {} };
  const manifest = force || !oldManifest.sessions
    ? { version: 1, sessions: {} }
    : { version: 1, sessions: { ...oldManifest.sessions } };

  const chosen = [];
  let scanned = 0;
  for (const s of found) {
    if (scanned >= 400) break;
    if (Number.isFinite(sinceMs) && s.mtimeMs < sinceMs) continue;
    if (!force && manifest.sessions[s.key]) continue;
    scanned++;
    let raw;
    try {
      raw = readSessionFile(s.file);
    } catch {
      continue;
    }
    // 会话头里带预设的，只收目标预设的会话（比如鱼塘预设，不混进普通编程助手对话）；
    // 老会话头里没有 agentPreset 时识别不了，按工作区隔离后保守收下。
    const preset = sessionPreset(sessionHeader(raw));
    if (preset && presetId && preset !== presetId) continue;
    const msgs = trimMessages(parseMessages(raw));
    if (!msgs.length) continue;
    chosen.push({ ...s, msgs, range: rangeOf(msgs) });
    if (chosen.length >= limit) break;
  }

  const scopeText = allWorkspaces ? '全部工作区' : scope;
  if (!chosen.length) {
    const already = Object.keys(manifest.sessions).length;
    return {
      ok: true,
      imported: 0,
      message: already
        ? `没有新的旧会话可导入（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；之前已导入 ${already} 场；想按最新重来可以传 force=true）。`
        : `旧会话目录里没找到能导入的对话（范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}；都是空的、系统消息或不是这个预设的）。`,
    };
  }

  chosen.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const blocks = chosen.map((s) => formatSession(s, s.range));
  const header = [
    '# 旧会话导入',
    '',
    '从 DSH 以前的会话里抄下来的对话。用 fish_search 搜这里面的词也能找到。',
    '',
  ].join('\n');
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const text = force || !existing.trim()
    ? `${header}${blocks.join('\n')}`
    : `${existing.trimEnd()}\n${blocks.join('\n')}\n`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeTextAtomic(target, text);

  const now = new Date().toISOString();
  for (const s of chosen) {
    manifest.sessions[s.key] = {
      mtimeMs: s.mtimeMs,
      importedAt: now,
      messages: s.msgs.length,
      range: s.range,
    };
  }
  writeTextAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const totalMsgs = chosen.reduce((n, s) => n + s.msgs.length, 0);
  const totalChars = blocks.join('').length;
  const names = chosen.map((s) => `旧会话 ${s.short}（${s.range}，${s.msgs.length} 条）`).join('、');
  return {
    ok: true,
    imported: chosen.length,
    messages: totalMsgs,
    chars: totalChars,
    file: `${dataDir}/${TARGET_REL}`,
    message: [
      `从旧会话里捞了 ${chosen.length} 场（共 ${totalMsgs} 条，约 ${Math.max(1, Math.round(totalChars / 1000))}K 字），写进了 ${dataDir}/${TARGET_REL}。`,
      `范围：${scopeText}${presetId ? `，预设：${presetId}` : ''}。`,
      names,
      '以后想翻旧事用 fish_search 搜这里面的词就能找到。',
    ].join('\n'),
  };
}
