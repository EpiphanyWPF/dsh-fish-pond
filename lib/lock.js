// 鱼窝写锁（0.8.6）：提交、导入、摘要、初始化等所有读改写共用同一把锁。
// 锁带 owner token 和自动心跳；释放时核对 owner，只删自己的锁，释放异常也不会卡队列。
// 同进程重入只允许同一条调用链（AsyncLocalStorage）；独立的异步操作不能复用别人持有的锁。
// 旧格式锁（0.7.0 及以前没有 token / beatAt）沿用 60 秒过期，方便老用户平滑升级。
// 自动续期由 15 秒定时器负责；它只能在事件循环有空时执行。长时间占满事件循环的同步事务
// 无法触发定时器，持锁方应在耗时循环里定期调用句柄的 touch() 手动续期（withLock 会把句柄
// 传给 fn；acquireLock 返回的句柄也有 touch），否则活进程可能被当成过期锁接管。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { outsideWriteGuard, assertWriteAllowed, runWithWriteGuard, writeTextAtomic } from './util.js';

export const POND_LOCK_NAME = '.commit.lock';
export const LOCK_LEASE_MS = 60_000; // 旧格式锁 / 坏锁文件的过期阈值
export const LOCK_HARD_STALE_MS = 10 * 60_000; // 有 owner token 的锁，超过这么久没心跳才允许接管
const LOCK_BEAT_MS = 15_000; // 持锁期间自动续期间隔
const REAP_GUARD_STALE_MS = 5_000;

const held = new Map();
// 释放时删锁失败留下的“自己的旧锁”（key -> token）。下一次拿锁时可直接清掉它，
// 不必等活进程锁的 10 分钟心跳超时（M36）。
const abandoned = new Map();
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
  // 释放时删锁失败留下的墓碑（released:true）：所有权已经放弃，任何进程都可立即回收（M36）。
  if (info.released === true) return true;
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

function readReapGuard(guard) {
  let raw;
  try {
    raw = fs.readFileSync(guard, 'utf8');
  } catch {
    return null;
  }
  let info = null;
  try { info = JSON.parse(raw); } catch { /* 旧守卫只写 pid，或者刚建好还没写完 */ }
  let mtimeMs = Date.now();
  try { mtimeMs = fs.statSync(guard).mtimeMs; } catch { /* 刚被清理 */ }
  return { raw, info, mtimeMs };
}

// 守卫是否可以被接管：本机持守卫进程还活着就绝不清（即使超过 5 秒）；进程已死可立即清；
// 跨主机或内容无法识别时，保留原来的 5 秒超时兜底（M36）。
function reapGuardIsStale(cur, now = Date.now()) {
  if (!cur) return false;
  const info = cur.info;
  if (info && info.host === os.hostname() && Number.isInteger(info.pid)) {
    if (pidAlive(info.pid)) return false;
    return true;
  }
  return now - cur.mtimeMs > REAP_GUARD_STALE_MS;
}

/**
 * 清理过期锁。用单独的 reclaim 互斥文件保证同一时间只有一个进程在接管，
 * 且拿到互斥后重新确认过期才删除，避免把别人刚建好的新锁移走（H6-C）。
 * 守卫带 token/host/pid：只清已退出进程的守卫或超时的陌生守卫，释放时只删自己的守卫（M36）。
 */
function reapStale(lockFile, opts) {
  try {
    if (!lockIsStale(lockFile, opts)) return false;
  } catch {
    return false;
  }
  const guard = `${lockFile}.reap`;
  const guardPayload = JSON.stringify({
    version: 1,
    pid: process.pid,
    host: os.hostname(),
    token: randomBytes(8).toString('hex'),
    at: Date.now(),
  });
  let guardFd = null;
  try {
    guardFd = fs.openSync(guard, 'wx');
    try { fs.writeSync(guardFd, guardPayload); } catch { /* 守卫内容不是关键 */ }
  } catch (e) {
    if (guardFd !== null) {
      try { fs.closeSync(guardFd); } catch { /* ignore */ }
      guardFd = null;
    }
    if (e && e.code === 'EEXIST') {
      try {
        const cur = readReapGuard(guard);
        if (cur && reapGuardIsStale(cur)) {
          const again = readReapGuard(guard);
          // 只有内容和刚才判定为过期的那份完全一致才删，避免删掉别人刚接手的新守卫。
          if (again && again.raw === cur.raw && reapGuardIsStale(again)) fs.rmSync(guard, { force: true });
        }
      } catch { /* ignore */ }
    }
    return false;
  }
  try {
    // 拿到守卫后再确认一次，过期状态可能已经变了。
    let checked = null;
    try { checked = readLock(lockFile); } catch { return false; }
    if (!checked || !lockIsStale(lockFile, opts)) return false;
    // 真正删除前再核对一次内容：如果锁刚被原持有者续期或换成了新锁，就不删。
    let latest = null;
    try { latest = readLock(lockFile); } catch { return false; }
    if (!latest || latest.raw !== checked.raw || !lockIsStale(lockFile, opts)) return false;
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
    // 只删自己的守卫：如果守卫已被清理并被后来者重建，绝不能误删后来者的守卫。
    try {
      const cur = readReapGuard(guard);
      if (cur && cur.raw === guardPayload) fs.rmSync(guard, { force: true });
    } catch { /* ignore */ }
  }
}

/**
 * 把锁文件里的 beatAt 续到当前时间。
 * 手动 touch 与 15 秒定时器都直接写入（旧的 500ms 节流在定时器分支里先改写 lastTouch
 * 再判断，导致每次都提前 return、心跳从未真正落盘，H6-A）。
 * 返回 false 表示所有权已丢失（锁被接管/替换/删除）或写入失败；rec.lost 会标记丢失。
 */
function touchRecord(rec) {
  if (rec.released || rec.lost) return false;
  let cur;
  try {
    cur = readLock(rec.lockFile);
  } catch {
    return false;
  }
  if (!cur || !cur.info || cur.info.token !== rec.token) {
    rec.lost = true;
    return false;
  }
  const beatAt = Date.now();
  try {
    // 不通过再次写入锁路径来续期。即便发生接管，旧文件句柄也不能替换后来者的锁。
    const fd = fs.openSync(rec.lockFile, 'r+');
    try {
      const current = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (current.token !== rec.token || current.released) {
        rec.lost = true;
        return false;
      }
      const payload = JSON.stringify({ ...current, beatAt });
      fs.writeSync(fd, payload, 0, 'utf8');
      fs.ftruncateSync(fd, Buffer.byteLength(payload));
    } finally { fs.closeSync(fd); }
    rec.lastTouch = beatAt;
    rec.lost = false;
    return true;
  } catch {
    return false; // 心跳失败就等下一阶段再续
  }
}

// 释放时删锁失败：把锁文件改写成“已释放”的墓碑锁，让其他进程的下一次回收不必等 10 分钟心跳超时。
function markLockReleased(rec, info) {
  try {
    writeTextAtomic(rec.lockFile, JSON.stringify({
      ...info,
      beatAt: 0,
      released: true,
      releasedAt: Date.now(),
    }));
    return true;
  } catch {
    return false; // 写不进墓碑也没关系，本进程的 abandoned 标记会兜底
  }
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
    /** 立刻续期并返回是否仍持有锁；丢失所有权（被接管/替换）时返回 false。 */
    touch() {
      if (released) return false;
      return touchRecord(rec);
    },
    /** 只读核对当前锁文件是否仍属于这个句柄；丢失所有权后调用方可据此停止后续写入。 */
    isOwner() {
      if (released || rec.lost) return false;
      try {
        const cur = readLock(rec.lockFile);
        if (cur?.info?.token === rec.token && !cur.info.released) {
          return Date.now() - rec.lastTouch < LOCK_BEAT_MS || touchRecord(rec);
        }
      } catch { /* 无法验证时停止写入 */ }
      rec.lost = true;
      return false;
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
          try {
            fs.rmSync(rec.lockFile, { force: true });
          } catch {
            // M36：删锁失败不能让旧锁继续被当成活进程的锁；记录到本进程的遗留表（下次拿锁直接清），
            // 并尽力写 released 墓碑，让别的进程也能立即回收。
            abandoned.set(rec.key, rec.token);
            markLockReleased(rec, cur.info);
          }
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
  const guard = handle && typeof handle.isOwner === 'function'
    ? () => {
      if (!handle.isOwner()) {
        const error = new Error(`鱼窝写锁已失效，停止继续写入（${path.basename(handle.lockFile)}）。`);
        error.code = 'LOCK_LOST';
        throw error;
      }
    }
    : null;
  return runWithWriteGuard(guard, () => lockContext.run({ lockTokens: map }, fn));
}

// DSH 在调度调用里创建长寿命的计时器。它们不能继承已结束的初始化事务。
export function callHost(fn) {
  assertWriteAllowed();
  return lockContext.exit(() => outsideWriteGuard(fn));
}

export function acquireLock(lockFile, { timeoutMs = 5000, retryMs = 40, staleMs = LOCK_LEASE_MS, hardStaleMs = LOCK_HARD_STALE_MS } = {}) {
  const key = normalizeLockKey(lockFile);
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
      abandoned.delete(key); // 已拿到新锁，之前自己留下的旧锁标记作废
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
      // M36：如果占着锁文件的是自己上次释放时没删掉的旧锁，直接清掉重试，不必干等 10 分钟。
      const leftoverToken = abandoned.get(key);
      if (leftoverToken) {
        let leftover = null;
        try { leftover = readLock(key); } catch { leftover = null; }
        if (leftover && leftover.info && leftover.info.token === leftoverToken) {
          try {
            fs.rmSync(key, { force: true });
            abandoned.delete(key);
            continue;
          } catch { /* 清不掉就走常规的回收/重试流程 */ }
        } else {
          abandoned.delete(key); // 锁文件已不是自己遗留的那一把，标记作废
        }
      }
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
    return runWithLock(handle, () => {
      const result = fn(handle);
      assertWriteAllowed();
      return result;
    });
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
