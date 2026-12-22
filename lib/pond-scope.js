// 鱼窝归属（0.8.6+）：同一工作区、同一预设、不同 dataDir 的鱼不能共享会话来源。
// 归属依据（按优先级）：
//   1. 会话里调用过鱼窝工具 -> 记在 DSH 会话目录下的 .fish-pond-claims.json（先认领先得）。
//      已经明确认领给本鱼窝的会话直接放行，不再要求正文 token；
//      已经明确认领给别的鱼窝的会话直接拒绝（other-pond）；认领表读不出来就拒绝（claims-unavailable）。
//   2. 没有认领时只能靠结构性依据 + 稳定标识：
//      - 来源工作区里没有别的鱼窝（或只有本鱼窝）时，旧的无归属同预设会话归它（升级迁移）；
//      - 多鱼窝时必须正文里出现本鱼窝的 pondId（词边界，不能只是子串）。
//        H5-A：不再用 dataDir / 末级目录名当 token——聊天里提到目录名、同名目录都会误认。
//   3. 多鱼窝时无归属的会话默认不收，避免两条鱼共享；无预设的旧会话默认也不收，
//      只有显式传 includeUnpreset 才放行（多鱼窝仍要求正文带本鱼窝标识）。
//   4. 未初始化的鱼窝（fish.json 缺失 / 损坏 / 没有 pondId）不产生任何永久认领，
//      decide 只按读取规则放行（reason: 'uninitialized'），等 fish_init 之后再正式认领。
// 认领文件损坏/写不进去时一律拒绝（fail-closed），不能把会话分给两条鱼。
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLockKey, withLock } from './lock.js';
import { dshHomeDir, sessionsDirName, writeTextAtomic } from './util.js';

export const DEFAULT_PRESET_ID = 'fish-pond';
const CLAIMS_NAME = '.fish-pond-claims.json';
const CLAIMS_LOCK = `${CLAIMS_NAME}.lock`;
const GENERIC_TOKENS = new Set(['pond', 'fish', 'fish-pond', 'test', 'temp', 'home', 'data', 'workspace']);
const MAX_SCAN_DIRS = 2000;
const MAX_SCAN_DEPTH = 8;
const SKIP_DIRS = new Set(['node_modules', '.git']);
// 工作区快照只在一次 createSessionScope 内复用，复制鱼窝后下一次操作立即重新判断。
const claimsSnapshot = { file: '', mtimeMs: -1, size: -1, data: null };

function isWin32() {
  return process.platform === 'win32';
}

function normKey(p) {
  return normalizeLockKey(p);
}

export function sessionsRootDir() {
  return path.join(dshHomeDir(), 'sessions');
}

export function claimsFilePath() {
  return path.join(sessionsRootDir(), CLAIMS_NAME);
}

function normalizeSessionId(id) {
  return String(id || '').trim().replace(/^session-/, '');
}

function normWsName(wsName) {
  const s = String(wsName || '');
  return isWin32() ? s.toLowerCase() : s;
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
  // H5-A：认领/读取证据只认 pondId。dataDir / 末级目录名很容易在普通聊天里出现，
  // 也可能同工作区两条鱼的 dataDir 同名（如都叫 dafeiyu），不能再当可靠标识。
  const matchTokens = new Set();
  const pid = String(pondId || '').toLowerCase();
  if (pid.length >= 3 && !GENERIC_TOKENS.has(pid)) matchTokens.add(pid);
  // 未初始化的占位身份（无 fish.json / 读坏 / 还没 pondId）不允许产生永久认领（H5-C）。
  const initialized = !configMissing && !configBroken && Boolean(pondId);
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
    initialized,
    tokens,
    matchTokens,
  };
}

/** 扫描工作区里所有（含鱼窝目录内部嵌套）带 fish.json 的鱼窝；返回扫描是否完整。 */
function scanWorkspacePonds(cwd) {
  if (!cwd) return { ponds: [], complete: false };
  const rootAbs = path.resolve(cwd);
  const found = new Map();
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
      if (SKIP_DIRS.has(entry.name)) continue;
      const sub = path.join(dir, entry.name);
      const fishFile = path.join(sub, 'fish.json');
      let hasFish = false;
      try {
        hasFish = fs.statSync(fishFile).isFile();
      } catch (e) {
        if (e && e.code !== 'ENOENT') complete = false;
        else if (fs.existsSync(path.join(sub, 'persona.md')) && fs.existsSync(path.join(sub, 'state.json'))) hasFish = true;
      }
      if (hasFish) {
        try {
          const id = readPondIdentity(sub, { cwd: rootAbs });
          found.set(id.rootKey, id);
        } catch {
          complete = false;
        }
        // H5-A：找到鱼窝后继续向下找嵌套鱼窝（以前这里直接 continue，
        // 鱼窝目录里再套一个鱼窝会被漏算，多鱼窝误判成单鱼窝）。
      }
      if (entry.name.startsWith('.') && !hasFish) continue;
      if (depth >= MAX_SCAN_DEPTH) { complete = false; continue; }
      stack.push({ dir: sub, depth: depth + 1 });
    }
  }
  return { ponds: [...found.values()], complete };
}

/** 工作区里的鱼窝列表（含任意层嵌套的鱼窝 + 当前鱼窝），用来判断是否多鱼窝。 */
export function workspacePonds(cwd, identity) {
  const found = new Map();
  const scan = scanWorkspacePonds(cwd);
  for (const id of scan.ponds) found.set(id.rootKey, id);
  const self = { ...identity };
  found.set(self.rootKey, self);
  return [...found.values()];
}

function claimsUnavailable(message) {
  const err = new Error(message);
  err.code = 'CLAIMS_UNAVAILABLE';
  return err;
}

function parseClaimsRaw(raw, strict) {
  let o = null;
  try { o = JSON.parse(raw); } catch { /* fallthrough */ }
  if (o && typeof o === 'object' && o.sessions && typeof o.sessions === 'object' && !Array.isArray(o.sessions)) {
    const sessions = Object.create(null);
    for (const [key, claim] of Object.entries(o.sessions)) {
      const normalized = normWsName(key);
      if (!claim || typeof claim.rootKey !== 'string' || !claim.rootKey.trim()
        || (claim.pondId != null && typeof claim.pondId !== 'string')
        || (claim.presetId != null && typeof claim.presetId !== 'string')
        || (sessions[normalized] && (sessions[normalized].rootKey !== claim.rootKey
          || sessions[normalized].pondId !== claim.pondId))) {
        throw claimsUnavailable('认领条目无效或相互冲突，不能确认会话归属');
      }
      sessions[normalized] = claim;
    }
    return { version: 1, sessions };
  }
  if (strict) throw claimsUnavailable('认领记录损坏了，不能确认会话归属');
  return { version: 1, sessions: {} };
}

function cacheClaimsSnapshot(file, data) {
  try {
    const st = fs.statSync(file);
    claimsSnapshot.file = file;
    claimsSnapshot.mtimeMs = st.mtimeMs;
    claimsSnapshot.size = st.size;
    claimsSnapshot.ino = st.ino;
    claimsSnapshot.ctimeMs = st.ctimeMs;
    claimsSnapshot.data = { version: 1, sessions: { ...data.sessions } };
  } catch {
    claimsSnapshot.file = '';
    claimsSnapshot.data = null;
  }
}

/**
 * 读认领表。fresh=true 必须在锁里用（绕过缓存重新读盘）；
 * 非 fresh 会先 stat 校验缓存（mtime/size 变了就重读），供「已认领会话少加锁/少重读」用（M34）。
 */
function readClaimsData({ strict = false, fresh = false } = {}) {
  const file = claimsFilePath();
  if (!fresh) {
    try {
      const st = fs.statSync(file);
      if (claimsSnapshot.file === file && claimsSnapshot.data
        && claimsSnapshot.ino === st.ino && claimsSnapshot.ctimeMs === st.ctimeMs
        && claimsSnapshot.mtimeMs === st.mtimeMs && claimsSnapshot.size === st.size) {
        return claimsSnapshot.data;
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') return { version: 1, sessions: {} };
      if (strict) throw claimsUnavailable(`认领记录读不出来：${e && e.message ? e.message : e}`);
      return { version: 1, sessions: {} };
    }
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { version: 1, sessions: {} };
    if (strict) throw claimsUnavailable(`认领记录读不出来：${e && e.message ? e.message : e}`);
    return { version: 1, sessions: {} };
  }
  const data = parseClaimsRaw(raw, strict);
  if (!fresh) cacheClaimsSnapshot(file, data);
  return data;
}

function writeClaimsData(data) {
  const file = claimsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, `${JSON.stringify({ version: 1, sessions: data.sessions }, null, 2)}\n`);
  cacheClaimsSnapshot(file, data);
}

/**
 * 认领和当前鱼窝的关系：
 *   'own'        根目录和 pondId 都对上（删窝重建/复制鱼窝不继承旧认领）
 *   'own-legacy' 当前鱼窝还没有 pondId，旧认领也没有 pondId（老版本占位）
 *   'adoptable'  当前鱼窝已初始化，但旧认领是没有 pondId 的占位（旧版 fish_check 提前认领留下的，H5-C 修复路径）
 *   'other'      别的鱼窝的认领
 *   'none'       没有/无效认领
 */
function claimRelation(claim, identity) {
  if (!claim || typeof claim !== 'object') return 'other';
  if (claim.presetId && claim.presetId !== identity.presetId) return 'other';
  if (String(claim.rootKey || '') !== identity.rootKey) return 'other';
  const ownerPond = String(claim.pondId || '');
  if (identity.pondId) {
    if (ownerPond === identity.pondId) return 'own';
    if (!ownerPond) return 'adoptable';
    return 'other';
  }
  return ownerPond === '' ? 'own-legacy' : 'other';
}

function claimKeys(wsName, normIds) {
  const ids = [...new Set((normIds || []).map(normalizeSessionId).filter(Boolean))];
  const ws = normWsName(wsName);
  return ids.map((id) => normWsName(`${ws}/${id}`));
}

function findClaim(claims, wsName, normIds) {
  let hit = null;
  for (const key of claimKeys(wsName, normIds)) {
    const claim = claims[key];
    if (!claim) continue;
    if (hit && (hit.claim.rootKey !== claim.rootKey || hit.claim.pondId !== claim.pondId)) {
      return { key, claim: null }; // 目录和会话头分别指向不同的鱼，拒绝两边。
    }
    hit = { key, claim };
  }
  return hit;
}

function claimPayload(identity, extra = {}) {
  return {
    pondId: extra.pondId || identity.pondId || '',
    // 统一写 identity.dataDir（fish.json 里的相对目录），decide 与 claimSession 写出的负载一致，
    // 已认领判断才能命中「未变化」快速路径（M34）；旧认领若写法不同只会在第一次锁内迁移一次。
    dataDir: identity.dataDir || extra.dataDir || identity.dataDirKey || '',
    rootKey: identity.rootKey,
    presetId: extra.presetId || identity.presetId || '',
    claimedAt: new Date().toISOString(),
  };
}

function sameClaimPayload(claim, identity, extra = {}) {
  if (!claim || typeof claim !== 'object') return false;
  const want = claimPayload(identity, extra);
  return ['pondId', 'dataDir', 'rootKey', 'presetId']
    .every((k) => String(claim[k] ?? '') === String(want[k] ?? ''));
}

function putClaim(data, keys, identity, oldHit, extra = {}) {
  const payload = claimPayload(identity, extra);
  if (oldHit && oldHit.key && !keys.includes(oldHit.key)) delete data.sessions[oldHit.key];
  for (const key of keys) data.sessions[key] = payload;
  return payload;
}

function lockFailReason(e) {
  return e && e.code === 'COMMIT_LOCKED' ? 'lock-busy' : 'claims-unavailable';
}

// 初始化期间串行检查与认领。写出有效 fish.json 后才登记，失败的参数校验不会留下永久认领。
export function withClaimsLock(fn) {
  return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), fn, { timeoutMs: 2000 });
}

export function checkSessionOwner({ root, cwd, presetId, sessionId, initializing = false }) {
  const identity = readPondIdentity(root, { cwd, fallbackPreset: presetId });
  const fish = identity.fish;
  const copied = fish?.pondRoot && normKey(fish.pondRoot) !== identity.rootKey;
  if (identity.configBroken) throw new Error('已有的 fish.json 读不出来，停止读写。');
  if (!sessionId || (copied && !initializing) || (!copied && presetId && identity.presetId !== presetId)) {
    return { claimed: false, reason: 'ambiguous' };
  }
  let data;
  try { data = readClaimsData({ strict: true, fresh: initializing }); }
  catch { return { claimed: false, reason: 'claims-unavailable' }; }
  const hit = findClaim(data.sessions, sessionsDirName(cwd), [sessionId]);
  if (hit && (copied || claimRelation(hit.claim, identity) === 'other')) {
    return { claimed: false, reason: 'other-pond' };
  }
  if (hit && identity.initialized && fish.pondRoot && !initializing) return null;
  const { ponds, complete } = scanWorkspacePonds(cwd);
  const preset = copied ? presetId : identity.presetId;
  const others = ponds.filter(p => p.rootKey !== identity.rootKey);
  if (!complete || others.some(p => p.configBroken || p.presetId === preset
    || (!copied && identity.pondId && p.pondId === identity.pondId))) {
    return { claimed: false, reason: 'ambiguous' };
  }
  if (identity.pondId && !fish.pondRoot && Object.values(data.sessions).some(
    c => c.pondId === identity.pondId && c.rootKey !== identity.rootKey)) {
    return { claimed: false, reason: 'ambiguous' };
  }
  return null;
}

/** 把当前会话认领给这条鱼；已经被别的鱼窝认领的不抢，认领文件不可用时直接失败。 */
export function claimSession({ root, cwd, sessionId, dataDir, presetId, wakeOccurrence = '' } = {}) {
  const id = normalizeSessionId(sessionId);
  if (!id || !root) return { claimed: false, reason: 'no-session' };
  const identity = readPondIdentity(root, { cwd, fallbackPreset: presetId || DEFAULT_PRESET_ID });
  // H5-C：未初始化的鱼窝（没 fish.json / 没 pondId）不能留下永久认领；
  // 否则之后 fish_init 生成新 pondId 时旧认领会被当成别的鱼窝的，会话永远失去归属。
  if (!identity.initialized) return { claimed: false, reason: 'uninitialized' };
  const wsName = sessionsDirName(cwd || process.cwd());
  const keys = claimKeys(wsName, [id]);
  if (!keys.length) return { claimed: false, reason: 'no-session' };
  // DSH 的每次定时投递会新建会话。用任务 id 和计划时刻在同一把认领锁内去重。
  const inspect = data => {
    const hit = findClaim(data.sessions, wsName, [id]);
    if (hit && claimRelation(hit.claim, identity) === 'other') {
      return { claimed: false, reason: 'other-pond', owner: hit.claim };
    }
    if (hit && (!wakeOccurrence || hit.claim.wakeOccurrence === wakeOccurrence)
      && sameClaimPayload(hit.claim, identity, { dataDir, presetId })) {
      return { claimed: true, key: hit.key, claim: hit.claim, unchanged: true };
    }
    return null;
  };
  try {
    const quick = inspect(readClaimsData({ strict: true }));
    if (quick) return quick;
    return withClaimsLock(() => {
      const data = readClaimsData({ strict: true, fresh: true });
      const decided = inspect(data);
      if (decided) return decided;
      const hit = findClaim(data.sessions, wsName, [id]);
      if (wakeOccurrence && Object.values(data.sessions).some(c =>
        c.wakeOccurrence === wakeOccurrence && c !== hit?.claim)) {
        return { claimed: false, reason: 'duplicate-wake' };
      }
      const next = putClaim(data, keys, identity, hit, { dataDir, presetId });
      if (wakeOccurrence || hit?.claim.wakeOccurrence) next.wakeOccurrence = wakeOccurrence || hit.claim.wakeOccurrence;
      try { writeClaimsData(data); } catch { return { claimed: false, reason: 'write-failed' }; }
      return { claimed: true, key: keys[0], claim: next };
    });
  } catch (e) {
    return { claimed: false, reason: lockFailReason(e), message: e && e.message };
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
 * decide 默认会在返回 include 之前同步落盘认领（fail-closed），所以并发两条鱼不会同时把同一会话收进来；
 * 传 writeClaim:false 只读判断、不写任何认领（导入历史时用：复制历史不等于修改来源会话归属，H5-B）。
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
  const copied = identity.fish?.pondRoot && normKey(identity.fish.pondRoot) !== identity.rootKey;

  function pondsAt(sourceCwd) {
    // sourceCwd === null 表示来源工作区无法确定（例如 all_workspaces 里目录名解不出来）：
    // 无法确认来源时要求显式归属依据。
    if (sourceCwd === null) {
      return { ponds: [], complete: false, sameWorkspace: false, unknown: true };
    }
    const raw = sourceCwd === undefined ? cwd : sourceCwd;
    if (!raw) return { ponds: [], complete: false, sameWorkspace: false };
    const abs = path.resolve(raw);
    const key = normKey(abs);
    if (pondCache.has(key)) return pondCache.get(key);
    const scan = scanWorkspacePonds(abs);
    const map = new Map(scan.ponds.map((p) => [p.rootKey, p]));
    const rel = path.relative(abs, identity.root);
    const underSource = !rel.startsWith('..') && !path.isAbsolute(rel);
    if (underSource) map.set(identity.rootKey, identity);
    const result = {
      ponds: [...map.values()],
      complete: scan.complete,
      sameWorkspace: Boolean(cwdKey) && key === cwdKey,
    };
    pondCache.set(key, result);
    return result;
  }

  function textMatches(getText, peers) {
    if (!identity.matchTokens.size) return false;
    let text = '';
    try { text = String(getText() || '').toLowerCase(); } catch { return false; }
    if (peers.some(p => p.rootKey !== identity.rootKey && p.pondId
      && tokenInText(text, p.pondId.toLowerCase()))) return false;
    for (const tok of identity.matchTokens) if (tokenInText(text, tok)) return true;
    return false;
  }

  // 已明确认领给本鱼窝时直接放行（不要求正文 token）；认领冲突/坏表直接拒绝。
  function includeExistingClaim(hit) {
    const rel = claimRelation(hit.claim, identity);
    if (rel === 'other') return { include: false, reason: 'other-pond' };
    if (rel === 'own' || rel === 'own-legacy') {
      // 未初始化的鱼窝即使有旧的占位认领，也明确告知调用方当前是 uninitialized，
      // 读取仍按已认领放行，但绝不写盘，等 fish_init 后再正式升级认领（H5-C）。
      if (!identity.initialized) {
        return { include: true, reason: 'uninitialized', baseReason: 'claimed', alreadyClaimed: true, claimed: false };
      }
      return { include: true, reason: 'claimed', alreadyClaimed: true };
    }
    // adoptable：旧占位认领（无 pondId）属于同一个根目录，读取上可放行，写路径会升级成正式认领。
    return null;
  }

  function decide({ wsName, dirName, headerId, headerPreset, getText, sourceCwd, writeClaim = true }) {
    if (copied || identity.configBroken) return { include: false, reason: 'ambiguous' };
    if (!filterActive) return { include: true, reason: 'filter-off' };
    const hp = String(headerPreset || '').trim();
    // M29：无预设旧会话必须显式 include_unpreset 才收，即使以前被认领过，默认调用也不放行。
    if (!hp && !includeUnpreset) return { include: false, reason: 'unpreset' };
    if (hp && hp !== targetPreset) return { include: false, reason: 'other-preset' };
    const normIds = [normalizeSessionId(dirName), normalizeSessionId(headerId)].filter(Boolean);
    if (!normIds.length) return { include: false, reason: 'no-session' };
    const keys = claimKeys(wsName, normIds);
    const canPersist = writeClaim === true && identity.initialized;

    // 1) 先看已有认领（M34：普通路径只读缓存并在验证后跳过锁；拿不到/坏了仍 fail-closed）。
    let data;
    try {
      data = readClaimsData({ strict: true });
    } catch (e) {
      return { include: false, reason: lockFailReason(e) };
    }
    const hit = findClaim(data.sessions, wsName, normIds);
    if (hit) {
      const decided = includeExistingClaim(hit);
      if (decided) return decided;
      // adoptable：需要把旧占位认领升级成带 pondId 的正式认领。
      if (!canPersist) {
        return { include: true, reason: 'claimed', alreadyClaimed: true, adopted: false, writeClaim: false };
      }
      try {
        return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
          const fresh = readClaimsData({ strict: true, fresh: true });
          const again = findClaim(fresh.sessions, wsName, normIds);
          if (again) {
            const decidedAgain = includeExistingClaim(again);
            if (decidedAgain) return decidedAgain;
          }
          putClaim(fresh, keys, identity, again);
          try { writeClaimsData(fresh); } catch { return { include: false, reason: 'claim-failed' }; }
          return { include: true, reason: 'claimed', alreadyClaimed: true, adopted: true };
        }, { timeoutMs: 2000 });
      } catch (e) {
        return { include: false, reason: lockFailReason(e) };
      }
    }

    // 2) 没有认领：只能靠结构性依据（来源工作区唯一鱼窝）或 pondId 标识。
    const srcCwd = sourceCwd === null ? null : (sourceCwd || cwd);
    const info = pondsAt(srcCwd);
    const singlePond = info.complete && Array.isArray(info.ponds)
      && (info.ponds.length === 0
        || (info.ponds.length === 1 && info.ponds[0].rootKey === identity.rootKey));
    const needsToken = !singlePond;
    if (needsToken && !textMatches(getText, info.ponds)) {
      return { include: false, reason: hp ? 'ambiguous' : 'ambiguous-unpreset' };
    }
    const baseReason = !hp ? 'unpreset-included' : (needsToken ? 'token' : 'single-pond-legacy');
    // 未初始化的鱼窝：允许读，但不能产生永久认领（H5-C）。
    if (!identity.initialized) {
      return { include: true, reason: 'uninitialized', baseReason, claimed: false };
    }
    if (writeClaim !== true) {
      return { include: true, reason: baseReason, claimed: false };
    }
    // H5-B：在锁里重新读认领、确认没有别的鱼先认领，再原子写入；拿不到锁/文件坏了直接拒绝。
    try {
      return withLock(path.join(sessionsRootDir(), CLAIMS_LOCK), () => {
        const fresh = readClaimsData({ strict: true, fresh: true });
        const again = findClaim(fresh.sessions, wsName, normIds);
        if (again) {
          const decided = includeExistingClaim(again);
          if (decided) return decided;
          putClaim(fresh, keys, identity, again);
        } else {
          putClaim(fresh, keys, identity, null);
        }
        try {
          writeClaimsData(fresh);
        } catch {
          return { include: false, reason: 'claim-failed' };
        }
        return { include: true, reason: baseReason, claimed: true };
      }, { timeoutMs: 2000 });
    } catch (e) {
      return { include: false, reason: lockFailReason(e) };
    }
  }

  // 兼容旧调用：decide 已经同步写好认领了，这里不再延后落盘。
  function flushAdoptions() {}

  const initialInfo = filterActive ? pondsAt(cwd) : { ponds: [], complete: true, sameWorkspace: false };
  const initialPonds = Array.isArray(initialInfo.ponds) ? initialInfo.ponds : [];
  return {
    filterActive,
    identity,
    targetPreset,
    singlePond: initialInfo.complete && (initialPonds.length === 0
      || (initialPonds.length === 1 && initialPonds[0].rootKey === identity.rootKey)),
    pondCount: Math.max(1, initialPonds.length),
    decide,
    flushAdoptions,
    tokenOf: (tok) => identity.matchTokens.has(String(tok || '').toLowerCase()),
  };
}

// ---- 供导入 / 体检复用的辅助（M35 / H5-B） ----

function decodeTildeHex(s) {
  return String(s).replace(/~([0-9a-fA-F]{4,6})/g, (m, hex) => {
    try {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    } catch {
      return m;
    }
  });
}

function greedyJoinExisting(prefix, parts) {
  let cur = prefix;
  let i = 0;
  while (i < parts.length) {
    let matched = 0;
    for (let j = parts.length; j > i; j--) {
      const seg = parts.slice(i, j).join('-');
      if (!seg) continue;
      try {
        if (fs.existsSync(path.join(cur, seg))) { matched = j; break; }
      } catch { /* ignore */ }
    }
    if (matched > i) {
      cur = path.join(cur, parts.slice(i, matched).join('-'));
      i = matched;
    } else {
      // 没有现存路径可参照（旧工作区已删）：剩下部分合成一段，扫描会得到空工作区/不存在。
      cur = path.join(cur, parts.slice(i).join('-'));
      i = parts.length;
    }
  }
  return cur;
}

/**
 * 把 DSH 的会话工作区目录名（sessionsDirName 生成的 `--...--`）尽力还原成工作区路径，
 * 用于 all_workspaces 导入时按「这场会话来源工作区」判断归属（H5-B）。
 * 还原不出来（空名/非法）返回 null，无认领时需要明确标识。
 */
export function decodeSessionsDirName(wsName) {
  const s = String(wsName || '');
  if (!s.startsWith('--') || !s.endsWith('--')) return null;
  let inner = s.slice(2, -2);
  if (!inner) return null;
  inner = decodeTildeHex(inner);
  if (isWin32()) {
    const m = /^([A-Za-z])-(.*)$/s.exec(inner);
    if (m) return greedyJoinExisting(`${m[1].toUpperCase()}:\\`, m[2].split('-'));
    if (inner.startsWith('-')) {
      // UNC 路径（\\server\share）被替换成以 '-' 开头
      return greedyJoinExisting('\\\\', inner.replace(/^-+/, '').split('-'));
    }
    // 解不出盘符/UNC 的（比如手造的 `--another-workspace--`）当作来源未知。
    return null;
  }
  if (inner.startsWith('-')) {
    return greedyJoinExisting('/', inner.replace(/^-+/, '').split('-'));
  }
  return inner.startsWith('/') ? path.resolve(inner) : null;
}

/**
 * 认领表体检信息（M35：让 check.js 能把认领失败/认领状态写进用户诊断）。
 * 不修改任何文件；返回认领表是否能读、损坏原因、会话数，以及指定会话的认领归属。
 */
export function claimsDiagnostics({ wsName, sessionId } = {}) {
  const file = claimsFilePath();
  const out = {
    file,
    exists: false,
    ok: false,
    error: '',
    code: '',
    sessionCount: 0,
    version: 1,
    session: null,
  };
  try {
    const st = fs.statSync(file);
    out.exists = st.isFile();
    if (!out.exists) {
      out.error = '认领记录路径不是文件';
      out.code = 'CLAIMS_UNAVAILABLE';
      return out;
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      out.ok = true;
      if (wsName && sessionId) {
        out.session = { key: claimKeys(wsName, [sessionId])[0] || '', claim: null, missing: true };
      }
      return out;
    }
    out.error = e && e.message ? e.message : String(e);
    out.code = (e && e.code) || 'CLAIMS_UNAVAILABLE';
    return out;
  }
  try {
    const data = readClaimsData({ strict: true, fresh: true });
    out.ok = true;
    out.sessionCount = Object.keys(data.sessions).length;
    if (wsName && sessionId) {
      const hit = findClaim(data.sessions, wsName, [sessionId]);
      out.session = hit
        ? { key: hit.key, claim: hit.claim, missing: false }
        : { key: claimKeys(wsName, [sessionId])[0] || '', claim: null, missing: true };
    }
  } catch (e) {
    out.error = e && e.message ? e.message : String(e);
    out.code = (e && e.code) || 'CLAIMS_UNAVAILABLE';
  }
  return out;
}
