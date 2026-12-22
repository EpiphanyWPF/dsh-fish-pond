import path from 'node:path';
import fs from 'node:fs';
import { buildBrief } from './brief.js';
import { initFishUnlocked, isInitialized, syncWakeSchedule } from './init.js';
import { withPondLock, acquirePondLock, releaseLock, runWithLock, normalizeLockKey } from './lock.js';
import { formatSearchResult } from './search.js';
import { searchMemoryHybrid } from './vector-search.js';
import { importSessions } from './import.js';
import { refreshTempState, rollRecentChat } from './chat-memory.js';
import { commitRecords } from './commit.js';
import { checkPond } from './check.js';
import { readJsonMaybe } from './util.js';
import { checkSessionOwner, withClaimsLock, claimSession } from './pond-scope.js';
import {
  addLayerMemory,
  captureConversationSignals,
  captureLayeredPreferences,
  decisionGraph,
  findDecisionConflicts,
  listDecisions,
  mutateDecision,
  pendingLayerCandidates,
  readEmotions,
  reviewLayerCandidate,
  resetEmotion,
  selectMemoryLayers,
  setEmotion,
} from './memory-system.js';

const pad2 = (n) => String(n).padStart(2, '0');
// M2：同一个鱼窝的 fish_init（初始化 + 心跳同步）按顺序做完，不让两个并发调用互相覆盖任务 id。
const initQueues = new Map();

function textOutput(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
}

function getSchedule(ctx) {
  try {
    if (typeof ctx.get === 'function') return ctx.get('schedule');
  } catch {
    // 没有注入定时服务时忽略，鱼窝本身照建。
  }
  return undefined;
}

async function resolveRoot(ctx, exec, dataDir) {
  if (!exec?.agent) {
    throw new Error('这个工具只能在会话里用。');
  }
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
  if (!cwd) throw new Error('拿不到当前会话的工作目录。');
  const relative = path.relative(cwd, path.resolve(cwd, dataDir));
  const escapes = relative === '..' || relative.startsWith(`..${path.sep}`);
  if (escapes || path.isAbsolute(relative)) {
    throw new Error('dataDir 必须留在当前工作区里面。');
  }
  const root = path.resolve(cwd, dataDir);
  // 目录联接或符号链接会让两个配置写入同一套文件，不能当作安全副本。
  let dir = root;
  while (normalizeLockKey(dir) !== normalizeLockKey(cwd)) {
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('鱼窝目录不能通过链接指向别处。');
    if (dir === path.dirname(dir)) throw new Error('无法核对鱼窝目录。');
    dir = path.dirname(dir);
  }
  for (const child of ['memory', 'fish.json', 'state.json']) {
    const file = path.join(root, child);
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('鱼窝配置或记忆目录不能指向链接。');
  }
  const session = exec.agent.session;
  let wakeOccurrence = '';
  // 只读 DSH 的结构化来源，普通用户消息引用提示词不算调度投递。
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type !== 'user/message') continue;
      const kind = event.data?.source?.kind;
      if (kind === 'user') break;
      if (kind !== 'schedule') continue;
      const text = event.data.content?.find(part => part.type === 'text')?.text || '';
      const taskId = /^schedule_id_json: "([^"]+)"$/m.exec(text)?.[1];
      const at = Date.parse(/^occurrence_at: (.+)$/m.exec(text)?.[1]);
      const marker = /〔鱼窝标识：([^〕]+)〕/.exec(text)?.[1];
      const fish = readJsonMaybe(path.join(root, 'fish.json'));
      if (!Number.isFinite(at) || !fish || fish.wakeEnabled === false || fish.wakePending || !taskId || taskId !== fish.wakeTaskId
        || (marker && marker !== fish.pondId) || (!marker && fish.pondId)
        || (fish.pondRoot && normalizeLockKey(fish.pondRoot) !== normalizeLockKey(root))) {
        throw new Error('自动唤醒与当前鱼窝的任务不符或未确认，停止读写。');
      }
      wakeOccurrence = `${taskId}/${at}`;
      break;
    }
  }
  return { cwd, root, wakeOccurrence };
}

// 当前正在和这条鱼说话的会话归这条鱼所有：之后同一工作区里别的鱼窝不会再读它（H4）。
// H5-C：窝还没建好/还没有 pondId 时先不认领，免得之后正式初始化出的新身份认不回这场会话。
function claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence) {
  const sessionId = exec?.agent?.session?.id;
  const blocked = checkSessionOwner({ root, cwd, sessionId, presetId });
  if (blocked) return blocked;
  if (!isInitialized(root)) return { claimed: false, reason: 'uninitialized' };
  const fish = readJsonMaybe(path.join(root, 'fish.json'), null);
  if (!fish || !fish.pondId) return { claimed: false, reason: 'no-pond-id' };
  try {
    return claimSession({ root, cwd, sessionId, dataDir, wakeOccurrence, presetId: fish.presetId || presetId });
  } catch (e) {
    return {
      claimed: false,
      reason: e?.code === 'COMMIT_LOCKED' ? 'lock-busy' : 'claims-unavailable',
      message: e?.message,
    };
  }
}

function claimShouldBlock(claim) {
  return Boolean(claim && !claim.claimed
    && ['duplicate-wake', 'ambiguous', 'other-pond', 'claims-unavailable', 'lock-busy', 'write-failed'].includes(claim.reason));
}

function claimBlockedText(claim) {
  switch (claim?.reason) {
    case 'duplicate-wake':
      return '这个时刻的心跳已经被另一场会话处理，停止重复执行。';
    case 'ambiguous':
      return '无法确认当前鱼窝归属，先不读写。请检查工作区、预设和鱼窝目录，复制的鱼窝请在独立工作区重新初始化。';
    case 'other-pond':
      return '这场会话已经属于同工作区里的另一个鱼窝，当前鱼窝不能读写它；同一工作区同一预设只支持一个鱼窝。';
    case 'claims-unavailable':
      return '会话认领表读不出来或坏了，现在没法确认这场会话属于谁，先不读写；修好认领表后再试。';
    case 'lock-busy':
      return '会话认领表正被别的操作占用，没拿到锁，先不读写，稍后再试。';
    case 'write-failed':
      return '会话认领表写不进去，没法确认这场会话属于谁，先不读写。';
    default:
      return `会话认领失败（${claim?.reason || '未知原因'}），先不读写。`;
  }
}

function explicitMemoryRequest(text) {
  const raw = String(text || '').trim();
  if (!raw || [...raw].length > 1200) return '';
  const match = /^(?:(?:以后(?:请|要|都)?|请(?:你)?|麻烦(?:你)?|帮我)\s*)?(?:记住|记一下|记下来|保存到记忆|加入长期记忆|别忘了|不要忘记)[，,:：\s]*(.+)$/su.exec(raw);
  if (!match) return '';
  const body = match[1].replace(/\s+/g, ' ').trim().replace(/[。！？!?]+$/u, '');
  return body && [...body].length <= 500 ? body : '';
}

export function registerFishTools(ctx, config = {}) {
  const dataDir = config.dataDir || 'dafeiyu';
  const presetId = config.presetId || 'fish-pond';

  ctx.tools.register({
    name: 'fish_init',
    description: `在主人当前工作区里建一个鱼窝（默认 dafeiyu/，可用插件配置 dataDir 改）：写入名字、性格、作息，生成日记、长期记忆、便条和 brief 的初始文件，并登记每小时自己醒来的定时任务。第一次见面问清楚名字、性格、称呼和作息后调用；以后想改设置也可以再调，不会清掉已有的日记和记忆。`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '这条鱼的名字（必填，40 字以内）。' },
        personality: { type: 'string', description: '性格和说话方式，两三句话就行；改设置时不填就保留原来的。' },
        user_name: { type: 'string', description: '主人希望怎么被称呼，默认「主人」；改设置时不填就保留原来的。' },
        sleep_start: { type: 'string', description: '几点睡，HH:MM，默认 01:00；改设置时不填就保留原来的。' },
        sleep_end: { type: 'string', description: '几点醒，HH:MM，默认 09:00；睡觉时段不会醒；改设置时不填就保留原来的。' },
        wake_enabled: { type: 'boolean', description: '要不要每小时自己醒来，默认 true；改设置时不填就保留原来的。' },
      },
      required: ['name'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(args, exec) {
      const { cwd, root, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (wakeOccurrence) return '自动心跳不能重新初始化鱼窝，请由主人在对话中确认设置。';
      const queueKey = normalizeLockKey(root);
      const prev = initQueues.get(queueKey) || Promise.resolve();
      let releaseQueue;
      const gate = new Promise((resolve) => { releaseQueue = resolve; });
      const queued = prev.then(() => gate, () => gate);
      initQueues.set(queueKey, queued);
      await prev.catch(() => {});
      let lockHandle = null;
      let result;
      let wake;
      let claim;
      let blockedInit = null;
      try {
        // H1：拿锁失败也要进 finally 释放队列，不然同鱼窝后面的 fish_init 会一直等。
        lockHandle = acquirePondLock(root);
        // M1/M2：锁内先补齐遗留提交再初始化，然后保持同一把鱼窝锁等心跳同步完成。
        // H6-B：把整个异步初始化包进这条持锁调用链，其他独立异步操作不能复用这把锁。
        await runWithLock(lockHandle, async () => {
          if (!String(args?.name ?? '').trim()) throw new Error('得先给这条鱼起个名字（name）。');
          withClaimsLock(() => {
            const sessionId = exec?.agent?.session?.id;
            blockedInit = checkSessionOwner({ root, cwd, sessionId, presetId, initializing: true });
            if (blockedInit) return;
            result = initFishUnlocked(root, args, { dataDir, presetId });
            claim = claimSession({ root, cwd, sessionId, dataDir, presetId: result.fish.presetId });
          });
          if (blockedInit) return;
          if (claimShouldBlock(claim)) {
            // H5-A-R2：新鱼窝刚建好但会话归属有冲突：心跳不继续同步，先把归属问题解决掉。
            const disableRequested = args?.wake_enabled === false;
            wake = {
              ok: false,
              action: disableRequested ? 'disable' : 'enable',
              requestedWakeEnabled: !disableRequested,
              ...(typeof result.fish.previousWakeEnabled === 'boolean'
                ? { previousWakeEnabled: result.fish.previousWakeEnabled }
                : {}),
              message: `${claimBlockedText(claim)}心跳没有同步，先把会话归属处理好，再重新 fish_init。`,
            };
            return;
          }
          const schedule = getSchedule(ctx);
          wake = await syncWakeSchedule(schedule, {
            workspaceCwd: cwd,
            root,
            fish: { ...result.fish, presetId: result.fish.presetId || presetId },
            presetId: result.fish.presetId || presetId,
            legacyAdopt: result.legacyWake,
            legacyName: result.legacyName,
            actorSessionId: exec?.agent?.session?.id,
            signal: exec?.signal,
            dataDir,
          });
        });
      } finally {
        // H1-R：释放锁自己出错也不能拦住队列释放；releaseLock 内部已兜底不抛。
        try { if (lockHandle) releaseLock(lockHandle); } finally {
          releaseQueue();
          if (initQueues.get(queueKey) === queued) initQueues.delete(queueKey);
        }
      }
      if (blockedInit) {
        return [
          `不能初始化：${claimBlockedText(blockedInit)}`,
          '鱼窝没有改动，配置、记忆和心跳任务都没动。',
        ].join('\n');
      }
      let wakeLine;
      if (wake.ok && wake.disabled) {
        wakeLine = `已关闭（wake_enabled=false），不会自己醒来。${wake.warning ? `；${wake.warning}` : ''}`;
      } else if (wake.ok) {
        const minute = Number.isFinite(wake.minute) ? wake.minute : 0;
        const times = wake.times && wake.times.length
          ? wake.times.join('、')
          : (wake.hours || []).map((h) => `${pad2(h)}:${pad2(minute)}`).join('、');
        wakeLine = `已登记：每天 ${times} 自己醒来（任务 ${wake.id}）${wake.warning ? `；${wake.warning}` : ''}`;
      } else {
        let keep = '';
        if (wake.action === 'disable' || args?.wake_enabled === false) {
          if (wake.previousWakeEnabled === false) {
            keep = '（鱼窝设置保持关闭，刚才这次关闭还没确认完成；旧心跳可能还在，重新 fish_init 会接着关）';
          } else {
            keep = '（鱼窝设置已按你的要求写成关闭，但心跳还没确认完成；旧心跳可能还在，重新 fish_init 会接着关）';
          }
        }
        wakeLine = `没登记成：${wake.message}${keep}`;
      }
      return [
        `鱼窝建好了：${root}`,
        ...(result.recoveryNote ? [`（初始化前：${result.recoveryNote}）`] : []),
        ...(claimShouldBlock(claim) ? [`提示：${claimBlockedText(claim)}`] : []),
        `名字：${result.fish.name}（称呼：${result.fish.userName}）`,
        `作息：${result.fish.sleepStart} 睡，${result.fish.sleepEnd} 醒`,
        `新写好的文件：${result.created.length ? result.created.join('、') : '已有文件都留着，只更新了设置'}`,
        result.personaCreated
          ? 'persona.md 已按这次说的写好'
          : result.personaUpdated
            ? 'persona.md 的名字/称呼/性格/作息已跟着更新'
              + (result.personaSkipped?.length ? `（手改过的字段没动：${result.personaSkipped.join('、')}）` : '')
            : 'persona.md 已存在，原样留着（要改直接编辑它）'
              + (result.personaSkipped?.length ? `（手改过的字段没动：${result.personaSkipped.join('、')}）` : ''),
        ...(result.pondNote ? [`提示：${result.pondNote}`] : []),
        ...(result.longtermIdentityUpdated ? ['memory/long-term.md 里的身份行也跟着更新了'] : []),
        `brief.md 已刷新（${result.briefChars} 字）`,
        `心跳：${wakeLine}`,
      ].join('\n');
    },
  });

  ctx.tools.register({
    name: 'fish_brief',
    description: `刷新并返回鱼窝的 brief：把 persona、长期记忆、持续情绪、近期重要判断、按当前用户消息筛选的分层记忆、状态、上一小时的便条、最近对话和日记按预算拼成一份，同时写回 ${dataDir}/brief.md。每次醒来或开口前想接上之前的事，先调用它。最近对话只摘本工作区里鱼窝预设的会话；没有会话文件时仍会拼其余部分。`,
    parameters: {
      type: 'object',
      properties: {
        max_chars: { type: 'integer', description: 'brief 长度上限，默认 12000。' },
        include_unpreset: { type: 'boolean', description: '是否也收会话头里没写预设的老会话，默认 false（只有显式传 true 才收）。' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) {
        return '还没建窝。先问主人：怎么称呼、给你起什么名字、你什么性格、几点睡几点醒；问清楚后调用 fish_init 工具建窝。';
      }
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      return withPondLock(root, () => {
        const includeUnpreset = args?.include_unpreset === true;
        const warnings = [];
        let chatStale = false;
        let relevanceQuery = '';
        try {
          const rolled = rollRecentChat(root, cwd, { includeUnpreset });
          relevanceQuery = rolled?.lastUser || '';
          if (rolled?.warning) warnings.push(rolled.warning);
          try {
            const signals = captureConversationSignals(root, rolled?.rounds || []);
            if (signals.emotions) warnings.push(`从会话补记了 ${signals.emotions} 项明确表达的情绪状态。`);
            if (signals.decisions) warnings.push(`从会话补记了 ${signals.decisions} 条待确认的重要判断。`);
          } catch (error) {
            warnings.push(`会话状态补记失败：${error?.message || error}`);
          }
          try {
            const captureRounds = (rolled?.rounds || []).filter((round) => !explicitMemoryRequest(round?.user));
            const captured = captureLayeredPreferences(root, captureRounds);
            if (captured.confirmed) warnings.push(`自动归档了 ${captured.confirmed} 条明确的长期习惯或规则。`);
            if (captured.pending) warnings.push(`有 ${captured.pending} 条可能是长期偏好的内容待确认，可用 fish_layer list 查看并确认或忽略。`);
            if (captured.temporary) warnings.push(`有 ${captured.temporary} 条短期想法已加入临时记忆。`);
          } catch (error) {
            warnings.push(`自动归档偏好失败：${error?.message || error}`);
          }
          const explicitMemory = explicitMemoryRequest(rolled?.rounds?.at(-1)?.user);
          if (explicitMemory) {
            try {
              const saved = commitRecords(root, [{
                kind: 'longterm',
                action: 'insert',
                section: '我记得的事',
                body: explicitMemory,
                source: { type: 'user', ref: '主人在当前对话中明确要求记住此内容' },
                evidence: `主人明确要求记住：「${explicitMemory}」`,
              }]);
              if (saved.actions.some((action) => action.action !== 'skip')) {
                warnings.push(`已自动保存主人明确要求记住的内容：${explicitMemory}`);
              }
            } catch (error) {
              warnings.push(`主人明确要求记住的内容没能自动保存：${error?.message || error}`);
            }
          }
          // M9：摘要没写成/积压要在 brief 里看得见，不能只藏在工具返回值里。
          if (rolled?.digestError) warnings.push(`滚动摘要没写成：${rolled.digestError}`);
          if (rolled?.backlog > 0) warnings.push(`滚动摘要还有 ${rolled.backlog} 轮更早的对话没来得及补，下次 fish_brief 会继续补。`);
          // 这次没读到任何会话轮次时，磁盘上的 recent-chat.md 可能是旧的，brief 里要标明。
          if (!rolled || !rolled.rounds || !rolled.rounds.length) chatStale = true;
        } catch {
          /* 读不到会话记录就照常拼 brief */
          chatStale = true;
        }
        try { refreshTempState(root, cwd, { includeUnpreset }); } catch { /* 临时状态算不出来也不影响 brief */ }
        const maxChars = Number.isFinite(args?.max_chars) && args.max_chars > 0
          ? Math.min(Number(args.max_chars), 60000)
          : undefined;
        const { text } = buildBrief(root, maxChars
          ? { maxChars, dataDir, warnings, chatStale, relevanceQuery }
          : { dataDir, warnings, chatStale, relevanceQuery });
        return text;
      });
    },
  });

  ctx.tools.register({
    name: 'fish_emotion',
    description: '记录、查询或重置持续情绪。可以并存多个情绪，每个都有 0–10 强度、原因、更新时间和自然衰减周期；下一次 fish_brief 会注入当前情绪。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'reset'] },
        name: { type: 'string', description: '情绪名称，例如安心、得意、被陪伴。reset 可不填，表示全部重置。' },
        intensity: { type: 'number', description: '强度 0 到 10。' },
        cause: { type: 'string', description: '这份情绪的原因。' },
        half_life_hours: { type: 'number', description: '强度自然衰减的半衰期小时数，默认 48。' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textOutput(value) },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) return '还没建窝。先调用 fish_init。';
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      try {
        if (args.action === 'set') {
          const item = setEmotion(root, { name: args.name, intensity: args.intensity, cause: args.cause, halfLifeHours: args.half_life_hours });
          return `已记录情绪「${item.name}」强度 ${item.intensity}/10。原因：${item.cause}`;
        }
        if (args.action === 'reset') {
          const removed = resetEmotion(root, args.name || '');
          return removed.length ? `已重置：${removed.join('、')}` : '没有找到要重置的情绪。';
        }
        const rows = readEmotions(root);
        return rows.length ? rows.map((item) => `${item.name}：${item.effectiveIntensity}/10，原因：${item.cause}，更新于 ${item.updatedAt}`).join('\n') : '当前没有持续情绪记录。';
      } catch (error) { return `情绪没有保存：${error?.message || error}`; }
    },
  });

  ctx.tools.register({
    name: 'fish_decision',
    description: '记录和查询重要判断。保存证据、理由摘要、不确定点、结论及 0–100 权重，可确认、修正、推翻、关联两条判断或标记冲突；fish_search 也会检索这些记录。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['record', 'list', 'graph', 'conflicts', 'confirm', 'revise', 'reject', 'link', 'conflict'] },
        id: { type: 'string' }, title: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'string' }, rationale: { type: 'string' }, uncertainty: { type: 'string' }, conclusion: { type: 'string' },
        confidence: { type: 'number' }, query: { type: 'string' }, note: { type: 'string' }, peer_id: { type: 'string' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textOutput(value) },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) return '还没建窝。先调用 fish_init。';
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      try {
        if (args.action === 'graph') {
          const nodes = decisionGraph(root);
          const quote = (value) => String(value || '').replace(/["\r\n\[\]]/g, ' ').trim();
          const edges = [];
          for (const node of nodes) {
            for (const peer of node.related) if (node.id < peer && nodes.some((item) => item.id === peer)) edges.push(`  ${node.id} --> ${peer}`);
            for (const peer of node.conflicts) if (node.id < peer && nodes.some((item) => item.id === peer)) edges.push(`  ${node.id} -. 冲突 .-> ${peer}`);
          }
          const uniqueEdges = [...new Set(edges)];
          return nodes.length
            ? ['graph LR', ...nodes.map((node) => `  ${node.id}["${quote(node.title)} · ${node.status} · ${node.confidence}/100"]`), ...uniqueEdges].join('\n')
            : '还没有可展示的决策图。';
        }
        if (args.action === 'conflicts') {
          const result = findDecisionConflicts(root, args.query || '');
          const format = (row) => `${row.left} ↔ ${row.right}：${row.reason}`;
          return [
            ...(result.known.length ? [`已记录冲突\n${result.known.map(format).join('\n')}`] : []),
            ...(result.candidates.length ? [`可能的冲突，请核对\n${result.candidates.map(format).join('\n')}`] : []),
            ...(!result.known.length && !result.candidates.length ? ['没有找到已记录或明显的相反结论。'] : []),
          ].join('\n\n');
        }
        if (args.action === 'list') {
          const rows = listDecisions(root, args.query || '');
          return rows.length ? rows.map((d) => `${d.id} · ${d.title} [${d.status}, ${d.confidence}/100]\n结论：${d.conclusion}\n证据：${d.evidence}\n相关：${(d.related || []).join('、') || '无'}｜冲突：${(d.conflicts || []).join('、') || '无'}`).join('\n\n') : '没有匹配的决策记录。';
        }
        if (args.action === 'record') {
          const item = mutateDecision(root, { ...args, keywords: args.keywords || [] });
          return [`已记录判断 ${item.id}「${item.title}」，权重 ${item.confidence}/100。`, item.indexWarning].filter(Boolean).join('\n');
        }
        const item = mutateDecision(root, { ...args, peerId: args.peer_id });
        return [`已更新判断 ${item.id}「${item.title}」，当前状态 ${item.status}，权重 ${item.confidence}/100。`, item.indexWarning].filter(Boolean).join('\n');
      } catch (error) { return `决策记录没有保存：${error?.message || error}`; }
    },
  });

  ctx.tools.register({
    name: 'fish_layer',
    description: '管理按相关性注入的分层记忆。profile 保存用户画像，rules 保存长期规则，work 保存工作约定，episodes 保存短期事件；当前对话里的明确偏好会自动归档。',
    parameters: {
      type: 'object', properties: {
        action: { type: 'string', enum: ['add', 'list', 'confirm', 'dismiss'] },
        layer: { type: 'string', enum: ['profile', 'rules', 'work', 'episodes'] },
        body: { type: 'string' }, weight: { type: 'number' }, source: { type: 'string' }, query: { type: 'string' }, candidate_id: { type: 'string' },
      }, required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textOutput(value) },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) return '还没建窝。先调用 fish_init。';
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      try {
        if (args.action === 'add') {
          const result = addLayerMemory(root, { layer: args.layer, body: args.body, weight: args.weight, source: args.source || 'user' });
          return result.added ? `已加入 ${result.layer} 层记忆。` : '这条内容已经存在，未重复添加。';
        }
        if (args.action === 'confirm' || args.action === 'dismiss') {
          const candidate = reviewLayerCandidate(root, args.candidate_id, args.action);
          return args.action === 'confirm'
            ? `已确认「${candidate.body}」，加入 ${candidate.layer} 长期记忆。`
            : `已忽略「${candidate.body}」，不会加入长期画像。`;
        }
        const rows = selectMemoryLayers(root, args.query || '', { budget: 5000 });
        const pending = pendingLayerCandidates(root);
        return rows.length ? `${rows.join('\n')}${pending.length ? `\n\n待处理候选：${pending.length} 条。用 action=confirm 或 dismiss 和 candidate_id 处理。` : ''}` : '当前分层记忆为空。';
      } catch (error) { return `分层记忆操作失败：${error?.message || error}`; }
    },
  });

  ctx.tools.register({
    name: 'fish_search',
    description: '检索日记、长期记忆、情绪记录、分层记忆和重要判断。查询不发送给 DSH 对话模型，使用本地 BM25、中文切词和近义词扩展；安装可选的本机 BGE 依赖后会补充语义召回，缺失或超时时自动退回关键词结果，并沿已保存的重要判断关系补充结果。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的词或问题。检索在本地进行，支持中文切词、近义词扩展和已保存的判断关系。' },
        limit: { type: 'integer', description: '最多返回几条，默认 8，最多 20。' },
      },
      required: ['query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) {
        return '还没建窝。先问主人：怎么称呼、给你起什么名字、你什么性格、几点睡几点醒；问清楚后调用 fish_init 工具建窝。';
      }
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      const query = String(args?.query ?? '').trim();
      const limit = Number.isFinite(args?.limit) && args.limit > 0
        ? Math.min(Math.floor(Number(args.limit)), 20)
        : 8;
      return formatSearchResult(await searchMemoryHybrid(root, query, { limit, dataDir }), dataDir);
    },
  });

  ctx.tools.register({
    name: 'fish_import',
    description: '把 DSH 里以前的会话捞进鱼窝：读取本机 DSH 的旧会话记录，把主人和鱼的对话整理进 memory/imported-sessions.md，之后 fish_search 就能搜到以前说过的事。默认只收当前工作区、并且是鱼窝预设的会话；要跨工作区得显式传 all_workspaces=true（或 workspace 指定工作区路径）。第一次装好鱼窝、或者主人想找回旧聊天时调用；每个旧会话只导一次，不会重复，也不会覆盖已经导入的内容（force=true 才清空重来）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多导入几场旧会话，默认 20，最多 200。' },
        since: { type: 'string', description: '只导入这个日期（YYYY-MM-DD）之后的旧会话，可不填。' },
        force: { type: 'boolean', description: '清空已导入的文件，按这次选的范围重新导，默认 false。' },
        all_workspaces: { type: 'boolean', description: '是否导入所有工作区的旧会话（默认 false，只收当前工作区）；跨工作区要显式传 true。' },
        workspace: { type: 'string', description: '只导入指定工作区的旧会话（填工作区绝对路径）；默认当前工作区。' },
        include_unpreset: { type: 'boolean', description: '是否也收会话头里没写预设的老会话，默认 false（只有显式传 true 才收）。' },
        max_scan: { type: 'integer', description: '最多检查多少场符合条件的会话，默认 2000，最多 50000。' },
        max_message_chars: { type: 'integer', description: '每条消息最多保留多少字，默认 1200，范围 100–20000。' },
        allow_shrink: { type: 'boolean', description: 'force=true 时是否允许这次重导比旧记录少（默认 false，会拒绝并保留旧正文；确认要接受范围变小才传 true）。' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) {
        return '还没建窝。先问主人：怎么称呼、给你起什么名字、你什么性格、几点睡几点醒；问清楚后调用 fish_init 工具建窝。';
      }
      const limit = Number.isFinite(args?.limit) && args.limit > 0
        ? Math.min(Math.floor(Number(args.limit)), 200)
        : undefined;
      const since = typeof args?.since === 'string' && args.since.trim() ? args.since.trim() : undefined;
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      const fish = readJsonMaybe(path.join(root, 'fish.json'), null) || {};
      const result = importSessions(root, {
        limit,
        since,
        force: args?.force === true,
        dataDir,
        workspaceCwd: cwd,
        allWorkspaces: args?.all_workspaces === true,
        workspace: typeof args?.workspace === 'string' ? args.workspace.trim() : undefined,
        presetId: fish.presetId || presetId,
        includeUnpreset: args?.include_unpreset === true,
        maxScan: Number.isFinite(args?.max_scan) && args.max_scan > 0 ? Math.floor(args.max_scan) : undefined,
        maxMessageChars: Number.isFinite(args?.max_message_chars) && args.max_message_chars > 0 ? Math.floor(args.max_message_chars) : undefined,
        allowShrink: args?.allow_shrink === true,
      });
      return result.message;
    },
  });

  ctx.tools.register({
    name: 'fish_commit',
    description: '把要记的事正式写进鱼窝，带校验和留底。整批先一起校验，有一条不合格就一条都不写；写前会备份原文件到 memory/backups/commit-时间/，并记进 memory/commit-log.jsonl。能写四类：journal（日记追加，要 body + source；记录标题会写上来源，evidence 可选，正文可以多行）；longterm（长期记忆，insert 要 section+body+evidence，section 不能是「已作废」，expire/supersede 要 target 旧条目的正文片段或完整 LT 编号）；topic（专题，要 topic 短名 + body/target + evidence，action 同上）；correction（更正台账，要 keyword、old、current、evidence）。除 journal 正文外，这些字段都不能带换行。source 表示来源：user 亲口 / relayed 转述 / web 网上 / session 会话 / agent 我推的。涉及判断的事别写成亲口；拿不准先用 dry_run=true 试写。',
    parameters: {
      type: 'object',
      properties: {
        records: {
          type: 'array',
          description: '要写入的记录列表；每条至少 kind 和 source，具体字段按 kind 填。',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['journal', 'longterm', 'topic', 'correction'] },
              action: { type: 'string', enum: ['insert', 'expire', 'supersede'] },
              body: { type: 'string' },
              source: { type: 'string', enum: ['user', 'relayed', 'web', 'session', 'agent'] },
              date: { type: 'string', description: 'YYYY-MM-DD，默认今天。' },
              time: { type: 'string', description: 'HH:mm，默认现在（只用于 journal）。' },
              section: { type: 'string', description: 'longterm 的章节名，如 我记得的事。' },
              topic: { type: 'string', description: 'topic 的短名，如 projects。' },
              target: { type: 'string', description: 'expire/supersede 要指定的旧条目：LT 编号或原话片段。' },
              evidence: { type: 'string', description: '依据：哪句话、哪次事、原文在哪。' },
              keyword: { type: 'string' },
              old: { type: 'string' },
              current: { type: 'string' },
            },
            required: ['kind', 'source'],
          },
        },
        dry_run: { type: 'boolean', description: '只校验和试写、不改文件，默认 false。' },
      },
      required: ['records'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(args, exec) {
      const { root, cwd, wakeOccurrence } = await resolveRoot(ctx, exec, dataDir);
      if (!isInitialized(root)) {
        return '还没建窝。先问主人：怎么称呼、给你起什么名字、你什么性格、几点睡几点醒；问清楚后调用 fish_init 工具建窝。';
      }
      const claim = claimCurrent(exec, root, cwd, dataDir, presetId, wakeOccurrence);
      if (claimShouldBlock(claim)) return claimBlockedText(claim);
      try {
        const result = commitRecords(root, args?.records, { dryRun: args?.dry_run === true });
        return result.message;
      } catch (e) {
        // 写入/回滚失败时 e.partial 带着已写文件、回滚失败项和备份路径：不能再说“一条都没写”。
        if (e?.code === 'LOCK_LOST') return '写锁已丢失，已停止写入，提交状态待恢复核对。';
        if (e?.partial) return `写入中途出错，有些改动可能没有回滚干净：\n${e.message}`;
        return `没收，一条都没写：\n${e.message}`;
      }
    },
  });

  ctx.tools.register({
    name: 'fish_check',
    description: '给鱼窝做体检：必要文件在不在、JSON 有没有坏、brief 多长、最近对话和临时状态有没有生成、定时心跳任务还在不在、搜索能不能用。刚装好、换电脑、或者醒来觉得不对劲时调一下，看看哪块没接上。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textOutput(value),
    },
    async execute(_args, exec) {
      const { root, cwd } = await resolveRoot(ctx, exec, dataDir);
      // 体检是只读检查：不认领会话（H5-C/M35）；把当前会话 id 交给 checkPond 只做诊断。
      return checkPond(root, {
        schedule: getSchedule(ctx),
        workspaceCwd: cwd,
        sessionId: exec?.agent?.session?.id || '',
      });
    },
  });
}
