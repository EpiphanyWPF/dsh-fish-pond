// 鱼窝归属（0.8.0）：同一工作区、同一预设、不同 dataDir 的鱼不能共享会话来源。
// 归属依据：
//   1. 会话里调用过鱼窝工具 -> 记在 DSH 会话目录下的 .fish-pond-claims.json（先认领先得）；
//   2. 会话正文出现本鱼窝的稳定标识（pondId / dataDir）；
//   3. 工作区里只有一个鱼窝时，旧的“同预设无归属”会话归它（升级迁移，并写认领）；
//   4. 多鱼窝时无归属的会话默认不收，避免两条鱼共享；无预设的旧会话默认也不收，
//      只有显式传 includeUnpreset 才放行（多鱼窝仍要求正文带本鱼窝标识）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withLock } from './lock.js';
import { sessionsDirName, writeTextAtomic } from './util.js';

export const DEFAULT_PRESET_ID = 'fish-pond';
const CLAIMS_NAME = '.fish-pond-claims.json';
const CLAIMS_LOCK = `${CLAIMS_NAME}.lock`;
const GENERIC_TOKENS = new Set(['pond', 'fish', 'fish-pond', 'test', 'temp', 'home', 'data', 'workspace']);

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

/** 工作区里的鱼窝列表（含 fish.json 的一级子目录 + 当前鱼窝），用来判断是否多鱼窝。 */
export function workspacePonds(cwd, identity) {
  const found = new Map();
  if (cwd) {
    try {
      for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(cwd, entry.name);
        try {
          if (!fs.statSync(path.join(dir, 'fish.json')).isFile()) continue;
        } catch { continue; }
        const id = readPondIdentity(dir, { cwd });
        found.set(id.rootKey, id);
      }
    } catch { /* 工作区读不了就只看当前鱼窝 */ }
  }
  const self = { ...identity };
  found.set(self.rootKey, self);
  return [...found.values()];
}

function readClaimsData() {
  try {
    const o = JSON.parse(fs.readFileSync(claimsFilePath(), 'utf8'));
    if (o && typeof o === 'object' && o.sessions && typeof o.sessions === 'object' && !Array.isArray(o.sessions)) {
      return { version: 1, sessions: o.sessions };
    }
  } catch { /* 没有或坏了都当空表 */ }
  return { version: 1, sessions: {} };
}

function writeClaimsData(data) {
  const file = claimsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, `${JSON.stringify({ version: 1, sessions: data.sessions }, null, 2)}\n`);
}

function isOwnClaim(claim, identity) {
  if (!claim || typeof claim !== 'object') return false;
  if (claim.rootKey && claim.rootKey === identity.rootKey) return true;
  if (claim.pondId && identity.pondId && claim.pondId === identity.pondId) return true;
  if (!identity.pondId && !claim.pondId && claim.dataDir && claim.dataDir === identity.dataDirKey) return true;
  return false;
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

/** 把当前会话认领给这条鱼；已经被别的鱼窝认领的不抢。 */
export function claimSession({ root, cwd, sessionId, dataDir, presetId } = {}) {
  const id = normalizeSessionId(sessionId);
  if (!id || !root) return { claimed: false, reason: 'no-session' };
  const identity = readPondIdentity(root, { cwd, fallbackPreset: presetId || DEFAULT_PRESET_ID });
  const wsName = sessionsDirName(cwd || process.cwd());
  const key = `${wsName}/${id}`;
  return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
    const data = readClaimsData();
    const old = data.sessions[key];
    if (old && !isOwnClaim(old, identity)) {
      return { claimed: false, reason: 'other-pond', owner: old };
    }
    const next = { ...(old || {}), ...claimPayload(identity, { dataDir, presetId }) };
    data.sessions[key] = next;
    try { writeClaimsData(data); } catch { return { claimed: false, reason: 'write-failed' }; }
    return { claimed: true, key, claim: next };
  }, { timeoutMs: 2000 });
}

/**
 * 建立一个会话归属判断器。
 * opts.presetId === '' 表示显式关闭预设/归属过滤（老的 API 调用与测试兼容）；
 * undefined 时用鱼窝自己的 presetId（fish.json 缺失/读坏也回落到 fish-pond）。
 */
export function createSessionScope({ root, cwd, presetId, includeUnpreset = false } = {}) {
  const explicitPreset = presetId !== undefined;
  const identity = readPondIdentity(root, {
    cwd,
    fallbackPreset: explicitPreset ? (presetId || DEFAULT_PRESET_ID) : DEFAULT_PRESET_ID,
  });
  const targetPreset = explicitPreset ? String(presetId || '').trim() : identity.presetId;
  const filterActive = Boolean(targetPreset);
  const claims = filterActive ? readClaimsData().sessions : {};
  const ponds = filterActive ? workspacePonds(cwd, identity) : [];
  const singlePond = ponds.length <= 1;
  const adopted = [];
  const tokenCache = new Map();

  function textMatches(tokenGetter) {
    let text = '';
    try { text = String(tokenGetter() || '').toLowerCase(); } catch { return false; }
    for (const tok of identity.tokens) if (text.includes(tok)) return true;
    return false;
  }

  function decide({ wsName, dirName, headerId, headerPreset, getText }) {
    if (!filterActive) return { include: true, reason: 'filter-off' };
    const normIds = [normalizeSessionId(dirName), normalizeSessionId(headerId)].filter(Boolean);
    const hit = findClaim(claims, wsName, normIds);
    if (hit) {
      if (isOwnClaim(hit.claim, identity)) return { include: true, reason: 'claimed', alreadyClaimed: true };
      return { include: false, reason: 'other-pond' };
    }
    const hp = String(headerPreset || '').trim();
    const needsToken = !singlePond;
    const adopt = () => {
      const keys = claimKeys(wsName, normIds);
      if (!keys.length) return;
      adopted.push({ keys, payload: claimPayload(identity) });
      for (const key of keys) claims[key] = claimPayload(identity);
    };
    if (!hp) {
      if (!includeUnpreset) return { include: false, reason: 'unpreset' };
      if (needsToken && !textMatches(getText)) return { include: false, reason: 'ambiguous-unpreset' };
      adopt();
      return { include: true, reason: 'unpreset-included' };
    }
    if (hp !== targetPreset) return { include: false, reason: 'other-preset' };
    if (needsToken) {
      const cacheKey = `${wsName}/${dirName}`;
      let hitToken = tokenCache.get(cacheKey);
      if (hitToken === undefined) {
        hitToken = textMatches(getText);
        tokenCache.set(cacheKey, hitToken);
      }
      if (!hitToken) return { include: false, reason: 'ambiguous' };
    }
    adopt();
    return { include: true, reason: needsToken ? 'token' : 'single-pond-legacy' };
  }

  function flushAdoptions() {
    if (!adopted.length) return;
    try {
      withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
        const data = readClaimsData();
        let changed = false;
        for (const item of adopted) {
          for (const key of item.keys) {
            const old = data.sessions[key];
            if (old && !isOwnClaim(old, identity)) continue;
            data.sessions[key] = item.payload;
            changed = true;
          }
        }
        if (changed) writeClaimsData(data);
      }, { timeoutMs: 1000 });
    } catch { /* 认领写不进去也不影响本次读取结果 */ }
  }

  return {
    filterActive,
    identity,
    targetPreset,
    singlePond,
    pondCount: Math.max(1, ponds.length),
    decide,
    flushAdoptions,
    tokenOf: (tok) => identity.tokens.has(String(tok || '').toLowerCase()),
  };
}
