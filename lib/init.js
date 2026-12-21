import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildBrief } from './brief.js';
import { recoverPending } from './commit.js';
import { withPondLock } from './lock.js';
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
    ...(legacyName ? { legacyWakeName: legacyName } : {}),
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
    legacyWake: Boolean(legacyName) && !copiedOrMoved,
    legacyName,
  };
}

/** 分页把定时任务列全；兼容返回数组或 { items, total } 的实现。 */
export async function listAllScheduleTasks(schedule, { pageSize = 100, maxPages = 100 } = {}) {
  const out = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await schedule.list({ limit: pageSize, offset });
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

function isOwnWakeTask(task, { pondId = '', workspaceCwd } = {}) {
  if (!task || typeof task !== 'object') return false;
  if (!String(task.title || '').startsWith('鱼塘心跳')) return false;
  const cwd = task?.target?.create?.cwd;
  if (workspaceCwd && cwd !== workspaceCwd) return false;
  const marker = wakeTaskMarker(task);
  if (pondId) return marker === pondId;
  return !marker;
}

/** 这条定时任务是不是这个鱼窝的心跳：优先认持久化 id 和鱼窝标识（pondId）；工作区、标题前缀、标识都核对（M16）。 */
export function isPondWakeTask(task, {
  wakeTaskId = '',
  pondId = '',
  workspaceCwd,
} = {}) {
  if (!task || typeof task !== 'object') return false;
  if (!String(task.title || '').startsWith('鱼塘心跳')) return false;
  const cwd = task?.target?.create?.cwd;
  if (workspaceCwd && cwd !== workspaceCwd) return false;
  const marker = wakeTaskMarker(task);
  if (pondId) {
    // 同一工作区可能有多个鱼窝（甚至同一个预设）：带标识的任务必须正好是本鱼窝的，别的鱼窝一律不碰。
    if (marker) return marker === pondId;
    // 还没标识的旧任务：只有 fish.json 记下的 id 对得上才算（其余旧任务由 syncWakeSchedule 的迁移逻辑单独认领）。
    return Boolean(wakeTaskId && task.id === wakeTaskId);
  }
  // 还没升级到 pondId 的老鱼窝：带标识的任务属于升级后的鱼窝，不认；记了 id 就只认它，否则沿用标题 + 工作区判断。
  if (marker) return false;
  if (wakeTaskId) return task.id === wakeTaskId;
  return true;
}

function persistWakeTaskId(root, id, { clearLegacy = false } = {}) {
  if (!root) return { ok: false, message: '没有鱼窝目录，心跳任务 id 没能写回 fish.json。' };
  const file = path.join(root, 'fish.json');
  let stored;
  try {
    stored = readJsonOrNull(file);
  } catch (error) {
    return { ok: false, message: `心跳任务 id 没能写回 fish.json：${error?.message || error}` };
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return { ok: false, message: '心跳任务 id 没能写回 fish.json：fish.json 读不出来。' };
  }
  if (id) stored.wakeTaskId = id;
  else delete stored.wakeTaskId;
  if (clearLegacy) delete stored.legacyWakeName;
  try {
    writeTextAtomic(file, `${JSON.stringify(stored, null, 2)}\n`);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: `心跳任务 id 写回 fish.json 失败（${error?.message || error}）；下次同步可能认不出这条任务。`,
    };
  }
}

export async function syncWakeSchedule(schedule, opts) {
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
  if (!schedule) {
    return {
      ok: false,
      message: '这个 DSH 没有定时服务（schedule），心跳没能登记；鱼窝已经建好，以后在带定时服务的桌面版里再跑一次 fish_init 就行。',
    };
  }
  const title = `鱼塘心跳 · ${fish.name}`;
  let all = [];
  try {
    all = await listAllScheduleTasks(schedule);
  } catch (error) {
    return { ok: false, message: `定时列表读取失败：${error?.message || error}` };
  }
  const storedFish = readJsonMaybe(path.join(root, 'fish.json'), null) || {};
  const wakeTaskId = fish.wakeTaskId || storedFish.wakeTaskId || '';
  const pondId = fish.pondId || storedFish.pondId || '';
  const pendingLegacyName = String(
    fish.legacyWakeName || storedFish.legacyWakeName || (legacyAdopt ? legacyName : '') || '',
  ).trim();
  const ownAll = all.filter((t) => isPondWakeTask(t, { wakeTaskId, pondId, workspaceCwd }));
  const markedOwn = pondId ? ownAll.filter((t) => wakeTaskMarker(t) === pondId) : ownAll;
  // 还没标识但被 fish.json 的 id 命中的旧任务，也归到待清理的旧心跳里（H3）：
  // 否则删它失败时不会被记成「旧任务没删干净」，下次就再也认不出它了。
  const idMatchedLegacy = pondId ? ownAll.filter((t) => !wakeTaskMarker(t)) : [];
  // M16：旧鱼窝迁移只认标题完全一致、没有鱼窝标识、工作区一致的心跳任务；
  // 同名多条又分不清（fish.json 记的 id 也对不上其中一条）就不动也不新建，免得误删别人的任务。
  // 没办成的迁移名字会记在 fish.json 的 legacyWakeName 里，下次 fish_init 接着认（H2）。
  let legacyCands = [];
  let legacyNote = '';
  const addLegacy = (list) => {
    for (const t of list) if (!legacyCands.some((x) => x.id === t.id)) legacyCands.push(t);
  };
  if (pendingLegacyName && pondId) {
    const sameName = all.filter((t) => {
      if (!t || typeof t !== 'object') return false;
      if (String(t.title || '') !== `鱼塘心跳 · ${pendingLegacyName}`) return false;
      const cwd = t?.target?.create?.cwd;
      if (workspaceCwd && cwd !== workspaceCwd) return false;
      return !wakeTaskMarker(t);
    });
    // 上次新任务建好但旧任务没删干净时，wakeTaskId 已经指向带本鱼窝标识的新任务；
    // 这时同名的无标识旧任务仍是要清理的旧心跳，不能按「id 对不上」拒绝（H3）。
    const idPointsToMarkedOwn = Boolean(wakeTaskId) && markedOwn.some((t) => t.id === wakeTaskId);
    if (sameName.length > 1) {
      const idHit = wakeTaskId ? sameName.filter((t) => t.id === wakeTaskId) : [];
      if (idHit.length === 1) {
        addLegacy(idHit);
        legacyNote = `发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，只按 fish.json 记下的 id 认了其中一条，其余 ${sameName.length - 1} 条没动。`;
      } else if (!fish.wakeEnabled) {
        return {
          ok: false,
          message: `想关心跳，但发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，分不清哪条是这个鱼窝的；为免误删，一条都没动，它们可能还会自己醒来。请先在定时任务里删掉多余的或全部停用，再重新 fish_init。`,
        };
      } else {
        return {
          ok: false,
          message: `发现 ${sameName.length} 条同名的旧心跳任务没有鱼窝标识，分不清哪条是这个鱼窝的；为免误删，旧的没动，新的也没建。请先在定时任务里删掉多余的，再重新 fish_init。`,
        };
      }
    } else if (sameName.length === 1) {
      // M19：唯一同名但 fish.json 明确记着另一个任务 id（且那个 id 不是本鱼窝已经建好的带标识任务）时，
      // 不把这条当成自己的旧任务。
      if (wakeTaskId && !idPointsToMarkedOwn && sameName[0].id !== wakeTaskId) {
        if (!fish.wakeEnabled) {
          return {
            ok: false,
            message: `想关心跳，但发现一条同名旧心跳任务（${sameName[0].id}）没有鱼窝标识，和 fish.json 里记的 id（${wakeTaskId}）对不上；为免误认没动它，它可能还会自己醒来。请先在定时任务里删掉旧任务，再重新 fish_init。`,
          };
        }
        return {
          ok: false,
          message: `发现一条同名旧心跳任务（${sameName[0].id}）没有鱼窝标识，和 fish.json 里记的 id（${wakeTaskId}）对不上，为免误认没动它；旧的没动，新的也没建。请先在定时任务里处理掉旧任务，再重新 fish_init。`,
        };
      }
      addLegacy(sameName);
    }
  }
  addLegacy(idMatchedLegacy);
  const mine = [...markedOwn];
  for (const t of legacyCands) if (!mine.some((m) => m.id === t.id)) mine.push(t);
  const removeOld = async (keepId) => {
    let removed = 0;
    const failed = [];
    for (const t of mine) {
      if (keepId && t.id === keepId) continue;
      try {
        await schedule.edit({ id: t.id, action: 'delete' }, actorSessionId, signal);
        removed++;
      } catch {
        failed.push(t.id);
      }
    }
    return { removed, failed };
  };
  if (!fish.wakeEnabled) {
    const { removed, failed } = await removeOld();
    let leftIds = failed;
    // M24：删除接口没抛错不代表真删掉了，关闭后再查一遍定时列表确认没有残留。
    try {
      const after = await listAllScheduleTasks(schedule);
      const mineIds = new Set(mine.map((t) => t.id));
      const still = after.filter((t) => mineIds.has(t.id)).map((t) => t.id);
      leftIds = [...new Set([...failed, ...still])];
    } catch (e) {
      return {
        ok: false,
        message: `旧心跳删除请求发出去了（删了 ${removed} 个），但查不了定时列表确认是否还有残留（${e?.message || e}）；先没改 fish.json，过会儿再 fish_init 确认一次。`,
      };
    }
    if (leftIds.length) {
      return { ok: false, message: `旧心跳没删干净（${leftIds.join('、')}），可能还会自己醒来。` };
    }
    const persisted = persistWakeTaskId(root, '', { clearLegacy: true });
    const warnings = [];
    if (legacyNote) warnings.push(legacyNote);
    if (!persisted.ok) warnings.push(persisted.message);
    return {
      ok: true,
      disabled: true,
      removed,
      idPersisted: persisted.ok,
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    };
  }
  const rule = buildWakeRRule(fish, { now });
  if (!rule) {
    return { ok: false, message: '作息里没有醒着的小时，心跳没能登记。' };
  }
  const usePresetId = fish.presetId || presetId;
  // 先建新的，核对无误后再删旧的；核对不通过就把刚建的那条清掉，旧心跳原样留着（GPT 复审 H3）。
  let created;
  try {
    created = await schedule.create({
      title,
      prompt: buildWakePrompt(fish, { dataDir }),
      timing: { kind: 'rrule', rrule: rule.rrule },
      target: { kind: 'new', create: { cwd: workspaceCwd, agentPreset: usePresetId } },
    }, actorSessionId, signal);
  } catch (error) {
    return { ok: false, message: `心跳登记失败：${error?.message || error}（旧心跳没动）` };
  }
  if (!created?.id) {
    return { ok: false, message: '定时服务没返回心跳任务 id，没法核对新心跳，旧心跳没动。' };
  }
  const deleteCreated = async () => {
    try {
      await schedule.edit({ id: created.id, action: 'delete' }, actorSessionId, signal);
      return '';
    } catch (e) {
      return `（新任务 ${created.id} 没删掉，请手动检查：${e?.message || e}）`;
    }
  };
  // H4：必须重新查定时列表，真找到这条新任务、且工作区/鱼窝标识/预设/状态/作息规则都对得上，
  // 才能删旧心跳。查询失败、找不到、或字段不对，都清掉新任务并保留旧心跳。
  let after;
  try {
    after = await listAllScheduleTasks(schedule);
  } catch (e) {
    const cleanupNote = await deleteCreated();
    return {
      ok: false,
      message: `新建后查不了定时任务（${e?.message || e}），没法确认新心跳真的登记上了；${cleanupNote || '已尝试删掉刚建的任务，'}旧心跳没动。`,
    };
  }
  const createdTask = after.find((t) => t.id === created.id);
  if (!createdTask) {
    const cleanupNote = await deleteCreated();
    return {
      ok: false,
      message: `新建后定时列表里找不到新任务（${created.id}），没法确认它真的登记上了；${cleanupNote || '已尝试删掉刚建的任务，'}旧心跳没动。`,
    };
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
    return {
      ok: false,
      message: `新建的心跳任务核对不上（工作区、鱼窝标识、预设、状态或作息规则不对）${cleanupNote || '，已把它删掉'}；旧心跳没动。`,
    };
  }
  const { removed, failed } = await removeOld(created.id);
  let stillLeft = failed;
  // 删除后再查一遍，避免接口没抛错但旧任务还在（M24）。
  try {
    const after2 = await listAllScheduleTasks(schedule);
    const oldIds = new Set(mine.map((t) => t.id));
    const still = after2.filter((t) => t.id !== created.id && oldIds.has(t.id)).map((t) => t.id);
    stillLeft = [...new Set([...failed, ...still])];
  } catch {
    stillLeft = [...new Set([...failed, ...mine.filter((t) => t.id !== created.id).map((t) => t.id)])];
  }
  const legacyStill = stillLeft.some((id) => legacyCands.some((t) => t.id === id));
  const persisted = persistWakeTaskId(root, created.id, { clearLegacy: !legacyStill });
  const warnings = [];
  if (legacyNote) warnings.push(legacyNote);
  if (stillLeft.length) warnings.push(`旧心跳有 ${stillLeft.length} 个没删掉（${stillLeft.join('、')}），可能重复醒来${legacyStill ? '；旧名字还记着，下次 fish_init 会接着清理' : ''}。`);
  if (!persisted.ok) warnings.push(persisted.message);
  return {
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
  };
}
