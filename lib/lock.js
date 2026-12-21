// 鱼窝写锁（0.8.0）：提交、导入、摘要、初始化等所有读改写共用同一把锁。
// 锁带 owner token 和心跳；释放时核对 owner，只删自己的锁。
// 旧格式锁（0.7.0 及以前没有 token / beatAt）沿用 60 秒过期，方便老用户平滑升级。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeTextAtomic } from './util.js';

export const POND_LOCK_NAME = '.commit.lock';
export const LOCK_LEASE_MS = 60_000; // 旧格式锁 / 坏锁文件的过期阈值
export const LOCK_HARD_STALE_MS = 10 * 60_000; // 有 owner token 的锁，超过这么久没心跳才允许接管

const held = new Map();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function normKey(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function readLock(lockFile) {
  let raw;
  try {
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  let info = null;
  try { info = JSON.parse(raw); } catch { /* 坏内容按时间判断 */ }
  let mtimeMs = Date.now();
  try { mtimeMs = fs.statSync(lockFile).mtimeMs; } catch { /* 刚被释放 */ }
  return { raw, info, mtimeMs };
}

/**
 * 锁是否已失效。
 * - 旧格式（无 version:2 / token）：沿用 60 秒过期，并保留“同机死进程立即失效”。
 * - 新格式：同机进程还活着时，只有在心跳超过 hardStaleMs（默认 10 分钟）后才算过期；
 *   心跳续期由 touch() 完成，所以活进程不会被 60 秒超时误抢。
 */
export function lockIsStale(lockFile, { staleMs = LOCK_LEASE_MS, hardStaleMs = LOCK_HARD_STALE_MS, now = Date.now() } = {}) {
  const cur = readLock(lockFile);
  if (!cur) return false;
  const { info } = cur;
  const at = info && Number.isFinite(Number(info.at)) ? Number(info.at) : cur.mtimeMs;
  const beat = info && Number.isFinite(Number(info.beatAt)) ? Number(info.beatAt) : at;
  const age = now - beat;
  if (!info || info.version !== 2 || typeof info.token !== 'string' || !info.token) {
    if (now - at > staleMs) return true;
    if (info && info.host === os.hostname() && Number.isInteger(info.pid) && !pidAlive(info.pid)) return true;
    return false;
  }
  if (info.host === os.hostname() && Number.isInteger(info.pid)) {
    if (!pidAlive(info.pid)) return true;
    return age > hardStaleMs;
  }
  return age > hardStaleMs;
}

export function lockOwner(lockFile) {
  const cur = readLock(lockFile);
  if (!cur || !cur.info) return '';
  const pid = cur.info.pid ? `pid ${cur.info.pid}` : '';
  const host = cur.info.host && cur.info.host !== os.hostname() ? `@${cur.info.host}` : '';
  return `${pid}${host}`;
}

function reapStale(lockFile, opts) {
  if (!lockIsStale(lockFile, opts)) return false;
  // 原子改名抢走旧锁：改名成功后核对内容确实过期才删；若已被别人换成新锁就尽量放回。
  const tmp = `${lockFile}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockFile, tmp);
  } catch (e) {
    if (e && e.code === 'ENOENT') return true; // 已经被释放，直接重试拿锁
    return false;
  }
  let stale = true;
  try { stale = lockIsStale(tmp, opts); } catch { stale = true; }
  if (stale) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 留下的旧锁文件不影响新锁 */ }
    return true;
  }
  try {
    if (!fs.existsSync(lockFile)) fs.renameSync(tmp, lockFile);
    else fs.rmSync(tmp, { force: true });
  } catch { /* 放不回去就等过期 */ }
  return false;
}

function touchRecord(rec) {
  if (Date.now() - rec.lastTouch < 500) return;
  const cur = readLock(rec.lockFile);
  if (!cur || !cur.info || cur.info.token !== rec.token) return;
  const beatAt = Date.now();
  try {
    writeTextAtomic(rec.lockFile, JSON.stringify({ ...cur.info, beatAt }));
    rec.lastTouch = beatAt;
  } catch { /* 心跳失败就等下一阶段再续 */ }
}

function makeHandle(rec) {
  rec.depth++;
  let released = false;
  return {
    lockFile: rec.lockFile,
    token: rec.token,
    pid: rec.pid,
    host: rec.host,
    touch() {
      if (!released) touchRecord(rec);
    },
    release() {
      if (released) return;
      released = true;
      rec.depth--;
      if (rec.depth > 0) return;
      if (held.get(rec.key) === rec) held.delete(rec.key);
      const cur = readLock(rec.lockFile);
      // 只删自己的锁：内容对不上（被接管/损坏/已释放）就不动。
      if (cur && cur.info && cur.info.token === rec.token) {
        try { fs.rmSync(rec.lockFile, { force: true }); } catch { /* 过期后自会失效 */ }
      }
    },
  };
}

export function acquireLock(lockFile, { timeoutMs = 5000, retryMs = 40, staleMs = LOCK_LEASE_MS, hardStaleMs = LOCK_HARD_STALE_MS } = {}) {
  const key = normKey(lockFile);
  const existing = held.get(key);
  if (existing) return makeHandle(existing);

  const dir = path.dirname(key);
  fs.mkdirSync(dir, { recursive: true });
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let owner = '';
  while (true) {
    const now = Date.now();
    const payload = JSON.stringify({
      version: 2,
      pid: process.pid,
      host: os.hostname(),
      token,
      at: now,
      beatAt: now,
    });
    try {
      const fd = fs.openSync(key, 'wx');
      try {
        fs.writeSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const rec = { key, lockFile: key, token, pid: process.pid, host: os.hostname(), depth: 0, lastTouch: now };
      held.set(key, rec);
      return makeHandle(rec);
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      owner = lockOwner(key);
      if (reapStale(key, { staleMs, hardStaleMs })) continue;
      if (Date.now() >= deadline) {
        const err = new Error(
          `记忆写入正忙：另一个进程${owner ? `（${owner}）` : ''}正在写鱼窝记忆，等了 ${timeoutMs}ms 还没拿到锁（memory/${path.basename(key)}）。`
          + '等它写完再试；如果确认没有别的写入，可检查锁文件里 pid 是否还活着（活进程会心跳续期，不会按 60 秒误抢）。',
        );
        err.code = 'COMMIT_LOCKED';
        throw err;
      }
      sleepSync(Math.min(retryMs, Math.max(1, deadline - Date.now())));
    }
  }
}

export function releaseLock(handle) {
  if (handle && typeof handle.release === 'function') handle.release();
}

/** 同步执行 fn 并全程持锁；同一进程内嵌套调用会复用同一把锁（计数释放），不会自己锁死自己。 */
export function withLock(lockFile, fn, opts = {}) {
  const handle = acquireLock(lockFile, opts);
  try {
    return fn(handle);
  } finally {
    handle.release();
  }
}

export function pondLockFile(root) {
  return path.join(path.resolve(root), 'memory', POND_LOCK_NAME);
}

export function acquirePondLock(root, opts = {}) {
  const lockFile = pondLockFile(root);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  return acquireLock(lockFile, opts);
}

export function withPondLock(root, fn, opts = {}) {
  return withLock(pondLockFile(root), fn, opts);
}
