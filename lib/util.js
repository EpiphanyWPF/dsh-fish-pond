import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

// 写入守卫由 lock.js 在鱼窝事务的 AsyncLocalStorage 上下文里安装。
// 这样业务代码即使经过多层 helper，最终落盘前仍会重新核对锁所有权。
const writeGuardStorage = new AsyncLocalStorage();

export function runWithWriteGuard(guard, fn) {
  if (!guard) return fn();
  const parent = writeGuardStorage.getStore();
  const check = () => { parent?.(); guard(); };
  check();
  return writeGuardStorage.run(check, fn);
}

export function outsideWriteGuard(fn) {
  return writeGuardStorage.exit(fn);
}

export function assertWriteAllowed() {
  const guard = writeGuardStorage.getStore();
  if (typeof guard === 'function') guard();
}

export function readTextMaybe(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return fallback;
  }
}

/** 严格读文本：文件不存在返回 null，其他读取错误直接抛出（不能当成空文件）。 */
export function readTextOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`读取 ${file} 失败：${error?.message || error}`);
  }
}

export function readJsonMaybe(file, fallback = null) {
  const text = readTextMaybe(file, '');
  if (!text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 严格读 JSON：文件不存在返回 null，读取失败、空文件或 JSON 损坏都抛出。 */
export function readJsonOrNull(file) {
  const text = readTextOrNull(file);
  if (text === null) return null;
  if (!text.trim()) throw new Error(`${file} 是空文件，读不出内容`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} 解析失败：${error?.message || error}`);
  }
}

export function expiresAtMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return NaN;
    if (/^\d+$/.test(s)) return Number(s);
    return Date.parse(s);
  }
  return NaN;
}

function fsyncBestEffort(target, flags = 'r') {
  try {
    const fd = fs.openSync(target, flags);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // Windows 上打不开目录、有的文件系统不支持 fsync：尽力而为，不影响正确性。
  }
}

export function writeTextAtomic(file, text) {
  assertWriteAllowed();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  // 先把数据刷到盘，再改名；崩掉时最多少一份新文件，不会留下半截内容。
  fsyncBestEffort(tmp, 'r+');
  try {
    assertWriteAllowed();
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能已经不在 */ }
    throw error;
  }
  // 目录 fsync 在 POSIX 上保证 rename 本身落盘；Windows 不支持，会自动忽略。
  fsyncBestEffort(dir, 'r');
}

export function writeIfMissing(file, text) {
  assertWriteAllowed();
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertWriteAllowed();
  try {
    fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  return true;
}

export function localParts(date = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  return {
    date: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    iso: date.toISOString(),
  };
}

export function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

/** Compact YYYYMMDD date in the requested IANA time zone. */
export function dateKeyInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  return `${get('year')}${get('month')}${get('day')}`;
}

export function capText(text, limit, fileLabel) {
  const s = String(text ?? '').trimEnd();
  if (s.length <= limit) return s;
  return `${s.slice(0, Math.max(0, limit))}\n…（截断了，全文在 ${fileLabel}）`;
}

/** DSH 会话目录用的工作区目录名（与 DSH 自己的命名规则一致）。 */
export function sessionsDirName(cwd) {
  return `--${path.resolve(String(cwd)).replace(/[:\\/]+/g, '-')}--`;
}

/** DSH 的用户数据根目录，由 DSH_HOME 覆盖默认位置。 */
export function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** 当前 Node 是否带 zstd 解压（Node >=22.15 且 <23.0，或 >=23.8 才有）。 */
export function hasZstd() {
  return typeof zlib.zstdDecompressSync === 'function';
}

export function zstdHint() {
  return `当前 Node ${process.version} 没有 zstd 解压能力（DSH 的会话记录需要它：请用 Node >=22.15 且 <23.0，或 >=23.8）。`;
}

/** 文件名安全的短 hash，用于损坏备份等稳定命名。 */
export function shortHash(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 10);
}
