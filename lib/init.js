import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildBrief } from './brief.js';
import { recoverPending } from './commit.js';
import { withPondLock } from './lock.js';
import {
  dateKeyInTimeZone,
  localParts,
  readJsonOrNull,
  readTextOrNull,
  systemTimeZone,
  writeIfMissing,
  writeTextAtomic,
} from './util.js';

import { buildWakePrompt, buildWakeRRule, parseSleepTime, wakeHoursFor, wakeTimesFor } from './wake.js';
export { buildWakePrompt, buildWakeRRule, isOwnWakeTask, isPondWakeTask, listAllScheduleTasks, parseSleepTime, restoreWakeEnabled, sameWorkspacePath, syncWakeSchedule, wakeHoursFor, wakeTaskMarker, wakeTimesFor } from './wake.js';

function dateTextInZone(now, timeZone) {
  try {
    const compact = dateKeyInTimeZone(now, timeZone);
    return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  } catch {
    return localParts(now).date;
  }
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
    if ((value === null && fs.existsSync(file)) || value !== null && (typeof value !== 'object' || Array.isArray(value))) {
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
    if (oldLine && lines[i] !== oldLine) continue;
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
  const copiedOrMoved = Boolean(storedPondRoot && normRoot(storedPondRoot) !== normRoot(currentRoot));
  const legacyFish = Boolean((existingFish || oldState || personaBefore) && !storedPondId);
  // 旧鱼窝迁移的进度也落盘：第一次没办成（同名歧义、没有定时服务、创建失败）时 pondId 已经换新，
  // 但下次 fish_init 还得记得要认领的旧心跳名字（GPT 复审 H2）。
  const pendingLegacyName = typeof existingFish?.legacyWakeName === 'string' ? existingFish.legacyWakeName.trim() : '';
  const legacyName = copiedOrMoved
    ? ''
    : (pendingLegacyName || (legacyFish ? String(existingFish?.name || oldState?.name || name).trim() : ''));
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
    ...existingFish,
    version: 1,
    name,
    userName,
    personality,
    sleepStart: sleepStart.text,
    sleepEnd: sleepEnd.text,
    wakeEnabled,
    // 优先级：已有鱼窝自己记的 presetId > 插件配置里的 presetId > 默认 fish-pond。
    presetId: (!copiedOrMoved && existingFish?.presetId) || String(presetId || '').trim() || 'fish-pond',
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

  if (copiedOrMoved) {
    for (const key of ['wakeTaskId', 'legacyWakeName', 'legacyWakeState', 'legacyWakeIds', 'wakeReviewIds', 'wakePending', 'wakeConfirmedEnabled']) delete fish[key];
  }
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

