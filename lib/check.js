import fs from 'node:fs';
import path from 'node:path';
import { expiresAtMs, hasZstd, localParts, readJsonMaybe, readTextMaybe, sessionsDirName, systemTimeZone, zstdHint } from './util.js';
import { searchMemory } from './search.js';
import { BRIEF_BUDGET } from './brief.js';
import { taskPreset } from './wake.js';
import { buildWakeRRule, isPondWakeTask, listAllScheduleTasks, sameWorkspacePath, wakeHoursFor, wakeTaskMarker } from './init.js';
import { claimsDiagnostics } from './pond-scope.js';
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

export async function checkPond(root, { schedule, workspaceCwd, sessionId = '', now = new Date() } = {}) {
  const lines = [];
  const problems = [];
  const note = (ok, text) => {
    lines.push(`${ok ? '[OK]' : '[!]'} ${text}`);
    if (!ok) problems.push(text);
  };

  const fishParsed = parseStrict(path.join(root, 'fish.json'));
  const fishReadable = fishParsed.ok && fishParsed.data && typeof fishParsed.data === 'object' && !Array.isArray(fishParsed.data);
  const fish = fishReadable ? fishParsed.data : {};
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
  for (const rel of ['fish.json', 'state.json', 'memory/temp-state.json', 'memory/rolling-summary.json', 'memory/emotions.json', 'memory/decisions.json', 'memory/decisions.archive.json']) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const parsed = parseStrict(file);
    if (!parsed.ok) badJson.push(`${rel}：${parsed.reason}`);
  }
  note(badJson.length === 0, badJson.length === 0 ? 'JSON 文件都能读' : `JSON 有问题：${badJson.join('；')}`);
  const emotionFile = path.join(root, 'memory', 'emotions.json');
  const decisionFile = path.join(root, 'memory', 'decisions.json');
  const archivedDecisionFile = path.join(root, 'memory', 'decisions.archive.json');
  const memoryShapeProblems = [];
  if (fs.existsSync(emotionFile)) {
    const parsed = parseStrict(emotionFile);
    if (parsed.ok && (!Array.isArray(parsed.data.emotions) || parsed.data.emotions.some((row) => !row || typeof row.name !== 'string' || !Number.isFinite(row.intensity)))) {
      memoryShapeProblems.push('memory/emotions.json 的情绪记录格式不对');
    }
  }
  if (fs.existsSync(decisionFile)) {
    const parsed = parseStrict(decisionFile);
    if (parsed.ok && (!Array.isArray(parsed.data.decisions) || parsed.data.decisions.some((row) => !row || typeof row.id !== 'string' || typeof row.conclusion !== 'string'))) {
      memoryShapeProblems.push('memory/decisions.json 的决策记录格式不对');
    }
  }
  if (fs.existsSync(archivedDecisionFile)) {
    const parsed = parseStrict(archivedDecisionFile);
    if (parsed.ok && (!Array.isArray(parsed.data.decisions) || parsed.data.decisions.some((row) => !row || typeof row.id !== 'string' || typeof row.conclusion !== 'string'))) {
      memoryShapeProblems.push('memory/decisions.archive.json 的决策归档格式不对');
    }
  }
  note(memoryShapeProblems.length === 0, memoryShapeProblems.length ? `新记忆格式有问题：${memoryShapeProblems.join('；')}` : '情绪和决策记忆格式正常（尚未创建时跳过）');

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

  // M35：认领表坏掉时，最近对话/摘要/导入会静默跳过会话；体检查出来，
  // 不让用户只看到「最近没读到」却还被告知「都正常」。
  if (workspaceCwd) {
    try {
      const wsName = sessionsDirName(workspaceCwd);
      const diag = claimsDiagnostics({ wsName, sessionId });
      if (!diag.ok) {
        note(false, `会话认领表有问题（${diag.code || 'CLAIMS_UNAVAILABLE'}）：${diag.error || '读不出来'}；最近对话/摘要/历史导入可能漏掉本鱼窝的会话，先修好或删掉认领表后重新 fish_init。`);
      } else if (sessionId && diag.session) {
        const claim = diag.session.claim;
        if (!claim) {
          lines.push('[--] 当前会话还没被鱼窝认领（fish_check 只读不写认领；调一次 fish_brief 或 fish_init 会认领）');
        } else if (!claim.pondId) {
          lines.push('[--] 当前会话的认领是旧版占位（没有 pondId），下次读写时会自动升级成正式认领');
        } else if (fish.pondId && claim.pondId !== fish.pondId) {
          note(false, `当前会话被认领给了别的鱼窝（pondId=${claim.pondId}，本鱼窝是 ${fish.pondId}），本鱼窝的最近对话/摘要/历史导入会跳过它。`);
        }
      }
    } catch (e) {
      note(false, `认领表检查失败：${e.message || e}`);
    }
  }

  const wakeEnabled = fish.wakeEnabled !== false;
  const wakePending = fish.wakePending === 'enable' || fish.wakePending === 'disable' ? fish.wakePending : '';
  const wakeConfirmed = typeof fish.wakeConfirmedEnabled === 'boolean' ? fish.wakeConfirmedEnabled : undefined;
  const legacyWakeState = String(fish.legacyWakeState || '').trim();
  let incomplete = false;
  if (!fishReadable) {
    incomplete = true;
    lines.push('[--] fish.json 读不出来，心跳设置和任务没法核对（修好 fish.json 再跑一次 fish_check）');
  }
  if (fishReadable) {
    if (wakePending) {
      note(false, `上次心跳同步还没确认完成（wakePending=${wakePending}）；当前期望 wakeEnabled=${wakeEnabled}${wakeConfirmed === undefined ? '' : `，最后一次确认的实际状态 wakeConfirmedEnabled=${wakeConfirmed}`}，请带定时服务重新 fish_init 核对。`);
    } else if (wakeConfirmed !== undefined && wakeConfirmed !== wakeEnabled) {
      note(false, `心跳配置和最后一次确认状态不一致（wakeEnabled=${wakeEnabled}，wakeConfirmedEnabled=${wakeConfirmed}），请重新 fish_init 同步一次。`);
    }
  }
  if (schedule && typeof schedule.list === 'function') {
    if (fishReadable) {
      try {
        const items = await listAllScheduleTasks(schedule);
        const ownMine = items.filter((t) => isPondWakeTask(t, {
          // 记过的 id 即使被改成其他预设也要单独报错，不能把其他预设的普通任务算进来。
          presetId: t.id === fish.wakeTaskId ? '' : fish.presetId,
          wakeTaskId: fish.wakeTaskId,
          pondId: fish.pondId,
          workspaceCwd,
        }));
        const pendingLegacyName = String(fish.legacyWakeName || '').trim();
        const pendingLegacyIds = Array.isArray(fish.legacyWakeIds)
          ? fish.legacyWakeIds.map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        // H3/M21：迁移还没完成的旧心跳（按精准 id 记录；老鱼窝没有 id 记录时才按旧名字找无标识任务）
        // 也要算进患者的任务里并明确报出来，不然 fish_check 可能报「都正常」，用户不知道还有旧任务会重复醒来。
        const legacyIdCands = pendingLegacyIds.length
          ? items.filter((t) => t && typeof t === 'object'
            && (!fish.presetId || taskPreset(t) === fish.presetId)
            && pendingLegacyIds.includes(t.id)
            && (!workspaceCwd || sameWorkspacePath(t?.target?.create?.cwd, workspaceCwd))
            && (!wakeTaskMarker(t) || wakeTaskMarker(t) === fish.pondId))
          : [];
        const legacyNameCands = (pendingLegacyName && (legacyWakeState === 'needsReview' || (!pendingLegacyIds.length && legacyWakeState !== 'confirmed')))
          ? items.filter((t) => t && typeof t === 'object'
            && (!fish.presetId || taskPreset(t) === fish.presetId)
            && String(t.title || '') === `鱼塘心跳 · ${pendingLegacyName}`
            && (!workspaceCwd || sameWorkspacePath(t?.target?.create?.cwd, workspaceCwd))
            && !wakeTaskMarker(t))
          : [];
        const legacyCands = [...legacyIdCands];
        for (const t of legacyNameCands) if (!legacyCands.some((m) => m.id === t.id)) legacyCands.push(t);
        const mine = [...ownMine];
        for (const t of items) {
          if (fish.wakeReviewIds?.includes(t.id) && !mine.includes(t)) mine.push(t);
          if (t.id === fish.wakeTaskId && !ownMine.includes(t)) {
            note(false, `已记录的任务 ${t.id} 与当前鱼窝的工作区或标识冲突，请在定时列表中核对。`);
            mine.push(t);
          }
        }
        for (const t of legacyCands) if (!mine.some((m) => m.id === t.id)) mine.push(t);
        if (legacyWakeState === 'needsReview') {
          const ids = legacyCands.map((t) => t.id).filter(Boolean);
          note(false, `旧心跳迁移还没完成：有旧迁移记录需要人工确认（旧名字：${pendingLegacyName || '未记'}；状态：needsReview）。为免误删没有自动认领或删除，请确认定时任务后手动清理${ids.length ? `（定时列表里同名无标识任务：${ids.join('、')}）` : ''}。`);
        } else if (legacyCands.length) {
          note(false, `旧心跳迁移还没完成：还有 ${legacyCands.length} 个同名无标识的旧任务（旧名字：${pendingLegacyName || '未记'}），可能还会自己醒来；重新 fish_init 会接着清理。`);
        } else if (pendingLegacyIds.length) {
          note(false, `旧心跳迁移记录还没清理完（还记着 ${pendingLegacyIds.length} 个旧任务 id，定时列表里已经找不到了），重新 fish_init 会清掉记录。`);
        } else if (legacyWakeState === 'unconfirmed' && pendingLegacyName) {
          note(false, `旧心跳迁移还没确认：旧名字线索是 ${pendingLegacyName}，还没确认对应哪条旧任务；重新 fish_init 会再尝试认领，或人工确认后在定时任务里处理。`);
        } else if (legacyWakeState === 'confirmed' && pendingLegacyName) {
          note(false, `旧心跳迁移还有名字线索留着（${pendingLegacyName}），但对应旧任务 id 已经没了；为免误删不会再自动认领，请人工确认定时任务里有没有同名残留，确认清理后请重新运行 fish_init。`);
        } else if (legacyWakeState === 'unconfirmed') {
          note(false, '旧心跳迁移还没确认：保留着旧名字线索，但还没确认对应哪条旧任务；重新 fish_init 会再尝试认领，或人工确认后在定时任务里处理。');
        }
        if (!wakeEnabled) {
          if (!mine.length) {
            if (wakePending || legacyWakeState === 'needsReview') {
              note(false, `暂时没查到残留的心跳任务，但上次同步/关闭还没确认完成（wakePending=${wakePending}），请重新 fish_init 再核对一次。`);
            } else {
              note(true, '心跳已关闭（wakeEnabled=false），没有残留的心跳任务');
            }
          } else {
            note(false, `配置要求关闭（wakeEnabled=false），但还有 ${mine.length} 个心跳任务：${mine.map((t) => t.title || t.id).join('、')}`);
          }
        } else if (mine.length === 1) {
          const hit = mine[0];
          note(true, `心跳任务在：${hit.title}${hit.scheduledAt ? `（下次 ${hit.scheduledAt}）` : ''}`);
          const status = hit.status === undefined ? '' : String(hit.status).trim();
          if (!status) {
            note(false, `心跳任务缺少状态字段（status），没法确认它还在运行：${hit.title || hit.id}`);
          } else if (status.toLowerCase() !== 'active') {
            note(false, `心跳任务没在运行（status=${status}），可能在定时服务里被暂停了：${hit.title || hit.id}`);
          }
          if (!fish.presetId) {
            note(false, 'fish.json 里没记预设（presetId），没法核对心跳任务醒来还是不是这条鱼。');
          }
          const targetPreset = hit?.target?.create?.agentPreset
            ?? hit?.target?.agentPreset
            ?? hit?.agentPreset
            ?? '';
          if (!targetPreset) {
            note(false, `心跳任务缺少预设字段（target.create.agentPreset），没法确认醒来还是这条鱼${fish.presetId ? `（鱼窝记的是 ${fish.presetId}）` : ''}。`);
          } else if (fish.presetId && targetPreset !== fish.presetId) {
            note(false, `心跳任务用的预设是 ${targetPreset}，和鱼窝记的 ${fish.presetId} 对不上，醒来可能不是这条鱼。`);
          }
          const taskRule = String(hit?.timing?.rrule || hit?.rrule || '').trim();
          const expectRule = buildWakeRRule(fish, { now });
          if (!taskRule) {
            note(false, '心跳任务缺少作息规则（rrule），没法核对；改完设置后要再同步一次。');
          } else if (!expectRule?.rrule) {
            note(false, 'fish.json 里的作息算不出醒着的小时，心跳任务没法核对；改完设置后要再同步一次。');
          } else {
            // DTSTART 的日期是登记当天，天天都会变；比较 RRULE 整行，并核对 DTSTART（M17/M18）。
            const ruleLine = (s) => {
              const m = String(s || '').match(/^RRULE:.*$/m);
              return m ? m[0].trim() : '';
            };
            const dtOf = (s) => {
              const m = String(s || '').match(/^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/m);
              if (!m) return null;
              return {
                tz: (m[1] || '').trim(),
                stamp: `${m[2]}${m[3]}${m[4]}T${m[5]}${m[6]}${m[7]}`,
                parts: m.slice(2).map(Number),
              };
            };
            const taskRrule = ruleLine(taskRule);
            const expectRrule = ruleLine(expectRule.rrule);
            if (taskRrule !== expectRrule) {
              note(false, `心跳的作息规则和 fish.json 对不上（任务里是 ${taskRrule || taskRule}，按鱼窝设置应是 ${expectRrule}），改完设置后要再同步一次。`);
            } else {
              const taskDt = dtOf(taskRule);
              const expectDt = dtOf(expectRule.rrule);
              const expectTz = (expectDt && expectDt.tz) || String(expectRule.zone || '');
              if (!taskDt) {
                if (/^DTSTART/m.test(taskRule)) {
                  note(false, `心跳任务的作息规则 DTSTART 写坏了（按鱼窝设置应是 ${expectDt?.stamp || '合法时间'}），改完设置后要再同步一次。`);
                } else {
                  note(false, `心跳任务的作息规则缺少 DTSTART 时区（按鱼窝设置应是 ${expectTz}），改完设置后要再同步一次。`);
                }
              } else if (!taskDt.tz) {
                note(false, `心跳任务的作息规则缺少 DTSTART 时区（按鱼窝设置应是 ${expectTz}），改完设置后要再同步一次。`);
              } else if (expectTz && taskDt.tz !== expectTz) {
                note(false, `心跳的作息规则时区对不上（任务里是 ${taskDt.tz}，按鱼窝设置应是 ${expectTz}），改完设置后要再同步一次。`);
              }
              if (taskDt) {
                const [y, mo, d, hh, mm, ss] = taskDt.parts;
                const daysInMonth = mo >= 1 && mo <= 12 ? new Date(Date.UTC(y, mo, 0)).getUTCDate() : 0;
                const valid = mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth && hh <= 23 && mm <= 59 && ss <= 59;
                if (!valid) {
                  note(false, `心跳任务的 DTSTART 日期时间不合法（${taskDt.stamp}），改完设置后要再同步一次。`);
                } else {
                  try {
                    const zone = taskDt.tz || fish.timeZone || systemTimeZone();
                    const parts = {};
                    for (const p of new Intl.DateTimeFormat('en-CA', {
                      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
                      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
                    }).formatToParts(now)) parts[p.type] = p.value;
                    const nowStamp = `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
                    if (taskDt.stamp > nowStamp) {
                      const nowDay = `${parts.year}${parts.month}${parts.day}`;
                      const pad = (n) => String(n).padStart(2, '0');
                      const hours = Array.isArray(expectRule?.hours) && expectRule.hours.length
                        ? expectRule.hours
                        : wakeHoursFor(fish.sleepStart, fish.sleepEnd);
                      const minute = Number.isFinite(expectRule?.minute)
                        ? expectRule.minute
                        : (Number((String(expectRule?.rrule || '').match(/BYMINUTE=(\d+)/) || [])[1]) || 0);
                      let nextStamp = '';
                      if (hours && hours.length) {
                        const todayLater = [...hours]
                          .map((h) => `${nowDay}T${pad(h)}${pad(minute)}00`)
                          .filter((s) => s > nowStamp)
                          .sort();
                        nextStamp = todayLater[0] || '';
                        if (!nextStamp) {
                          const nextDay = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1));
                          const nd = `${nextDay.getUTCFullYear()}${pad(nextDay.getUTCMonth() + 1)}${pad(nextDay.getUTCDate())}`;
                          nextStamp = `${nd}T${pad(hours[0])}${pad(minute)}00`;
                        }
                      }
                      if (nextStamp && taskDt.stamp === nextStamp) {
                        note(true, `心跳任务的生效时间还没到（DTSTART ${taskDt.stamp}，现在按 ${zone} 是 ${nowStamp}），这是正常的等待，到点后才会第一次醒来。`);
                      } else if (nextStamp) {
                        note(false, `心跳任务的生效时间写到了 ${taskDt.stamp}（按鱼窝作息下一次该是 ${nextStamp}，现在按 ${zone} 是 ${nowStamp}），不是按鱼窝作息算出的正常唤醒时间，改完设置后要再同步一次。`);
                      } else if (taskDt.stamp.slice(0, 8) === nowDay) {
                        note(true, `心跳任务的生效时间还没到（DTSTART ${taskDt.stamp}，现在按 ${zone} 是 ${nowStamp}），这是正常的等待，到点后才会第一次醒来。`);
                      } else {
                        note(false, `心跳任务的生效时间写到了 ${taskDt.stamp}（现在按 ${zone} 是 ${nowStamp}），不是今天首次唤醒的正常等待，改完设置后要再同步一次。`);
                      }
                    }
                  } catch { /* 时区名不认时只做了格式和时区名比对 */ }
                }
              }
            }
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
    }
  } else if (!wakeEnabled) {
    // M17：关闭心跳但拿不到定时服务时，没法确认没有残留任务，不能当“都正常”。
    incomplete = true;
    lines.push('[--] 心跳已关闭（wakeEnabled=false），但拿不到定时服务，没法确认有没有残留任务');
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
