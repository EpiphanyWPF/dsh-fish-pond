import fs from 'node:fs';
import path from 'node:path';
import { expiresAtMs, hasZstd, localParts, readJsonMaybe, readTextMaybe, zstdHint } from './util.js';
import { searchMemory } from './search.js';
import { BRIEF_BUDGET } from './brief.js';
import { buildWakeRRule, isPondWakeTask, listAllScheduleTasks } from './init.js';
import { digestIssue } from './chat-memory.js';

function parseStrict(file) {
  const text = readTextMaybe(file, '');
  if (!text.trim()) return { ok: false, reason: '空文件' };
  try {
    const data = JSON.parse(text);
    // L1：JSON 解析成 null 也是坏配置，不能当成“文件不存在”悄悄糊过去。
    if (data === null) return { ok: false, reason: 'JSON 是 null' };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, reason: `JSON 坏了：${e.message}` };
  }
}

function localTime(ms) {
  const parts = localParts(new Date(ms));
  return `${parts.date} ${parts.time}`;
}

export async function checkPond(root, { schedule, workspaceCwd, now = new Date() } = {}) {
  const lines = [];
  const problems = [];
  const note = (ok, text) => {
    lines.push(`${ok ? '[OK]' : '[!]'} ${text}`);
    if (!ok) problems.push(text);
  };

  const fish = readJsonMaybe(path.join(root, 'fish.json'), null) || {};
  const initialized = fs.existsSync(path.join(root, 'fish.json'))
    || fs.existsSync(path.join(root, 'state.json'))
    || fs.existsSync(path.join(root, 'persona.md'));
  note(initialized, initialized ? '已经建过窝' : '还没建窝');
  if (!initialized) return lines.join('\n');

  const required = [
    'fish.json', 'persona.md', 'state.json', 'memory/long-term.md', 'memory/details.md', 'memory/corrections.md',
    'wake.md', 'thread.md', 'half.md', 'interest.md', 'feed/inbox.md',
  ];
  const missing = required.filter((rel) => !fs.existsSync(path.join(root, rel)));
  note(missing.length === 0, missing.length === 0 ? `必要文件都在（${required.length} 个）` : `缺文件：${missing.join('、')}`);

  const badJson = [];
  for (const rel of ['fish.json', 'state.json', 'memory/temp-state.json', 'memory/rolling-summary.json']) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const parsed = parseStrict(file);
    if (!parsed.ok) badJson.push(`${rel}：${parsed.reason}`);
  }
  note(badJson.length === 0, badJson.length === 0 ? 'JSON 文件都能读' : `JSON 有问题：${badJson.join('；')}`);

  const digestWarn = digestIssue(root);
  note(!digestWarn, digestWarn ? `滚动摘要要注意：${digestWarn}` : '滚动摘要状态正常');
  note(hasZstd(), hasZstd()
    ? `当前 Node ${process.version} 支持 zstd 会话记录`
    : `${zstdHint()} 最近对话/旧会话导入会读不到东西。`);

  const briefText = readTextMaybe(path.join(root, 'brief.md'), '');
  const briefMeta = readJsonMaybe(path.join(root, 'brief.meta.json'), null);
  const briefBudget = briefMeta && Number.isFinite(briefMeta.maxChars) && briefMeta.maxChars > 0
    ? briefMeta.maxChars
    : BRIEF_BUDGET;
  if (briefText.trim()) {
    note(briefText.length <= briefBudget + 50, `brief.md 有 ${briefText.length} 字（上限 ${briefBudget}）`);
  } else {
    note(false, 'brief.md 还没生成过（调一次 fish_brief 会生成）');
  }

  const recent = readTextMaybe(path.join(root, 'memory', 'recent-chat.md'), '');
  const recentRounds = (recent.match(/^## .* 主人$/gm) || []).length;
  note(recent.trim().length > 0, recent.trim()
    ? `最近对话原话：${recentRounds} 轮（memory/recent-chat.md）`
    : '还没摘到最近对话原话（本机 DSH 会话记录里没聊过，或读不到）');

  const rolling = readTextMaybe(path.join(root, 'memory', 'rolling-summary.md'), '');
  const rollingMatch = rolling.match(/当前累计\s*(\d+)\s*轮/);
  if (rolling.trim()) {
    note(true, `更早对话摘要：${rollingMatch ? rollingMatch[1] : '?'} 轮`);
  } else {
    note(false, '还没有滚动摘要文件（memory/rolling-summary.md）');
  }

  const temp = readJsonMaybe(path.join(root, 'memory', 'temp-state.json'), null);
  if (temp && temp.expiresAt !== undefined) {
    const expires = expiresAtMs(temp.expiresAt);
    const active = Number.isFinite(expires) && now.getTime() < expires;
    if (active) note(true, `临时状态有效到 ${localTime(expires)}`);
    // L9：临时状态下线/过期是自然现象（闲置一段时间就会这样），不算异常。
    else lines.push('[--] 临时状态已过期（正常，下次 fish_brief 会重算）');
  } else {
    note(false, '还没有临时状态（调一次 fish_brief 会算）');
  }

  try {
    // 搜索健康检查只看能不能跑通，不要求某一句话一定搜得到（记忆空/关键词没命中不代表搜索坏了）。
    const result = searchMemory(root, '我', { limit: 1 });
    note(true, `搜索能用（试搜「我」有 ${result.total} 条）`);
  } catch (e) {
    note(false, `搜索坏了：${e.message}`);
  }

  const wakeEnabled = fish.wakeEnabled !== false;
  let incomplete = false;
  if (schedule && typeof schedule.list === 'function') {
    try {
      const items = await listAllScheduleTasks(schedule);
      const mine = items.filter((t) => isPondWakeTask(t, {
        wakeTaskId: fish.wakeTaskId,
        pondId: fish.pondId,
        workspaceCwd,
      }));
      if (!wakeEnabled) {
        if (!mine.length) {
          note(true, '心跳已关闭（wakeEnabled=false），没有残留的心跳任务');
        } else {
          note(false, `心跳已关闭（wakeEnabled=false），但还有 ${mine.length} 个心跳任务：${mine.map((t) => t.title || t.id).join('、')}`);
        }
      } else if (mine.length === 1) {
        const hit = mine[0];
        note(true, `心跳任务在：${hit.title}${hit.scheduledAt ? `（下次 ${hit.scheduledAt}）` : ''}`);
        const status = hit.status === undefined ? '' : String(hit.status);
        if (status && status.toLowerCase() !== 'active') {
          note(false, `心跳任务没在运行（status=${status}），可能在定时服务里被暂停了：${hit.title || hit.id}`);
        }
        const targetPreset = hit?.target?.create?.agentPreset
          ?? hit?.target?.agentPreset
          ?? hit?.agentPreset
          ?? '';
        if (targetPreset && fish.presetId && targetPreset !== fish.presetId) {
          note(false, `心跳任务用的预设是 ${targetPreset}，和鱼窝记的 ${fish.presetId} 对不上，醒来可能不是这条鱼。`);
        }
        const taskRule = String(hit?.timing?.rrule || hit?.rrule || '');
        const expectRule = buildWakeRRule(fish, { now });
        // DTSTART 的日期是登记当天，天天都会变；只比 RRULE 那一行（作息）。
        const ruleTail = (s) => String(s || '').trim().split('\n').pop().trim();
        if (taskRule && expectRule?.rrule && ruleTail(taskRule) !== ruleTail(expectRule.rrule)) {
          note(false, `心跳的作息规则和 fish.json 对不上（任务里是 ${taskRule.split('\n').pop()}，按鱼窝设置应是 ${expectRule.rrule.split('\n').pop()}），改完设置后要再同步一次。`);
        }
        if (!fish.wakeTaskId || fish.wakeTaskId !== hit.id) {
          note(false, `鱼窝的 fish.json 里没记准心跳任务 id（记的是 ${fish.wakeTaskId || '空'}，实际是 ${hit.id}），下次改名/关闭可能认不出它。`);
        }
      } else if (mine.length === 0) {
        note(false, '没找到心跳任务（叫「鱼塘心跳 · 名字」的那条）');
      } else {
        note(false, `找到 ${mine.length} 个心跳任务（可能重复醒来）：${mine.map((t) => t.title || t.id).join('、')}`);
      }
    } catch (e) {
      incomplete = true;
      note(false, `查不了定时任务：${e.message}`);
    }
  } else if (!wakeEnabled) {
    lines.push('[--] 心跳已关闭（wakeEnabled=false），不需要查定时服务');
  } else {
    incomplete = true;
    lines.push('[--] 拿不到定时服务，没法查心跳任务（不代表没登记）');
  }

  lines.push('');
  // M17：拿不到定时服务时不能报“都正常”，那是没查成，不是查过没问题。
  lines.push(problems.length
    ? `体检完：有 ${problems.length} 处要注意。`
    : (incomplete ? '体检完：其余正常，但有项目没查成（看上面 [--]）。' : '体检完：都正常。'));
  return lines.join('\n');
}
