// 鱼窝写锁（0.8.6）：提交、导入、摘要、初始化等所有读改写共用同一把锁。
// 锁带 owner token 和自动心跳；释放时核对 owner，只删自己的锁，释放异常也不会卡队列。
// 同进程重入只允许同一条调用链（AsyncLocalStorage）；独立的异步操作不能复用别人持有的锁。
// 旧格式锁（0.7.0 及以前没有 token / beatAt）沿用 60 秒过期，方便老用户平滑升级。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeTextAtomic } from './util.js';

export const POND_LOCK_NAME = '.commit.lock';
export const LOCK_LEASE_MS = 60_000; // 旧格式锁 / 坏锁文件的过期阈值
export const LOCK_HARD_STALE_MS = 10 * 60_000; // 有 owner token 的锁，超过这么久没心跳才允许接管
const LOCK_BEAT_MS = 15_000; // 持锁期间自动续期间隔
const REAP_GUARD_STALE_MS = 5_000;

const held = new Map();
const lockContext = new AsyncLocalStorage();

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

export function normalizeLockKey(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function normKey(p) {
  return normalizeLockKey(p);
}

function currentTokenMap() {
  const store = lockContext.getStore();
  return store && store.lockTokens instanceof Map ? store.lockTokens : null;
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
 *   心跳续期由自动定时器 + touch() 完成，所以活进程不会被 60 秒超时误抢。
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
  try {
    const cur = readLock(lockFile);
    if (!cur || !cur.info) return '';
    const pid = cur.info.pid ? `pid ${cur.info.pid}` : '';
    const host = cur.info.host && cur.info.host !== os.hostname() ? `@${cur.info.host}` : '';
    return `${pid}${host}`;
  } catch {
    return '';
  }
}

/**
 * 清理过期锁。用单独的 reclaim 互斥文件保证同一时间只有一个进程在接管，
 * 且拿到互斥后重新确认过期才删除，避免把别人刚建好的新锁移走（H6-C）。
 */
function reapStale(lockFile, opts) {
  try {
    if (!lockIsStale(lockFile, opts)) return false;
  } catch {
    return false;
  }
  const guard = `${lockFile}.reap`;
  let guardFd = null;
  try {
    guardFd = fs.openSync(guard, 'wx');
    try { fs.writeSync(guardFd, String(process.pid)); } catch { /* 守卫内容不是关键 */ }
  } catch (e) {
    if (guardFd !== null) {
      try { fs.closeSync(guardFd); } catch { /* ignore */ }
      guardFd = null;
    }
    if (e && e.code === 'EEXIST') {
      try {
        if (Date.now() - fs.statSync(guard).mtimeMs > REAP_GUARD_STALE_MS) fs.rmSync(guard, { force: true });
      } catch { /* ignore */ }
    }
    return false;
  }
  try {
    // 拿到守卫后再确认一次，过期状态可能已经变了。
    if (!lockIsStale(lockFile, opts)) return false;
    try {
      fs.rmSync(lockFile, { force: true });
      return true;
    } catch {
      return false;
    }
  } finally {
    if (guardFd !== null) {
      try { fs.closeSync(guardFd); } catch { /* ignore */ }
    }
    try { fs.rmSync(guard, { force: true }); } catch { /* ignore */ }
  }
}

function touchRecord(rec) {
  if (rec.released) return;
  if (rec.timer) rec.lastTouch = Date.now() - 1; // 定时器触发时跳过节流
  if (Date.now() - rec.lastTouch < 500) return;
  let cur;
  try {
    cur = readLock(rec.lockFile);
  } catch {
    return;
  }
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
    key: rec.key,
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
      rec.released = true;
      if (rec.timer) {
        clearInterval(rec.timer);
        rec.timer = null;
      }
      if (held.get(rec.key) === rec) held.delete(rec.key);
      // 只删自己的锁：内容对不上（被接管/损坏/已释放）就不动。
      // 释放途中读文件/删文件出错（Windows 占用、权限变化）不能再抛出，否则调用方的 finally 会被打断（H1-R）。
      try {
        const cur = readLock(rec.lockFile);
        if (cur && cur.info && cur.info.token === rec.token) {
          try { fs.rmSync(rec.lockFile, { force: true }); } catch { /* 过期后自会失效 */ }
        }
      } catch { /* 释放失败就留给过期机制，不卡上层 */ }
    },
  };
}

/**
 * 在持锁句柄所在的调用链里运行 fn（同步或 async 都可以）。只有这条调用链能重入同一把锁，
 * 其他独立的异步调用拿同一把锁会得到 COMMIT_LOCKED，而不会偷偷复用初始化持有的锁（H6-B）。
 */
export function runWithLock(handle, fn) {
  const prev = currentTokenMap();
  const map = new Map(prev ? prev.entries() : []);
  if (handle && handle.key && handle.token) map.set(handle.key, handle.token);
  return lockContext.run({ lockTokens: map }, fn);
}

export function acquireLock(lockFile, { timeoutMs = 5000, retryMs = 40, staleMs = LOCK_LEASE_MS, hardStaleMs = LOCK_HARD_STALE_MS } = {}) {
  const key = normKey(lockFile);
  const existing = held.get(key);
  if (existing) {
    const tokens = currentTokenMap();
    if (tokens && tokens.get(key) === existing.token) return makeHandle(existing);
    const err = new Error(
      `记忆写入正忙：同一进程里另一个操作正在写这个鱼窝，不能并发写入（${path.basename(key)}）。等它完成再试。`,
    );
    err.code = 'COMMIT_LOCKED';
    throw err;
  }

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
    let created = false;
    try {
      const fd = fs.openSync(key, 'wx');
      created = true;
      try {
        fs.writeSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      const rec = {
        key,
        lockFile: key,
        token,
        pid: process.pid,
        host: os.hostname(),
        depth: 0,
        lastTouch: now,
        released: false,
        timer: null,
      };
      held.set(key, rec);
      // 自动续期：异步等待（例如等定时服务）期间也不会被当成过期锁接管（H6-A）。
      rec.timer = setInterval(() => touchRecord(rec), LOCK_BEAT_MS);
      if (rec.timer && typeof rec.timer.unref === 'function') rec.timer.unref();
      return makeHandle(rec);
    } catch (e) {
      // 独占创建成功后写入/刷盘失败：立刻清掉自己刚建的锁文件，别留给后续操作超时（M31）。
      if (created) {
        try { fs.rmSync(key, { force: true }); } catch { /* ignore */ }
      }
      if (!e || e.code !== 'EEXIST') throw e;
      owner = lockOwner(key);
      if (reapStale(key, { staleMs, hardStaleMs })) continue;
      if (Date.now() >= deadline) {
        const err = new Error(
          `记忆写入正忙：另一个进程${owner ? `（${owner}）` : ''}正在写鱼窝记忆，等了 ${timeoutMs}ms 还没拿到锁（memory/${path.basename(key)}）。`
          + '等它写完再试；如果确认没有别的写入，可检查锁文件里 pid 是否还活着（活进程会自动续期，不会被按 60 秒误抢）。',
        );
        err.code = 'COMMIT_LOCKED';
        throw err;
      }
      sleepSync(Math.min(retryMs, Math.max(1, deadline - Date.now())));
    }
  }
}

export function releaseLock(handle) {
  // 释放永远不抛出（H1-R）；拿锁句柄里的 release 已经做了兜底。
  try {
    if (handle && typeof handle.release === 'function') handle.release();
  } catch { /* ignore */ }
}

/** 同步执行 fn 并全程持锁；同一调用链里的嵌套调用会复用同一把锁（计数释放），不会自己锁死自己。 */
export function withLock(lockFile, fn, opts = {}) {
  const handle = acquireLock(lockFile, opts);
  try {
    return runWithLock(handle, () => fn(handle));
  } finally {
    releaseLock(handle);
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
