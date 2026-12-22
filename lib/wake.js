import path from 'node:path';
import { callHost, normalizeLockKey } from './lock.js';
import { assertWriteAllowed, dateKeyInTimeZone, readJsonMaybe, readJsonOrNull, systemTimeZone, writeTextAtomic } from './util.js';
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

export function buildWakeRRule(fish, { now = new Date(), timeZone } = {}) {
  const zone = fish.timeZone || timeZone || systemTimeZone();
  const hours = wakeHoursFor(fish.sleepStart, fish.sleepEnd);
  if (hours.length === 0) return null;
  const end = parseSleepTime(fish.sleepEnd, '09:00');
  const minute = end.m;
  const date = dateKeyInTimeZone(now, zone);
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
    '先调用 fish_brief 工具，读完它返回的 brief，想清楚你是谁、上一小时停在哪。若工具失败、拒绝访问或鱼窝不符，立即停止，只回复失败原因，不要自行读写文件、排障或重新初始化。',
    `愿意的话，把这一小时写进 ${dir}/memory/journal/<今天>.md；想留给下一小时的自己，就更新 ${dir}/wake.md（还在意的、没想完的、上次停在哪）和 ${dir}/thread.md（这会儿的情绪、想到一半的、转折）。`,
    `也可以写一条帖子到 ${dir}/outbox/，或者什么都不做、发呆一小时。`,
    '别把「每小时都要写点什么」当任务。最后回一句：这次醒来干了什么，40 字以内。',
  ].join('\n');
}

// M32：定时服务卡住不能把初始化队列和鱼窝写锁一直占着。
const SCHEDULE_LIST_TIMEOUT_MS = 10000;
const SCHEDULE_LIST_TOTAL_TIMEOUT_MS = 30000;
const SCHEDULE_ACTION_TIMEOUT_MS = 10000;

function formatTimeoutMs(ms) {
  return ms < 1000 ? `${ms} 毫秒` : `${Math.round(ms / 1000)} 秒`;
}

function withScheduleTimeout(factory, ms, label, signal) {
  const controller = new AbortController();
  const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timeout = Number.isFinite(ms) && ms > 0 ? ms : SCHEDULE_ACTION_TIMEOUT_MS;
  let timer = null;
  return Promise.race([
    Promise.resolve().then(() => { abort.throwIfAborted(); return callHost(() => factory(abort)); }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${label}超时（${formatTimeoutMs(timeout)}没返回）`);
        error.scheduleTimeout = true;
        error.timeoutMs = timeout;
        reject(error);
        controller.abort(error);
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
  let expected;
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - Date.now();
    if (Number.isFinite(remaining) && remaining <= 0) {
      throw new Error(`查定时任务超时（整体超过 ${formatTimeoutMs(totalTimeoutMs)}没查完）`);
    }
    const pageTimeout = Number.isFinite(remaining)
      ? Math.max(1, Math.min(pageLimit, remaining))
      : pageLimit;
    const res = await listWithTimeout(schedule, { limit: pageSize, offset }, pageTimeout);
    const items = Array.isArray(res) ? res : res?.items;
    const total = res?.total;
    if (!Array.isArray(items) || (res.offset != null && res.offset !== offset)
      || (res.shown != null && res.shown !== items.length)
      || (total !== undefined && (!Number.isSafeInteger(total) || total < offset + items.length))
      || (page && total !== expected)) throw new Error('定时列表分页不一致');
    expected = total;
    for (const task of items) {
      if (!task?.id || seen.has(task.id)) throw new Error('定时列表缺少 id 或分页重复');
      seen.add(task.id);
      out.push(task);
    }
    offset += items.length;
    if (total !== undefined ? offset === total : items.length < (res.limit || pageSize) && !res.hasMore) return out;
    if (!items.length) break;
  }
  throw new Error('定时列表没查全');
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

function heartbeatShape(task) {
  return task.target?.kind === 'new' && (task.timing?.kind || task.kind) === 'rrule'
    && /^【鱼塘心跳】\r?\n/.test(task.prompt) && /\bfish_brief\b/.test(task.prompt)
    && /RRULE:FREQ=DAILY(?:;|$)/.test(task.timing?.rrule || task.rrule);
}

function conflictingMarkers(task, pondId) {
  const markers = [...String(task.prompt || '').matchAll(/〔鱼窝标识：([^〕]+)〕/g)];
  return markers.length > 1 && markers.some(m => m[1] === pondId);
}

export function taskPreset(task) {
  return task?.target?.create?.agentPreset
    ?? task?.target?.agentPreset
    ?? task?.agentPreset
    ?? '';
}

// 体检和同步共用标识判定。持久化 id 可以识别改名、无标识的旧任务。
// 没有 id 时，普通文本中引用的鱼窝标识不足以说明任务归属。
export function isPondWakeTask(task, { wakeTaskId, pondId, workspaceCwd, presetId } = {}) {
  if (!task || (workspaceCwd && !sameWorkspacePath(task.target?.create?.cwd, workspaceCwd))
    || (presetId && taskPreset(task) !== presetId) || conflictingMarkers(task, pondId)) return false;
  const marker = wakeTaskMarker(task);
  if (marker && marker !== pondId) return false;
  if (wakeTaskId && task.id === wakeTaskId) return true;
  return heartbeatShape(task) && (pondId ? marker === pondId : !marker && !wakeTaskId);
}

export const isOwnWakeTask = isPondWakeTask;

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

function persistWakeState(root, patch) {
  if (!root) return { ok: false, message: '没有鱼窝目录，心跳任务状态没能写回 fish.json。' };
  assertWriteAllowed();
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
  for (const [key, value] of Object.entries(patch)) {
    if (value === '' || (Array.isArray(value) && !value.length)) delete stored[key];
    else stored[key] = value;
  }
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
  if (!root || !workspaceCwd) return fail('没有工作区或鱼窝目录，无法同步。');
  const before = readJsonMaybe(path.join(root, 'fish.json'), {});
  if ((fish.pondId && before.pondId && fish.pondId !== before.pondId)
    || (before.pondRoot && !sameWorkspacePath(root, before.pondRoot))) return fail('鱼窝归属无法确认，未修改定时任务。');
  const pendingSaved = persistWakeState(root, { wakePending: action });
  if (!pendingSaved.ok) {
    return fail(pendingSaved.message, { idPersisted: false });
  }
  let all = [];
  try {
    all = await listAllScheduleTasks(schedule, listOpts);
  } catch (error) {
    persistWakeState(root, { wakePending: action });
    return fail(`定时列表读取失败：${error?.message || error}`);
  }
  const stored = readJsonMaybe(path.join(root, 'fish.json'), {});
  const pondId = stored.pondId || fish.pondId;
  const expectedPreset = stored.presetId || fish.presetId || presetId;
  if (stored.pondId !== before.pondId || stored.wakePending !== action
    || (stored.presetId && stored.presetId !== (fish.presetId || presetId))) return fail('核对期间鱼窝身份或同步意图改变，已停止。');
  const scope = { pondId, workspaceCwd, presetId: expectedPreset };
  const tracked = stored.wakeTaskId || fish.wakeTaskId || '';
  const oldName = stored.legacyWakeName || fish.legacyWakeName || (legacyAdopt && legacyName) || '';
  const state = stored.legacyWakeState || fish.legacyWakeState || (legacyAdopt ? 'unconfirmed' : '');
  const legacyIds = stored.legacyWakeIds || fish.legacyWakeIds || [];
  if (![legacyIds, stored.wakeReviewIds || []].every(ids => Array.isArray(ids)
    && ids.every(id => typeof id === 'string' && id.trim()))) return fail('旧任务记录无效，未修改定时任务。');
  const known = new Set([...legacyIds, tracked].filter(Boolean));
  const reviewIds = new Set(stored.wakeReviewIds || []);
  const inScope = t => sameWorkspacePath(t.target?.create?.cwd, workspaceCwd) && taskPreset(t) === expectedPreset;
  const isLegacy = t => !wakeTaskMarker(t) && inScope(t)
    && (reviewIds.has(t.id) || (oldName && (t.title === `鱼塘心跳 · ${oldName}` || heartbeatShape(t))));
  const isMarked = t => isPondWakeTask(t, scope)
    || (inScope(t) && wakeTaskMarker(t) === pondId && /^【鱼塘心跳】/.test(t.prompt));
  const review = (tasks, why) => {
    const ids = tasks.map(t => t.id);
    const saved = persistWakeState(root, { wakePending: action, legacyWakeState: 'needsReview', wakeReviewIds: ids });
    return fail(`${why}，心跳迁移还需要人工确认（${ids.join('、')}）。未修改定时任务，请先在 DSH 定时列表核对，再运行 fish_init。${saved.message || ''}`);
  };
  if (!workspaceCwd || !pondId || !expectedPreset || (fish.pondId && stored.pondId && fish.pondId !== stored.pondId)
    || (stored.pondRoot && !sameWorkspacePath(root, stored.pondRoot))) return fail('鱼窝归属无法确认，未修改定时任务。');
  const conflicts = all.filter(t => (known.has(t.id) && (!inScope(t) || (wakeTaskMarker(t) && wakeTaskMarker(t) !== pondId)))
    || (reviewIds.has(t.id) && !known.has(t.id)) || (inScope(t) && conflictingMarkers(t, pondId)));
  if (conflicts.length) return review(conflicts, '已记录的任务与当前鱼窝对不上');
  const unknown = all.filter(t => !known.has(t.id) && (isMarked(t) || isLegacy(t)));
  if (unknown.length) {
    const single = unknown.length === 1 && unknown[0];
    // 仅没有 ID 的老版本允许按唯一、完整的旧心跳格式迁移。引用标识的普通任务不作为删除依据。
    if (single && !known.size && state === 'unconfirmed' && isLegacy(single)
      && single.title === `鱼塘心跳 · ${oldName}` && heartbeatShape(single)) {
      known.add(single.id);
    } else if (single && !known.size && !state && isMarked(single)
        && single.prompt === buildWakePrompt(fish, { dataDir }) && single.title === title
        && single.rrule === buildWakeRRule(fish, { now })?.rrule && before.wakePending === 'enable') {
      known.add(single.id);
    } else {
      const why = state === 'needsReview' ? '旧任务仍在' : known.size ? '旧任务 id 对不上'
        : `${wantsWake ? '' : '想关心跳，但'}发现 ${unknown.length} 条同名的旧心跳任务或未认领的心跳`;
      return review(unknown, why);
    }
  }
  const mine = all.filter(t => known.has(t.id));
  const pending = mine.filter(t => !wakeTaskMarker(t)).map(t => t.id);
  if (pending.length) {
    const saved = persistWakeState(root, { legacyWakeIds: pending, legacyWakeState: 'confirmed' });
    if (!saved.ok) return fail(saved.message);
  }
  const list = () => listAllScheduleTasks(schedule, listOpts);
  const edit = (task, action, patch) => withScheduleTimeout(
    abort => schedule.edit({ id: task.id, action, ...(patch && { patch }),
      ...(task.updatedAt !== undefined && { expectedUpdatedAt: task.updatedAt }) }, actorSessionId, abort),
    actionTimeout, '修改心跳任务', signal);
  const remove = async tasks => {
    for (const t of tasks) {
      try { await edit(t, 'delete'); }
      catch (error) {
        if (error.code === 'LOCK_LOST') throw error;
        // 调用可能在返回错误前已执行，以实际列表为准。
      }
    }
  };
  const residual = (tasks, except) => tasks.filter(t => t.id !== except
    && (known.has(t.id) || isMarked(t) || isLegacy(t) || conflictingMarkers(t, pondId) && inScope(t)));
  const finish = (id, info) => {
    const saved = persistWakeState(root, {
      wakeTaskId: id, legacyWakeIds: [], legacyWakeName: '', legacyWakeState: '', wakeReviewIds: [],
      wakePending: '', wakeConfirmedEnabled: Boolean(id),
    });
    if (!saved.ok) return fail(saved.message, { id, idPersisted: false });
    return withMeta({ ok: true, idPersisted: true, ...info });
  };
  if (!wantsWake) {
    await remove(mine);
    let after;
    try { after = await list(); }
    catch (e) { return fail(`关闭后查不了定时任务，不能确认关闭：${e.message}`); }
    const left = residual(after);
    if (left.length) return fail(`旧心跳没删干净（${left.map(t => t.id).join('、')}），可能还会自己醒来。请重新 fish_init 核对。`);
    return finish('', { disabled: true, removed: mine.length });
  }

  const rule = buildWakeRRule(fish, { now });
  if (!rule) return fail('作息里没有醒着的小时，心跳没能登记。');
  const request = {
    title, prompt: buildWakePrompt(fish, { dataDir }),
    timing: { kind: 'rrule', rrule: rule.rrule },
    target: { kind: 'new', create: { cwd: workspaceCwd, agentPreset: expectedPreset } },
  };
  const matches = t => isPondWakeTask(t, scope) && t.target?.kind === 'new'
    && t.status === 'active' && t.prompt === request.prompt
    && (t.timing?.rrule || t.rrule) === rule.rrule;
  // DSH 支持条件更新。同一任务就地修改，保持 id，避免两个有效任务同时等待投递。
  const current = mine.find(matches) || mine.find(t => t.id === tracked) || mine[0];
  const reuse = current && matches(current);
  const update = current && !reuse && typeof schedule.catalog === 'function';
  const creating = !update && !reuse;
  let id = current?.id;
  let after;
  try {
    if (update) {
      const result = await edit(current, 'update', { ...request, active: true });
      if (result?.code) return fail(`更新心跳失败：${result.code}，请重新核对。`);
    } else if (creating) {
      const result = await withScheduleTimeout(abort => schedule.create(request, actorSessionId, abort),
        actionTimeout, '创建心跳任务', signal);
      id = result?.id;
      if (id && all.some(t => t.id === id)) return fail('创建返回了原有任务 id，旧心跳没动。');
    }
  } catch (e) {
    if (e.code === 'LOCK_LOST') throw e;
    if (!creating || !e.scheduleTimeout) return fail(`心跳登记失败：${e.message}。${creating ? '旧心跳没动。' : '请重新核对。'}`);
    // 超时后只按唯一、完整的新签名核对，绝不靠名称猜测或盲目重复创建。
    id = undefined;
  }
  const undo = async task => {
    if (!creating || !task?.id || all.some(t => t.id === task.id)) return '';
    await remove([task]);
    try {
      return (await list()).some(t => t.id === task.id) ? '新任务还在列表里，请人工检查。' : '已撤销新任务。';
    } catch { return '无法核实新任务是否撤销，请检查定时列表。'; }
  };
  try { after = await list(); }
  catch (e) {
    const note = await undo({ id });
    return fail(`查不了定时任务：${e.message}。${note}旧心跳没动。`);
  }
  if (!id) {
    const candidates = after.filter(t => !all.some(old => old.id === t.id) && matches(t) && t.title === title);
    if (candidates.length !== 1) return fail('创建超时或没返回任务 id，无法唯一确认新任务，旧心跳没动，请检查定时列表。');
    id = candidates[0].id;
  }
  const active = after.find(t => t.id === id);
  if (!active || !matches(active)) {
    const note = await undo(active);
    return fail(`心跳任务核对不上。${note}${creating ? '旧心跳没动。' : '请重新核对。'}`);
  }
  const obsolete = mine.filter(t => t.id !== id);
  if (obsolete.length) {
    await remove(obsolete);
    try { after = await list(); }
    catch (e) {
      persistWakeState(root, { wakeTaskId: id, legacyWakeIds: obsolete.map(t => t.id) });
      return fail(`删除后查不了定时任务，未确认同步：${e.message}`);
    }
  }
  const left = residual(after, id);
  const verified = after.find(t => t.id === id);
  if (left.length || !verified || !matches(verified)) {
    // 老宿主先建后删，删旧失败则撤销这次新建，不能将重复运行报告成成功。
    const note = left.length && creating ? await undo(verified) : '';
    return fail(`心跳未能唯一确认，旧心跳有 ${left.length} 个没删掉。${note}请核对后重试。`);
  }
  return finish(id, {
    id, title, rrule: rule.rrule, hours: rule.hours, minute: rule.minute,
    times: wakeTimesFor(fish.sleepStart, fish.sleepEnd), replaced: obsolete.length,
    scheduledAt: verified.scheduledAt,
  });
}
