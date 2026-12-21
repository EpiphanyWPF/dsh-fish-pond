// 鱼窝归属（0.8.6）：同一工作区、同一预设、不同 dataDir 的鱼不能共享会话来源。
// 归属依据：
//   1. 会话里调用过鱼窝工具 -> 记在 DSH 会话目录下的 .fish-pond-claims.json（先认领先得）；
//   2. 会话正文出现本鱼窝的稳定标识（pondId / dataDir，要求词边界，不能只是子串）；
//   3. 工作区里只有一个鱼窝时，旧的“同预设无归属”会话归它（升级迁移，并写认领）；
//   4. 多鱼窝时无归属的会话默认不收，避免两条鱼共享；无预设的旧会话默认也不收，
//      只有显式传 includeUnpreset 才放行（多鱼窝仍要求正文带本鱼窝标识）。
// 认领文件损坏/写不进去时一律拒绝（fail-closed），不能把会话分给两条鱼。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withLock } from './lock.js';
import { sessionsDirName, writeTextAtomic } from './util.js';

export const DEFAULT_PRESET_ID = 'fish-pond';
const CLAIMS_NAME = '.fish-pond-claims.json';
const CLAIMS_LOCK = `${CLAIMS_NAME}.lock`;
const GENERIC_TOKENS = new Set(['pond', 'fish', 'fish-pond', 'test', 'temp', 'home', 'data', 'workspace']);
const MAX_SCAN_DIRS = 2000;
const MAX_SCAN_DEPTH = 8;
const SKIP_DIRS = new Set(['node_modules', '.git']);

function normKey(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function sessionsRootDir() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions');
}

export function claimsFilePath() {
  return path.join(sessionsRootDir(), CLAIMS_NAME);
}

function normalizeSessionId(id) {
  return String(id || '').trim().replace(/^session-/, '');
}

export function readPondIdentity(root, { cwd, fallbackPreset = DEFAULT_PRESET_ID } = {}) {
  const rootAbs = path.resolve(root);
  const fishFile = path.join(rootAbs, 'fish.json');
  let fish = null;
  let configMissing = false;
  let configBroken = false;
  try {
    const o = JSON.parse(fs.readFileSync(fishFile, 'utf8'));
    if (o && typeof o === 'object' && !Array.isArray(o)) fish = o;
    else configBroken = true;
  } catch (e) {
    if (e && e.code === 'ENOENT') configMissing = true;
    else configBroken = true;
  }
  const configuredPreset = fish && typeof fish.presetId === 'string' ? fish.presetId.trim() : '';
  // 配置缺失/读坏时也不能取消过滤：回落到调用方预设或默认 fish-pond。
  const presetId = configuredPreset || String(fallbackPreset ?? DEFAULT_PRESET_ID).trim() || DEFAULT_PRESET_ID;
  const pondId = fish && typeof fish.pondId === 'string' ? fish.pondId.trim() : '';
  const cwdAbs = cwd ? path.resolve(cwd) : null;
  let dataDir = fish && typeof fish.dataDir === 'string' && fish.dataDir.trim()
    ? fish.dataDir.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    : '';
  if (!dataDir && cwdAbs) {
    const rel = path.relative(cwdAbs, rootAbs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) dataDir = rel;
  }
  if (!dataDir) dataDir = path.basename(rootAbs);
  const base = path.basename(dataDir);
  const tokens = new Set();
  for (const t of [pondId, dataDir, base]) {
    const v = String(t || '').trim().toLowerCase();
    if (v.length >= 3 && !GENERIC_TOKENS.has(v)) tokens.add(v);
  }
  return {
    root: rootAbs,
    rootKey: normKey(rootAbs),
    dataDir,
    dataDirKey: base || dataDir,
    pondId,
    presetId,
    fish,
    configMissing,
    configBroken,
    tokens,
  };
}

/** 扫描工作区里所有（含嵌套）带 fish.json 的鱼窝；返回扫描是否完整。 */
function scanWorkspacePonds(cwd, identity) {
  const found = new Map();
  if (!cwd) return { ponds: [], complete: false };
  const rootAbs = path.resolve(cwd);
  const stack = [{ dir: rootAbs, depth: 0 }];
  const seen = new Set();
  let visited = 0;
  let complete = true;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    const dirKey = normKey(dir);
    if (seen.has(dirKey)) continue;
    seen.add(dirKey);
    if (visited++ >= MAX_SCAN_DIRS) { complete = false; break; }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // 导入来源工作区早已不存在（ENOENT）时就是空工作区，不能算扫描不完整；
      // 其他读不出来的情况保守当作扫描不完整，走「需要鱼窝标识」的严格路径。
      if (!(e && e.code === 'ENOENT')) complete = false;
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const sub = path.join(dir, entry.name);
      const fishFile = path.join(sub, 'fish.json');
      let hasFish = false;
      try {
        hasFish = fs.statSync(fishFile).isFile();
      } catch (e) {
        if (e && e.code !== 'ENOENT') complete = false;
      }
      if (hasFish) {
        try {
          const id = readPondIdentity(sub, { cwd: rootAbs });
          found.set(id.rootKey, id);
        } catch {
          complete = false;
        }
        continue; // 鱼窝目录里不再往下找嵌套鱼窝
      }
      if (depth >= MAX_SCAN_DEPTH) { complete = false; continue; }
      stack.push({ dir: sub, depth: depth + 1 });
    }
  }
  return { ponds: [...found.values()], complete };
}

/** 工作区里的鱼窝列表（含任意层嵌套的鱼窝 + 当前鱼窝），用来判断是否多鱼窝。 */
export function workspacePonds(cwd, identity) {
  const found = new Map();
  const scan = scanWorkspacePonds(cwd, identity);
  for (const id of scan.ponds) found.set(id.rootKey, id);
  const self = { ...identity };
  found.set(self.rootKey, self);
  return [...found.values()];
}

function readClaimsData({ strict = false } = {}) {
  const file = claimsFilePath();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { version: 1, sessions: {} };
    if (strict) {
      const err = new Error(`认领记录读不出来：${e && e.message ? e.message : e}`);
      err.code = 'CLAIMS_UNAVAILABLE';
      throw err;
    }
    return { version: 1, sessions: {} };
  }
  let o = null;
  try { o = JSON.parse(raw); } catch { /* fallthrough */ }
  if (o && typeof o === 'object' && o.sessions && typeof o.sessions === 'object' && !Array.isArray(o.sessions)) {
    return { version: 1, sessions: o.sessions };
  }
  if (strict) {
    const err = new Error('认领记录损坏了，不能确认会话归属');
    err.code = 'CLAIMS_UNAVAILABLE';
    throw err;
  }
  return { version: 1, sessions: {} };
}

function writeClaimsData(data) {
  const file = claimsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, `${JSON.stringify({ version: 1, sessions: data.sessions }, null, 2)}\n`);
}

// 0.8.6：必须根目录和 pondId 都对上才算自己的；删窝重建（同目录新 pondId）或复制鱼窝
// （同 pondId 不同目录）都不再继承旧认领。
function isOwnClaim(claim, identity) {
  if (!claim || typeof claim !== 'object') return false;
  if (String(claim.rootKey || '') !== identity.rootKey) return false;
  if (identity.pondId) return String(claim.pondId || '') === identity.pondId;
  return !claim.pondId;
}

function claimKeys(wsName, normIds) {
  const ids = [...new Set((normIds || []).map(normalizeSessionId).filter(Boolean))];
  return ids.map((id) => `${wsName}/${id}`);
}

function findClaim(claims, wsName, normIds) {
  for (const key of claimKeys(wsName, normIds)) {
    if (claims[key]) return { key, claim: claims[key] };
  }
  return null;
}

function claimPayload(identity, extra = {}) {
  return {
    pondId: extra.pondId || identity.pondId || '',
    dataDir: extra.dataDir || identity.dataDirKey || identity.dataDir || '',
    rootKey: identity.rootKey,
    presetId: extra.presetId || identity.presetId || '',
    claimedAt: new Date().toISOString(),
  };
}

/** 把当前会话认领给这条鱼；已经被别的鱼窝认领的不抢，认领文件不可用时直接失败。 */
export function claimSession({ root, cwd, sessionId, dataDir, presetId } = {}) {
  const id = normalizeSessionId(sessionId);
  if (!id || !root) return { claimed: false, reason: 'no-session' };
  const identity = readPondIdentity(root, { cwd, fallbackPreset: presetId || DEFAULT_PRESET_ID });
  const wsName = sessionsDirName(cwd || process.cwd());
  const key = `${wsName}/${id}`;
  try {
    return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
      const data = readClaimsData({ strict: true });
      const old = data.sessions[key];
      if (old && !isOwnClaim(old, identity)) {
        return { claimed: false, reason: 'other-pond', owner: old };
      }
      const next = { ...(old || {}), ...claimPayload(identity, { dataDir, presetId }) };
      data.sessions[key] = next;
      try { writeClaimsData(data); } catch { return { claimed: false, reason: 'write-failed' }; }
      return { claimed: true, key, claim: next };
    }, { timeoutMs: 2000 });
  } catch (e) {
    return { claimed: false, reason: e && e.code === 'COMMIT_LOCKED' ? 'lock-busy' : 'claims-unavailable' };
  }
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 标识必须按词边界匹配：dafeiyu 不能命中 dafeiyu-b（H5-A）。
function tokenInText(text, tok) {
  if (!tok) return false;
  try {
    return new RegExp(`(?<![a-z0-9_-])${escapeRe(tok)}(?![a-z0-9_-])`, 'i').test(text);
  } catch {
    return false;
  }
}

/**
 * 建立一个会话归属判断器。
 * opts.presetId === '' 表示显式关闭预设/归属过滤（老的 API 调用与测试兼容）；
 * undefined 时用鱼窝自己的 presetId（fish.json 缺失/读坏也回落到 fish-pond）。
 * decide 会在返回 include 之前同步落盘认领（fail-closed），所以并发两条鱼不会同时把同一会话收进来。
 */
export function createSessionScope({ root, cwd, presetId, includeUnpreset = false } = {}) {
  const explicitPreset = presetId !== undefined;
  const identity = readPondIdentity(root, {
    cwd,
    fallbackPreset: explicitPreset ? (presetId || DEFAULT_PRESET_ID) : DEFAULT_PRESET_ID,
  });
  const targetPreset = explicitPreset ? String(presetId || '').trim() : identity.presetId;
  const filterActive = Boolean(targetPreset);
  const cwdKey = cwd ? normKey(cwd) : '';
  const pondCache = new Map();
  const tokenCache = new Map();

  function pondsAt(sourceCwd) {
    const key = sourceCwd ? normKey(sourceCwd) : '__unknown__';
    if (pondCache.has(key)) return pondCache.get(key);
    let result;
    if (!sourceCwd) {
      result = { ponds: null, complete: false, sameWorkspace: false };
    } else {
      const scan = scanWorkspacePonds(sourceCwd, identity);
      const map = new Map(scan.ponds.map((p) => [p.rootKey, p]));
      const rel = path.relative(path.resolve(sourceCwd), identity.root);
      const underSource = !rel.startsWith('..') && !path.isAbsolute(rel);
      if (underSource) map.set(identity.rootKey, identity);
      result = {
        ponds: [...map.values()],
        complete: scan.complete,
        sameWorkspace: Boolean(cwdKey) && key === cwdKey,
      };
    }
    pondCache.set(key, result);
    return result;
  }

  function textMatches(getText) {
    let text = '';
    try { text = String(getText() || '').toLowerCase(); } catch { return false; }
    for (const tok of identity.tokens) if (tokenInText(text, tok)) return true;
    return false;
  }

  function decide({ wsName, dirName, headerId, headerPreset, getText, sourceCwd }) {
    if (!filterActive) return { include: true, reason: 'filter-off' };
    const hp = String(headerPreset || '').trim();
    // M29：无预设旧会话必须显式 include_unpreset 才收，即使以前被认领过，默认调用也不放行。
    if (!hp && !includeUnpreset) return { include: false, reason: 'unpreset' };
    if (hp && hp !== targetPreset) return { include: false, reason: 'other-preset' };
    const normIds = [normalizeSessionId(dirName), normalizeSessionId(headerId)].filter(Boolean);
    const srcCwd = sourceCwd === null ? null : (sourceCwd || cwd);
    const info = pondsAt(srcCwd);
    // 来源工作区里没有别的鱼窝（0 个）时可以用「单鱼窝迁移」放行；
    // 来源工作区里有一个鱼窝时，只有接收方自己就在那个工作区才算单鱼窝，
    // 否则那是别人的鱼窝，不能让它不经标识就把来源会话认领给外部鱼窝（H5-B）。
    const singlePond = info.complete && Array.isArray(info.ponds)
      && (info.ponds.length === 0 || (info.sameWorkspace && info.ponds.length === 1));
    const needsToken = !singlePond;
    const cacheKey = `${wsName}/${dirName}`;
    if (hp && needsToken) {
      let hitToken = tokenCache.get(cacheKey);
      if (hitToken === undefined) {
        hitToken = textMatches(getText);
        // 只缓存命中结果：同一会话正文之后可能被补写/重新读取，不能把一次没命中永久钉死。
        if (hitToken) tokenCache.set(cacheKey, true);
      }
      if (!hitToken) return { include: false, reason: 'ambiguous' };
    }
    if (!hp && needsToken) {
      const hitToken = tokenCache.get(cacheKey) || textMatches(getText);
      if (hitToken) tokenCache.set(cacheKey, true);
      else return { include: false, reason: 'ambiguous-unpreset' };
    }
    const baseReason = !hp ? 'unpreset-included' : (needsToken ? 'token' : 'single-pond-legacy');
    // H5-B：在锁里重新读认领、确认没有别的鱼先认领，再原子写入；拿不到锁/文件坏了直接拒绝。
    try {
      return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
        const data = readClaimsData({ strict: true });
        const hit = findClaim(data.sessions, wsName, normIds);
        if (hit) {
          if (isOwnClaim(hit.claim, identity)) return { include: true, reason: 'claimed', alreadyClaimed: true };
          return { include: false, reason: 'other-pond' };
        }
        const keys = claimKeys(wsName, normIds);
        if (!keys.length) return { include: false, reason: 'no-session' };
        const payload = claimPayload(identity);
        for (const key of keys) data.sessions[key] = payload;
        try {
          writeClaimsData(data);
        } catch {
          return { include: false, reason: 'claim-failed' };
        }
        return { include: true, reason: baseReason };
      }, { timeoutMs: 2000 });
    } catch {
      return { include: false, reason: 'claims-unavailable' };
    }
  }

  // 兼容旧调用：decide 已经同步写好认领了，这里不再延后落盘。
  function flushAdoptions() {}

  const initialInfo = pondsAt(cwd);
  const initialPonds = Array.isArray(initialInfo.ponds) ? initialInfo.ponds : [];
  return {
    filterActive,
    identity,
    targetPreset,
    singlePond: initialInfo.complete && initialPonds.length <= 1,
    pondCount: Math.max(1, initialPonds.length),
    decide,
    flushAdoptions,
    tokenOf: (tok) => identity.tokens.has(String(tok || '').toLowerCase()),
  };
}
