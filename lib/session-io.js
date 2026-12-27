// DSH 会话记录的共用读取/解析：chat-memory（最近对话）和 import（旧会话导入）都走这里，
// 保证两边认得的格式、过滤规则、时间归属一致。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { hasZstd, zstdHint } from './util.js';

/** 会话文件格式，按优先级排列。 */
export const SESSION_FILE_NAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd'];

/** 在会话目录里找可读的会话文件；找不到返回 null。 */
export function findSessionFile(dir) {
  for (const name of SESSION_FILE_NAMES) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // 试下一个格式
    }
  }
  return null;
}

// --- 会话文件是多个 zstd 帧拼的，先扫出每帧的字节范围，再从后往前解 ---
export function frameSpans(buf) {
  const MAGIC = 0xFD2FB528;
  const fcsSizes = [0, 2, 4, 8];
  const didSizes = [0, 1, 2, 4];
  const spans = [];
  let off = 0;
  let truncated = false;
  while (off < buf.length) {
    const start = off;
    try {
      if (off + 4 > buf.length) throw new Error('short frame header');
      if (buf.readUInt32LE(off) !== MAGIC) throw new Error('bad frame magic');
      off += 4;
      if (off >= buf.length) throw new Error('truncated frame header');
      const fhd = buf[off++];
      const fcsFlag = fhd >> 6;
      const single = (fhd >> 5) & 1;
      const checksum = (fhd >> 2) & 1;
      const didFlag = fhd & 3;
      if (!single) off += 1;
      off += didSizes[didFlag];
      off += fcsFlag === 0 ? (single ? 1 : 0) : fcsSizes[fcsFlag];
      if (off > buf.length) throw new Error('truncated frame header');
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
      if (off > buf.length) throw new Error('truncated frame');
      spans.push([start, off]);
    } catch {
      // 尾帧不完整/坏帧：已解出的帧照用，但把“有截断”标出来，调用方可以告警。
      truncated = true;
      break;
    }
  }
  spans.truncated = truncated;
  return spans;
}

export function decodeSpanBuffer(buf, span) {
  return zlib.zstdDecompressSync(buf.subarray(span[0], span[1]));
}

export function decodeSpan(buf, span) {
  return decodeSpanBuffer(buf, span).toString('utf8');
}

// M10：JSONL 中间/末尾的坏行都数出来，调用方可以把“有坏行被跳过”告警给用户。
function scanJsonLines(text) {
  let badLines = 0;
  let lastBad = false;
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { JSON.parse(t); lastBad = false; } catch { badLines++; lastBad = true; }
  }
  return { badLines, lastBad };
}

export function countBadSessionLines(text) {
  return scanJsonLines(text).badLines;
}

function sessionTextResult(file) {
  const buf = fs.readFileSync(file);
  const label = `${file.split(/[\\/]/).slice(-2).join('/')}`;
  if (!/\.zstd$/i.test(file)) {
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const scan = scanJsonLines(text);
    return { text, truncated: scan.lastBad, badLines: scan.badLines };
  }
  if (!hasZstd()) {
    const err = new Error(zstdHint());
    err.code = 'ZSTD_MISSING';
    throw err;
  }
  let firstError = null;
  try {
    const spans = frameSpans(buf);
    if (spans.length) {
      // M13：先把所有帧解压成 Buffer，拼完再整体做一次 UTF-8 解码，避免中文字符被帧边界拆坏。
      const all = Buffer.concat(spans.map((span) => decodeSpanBuffer(buf, span)));
      const text = all.toString('utf8').replace(/^\uFEFF/, '');
      const scan = scanJsonLines(text);
      return { text, truncated: Boolean(spans.truncated) || scan.lastBad, badLines: scan.badLines };
    }
    firstError = new Error('没有找到完整的 zstd 帧');
  } catch (e) {
    firstError = e;
  }
  try {
    const text = zlib.zstdDecompressSync(buf).toString('utf8').replace(/^\uFEFF/, '');
    const scan = scanJsonLines(text);
    return { text, truncated: scan.lastBad, badLines: scan.badLines };
  } catch (e) {
    throw new Error(`会话文件读不出来（${label}）：${e?.message || e || firstError?.message || '解压失败'}`);
  }
}

/**
 * 真正把会话文件读成文本。压缩/解压失败会抛出带文件名和原因的明确错误，
 * 不能再悄悄当成“没有记录”。
 */
export function readSessionText(file) {
  return sessionTextResult(file).text;
}

/** 同 readSessionText，但额外返回 truncated（尾帧不完整/截断）和 badLines（读不懂的 JSONL 行数）；供需要告警的调用方使用。 */
export function readSessionTextResult(file) {
  return sessionTextResult(file);
}

// 单独的自动提醒没有真人对话。混合会话必须保留，坏行由读取方报告。
export function onlyScheduledMessages(raw) {
  if (!raw.includes('"schedule"')) return false;
  let scheduled = false;
  for (const line of raw.split('\n')) {
    if (!line.includes('user/message')) continue;
    let event;
    try { event = JSON.parse(line); } catch { return false; }
    if (event.type !== 'user/message') continue;
    if (event.data?.source?.kind === 'user') return false;
    if (event.data?.source?.kind === 'schedule') scheduled = true;
  }
  return scheduled;
}

export function sessionHeader(raw) {
  for (const line of String(raw || '').split('\n')) {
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

export function sessionPreset(header) {
  if (!header) return '';
  return String(header.agentPreset || header.presetId || header.preset || '').trim();
}

export function textOfParts(parts) {
  if (parts == null) return '';
  if (typeof parts === 'string') return parts.trim();
  if (Array.isArray(parts)) {
    return parts
      .filter((c) => c && typeof c === 'object' && ['text', 'input_text', 'output_text'].includes(c.type))
      .map((c) => c.text || '')
      .join('\n')
      .trim();
  }
  if (typeof parts === 'object' && typeof parts.text === 'string') return parts.text.trim();
  return '';
}

export const AUTO_USER_MARKERS = [
  '[SCHEDULE REMINDER]',
  '[SCHEDULED MESSAGE',
  '【大肥鱼 · 心跳】',
  '【每周记忆整理',
  '【鱼塘心跳】',
  'Compressed conversation section',
  'This is a scheduled message from the user',
];

// 系统注入的伪“用户消息”（时间上下文、记忆快照、定时提醒等），不是主人说的话。
// M15/M19：只在消息开头匹配整条系统消息，不再任意行首匹配；
// 主人多行消息里第二行引用系统提示/日志时，整轮真实对话不能被误删。
export const SYS_FILTER = [
  /^time sampled while preparing/i,
  /^browser time zone/i,
  /^mnemon runtime memory snapshot/i,
  /^\[MNEMON\]/i,
  /^\[SCHEDULE REMINDER\]/i,
  /^this is a scheduled message from the user/i,
  /^\s*"?schedule_id_json"?\s*:/i,
  /^\[Compressed conversation section\]/i,
  /^<system-reminder>/i,
  /^【[^】]*心跳】/,
];

export function cleanUserText(text) {
  return String(text)
    .replace(/^-\s*Image:.*$/gm, '[图片]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isAutoUserText(text) {
  // M15/M19：只在消息开头认自动消息标记；用户聊天里提到或在第二行引用这些词不算自动轮。
  const s = String(text || '').trimStart();
  return AUTO_USER_MARKERS.some((m) => s.startsWith(m));
}

export function isSystemText(text) {
  const s = String(text || '').trimStart();
  return SYS_FILTER.some((r) => r.test(s));
}

function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) return Number(s);
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * 解析会话里的用户/鱼消息。自动触发的轮次（定时提醒、心跳等）整轮跳过，
 * 包括它后面紧跟的 assistant 回复；连续 assistant 消息全部保留（不覆盖）。
 * 文字保留原始换行，输出侧要一行时再自己压。
 */
function* sessionEvents(text) {
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    try { yield JSON.parse(line); } catch { continue; }
  }
}

export function parseSessionMessages(text) {
  return parseSessionEvents(sessionEvents(text));
}

// 实时事件和落盘 JSONL 共用一套来源与正文过滤，避免把插件消息再当原话引用。
export function parseSessionEvents(events) {
  const msgs = [];
  let autoTurn = false;
  for (const o of events) {
    if (!o) continue;
    const ms = parseTime(o.time);
    if (o.type === 'user/message') {
      const d = o.data || {};
      const kind = d.source && d.source.kind;
      // 时间、记忆等附加内容可能紧跟真人输入，不能连带屏蔽鱼的下一句回复。
      if (kind !== 'user' && kind !== 'schedule') continue;
      const raw = textOfParts(d.content);
      if (kind === 'schedule' || (raw && (isAutoUserText(raw) || isSystemText(raw)))) {
        autoTurn = true;
        continue;
      }
      if (kind !== 'user' || !raw) continue;
      autoTurn = false;
      const cleaned = cleanUserText(raw);
      if (cleaned) msgs.push({ role: 'user', text: cleaned, ms });
    } else if (o.type === 'assistant/message') {
      if (autoTurn) continue;
      const m = o.data && o.data.message;
      if (!m) continue;
      const reply = textOfParts(m.content);
      if (!reply) continue;
      msgs.push({ role: 'assistant', text: reply, ms });
    }
  }
  return msgs;
}

/** 把消息流按“主人一句 + 鱼的回话”归轮；连续的用户消息合并，连续的鱼回复用换行拼起来。 */
export function groupRounds(msgs, fallbackMs) {
  const rounds = [];
  let cur = null;
  for (const m of msgs) {
    if (m.role === 'user') {
      if (cur && !cur.assistant) {
        cur.user += '\n' + m.text;
        cur.ms = cur.ms || m.ms;
      } else {
        if (cur) rounds.push(cur);
        cur = { user: m.text, assistant: '', ms: m.ms || null };
      }
    } else if (m.role === 'assistant') {
      if (!cur) continue;
      cur.assistant = cur.assistant ? `${cur.assistant}\n${m.text}` : m.text;
      cur.ms = cur.ms || m.ms;
    }
  }
  if (cur) rounds.push(cur);
  for (const r of rounds) if (!r.ms) r.ms = fallbackMs || Date.now();
  return rounds;
}
