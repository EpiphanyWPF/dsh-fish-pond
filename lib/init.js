import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildBrief } from './brief.js';
import { recoverPending } from './commit.js';
import { normalizeLockKey, withPondLock } from './lock.js';
import {
  localParts,
  readJsonMaybe,
  readJsonOrNull,
  readTextOrNull,
  systemTimeZone,
  writeIfMissing,
  writeTextAtomic,
} from './util.js';

const pad2 = (n) => String(n).padStart(2, '0');

export function parseSleepTime(value, fallback) {
  const raw = String(value ?? '').trim() || fallback;
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) throw new Error(`时间要写成 HH:MM（比如 01:00），收到的是「${raw}」`);
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) throw new Error(`时间超出了范围：「${raw}」`);
  return { h, m: mi, text: `${pad2(h)}:${pad2(mi)}`, minutes: h * 60 + mi };
}

/**
 * 醒着的整点（心跳时刻按「醒来分钟」触发，比如 09:30 醒 → 09:30、10:30……）。
 * 用真实分钟数判断每个触发点是否在睡觉区间里，非整点作息才不会算错。
 */
export function wakeHoursFor(sleepStart, sleepEnd) {
  const s = parseSleepTime(sleepStart, '01:00');
  const e = parseSleepTime(sleepEnd, '09:00');
  if (s.minutes === e.minutes) return [];
  const hours = [];
  for (let h = 0; h < 24; h++) {
    const minutes = h * 60 + e.m;
    const sleeping = s.minutes < e.minutes
      ? minutes >= s.minutes && minutes < e.minutes
      : minutes >= s.minutes || minutes < e.minutes;
    if (!sleeping) hours.push(h);
  }
  return hours;
}

/** 醒着的具体时刻（HH:MM 列表），给工具输出和测试用。 */
export function wakeTimesFor(sleepStart, sleepEnd) {
  const e = parseSleepTime(sleepEnd, '09:00');
  return wakeHoursFor(sleepStart, sleepEnd).map((h) => `${pad2(h)}:${pad2(e.m)}`);
}

function dateInZone(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}${get('month')}${get('day')}`;
}

function dateTextInZone(now, timeZone) {
  try {
    const compact = dateInZone(now, timeZone);
    return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  } catch {
    return localParts(now).date;
  }
}

export function buildWakeRRule(fish, { now = new Date(), timeZone } = {}) {
  const zone = fish.timeZone || timeZone || systemTimeZone();
  const hours = wakeHoursFor(fish.sleepStart, fish.sleepEnd);
  if (hours.length === 0) return null;
  const end = parseSleepTime(fish.sleepEnd, '09:00');
  const minute = end.m;
  const date = dateInZone(now, zone);
  const first = hours[0];
  return {
    zone,
    hours,
    minute,
    rrule: `DTSTART;TZID=${zone}:${date}T${pad2(first)}${pad2(minute)}00\nRRULE:FREQ=DAILY;BYHOUR=${hours.join(',')};BYMINUTE=${minute}`,
  };
}

export function buildWakePrompt(fish, { dataDir = 'dafeiyu' } = {}) {
  const name = fish.name || '你';
  const dir = String(dataDir || 'dafeiyu').replace(/\\/g, '/').replace(/\/+$/, '');
  const pondId = String(fish.pondId || '').trim();
  return [
    '【鱼塘心跳】',
    ...(pondId ? [`〔鱼窝标识：${pondId}〕`] : []),
    '',
    `你是${name}，这一小时醒了，没人排班。`,
    '先调用 fish_brief 工具，读完它返回的 brief，想清楚你是谁、上一小时停在哪。',
    `愿意的话，把这一小时写进 ${dir}/memory/journal/<今天>.md；想留给下一小时的自己，就更新 ${dir}/wake.md（还在意的、没想完的、上次停在哪）和 ${dir}/thread.md（这会儿的情绪、想到一半的、转折）。`,
    `也可以写一条帖子到 ${dir}/outbox/，或者什么都不做、发呆一小时。`,
    '别把「每小时都要写点什么」当任务。最后回一句：这次醒来干了什么，40 字以内。',
  ].join('\n');
}

function defaultState(fish, now) {
  return {
    name: fish.name,
    owner: fish.userName,
    wakes: 0,
    hunger: 0,
    energy: 100,
    mood: '刚建好鱼窝',
    focus: '',
    meals: 0,
    last_fed: '',
    last_wake: '',
    updatedAt: now.toISOString(),
  };
}

export function isInitialized(root) {
  // 旧鱼窝可能没有 fish.json（由别的脚本建起来的），只要已有窝里的文件就认。
  return ['fish.json', 'state.json', 'persona.md'].some((f) => fs.existsSync(path.join(root, f)));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readExistingJson(root, rel) {
  const file = path.join(root, rel);
  try {
    const value = readJsonOrNull(file);
    if (value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(`${file} 不是 JSON 对象`);
    }
    return value;
  } catch (error) {
    throw new Error(
      `已有的 ${rel} 读不出来（${error?.message || error}）；为免覆盖旧设置，这次不初始化。`
      + '请先修复该文件，或从 memory/backups/ 里恢复后再试。',
    );
  }
}

function readExistingText(root, rel, label) {
  try {
    return readTextOrNull(path.join(root, rel));
  } catch (error) {
    throw new Error(
      `已有的 ${rel} 读不出来（${error?.message || error}）；为免覆盖旧内容，这次不初始化。`
      + `请先修复${label || rel}后再试。`,
    );
  }
}

function syncIdentityLine(text, name, userName, oldName = '', oldUser = '') {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.trim() === '## 我是谁');
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  const newLine = `- ${name}，住在${userName}电脑里的一条鱼。`;
  // M5：只有和“上一版插件生成的原句”逐字一致才替换，手改过的身份句不动。
  const oldLine = oldName && oldUser ? `- ${oldName}，住在${oldUser}电脑里的一条鱼。` : '';
  for (let i = start + 1; i < end; i++) {
    if (!/^- .+，住在.+电脑里的一条鱼。\s*$/.test(lines[i])) continue;
    if (oldLine ? lines[i] !== oldLine : !oldLine) {
      if (oldLine) continue;
    }
    if (lines[i] === newLine) return null;
    lines[i] = newLine;
    return lines.join('\n');
  }
  return null;
}

export function initFish(root, args, opts = {}) {
  return withPondLock(root, () => initFishUnlocked(root, args, opts));
}

export function initFishUnlocked(root, args, { now = new Date(), dataDir = 'dafeiyu', presetId = '' } = {}) {
  const name = String(args?.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('得先给这条鱼起个名字（name）。');
  // M1：初始化也会改长期记忆里的身份句；先把上次没写完的提交补齐，免得之后提交重放旧事务盖掉它。
  const recoveryNote = recoverPending(root);
  const fishFile = path.join(root, 'fish.json');
  const stateFile = path.join(root, 'state.json');
  const personaFile = path.join(root, 'persona.md');
  const longtermFile = path.join(root, 'memory', 'long-term.md');

  // 先把已有文件都读一遍（严格模式）：坏了就停，不能拿默认值把旧配置冲掉。
  const existingFish = readExistingJson(root, 'fish.json');
  const oldState = readExistingJson(root, 'state.json');
  const personaBefore = readExistingText(root, 'persona.md', '人设');
  const longtermBefore = readExistingText(root, 'memory/long-term.md', '长期记忆');

  const userName = String(args?.user_name ?? '').trim().slice(0, 40) || existingFish?.userName || '主人';
  const personalityInput = args?.personality === undefined
    ? existingFish?.personality
    : args?.personality;
  const personality = String(personalityInput ?? '').trim().slice(0, 2000);
  const sleepStart = parseSleepTime(args?.sleep_start, existingFish?.sleepStart || '01:00');
  const sleepEnd = parseSleepTime(args?.sleep_end, existingFish?.sleepEnd || '09:00');
  if (sleepStart.minutes === sleepEnd.minutes) {
    throw new Error('睡觉和醒来的时间不能一样，不然一天就没有醒着的时候了。');
  }
  const wakeEnabled = args?.wake_enabled !== undefined
    ? args.wake_enabled !== false
    : existingFish?.wakeEnabled !== false;

  // 鱼窝实例标识（pondId）：心跳任务按它认归属；鱼窝根目录也记一份，
  // 万一整个目录被复制/搬到别处，就当作新鱼窝重新登记，不去动旧鱼窝的任务。
  const currentRoot = path.resolve(root);
  const storedPondId = typeof existingFish?.pondId === 'string' ? existingFish.pondId.trim() : '';
  const storedPondRoot = typeof existingFish?.pondRoot === 'string' ? existingFish.pondRoot : '';
  const normRoot = (p) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const copiedOrMoved = Boolean(storedPondId && storedPondRoot && normRoot(storedPondRoot) !== normRoot(currentRoot));
  const legacyFish = Boolean(existingFish && !storedPondId);
  // 旧鱼窝迁移的进度也落盘：第一次没办成（同名歧义、没有定时服务、创建失败）时 pondId 已经换新，
  // 但下次 fish_init 还得记得要认领的旧心跳名字（GPT 复审 H2）。
  const pendingLegacyName = typeof existingFish?.legacyWakeName === 'string' ? existingFish.legacyWakeName.trim() : '';
  const legacyName = copiedOrMoved
    ? ''
    : (pendingLegacyName || (legacyFish ? String(existingFish?.name || '').trim() : ''));
  const storedLegacyIds = copiedOrMoved
    ? []
    : [...new Set((Array.isArray(existingFish?.legacyWakeIds) ? existingFish.legacyWakeIds : [])
      .map((x) => String(x || '').trim()).filter(Boolean))];
  const storedLegacyState = typeof existingFish?.legacyWakeState === 'string'
    ? existingFish.legacyWakeState.trim() : '';
  // H3-A-R/M33：迁移状态必须区分「还没确认过旧任务身份」和「确认过、旧任务已消失/待清理」。
  // - unconfirmed：只记了旧名字、还没确认过具体旧任务，允许按唯一同名保守认领一次；
  // - confirmed：确认过具体旧任务（记过 legacyWakeIds），之后禁止再按名字认领同名无标识任务；
  // - needsReview：0.8.5 遗留/身份不明（例如已有带标识新任务却只剩 legacyWakeName），只保留线索供人工确认。
  let legacyState = '';
  if (!copiedOrMoved && (legacyName || storedLegacyIds.length)) {
    if (storedLegacyIds.length) legacyState = 'confirmed';
    else if (storedLegacyState === 'confirmed') legacyState = 'confirmed';
    else if (storedLegacyState === 'needsReview') legacyState = 'needsReview';
    else if (storedLegacyState === 'unconfirmed') legacyState = 'unconfirmed';
    else if (legacyFish) legacyState = 'unconfirmed';
    else legacyState = 'needsReview';
  }
  let pondId = storedPondId;
  let pondNote = '';
  if (!pondId || copiedOrMoved) {
    pondId = `pond-${randomBytes(4).toString('hex')}`;
    if (copiedOrMoved) {
      pondNote = `鱼窝看起来是从 ${storedPondRoot} 复制/搬过来的，已当作新鱼窝（新鱼窝标识 ${pondId}）；旧鱼窝的心跳任务不会动，这边会重新登记一条。`;
    }
  }

  const fish = {
    version: 1,
    name,
    userName,
    personality,
    sleepStart: sleepStart.text,
    sleepEnd: sleepEnd.text,
    wakeEnabled,
    // 优先级：已有鱼窝自己记的 presetId > 插件配置里的 presetId > 默认 fish-pond。
    presetId: existingFish?.presetId || String(presetId || '').trim() || 'fish-pond',
    // H4：同工作区里不同 dataDir 的鱼窝用稳定标识区分；保留已有值避免旧窝漂移。
    dataDir: String(dataDir || existingFish?.dataDir || 'dafeiyu'),
    timeZone: existingFish?.timeZone || systemTimeZone(),
    pondId,
    pondRoot: currentRoot,
    wakeTaskId: copiedOrMoved ? '' : (existingFish?.wakeTaskId || ''),
    // H3-C：复制/搬走的鱼窝当作新鱼窝，旧任务的 id/名字/迁移状态一条都不继承。
    ...(!copiedOrMoved && storedLegacyIds.length ? { legacyWakeIds: storedLegacyIds } : {}),
    ...(!copiedOrMoved && legacyName ? { legacyWakeName: legacyName } : {}),
    ...(!copiedOrMoved && legacyState ? { legacyWakeState: legacyState } : {}),
    // M24：wakeEnabled 是用户期望，wakeConfirmedEnabled 是最后一次核对通过的定时任务实际状态，
    // wakePending 是尚未同步/确认完成的操作（由 syncWakeSchedule 维护）；复制/移动的新鱼窝一条都不继承。
    ...(!copiedOrMoved && (existingFish?.wakePending === 'enable' || existingFish?.wakePending === 'disable')
      ? { wakePending: existingFish.wakePending }
      : {}),
    ...(!copiedOrMoved && typeof existingFish?.wakeConfirmedEnabled === 'boolean'
      ? { wakeConfirmedEnabled: existingFish.wakeConfirmedEnabled }
      : {}),
    createdAt: existingFish?.createdAt || now.toISOString(),
    updatedAt: now.toISOString(),
  };

  ensureDir(root);
  ensureDir(path.join(root, 'memory', 'journal'));
  ensureDir(path.join(root, 'memory', 'topics'));
  ensureDir(path.join(root, 'feed'));
  ensureDir(path.join(root, 'outbox'));
  ensureDir(path.join(root, 'assets'));

  writeTextAtomic(fishFile, `${JSON.stringify(fish, null, 2)}\n`);
  // M24：只挂在本次返回的 fish 对象上（不落盘），让 syncWakeSchedule 知道初始化前原来是开还是关；
  // 首次初始化没有旧 fish.json，previousWakeEnabled 保持 undefined。
  const previousWakeEnabled = existingFish
    ? (existingFish.wakeEnabled === undefined ? true : existingFish.wakeEnabled !== false)
    : undefined;
  if (previousWakeEnabled !== undefined) fish.previousWakeEnabled = previousWakeEnabled;

  const persona = [
    '# 我是谁',
    '',
    `- 名字：${name}`,
    `- 主人：${userName}`,
    `- 性格：${personality || '慢慢长出来的，不着急定'}`,
    `- 作息：${fish.sleepStart} 睡，${fish.sleepEnd} 醒`,
    '',
  ].join('\n');
  let personaCreated = false;
  let personaUpdated = false;
  const personaSkipped = [];
  if (personaBefore === null) {
    personaCreated = writeIfMissing(personaFile, persona);
  } else {
    // 只改自动生成的那四行；用户手改过的字段、自定义人设（缺这几行）原样留着。
    const fieldKeys = ['名字', '主人', '性格', '作息'];
    const hasAllFields = fieldKeys
      .every((key) => new RegExp(`^- ${key}：`, 'm').test(personaBefore));
    if (hasAllFields) {
      const oldValues = existingFish
        ? {
          名字: String(existingFish.name ?? ''),
          主人: String(existingFish.userName ?? ''),
          性格: String(existingFish.personality ?? '').trim() || '慢慢长出来的，不着急定',
          作息: `${existingFish.sleepStart} 睡，${existingFish.sleepEnd} 醒`,
        }
        : null;
      const values = {
        名字: name,
        主人: userName,
        性格: personality || '慢慢长出来的，不着急定',
        作息: `${fish.sleepStart} 睡，${fish.sleepEnd} 醒`,
      };
      let personaText = personaBefore.replace(/\r\n/g, '\n');
      let changed = false;
      for (const key of fieldKeys) {
        const prefix = `- ${key}：`;
        const oldVal = oldValues ? oldValues[key] : '';
        // M5：只认“整段和上一版插件生成的值逐字一致”的字段；用户手改过（哪怕只是加空行、
        // 标题或列表项）就整段不动，不再猜续行边界。
        if (!oldVal) {
          personaSkipped.push(key);
          continue;
        }
        const oldBlock = `${prefix}${oldVal}`;
        const pos = personaText.indexOf(oldBlock);
        const lineStart = pos === 0 || (pos > 0 && personaText[pos - 1] === '\n');
        const after = pos >= 0 ? personaText.slice(pos + oldBlock.length) : '';
        const lineEnd = after === '' || after.startsWith('\n');
        if (pos < 0 || !lineStart || !lineEnd) {
          personaSkipped.push(key);
          continue;
        }
        if (oldVal !== values[key]) {
          personaText = personaText.slice(0, pos) + `${prefix}${values[key]}` + personaText.slice(pos + oldBlock.length);
          changed = true;
        }
      }
      if (changed) {
        writeTextAtomic(personaFile, personaText);
        personaUpdated = true;
      }
    }
  }

  const state = oldState
    ? { ...oldState, name, owner: userName, updatedAt: now.toISOString() }
    : defaultState(fish, now);
  writeTextAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);

  const journalDate = dateTextInZone(now, fish.timeZone);
  const created = [];
  const add = (rel, body) => {
    if (writeIfMissing(path.join(root, rel), body)) created.push(rel);
  };

  add('memory/long-term.md', [
    '# long-term',
    '',
    '## 我是谁',
    `- ${name}，住在${userName}电脑里的一条鱼。`,
    '',
    '## 我记得的事',
    '',
    '## 我在追的东西',
    '',
    '## 我学会的',
    '',
  ].join('\n'));
  add('memory/details.md', '# details\n\n原话和细节记在这里。\n');
  add('memory/corrections.md', '# 更正台账\n\n');
  add(`memory/journal/${journalDate}.md`, `# ${journalDate}\n`);
  add('wake.md', [
    '## 还在意的',
    '',
    '## 没想完的',
    '',
    '## 上次停在哪',
    '- 鱼窝刚建好。',
    '',
  ].join('\n'));
  add('thread.md', [
    '## 这会儿的情绪',
    '',
    '## 想到一半的',
    '',
    '## 转折是怎么发生的',
    '',
  ].join('\n'));
  add('half.md', '# 还没想完的\n');
  add('interest.md', '# 兴趣\n\n');
  add('feed/inbox.md', '# 投喂\n');
  add('feed/log.csv', 'date,time,food,note\n');

  // 改名/改称呼后，把初始化生成的那句身份描述也同步掉（手写的身份句不动）。
  let longtermIdentityUpdated = false;
  if (longtermBefore !== null) {
    const after = syncIdentityLine(longtermBefore, name, userName, existingFish?.name || '', existingFish?.userName || '');
    if (after !== null) {
      writeTextAtomic(longtermFile, after);
      longtermIdentityUpdated = true;
    }
  }

  const brief = buildBrief(root, { now, dataDir });
  return {
    fish,
    state,
    created,
    briefChars: brief.chars,
    personaCreated,
    personaUpdated,
    personaSkipped,
    longtermIdentityUpdated,
    pondId,
    pondReset: copiedOrMoved,
    pondNote,
    recoveryNote,
    legacyWake: Boolean(legacyName) && !copiedOrMoved && legacyState === 'unconfirmed',
    legacyName,
    legacyWakeState: legacyState,
  };
}

// M32：定时服务卡住不能把初始化队列和鱼窝写锁一直占着。
const SCHEDULE_LIST_TIMEOUT_MS = 10000;
const SCHEDULE_LIST_TOTAL_TIMEOUT_MS = 30000;
const SCHEDULE_ACTION_TIMEOUT_MS = 10000;

function formatTimeoutMs(ms) {
  return ms < 1000 ? `${ms} 毫秒` : `${Math.round(ms / 1000)} 秒`;
}

function withScheduleTimeout(factory, ms, label) {
  const timeout = Number.isFinite(ms) && ms > 0 ? ms : SCHEDULE_ACTION_TIMEOUT_MS;
  let timer = null;
  return Promise.race([
    Promise.resolve().then(factory),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${label}超时（${formatTimeoutMs(timeout)}没返回）`);
        error.scheduleTimeout = true;
        error.timeoutMs = timeout;
        reject(error);
      }, timeout);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function listWithTimeout(schedule, args, ms = SCHEDULE_LIST_TIMEOUT_MS) {
  return withScheduleTimeout(() => schedule.list(args), ms, '查定时任务');
}

/** 分页把定时任务列全；兼容返回数组或 { items, total } 的实现。totalTimeoutMs 是本次分页查询的整体上限（M22/M32）。 */
export async function listAllScheduleTasks(schedule, {
  pageSize = 100,
  maxPages = 100,
  timeoutMs = SCHEDULE_LIST_TIMEOUT_MS,
  totalTimeoutMs = SCHEDULE_LIST_TOTAL_TIMEOUT_MS,
} = {}) {
  const out = [];
  const seen = new Set();
  const pageLimit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : SCHEDULE_LIST_TIMEOUT_MS;
  const deadline = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? Date.now() + totalTimeoutMs
    : Infinity;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - Date.now();
    if (Number.isFinite(remaining) && remaining <= 0) {
      throw new Error(`查定时任务超时（整体超过 ${formatTimeoutMs(totalTimeoutMs)}没查完）`);
    }
    const pageTimeout = Number.isFinite(remaining)
      ? Math.max(1, Math.min(pageLimit, remaining))
      : pageLimit;
    const res = await listWithTimeout(schedule, { limit: pageSize, offset }, pageTimeout);
    const items = Array.isArray(res) ? res : (res?.items || []);
    let added = 0;
    for (const task of items) {
      if (!task || typeof task !== 'object') continue;
      if (task.id !== undefined) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
      }
      out.push(task);
      added++;
    }
    const total = Number(res?.total ?? res?.shown);
    if (!items.length || !added) break;
    if (Number.isFinite(total) && out.length >= total) break;
    if (!Number.isFinite(total) && items.length < pageSize) break;
    offset += items.length;
  }
  return out;
}

export function wakeTaskMarker(task) {
  const m = /〔鱼窝标识：([^〕]+)〕/.exec(String(task?.prompt || ''));
  return m ? m[1] : '';
}

export function sameWorkspacePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  try {
    return normalizeLockKey(a) === normalizeLockKey(b);
  } catch {
    return a === b;
  }
}

export function isOwnWakeTask(task, { pondId = '', workspaceCwd } = {}) {
  if (!task || typeof task !== 'object') return false;
  const cwd = task?.target?.create?.cwd;
  if (workspaceCwd && !sameWorkspacePath(cwd, workspaceCwd)) return false;
  const marker = wakeTaskMarker(task);
  const titled = String(task.title || '').startsWith('鱼塘心跳');
  // H24-C-R：带本鱼窝标识的任务就算被主人改了标题也仍属于这条鱼，不能因改名就假关闭。
  if (pondId) return marker === pondId;
  return titled && !marker;
}

/** 这条定时任务是不是这个鱼窝的心跳：优先认持久化 id 和鱼窝标识（pondId）；工作区、标题前缀、标识都核对（M16）。 */
export function isPondWakeTask(task, {
  wakeTaskId = '',
  pondId = '',
  workspaceCwd,
} = {}) {
  if (!task || typeof task !== 'object') return false;
  const cwd = task?.target?.create?.cwd;
  if (workspaceCwd && !sameWorkspacePath(cwd, workspaceCwd)) return false;
  const marker = wakeTaskMarker(task);
  const titled = String(task.title || '').startsWith('鱼塘心跳');
  if (pondId) {
    // 同一工作区可能有多个鱼窝（甚至同一个预设）：带标识的任务必须正好是本鱼窝的，别的鱼窝一律不碰。
    // H24-C-R：标识对得上时不再要求标题前缀（主人改了任务标题也照样认）。
    if (marker) return marker === pondId;
    // 还没标识的旧任务：只有 fish.json 记下的 id 对得上才算（其余旧任务由 syncWakeSchedule 的迁移逻辑单独认领）。
    return Boolean(wakeTaskId && task.id === wakeTaskId);
  }
  // 还没升级到 pondId 的老鱼窝：带标识的任务属于升级后的鱼窝，不认；记了 id 就只认它，否则沿用标题 + 工作区判断。
  if (marker) return false;
  if (wakeTaskId) return task.id === wakeTaskId;
  return titled;
}

// M24：初始化时 wakeEnabled 已经先写进 fish.json；如果关闭心跳没真正完成，要把配置恢复成
// 原来的开启状态，不能留下「配置说关了、旧任务其实还在跑」的半截状态。
export function restoreWakeEnabled(root, previousFish) {
  const file = path.join(root, 'fish.json');
  let stored;
  try {
    stored = readJsonOrNull(file);
  } catch {
    return false;
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  // M24：首次初始化（previousFish 为空）时 fish.json 里的 wakeEnabled 是本次用户的明确选择，
  // 不能因为关闭失败就删掉字段（删了之后默认开启，反而和用户意图相反）。只有确实拿到了初始化前的
  // 旧配置，才把它恢复回去；旧配置没写 wakeEnabled 视为开启。
  const hadPrevious = Boolean(previousFish && typeof previousFish === 'object' && !Array.isArray(previousFish));
  if (hadPrevious) {
    const prev = previousFish.wakeEnabled;
    const restored = prev === undefined ? true : prev !== false;
    stored.wakeEnabled = restored;
  }
  try {
    writeTextAtomic(file, `${JSON.stringify(stored, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function persistWakeState(root, {
  wakeTaskId,
  legacyWakeIds,
  legacyWakeName,
  legacyWakeState,
  clearLegacyName = false,
  clearLegacyState = false,
  wakePending,
  wakeConfirmedEnabled,
  clearWakePending = false,
} = {}) {
  if (!root) return { ok: false, message: '没有鱼窝目录，心跳任务状态没能写回 fish.json。' };
  const file = path.join(root, 'fish.json');
  let stored;
  try {
    stored = readJsonOrNull(file);
  } catch (error) {
    return { ok: false, message: `心跳任务状态没能写回 fish.json：${error?.message || error}` };
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return { ok: false, message: '心跳任务状态没能写回 fish.json：fish.json 读不出来。' };
  }
  if (wakeTaskId !== undefined) {
    if (wakeTaskId) stored.wakeTaskId = wakeTaskId;
    else delete stored.wakeTaskId;
  }
  if (legacyWakeIds !== undefined) {
    const ids = [...new Set((legacyWakeIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (ids.length) stored.legacyWakeIds = ids;
    else delete stored.legacyWakeIds;
  }
  if (legacyWakeName !== undefined) {
    const name = String(legacyWakeName || '').trim();
    if (name) stored.legacyWakeName = name;
    else delete stored.legacyWakeName;
  }
  if (clearLegacyName) {
    delete stored.legacyWakeName;
    delete stored.legacyWakeState;
  }
  if (clearLegacyState) delete stored.legacyWakeState;
  if (legacyWakeState !== undefined) {
    if (legacyWakeState) stored.legacyWakeState = String(legacyWakeState);
    else delete stored.legacyWakeState;
  }
  if (wakePending !== undefined) {
    if (wakePending === 'enable' || wakePending === 'disable') stored.wakePending = wakePending;
    else delete stored.wakePending;
  }
  if (wakeConfirmedEnabled !== undefined) {
    if (typeof wakeConfirmedEnabled === 'boolean') stored.wakeConfirmedEnabled = wakeConfirmedEnabled;
    else delete stored.wakeConfirmedEnabled;
  }
  if (clearWakePending) delete stored.wakePending;
  try {
    writeTextAtomic(file, `${JSON.stringify(stored, null, 2)}\n`);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: `心跳任务状态写回 fish.json 失败（${error?.message || error}）；下次同步可能认不出这条任务。`,
    };
  }
}

export async function syncWakeSchedule(schedule, opts = {}) {
  const {
    workspaceCwd,
    root,
    fish,
    presetId = 'fish-pond',
    actorSessionId,
    signal,
    now = new Date(),
    dataDir = 'dafeiyu',
    legacyAdopt = false,
    legacyName = '',
  } = opts;
  const wantsWake = fish?.wakeEnabled !== false;
  const action = wantsWake ? 'enable' : 'disable';
  const previousWakeEnabled = typeof fish?.previousWakeEnabled === 'boolean' ? fish.previousWakeEnabled : undefined;
  const listOpts = {
    ...(opts.listTimeoutMs !== undefined ? { timeoutMs: opts.listTimeoutMs } : {}),
    ...(opts.listTotalTimeoutMs !== undefined ? { totalTimeoutMs: opts.listTotalTimeoutMs } : {}),
  };
  const actionTimeout = opts.actionTimeoutMs;
  const withMeta = (payload) => ({
    ...payload,
    action,
    requestedWakeEnabled: wantsWake,
    ...(previousWakeEnabled !== undefined ? { previousWakeEnabled } : {}),
  });
  const fail = (message, extra = {}) => withMeta({ ok: false, message, ...extra });
  if (!schedule) {
    persistWakeState(root, { wakePending: action });
    return fail('这个 DSH 没有定时服务（schedule），心跳没能登记；鱼窝已经建好，以后在带定时服务的桌面版里再跑一次 fish_init 就行。');
  }
  const title = `鱼塘心跳 · ${fish.name}`;
  // H24-A：在碰定时任务之前先把这次要做的同步意图落盘；后面中途失败/退出，下次 fish_init 还能接着做。
  const pendingSaved = persistWakeState(root, { wakePending: action });
  if (!pendingSaved.ok) {
    let fishExisted = false;
    try { fishExisted = Boolean(root && fs.existsSync(path.join(root, 'fish.json'))); } catch {}
    if (fishExisted) {
      return fail(`心跳同步状态没能先写回 fish.json（${pendingSaved.message || '读不了 fish.json'}）；没去改定时任务，过会儿再 fish_init 重试。`);
    }
  }
  let all = [];
  try {
    all = await listAllScheduleTasks(schedule, listOpts);
  } catch (error) {
    persistWakeState(root, { wakePending: action });
    return fail(`定时列表读取失败：${error?.message || error}`);
  }
  const initialIds = new Set(all.map((t) => String(t?.id || '')).filter(Boolean));
  const storedFish = (root && readJsonMaybe(path.join(root, 'fish.json'), null)) || {};
  const wakeTaskId = fish.wakeTaskId || storedFish.wakeTaskId || '';
  const pondId = fish.pondId || storedFish.pondId || '';
  const pendingLegacyName = String(
    fish.legacyWakeName || storedFish.legacyWakeName || (legacyAdopt ? legacyName : '') || '',
  ).trim();
  const pendingLegacyIds = [...new Set(
    (Array.isArray(fish.legacyWakeIds) ? fish.legacyWakeIds
      : Array.isArray(storedFish.legacyWakeIds) ? storedFish.legacyWakeIds : [])
      .map((x) => String(x || '').trim()).filter(Boolean),
  )];
  const storedLegacyState = String(fish.legacyWakeState || storedFish.legacyWakeState || '').trim();
  // H3-A-R/M33 迁移状态门控：
  // - unconfirmed：只知道旧名字、还没确认过任何具体旧任务，允许按唯一同名保守认领一次；
  // - confirmed：已经确认过旧任务身份（记过 legacyWakeIds），之后绝不再按旧名字认领同名无标识任务；
  // - needsReview：0.8.5 遗留或身份不明，只保留线索提示人工确认，不认领也不自动删除。
  let legacyState = '';
  if (pendingLegacyIds.length) legacyState = 'confirmed';
  else if (storedLegacyState === 'confirmed' || storedLegacyState === 'needsReview' || storedLegacyState === 'unconfirmed') legacyState = storedLegacyState;
  else if (pendingLegacyName) legacyState = legacyAdopt ? 'unconfirmed' : 'needsReview';
  let pendingChanged = false;
  const addPending = (id) => {
    if (id && !pendingLegacyIds.includes(id)) {
      pendingLegacyIds.push(id);
      pendingChanged = true;
      legacyState = 'confirmed';
    }
  };
  const isWakeTitle = (t) => Boolean(t && typeof t === 'object' && String(t.title || '').startsWith('鱼塘心跳'));
  const taskCwdOk = (t) => !workspaceCwd || sameWorkspacePath(t?.target?.create?.cwd, workspaceCwd);
  const markedOwn = pondId ? all.filter((t) => isOwnWakeTask(t, { pondId, workspaceCwd })) : [];
  const sameNameIn = (list) => (pendingLegacyName ? list.filter((t) => {
    if (!isWakeTitle(t) || !taskCwdOk(t)) return false;
    if (String(t.title || '') !== `鱼塘心跳 · ${pendingLegacyName}`) return false;
    return !wakeTaskMarker(t);
  }) : []);
  const legacyNameCandidates = sameNameIn(all);
  // 被 fish.json 的 id 命中的无标识旧任务：把精准 id 记进待清理列表，之后只按 id 认（H3）。
  const idMatchedUnmarked = wakeTaskId
    ? all.filter((t) => isWakeTitle(t) && taskCwdOk(t) && t.id === wakeTaskId && !wakeTaskMarker(t))
    : [];
  for (const t of idMatchedUnmarked) addPending(t.id);
  let legacyNote = '';
  // 首次同名迁移只在 unconfirmed 时做，必须保守：同名唯一、id 不冲突才认领；歧义/对不上就停手。
  if (!pendingLegacyIds.length && pendingLegacyName && pondId && markedOwn.length === 0 && legacyState === 'unconfirmed') {
    const sameName = legacyNameCandidates;
    if (sameName.length > 1) {
      const idHit = wakeTaskId ? sameName.filter((t) => t.id === wakeTaskId) : [];
      if (idHit.length === 1) {
        addPending(idHit[0].id);
        legacyNote = `发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，只按 fish.json 记下的 id 认了其中一条，其余 ${sameName.length - 1} 条没动。`;
      } else if (!wantsWake) {
        persistWakeState(root, {
          wakePending: 'disable',
          legacyWakeState: 'needsReview',
          ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        });
        return fail(`想关心跳，但发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，分不清哪条是这个鱼窝的；为免误删，一条都没动，它们可能还会自己醒来。请先在定时任务里删掉多余的或全部停用，再重新 fish_init。`);
      } else {
        persistWakeState(root, {
          wakePending: 'enable',
          legacyWakeState: 'needsReview',
          ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        });
        return fail(`发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，分不清哪条是这个鱼窝的；为免误删，旧的没动，新的也没建。请先在定时任务里删掉多余的，再重新 fish_init。`);
      }
    } else if (sameName.length === 1) {
      if (wakeTaskId && wakeTaskId !== sameName[0].id) {
        if (!wantsWake) {
          persistWakeState(root, {
            wakePending: 'disable',
            legacyWakeState: 'needsReview',
            ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
          });
          return fail(`想关心跳，但发现一条同名旧心跳任务（${sameName[0].id}）没有鱼窝标识，和 fish.json 里记的 id（${wakeTaskId}）对不上；为免误认没动它，它可能还会自己醒来。请先在定时任务里删掉旧任务，再重新 fish_init。`);
        }
        persistWakeState(root, {
          wakePending: 'enable',
          legacyWakeState: 'needsReview',
          ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        });
        return fail(`发现一条同名旧心跳任务（${sameName[0].id}）没有鱼窝标识，和 fish.json 里记的 id（${wakeTaskId}）对不上，为免误认没动它；旧的没动，新的也没建。请先在定时任务里处理掉旧任务，再重新 fish_init。`);
      }
      addPending(sameName[0].id);
    }
  }
  const needPersistPending = pendingChanged
    || (pendingLegacyIds.length > 0 && storedLegacyState !== 'confirmed');
  if (needPersistPending) {
    const savedPending = persistWakeState(root, {
      legacyWakeIds: pendingLegacyIds,
      ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
      legacyWakeState: 'confirmed',
      wakePending: action,
    });
    if (!savedPending.ok) {
      return fail(`旧心跳迁移记录没能写回 fish.json（${savedPending.message || '读不了 fish.json'}）；旧心跳没动，新的也没建。`);
    }
  }
  // 只有 fish.json 里明确记下的旧任务 id 才算待清理旧心跳。
  const legacyCands = pendingLegacyIds.length
    ? all.filter((t) => isWakeTitle(t) && taskCwdOk(t) && pendingLegacyIds.includes(t.id)
      && (!wakeTaskMarker(t) || wakeTaskMarker(t) === pondId))
    : [];
  const mine = [...markedOwn];
  for (const t of legacyCands) if (!mine.some((m) => m.id === t.id)) mine.push(t);
  const removeOld = async (keepId) => {
    let removed = 0;
    const failed = [];
    for (const t of mine) {
      if (keepId && t.id === keepId) continue;
      try {
        await withScheduleTimeout(
          () => schedule.edit({ id: t.id, action: 'delete' }, actorSessionId, signal),
          actionTimeout,
          '删除旧心跳任务',
        );
        removed++;
      } catch {
        failed.push(t.id);
      }
    }
    return { removed, failed };
  };
  const listAfter = () => listAllScheduleTasks(schedule, listOpts);
  const deleteKnownTask = async (id) => {
    try {
      await withScheduleTimeout(
        () => schedule.edit({ id, action: 'delete' }, actorSessionId, signal),
        actionTimeout,
        '删除心跳任务',
      );
    } catch (e) {
      return { ok: false, note: `（新任务 ${id} 没删掉，请手动检查：${e?.message || e}）` };
    }
    // M22：删除接口没抛错不代表真删了，删完再查一遍列表确认。
    try {
      const now2 = await listAfter();
      if (!now2.some((t) => t && t.id === id)) return { ok: true, note: '' };
      return { ok: false, note: `（新任务 ${id} 删除接口说成功了但它还在列表里，请手动检查）` };
    } catch (e) {
      return { ok: false, note: `（新任务 ${id} 删除请求发出去了，但查不了列表确认是否删干净，请手动检查：${e?.message || e}）` };
    }
  };
  const persistWarn = (saved) => (saved && !saved.ok ? `（${saved.message || '心跳任务状态没能写回 fish.json'}）` : '');

  if (!wantsWake) {
    const { removed, failed } = await removeOld();
    let after;
    // M24：删除接口没抛错不代表真删掉了，关闭后再查一遍定时列表确认没有残留。
    try {
      after = await listAfter();
    } catch (e) {
      const saved = persistWakeState(root, {
        wakeTaskId,
        legacyWakeIds: pendingLegacyIds,
        ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        ...(legacyState ? { legacyWakeState: legacyState } : {}),
        wakePending: 'disable',
      });
      return fail(`关闭心跳失败：旧心跳删除请求发出去了（删了 ${removed} 个），但查不了定时列表确认是否还有残留（${e?.message || e}）；先保留原记录，过会儿再 fish_init 确认一次。${persistWarn(saved)}`);
    }
    const afterIds = new Set(after.map((t) => String(t?.id || '')).filter(Boolean));
    // M24-B：全量复查本鱼窝归属任务——所有带本鱼窝标识的任务 + 所有待清理旧任务（含原 wakeTaskId 指向的无标识任务）。
    const ownedAfter = pondId ? after.filter((t) => isOwnWakeTask(t, { pondId, workspaceCwd })) : [];
    const pendingAfter = after.filter((t) => isWakeTitle(t) && taskCwdOk(t)
      && pendingLegacyIds.includes(t.id)
      && (!wakeTaskMarker(t) || wakeTaskMarker(t) === pondId));
    const leftMap = new Map();
    for (const t of ownedAfter) leftMap.set(t.id, t);
    for (const t of pendingAfter) leftMap.set(t.id, t);
    if (wakeTaskId && afterIds.has(wakeTaskId)) {
      const tracked = after.find((t) => t.id === wakeTaskId && isWakeTitle(t) && taskCwdOk(t)
        && (!wakeTaskMarker(t) || wakeTaskMarker(t) === pondId));
      if (tracked) leftMap.set(tracked.id, tracked);
    }
    const leftIds = [...leftMap.keys()];
    const pendingLeftIds = new Set(pendingAfter.map((t) => t.id));
    const remainingPending = pendingLegacyIds.filter((id) => pendingLeftIds.has(id));
    const sameNameLeft = sameNameIn(after);
    const manualTasks = sameNameLeft.filter((t) => !leftMap.has(t.id));
    if (leftIds.length || manualTasks.length) {
      // 没删干净就绝不把配置写成已关闭；保留精准旧任务 id/迁移状态，下次还能继续清理。
      const keptOwn = ownedAfter.find((t) => t.id !== wakeTaskId);
      const nextWakeTaskId = wakeTaskId && leftMap.has(wakeTaskId)
        ? wakeTaskId
        : (keptOwn ? keptOwn.id : '');
      const nextState = remainingPending.length > 0
        ? 'confirmed'
        : (legacyState === 'needsReview' || manualTasks.length > 0
          ? 'needsReview'
          : ((legacyState === 'confirmed' || pendingLegacyName) ? 'confirmed' : ''));
      const saved = persistWakeState(root, {
        wakeTaskId: nextWakeTaskId,
        legacyWakeIds: remainingPending,
        ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        legacyWakeState: nextState,
        wakePending: 'disable',
        ...(leftIds.length ? { wakeConfirmedEnabled: true } : {}),
      });
      const parts = [];
      if (leftIds.length) parts.push(`旧心跳没删干净（${leftIds.join('、')}），可能还会自己醒来。`);
      if (legacyNote) parts.push(legacyNote);
      if (manualTasks.length) parts.push(`定时列表里还有 ${manualTasks.length} 条同名无标识的旧心跳任务（${manualTasks.map((t) => t.id).join('、')}），为免误删没有自动删除，请人工确认。`);
      parts.push('原记录已保留，过会儿再 fish_init 核对一次。');
      if (!saved.ok) parts.push(saved.message || '');
      return fail(`关闭心跳失败：${parts.filter(Boolean).join(' ')}`);
    }
    const persisted = persistWakeState(root, {
      wakeTaskId: '',
      legacyWakeIds: [],
      clearLegacyName: true,
      clearLegacyState: true,
      wakePending: '',
      wakeConfirmedEnabled: false,
    });
    const warnings = [];
    if (legacyNote) warnings.push(legacyNote);
    if (!persisted.ok) warnings.push(persisted.message);
    return withMeta({
      ok: true,
      disabled: true,
      removed,
      idPersisted: persisted.ok,
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    });
  }

  // H24-B-R：迁移待人工确认期间，只要还有同名无标识的旧任务没清理，就不能再建新心跳，
  // 否则旧任务继续跑、新任务也建出来，会重复醒来。确认清理完后再 fish_init 即可继续。
  if (legacyState === 'needsReview') {
    const unresolved = sameNameIn(all);
    if (unresolved.length > 0) {
      persistWakeState(root, {
        wakePending: 'enable',
        legacyWakeState: 'needsReview',
        ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
      });
      const ids = unresolved.map((t) => t.id).filter(Boolean).join('、');
      return fail(`心跳迁移还需要人工确认：定时列表里还有 ${unresolved.length} 条同名无标识旧任务（${ids}），为免重复运行，这次没建新心跳。请人工确认并在定时任务里清理这些旧任务，再重新 fish_init。`);
    }
  }
  const rule = buildWakeRRule(fish, { now });
  if (!rule) {
    persistWakeState(root, { wakePending: 'enable' });
    return fail('作息里没有醒着的小时，心跳没能登记。');
  }
  const usePresetId = fish.presetId || presetId;
  const createdSignature = (t) => {
    if (!isWakeTitle(t) || !taskCwdOk(t)) return false;
    if (String(t.title || '') !== title) return false;
    const marker = wakeTaskMarker(t);
    if (pondId) { if (marker !== pondId) return false; } else if (marker) return false;
    if (t?.target?.create?.agentPreset !== usePresetId) return false;
    const r = String(t?.timing?.rrule || t?.rrule || '').trim();
    return r === String(rule.rrule || '').trim();
  };
  // 先建新的，核对无误后再删旧的；核对不通过就把刚建的那条清掉，旧心跳原样留着（GPT 复审 H3）。
  let created;
  try {
    created = await withScheduleTimeout(
      () => schedule.create({
        title,
        prompt: buildWakePrompt(fish, { dataDir }),
        timing: { kind: 'rrule', rrule: rule.rrule },
        target: { kind: 'new', create: { cwd: workspaceCwd, agentPreset: usePresetId } },
      }, actorSessionId, signal),
      actionTimeout,
      '创建心跳任务',
    );
  } catch (error) {
    if (error?.scheduleTimeout) {
      const timeoutNote = error.message || '创建心跳任务超时';
      let cands = null;
      let listErr = '';
      try {
        const nowList = await listAfter();
        cands = nowList.filter((t) => t && t.id && !initialIds.has(String(t.id)) && createdSignature(t));
      } catch (e) {
        listErr = e?.message || String(e);
      }
      const saved = persistWakeState(root, { wakePending: 'enable' });
      const warn = persistWarn(saved);
      if (listErr) {
        return fail(`${timeoutNote}，而且查不了定时任务确认新任务有没有建出来（${listErr}）；旧心跳没动，请手动检查定时任务。${warn}`);
      }
      if (!cands || cands.length === 0) {
        return fail(`${timeoutNote}，重新查定时列表也没找到刚建的新任务；旧心跳没动，请手动检查是否多了一条「${title}」。${warn}`);
      }
      if (cands.length > 1) {
        return fail(`${timeoutNote}，重新查列表发现 ${cands.length} 条可能是刚建的新心跳任务（${cands.map((t) => t.id).join('、')}），分不清是哪个，没有删除；旧心跳没动，请手动检查并清理多余任务。${warn}`);
      }
      const candidateId = cands[0].id;
      const cleanup = await deleteKnownTask(candidateId);
      if (cleanup.ok) {
        return fail(`${timeoutNote}，重新查列表发现刚建的新任务（${candidateId}）并已删掉；旧心跳没动。${warn}`);
      }
      return fail(`${timeoutNote}，重新查列表发现刚建的新任务（${candidateId}），但没删干净${cleanup.note}；旧心跳没动，请手动检查。${warn}`);
    }
    const saved = persistWakeState(root, { wakePending: 'enable' });
    return fail(`心跳登记失败：${error?.message || error}（旧心跳没动）${persistWarn(saved) ? ` ${persistWarn(saved)}` : ''}`);
  }
  if (!created?.id) {
    let recovered = null;
    let listErr = '';
    try {
      const nowList = await listAfter();
      recovered = nowList.filter((t) => t && t.id && !initialIds.has(String(t.id)) && createdSignature(t));
    } catch (e) {
      listErr = e?.message || String(e);
    }
    const saved = persistWakeState(root, { wakePending: 'enable' });
    const warn = persistWarn(saved);
    if (listErr) {
      return fail(`定时服务创建心跳后没返回任务 id，而且重新查列表也失败了（${listErr}）；旧心跳没动，请手动检查是否多了一条「${title}」。${warn}`);
    }
    if (!recovered || recovered.length !== 1) {
      const why = !recovered || recovered.length === 0
        ? '重新查列表也找不到刚建的新任务'
        : `重新查列表发现 ${recovered.length} 条可能是刚建的新任务（${recovered.map((t) => t.id).join('、')}），分不清是哪个`;
      return fail(`定时服务创建心跳后没返回任务 id，${why}，没法核对和清理旧心跳；旧心跳没动，请手动检查定时任务。${warn}`);
    }
    created = { ...(created && typeof created === 'object' ? created : {}), id: recovered[0].id };
  }
  const deleteCreated = async () => (await deleteKnownTask(created.id)).note;
  // H4：必须重新查定时列表，真找到这条新任务、且工作区/鱼窝标识/预设/状态/作息规则都对得上，
  // 才能删旧心跳。查询失败、找不到、或字段不对，都清掉新任务并保留旧心跳。
  let after;
  try {
    after = await listAfter();
  } catch (e) {
    const cleanupNote = await deleteCreated();
    const saved = persistWakeState(root, { wakePending: 'enable' });
    return fail(`新建后查不了定时任务（${e?.message || e}），没法确认新心跳真的登记上了；${cleanupNote || '已尝试删掉刚建的任务，'}旧心跳没动。${persistWarn(saved)}`, { id: created.id });
  }
  const createdTask = after.find((t) => t && t.id === created.id);
  if (!createdTask) {
    const cleanupNote = await deleteCreated();
    const saved = persistWakeState(root, { wakePending: 'enable' });
    return fail(`新建后定时列表里找不到新任务（${created.id}），没法确认它真的登记上了；${cleanupNote || '已尝试删掉刚建的任务，'}旧心跳没动。${persistWarn(saved)}`, { id: created.id });
  }
  const createdPreset = createdTask?.target?.create?.agentPreset;
  const createdRule = String(createdTask?.timing?.rrule || createdTask?.rrule || '').trim();
  const createdStatus = createdTask?.status === undefined ? '' : String(createdTask.status).trim().toLowerCase();
  const createdOk = Boolean(created?.id)
    && isOwnWakeTask(createdTask, { pondId, workspaceCwd })
    && createdPreset === usePresetId
    && createdStatus === 'active'
    && createdRule === String(rule.rrule || '').trim();
  if (!createdOk) {
    // 新任务不合预期：先把它清掉（best effort），旧心跳一条不动。
    const cleanupNote = await deleteCreated();
    const saved = persistWakeState(root, { wakePending: 'enable' });
    return fail(`新建的心跳任务核对不上（工作区、鱼窝标识、预设、状态或作息规则不对）${cleanupNote || '，已把它删掉'}；旧心跳没动。${persistWarn(saved)}`, { id: created.id });
  }
  const { removed, failed } = await removeOld(created.id);
  const oldIds = mine.filter((t) => t.id !== created.id).map((t) => t.id);
  let after2 = null;
  // 删除后再查一遍，避免接口没抛错但旧任务还在（M24）；同时确认新任务删除旧任务后仍然有效（M24-B）。
  try {
    after2 = await listAfter();
  } catch {
    after2 = null;
  }
  if (!after2) {
    const persisted = persistWakeState(root, {
      wakeTaskId: created.id,
      legacyWakeIds: pendingLegacyIds,
      ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
      ...(legacyState ? { legacyWakeState: legacyState } : {}),
      wakePending: 'enable',
    });
    const warnings = [];
    if (legacyNote) warnings.push(legacyNote);
    if (!persisted.ok) warnings.push(persisted.message);
    return fail(`新心跳（${created.id}）建好了，但删完旧任务后查不了定时列表，没法确认新任务还在、旧任务是否清干净；旧任务 id 还记着，过会儿再 fish_init 核对一次。${warnings.join(' ')}`, { id: created.id });
  }
  const after2Ids = new Set(after2.map((t) => String(t?.id || '')).filter(Boolean));
  const pendingStillSet = new Set(after2.filter((t) => isWakeTitle(t) && taskCwdOk(t)
    && pendingLegacyIds.includes(t.id)
    && (!wakeTaskMarker(t) || wakeTaskMarker(t) === pondId)).map((t) => t.id));
  const remainingPending = pendingLegacyIds.filter((id) => pendingStillSet.has(id));
  const stillLeft = [...new Set([...failed, ...oldIds])].filter((id) => after2Ids.has(id));
  const newTask = after2.find((t) => t && t.id === created.id);
  const newRuleAfter = String(newTask?.timing?.rrule || newTask?.rrule || '').trim();
  const newStatusAfter = newTask?.status === undefined ? '' : String(newTask.status).trim().toLowerCase();
  const ownedAfter = after2.filter((t) => isOwnWakeTask(t, { pondId, workspaceCwd }));
  const singleOwnedAfter = ownedAfter.length === 1 && ownedAfter[0].id === created.id;
  const newStillValid = singleOwnedAfter && Boolean(newTask)
    && isOwnWakeTask(newTask, { pondId, workspaceCwd })
    && newTask?.target?.create?.agentPreset === usePresetId
    && newStatusAfter === 'active'
    && newRuleAfter === String(rule.rrule || '').trim();
  if (!newStillValid) {
    const newTaskIsOwn = Boolean(newTask) && isOwnWakeTask(newTask, { pondId, workspaceCwd });
    const nextLegacyState = remainingPending.length
      ? 'confirmed'
      : (legacyState === 'needsReview' ? 'needsReview' : (pendingLegacyName ? 'confirmed' : ''));
    // H3-A-R：新任务消失后绝不保留指向它的 wakeTaskId，也不再允许按遗留名字重新认领同名无标识任务。
    // 遗留状态保留为 confirmed/needsReview，下次同步能被状态门控挡住误认领。
    const persisted = persistWakeState(root, {
      wakeTaskId: newTaskIsOwn ? created.id : '',
      legacyWakeIds: remainingPending,
      ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
      ...(nextLegacyState ? { legacyWakeState: nextLegacyState } : { clearLegacyState: true }),
      wakePending: 'enable',
    });
    const warnings = [];
    if (legacyNote) warnings.push(legacyNote);
    if (!persisted.ok) warnings.push(persisted.message);
    const why = !newTask
      ? '（列表里找不到了）'
      : (!singleOwnedAfter ? `（同鱼窝里现在有 ${ownedAfter.length} 个带标识心跳任务，不是唯一一个）` : '（状态或内容不对）');
    const retained = Boolean(pendingLegacyName) || remainingPending.length > 0 || Boolean(nextLegacyState);
    const tail = retained
      ? '旧心跳迁移记录还留着，过会儿再 fish_init 核对一次。'
      : '没有保留旧任务 id，过会儿再 fish_init 重新登记。';
    return fail(`新心跳（${created.id}）删完旧任务后核对不上了${why}，旧心跳还剩 ${stillLeft.length} 个没确认清掉；${tail}${warnings.join(' ')}`, { id: created.id });
  }
  const sameNameAfter = sameNameIn(after2);
  const keepReview = (legacyState === 'needsReview' && sameNameAfter.length > 0)
    || (legacyState === 'unconfirmed' && sameNameAfter.length > 0 && remainingPending.length === 0);
  const nextState = remainingPending.length > 0
    ? 'confirmed'
    : (keepReview ? 'needsReview' : '');
  const clearLegacy = remainingPending.length === 0 && !keepReview;
  const persisted = persistWakeState(root, {
    wakeTaskId: created.id,
    legacyWakeIds: remainingPending,
    ...(clearLegacy
      ? { clearLegacyName: true, clearLegacyState: true }
      : {
        ...(pendingLegacyName ? { legacyWakeName: pendingLegacyName } : {}),
        ...(nextState ? { legacyWakeState: nextState } : {}),
      }),
    wakePending: '',
    wakeConfirmedEnabled: true,
  });
  const warnings = [];
  if (legacyNote) warnings.push(legacyNote);
  if (stillLeft.length) warnings.push(`旧心跳有 ${stillLeft.length} 个没删掉（${stillLeft.join('、')}），可能重复醒来${remainingPending.length ? '；旧任务 id 还记着，下次 fish_init 会接着清理' : '；下次 fish_init 会再复查'}。`);
  if (keepReview || nextState === 'needsReview') {
    const ids = sameNameAfter.map((t) => t.id).filter(Boolean);
    warnings.push(`检测到旧心跳迁移需要人工确认${pendingLegacyName ? `（旧名字：${pendingLegacyName}）` : ''}：${ids.length ? `定时列表里还有 ${ids.length} 条同名无标识旧任务（${ids.join('、')}）` : '定时列表里没找到同名无标识的旧任务'}；为免误删没有自动删除或认领，请人工确认后在定时任务里清理（确认完可删掉 fish.json 里的 legacyWakeName / legacyWakeState）。`);
  }
  if (!persisted.ok) warnings.push(persisted.message);
  return withMeta({
    ok: true,
    id: created?.id,
    title,
    rrule: rule.rrule,
    hours: rule.hours,
    minute: rule.minute,
    times: wakeTimesFor(fish.sleepStart, fish.sleepEnd),
    replaced: removed,
    scheduledAt: created?.scheduledAt,
    idPersisted: persisted.ok,
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
  });
}

