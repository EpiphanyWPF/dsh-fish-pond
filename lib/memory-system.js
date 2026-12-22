import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { readJsonMaybe, readTextMaybe, writeTextAtomic } from './util.js';
import { withPondLock } from './lock.js';

const EMOTIONS_FILE = 'memory/emotions.json';
const EMOTION_LOG = 'memory/emotions.md';
const DECISIONS_FILE = 'memory/decisions.json';
const DECISIONS_ARCHIVE_FILE = 'memory/decisions.archive.json';
const DECISIONS_MD = 'memory/decisions.md';
const DECISIONS_ARCHIVE_MD = 'memory/decisions-archive.md';
const LAYER_DIR = 'memory/layers';
const LAYER_FILES = { profile: 'profile.md', rules: 'rules.md', work: 'work.md', episodes: 'episodes.md' };
const CANDIDATES_FILE = 'memory/layers/candidates.json';
const CANDIDATES_MD = 'memory/layers/candidates.md';
const TEMPORARY_FILE = 'memory/layers/temporary.json';
const TEMPORARY_MD = 'memory/layers/temporary.md';
const CAPTURED_SIGNALS_FILE = 'memory/captured-signals.json';
const MAX_EMOTIONS = 24;
const MAX_DECISIONS = 2000;

const isoNow = (now = new Date()) => new Date(now).toISOString();
const clamp = (n, min, max) => Math.max(min, Math.min(max, Number(n)));
const cleanLine = (v, label, max = 500) => {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) throw new Error(`${label} 不能为空`);
  if ([...s].length > max) throw new Error(`${label} 最多 ${max} 字`);
  return s;
};
const readObject = (file, fallback) => {
  if (!fs.existsSync(file)) return fallback;
  const value = readJsonMaybe(file, null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} JSON 损坏，拒绝覆盖`);
  return value;
};

function appendMarkdown(file, heading, body) {
  const old = readTextMaybe(file, '');
  const next = old.trim() ? `${old.trimEnd()}\n\n${body}\n` : `# ${heading}\n\n${body}\n`;
  writeTextAtomic(file, next);
}

function emotionMarkdown(emotion, at, action = '更新') {
  return `## ${at.slice(0, 16).replace('T', ' ')} · ${action}\n- ${emotion.name}｜强度：${emotion.intensity}/10｜原因：${emotion.cause}｜记录：${at}`;
}

function effectiveIntensity(emotion, now = Date.now()) {
  const start = Date.parse(emotion.updatedAt || emotion.startedAt || '');
  if (!Number.isFinite(start)) return emotion.intensity;
  const halfLife = Math.max(1, Number(emotion.halfLifeHours) || 48) * 3600_000;
  const age = Math.max(0, now - start);
  return Math.round(emotion.intensity * (2 ** (-age / halfLife)) * 10) / 10;
}

export function readEmotions(root, now = Date.now()) {
  const file = path.join(root, EMOTIONS_FILE);
  const data = readObject(file, { version: 1, emotions: [] });
  if (!Array.isArray(data.emotions)) throw new Error(`${file} 的 emotions 必须是数组`);
  return data.emotions
    .map((item) => ({ ...item, effectiveIntensity: effectiveIntensity(item, now) }))
    .filter((item) => item.effectiveIntensity >= 0.2 && (!item.expiresAt || Date.parse(item.expiresAt) > now))
    .sort((a, b) => b.effectiveIntensity - a.effectiveIntensity || a.name.localeCompare(b.name));
}

export function setEmotion(root, { name, intensity, cause, halfLifeHours = 48, expiresAt = '' }, now = new Date()) {
  const emotionName = cleanLine(name, '情绪名称', 40);
  const level = clamp(intensity, 0, 10);
  if (!Number.isFinite(level)) throw new Error('强度要在 0 到 10 之间');
  const reason = cleanLine(cause, '原因', 300);
  const decay = Number(halfLifeHours);
  if (!Number.isFinite(decay) || decay < 1 || decay > 24 * 365) throw new Error('half_life_hours 要在 1 到 8760 之间');
  const at = isoNow(now);
  const expiryTime = expiresAt ? new Date(expiresAt) : null;
  if (expiryTime && !Number.isFinite(expiryTime.getTime())) throw new Error('expires_at 不是有效时间');
  const expire = expiryTime ? expiryTime.toISOString() : '';
  return withPondLock(root, () => {
    const file = path.join(root, EMOTIONS_FILE);
    const data = readObject(file, { version: 1, emotions: [] });
    const rows = Array.isArray(data.emotions) ? data.emotions : [];
    const prev = rows.find((item) => item.name === emotionName);
    const next = { name: emotionName, intensity: level, cause: reason,
      startedAt: prev?.startedAt || at, updatedAt: at, halfLifeHours: decay, expiresAt: expire };
    const emotions = [next, ...rows.filter((item) => item.name !== emotionName)].slice(0, MAX_EMOTIONS);
    writeTextAtomic(file, `${JSON.stringify({ version: 1, emotions }, null, 2)}\n`);
    try { appendMarkdown(path.join(root, EMOTION_LOG), '情绪记录', emotionMarkdown(next, at)); } catch { /* JSON 是当前状态的权威来源 */ }
    return next;
  });
}

export function resetEmotion(root, name = '', now = new Date()) {
  const target = String(name || '').trim();
  const at = isoNow(now);
  return withPondLock(root, () => {
    const file = path.join(root, EMOTIONS_FILE);
    const data = readObject(file, { version: 1, emotions: [] });
    const emotions = Array.isArray(data.emotions) ? data.emotions : [];
    const removed = emotions.filter((item) => !target || item.name === target);
    const kept = emotions.filter((item) => target && item.name !== target);
    if (removed.length) {
      writeTextAtomic(file, `${JSON.stringify({ version: 1, emotions: kept }, null, 2)}\n`);
      for (const item of removed) {
        try { appendMarkdown(path.join(root, EMOTION_LOG), '情绪记录', emotionMarkdown(item, at, '重置')); } catch { /* 保留 JSON 当前状态 */ }
      }
    }
    return removed.map((item) => item.name);
  });
}

function normalizeDecision(raw, now = new Date()) {
  const action = raw.action || 'record';
  if (action === 'record') {
    const confidence = Number(raw.confidence ?? 60);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) throw new Error('confidence 要在 0 到 100 之间');
    return {
      action: 'record',
      id: `D-${randomUUID().slice(0, 8)}`,
      title: cleanLine(raw.title, '标题', 100),
      keywords: [...new Set((Array.isArray(raw.keywords) ? raw.keywords : []).map((x) => cleanLine(x, '关键词', 40)))].slice(0, 12),
      evidence: cleanLine(raw.evidence, '证据', 1000),
      rationale: cleanLine(raw.rationale, '理由摘要', 1000),
      uncertainty: String(raw.uncertainty || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 500),
      conclusion: cleanLine(raw.conclusion, '结论', 500),
      confidence,
      status: raw.status === 'candidate' ? 'candidate' : 'active',
      automatic: raw.automatic === true,
      related: [...new Set((Array.isArray(raw.related) ? raw.related : []).map(String))].slice(0, 20),
      conflicts: [...new Set((Array.isArray(raw.conflicts) ? raw.conflicts : []).map(String))].slice(0, 20),
      createdAt: isoNow(now),
      updatedAt: isoNow(now),
      history: [],
    };
  }
  return {
    action,
    id: cleanLine(raw.id, '决策编号', 40),
    note: String(raw.note || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 500),
    confidence: raw.confidence,
    evidence: raw.evidence ? cleanLine(raw.evidence, '证据', 1000) : '',
    rationale: raw.rationale ? cleanLine(raw.rationale, '理由摘要', 1000) : '',
  };
}

function readDecisions(root) {
  const data = readObject(path.join(root, DECISIONS_FILE), { version: 1, decisions: [] });
  if (!Array.isArray(data.decisions)) throw new Error('决策记录格式错误，拒绝覆盖');
  return data.decisions;
}

function readArchivedDecisions(root) {
  const data = readObject(path.join(root, DECISIONS_ARCHIVE_FILE), { version: 1, decisions: [] });
  if (!Array.isArray(data.decisions)) throw new Error('决策归档格式错误，拒绝覆盖');
  return data.decisions;
}

function writeDecisionIndex(root, active, archived) {
  writeTextAtomic(path.join(root, DECISIONS_MD), decisionMarkdown(active));
  if (archived.length || fs.existsSync(path.join(root, DECISIONS_ARCHIVE_FILE))) {
    writeTextAtomic(path.join(root, DECISIONS_ARCHIVE_MD), decisionMarkdown(archived));
  }
}

function decisionMarkdown(rows) {
  const lines = ['# 决策记录', '', '这些记录保存结论、证据和简短理由摘要，供复查与关联检索。', ''];
  for (const d of rows) {
    lines.push(`## ${d.id} · ${d.title}`);
    lines.push(`- 状态：${d.status}｜权重：${d.confidence}/100｜创建：${d.createdAt}｜更新：${d.updatedAt}`);
    if (d.keywords?.length) lines.push(`- 关键词：${d.keywords.join('、')}`);
    lines.push(`- 结论：${d.conclusion}`);
    lines.push(`- 证据：${d.evidence}`);
    lines.push(`- 理由摘要：${d.rationale}`);
    if (d.uncertainty) lines.push(`- 当时的不确定点：${d.uncertainty}`);
    if (d.related?.length) lines.push(`- 相关：${d.related.join('、')}`);
    if (d.conflicts?.length) lines.push(`- 冲突：${d.conflicts.join('、')}`);
    for (const h of d.history || []) lines.push(`- 变更记录：${h.at}｜${h.action}｜${h.note || '权重更新'}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function listDecisions(root, query = '') {
  const rows = [...readArchivedDecisions(root), ...readDecisions(root)];
  const q = String(query || '').trim().toLowerCase();
  const found = q ? rows.filter((d) => `${d.id} ${d.title} ${(d.keywords || []).join(' ')} ${d.evidence} ${d.rationale} ${d.conclusion}`.toLowerCase().includes(q)) : rows;
  return found.slice(-100).reverse();
}

export function getDecision(root, id) {
  return [...readArchivedDecisions(root), ...readDecisions(root)].find((row) => row.id === id) || null;
}

/** Rebuild derived searchable Markdown from canonical JSON when it is stale or missing. */
export function ensureDecisionIndex(root) {
  const activeFile = path.join(root, DECISIONS_FILE);
  const archiveFile = path.join(root, DECISIONS_ARCHIVE_FILE);
  if (!fs.existsSync(activeFile) && !fs.existsSync(archiveFile)) return { rebuilt: false, warning: '' };
  const isStale = (active, archived) => {
    const activeMd = path.join(root, DECISIONS_MD);
    const archiveMd = path.join(root, DECISIONS_ARCHIVE_MD);
    return !fs.existsSync(activeMd) || readTextMaybe(activeMd, '') !== decisionMarkdown(active)
      || (archived.length > 0 && (!fs.existsSync(archiveMd) || readTextMaybe(archiveMd, '') !== decisionMarkdown(archived)));
  };
  try {
    const beforeActive = readDecisions(root);
    const beforeArchived = readArchivedDecisions(root);
    if (!isStale(beforeActive, beforeArchived)) return { rebuilt: false, warning: '' };
    return withPondLock(root, () => {
      const active = readDecisions(root);
      const archived = readArchivedDecisions(root);
      if (!isStale(active, archived)) return { rebuilt: false, warning: '' };
      writeDecisionIndex(root, active, archived);
      return { rebuilt: true, warning: '' };
    }, { timeoutMs: 100 });
  } catch (error) {
    return { rebuilt: false, warning: `决策搜索索引无法修复：${error?.message || error}` };
  }
}

export function mutateDecision(root, raw, now = new Date()) {
  const item = normalizeDecision(raw, now);
  return withPondLock(root, () => {
    const rows = readDecisions(root);
    const archived = readArchivedDecisions(root);
    let changedArchive = false;
    if (item.action === 'record') {
      if (item.automatic) {
        const duplicate = [...archived, ...rows].find((row) => row.evidence === item.evidence);
        if (duplicate) return { ...duplicate, created: false, indexWarning: '' };
      }
      if (rows.length >= MAX_DECISIONS) {
        archived.push(rows.shift());
        changedArchive = true;
      }
      rows.push(item);
    } else {
      const target = rows.find((row) => row.id === item.id) || archived.find((row) => row.id === item.id);
      if (!target) throw new Error(`找不到决策 ${item.id}`);
      const at = isoNow(now);
      const action = item.action;
      if (!['confirm', 'revise', 'reject', 'link', 'conflict'].includes(action)) throw new Error('action 只能是 record / confirm / revise / reject / link / conflict');
      target.history ||= [];
      target.history.push({ at, action, note: item.note });
      if (Number.isFinite(Number(item.confidence))) target.confidence = clamp(item.confidence, 0, 100);
      else if (action === 'confirm') target.confidence = clamp(target.confidence + 10, 0, 100);
      else if (action === 'reject') target.confidence = clamp(target.confidence - 25, 0, 100);
      if (action === 'revise') {
        if (!item.note) throw new Error('revise 要提供新的结论或变化说明');
        target.conclusion = item.note;
        target.status = 'revised';
        if (item.evidence) target.evidence = item.evidence;
        if (item.rationale) target.rationale = item.rationale;
      }
      if (action === 'reject') target.status = 'rejected';
      if (action === 'confirm' && ['revised', 'candidate'].includes(target.status)) target.status = 'active';
      if (action === 'link' || action === 'conflict') {
        const peerId = cleanLine(raw.peerId, '关联决策编号', 40);
        const peer = rows.find((row) => row.id === peerId);
        if (!peer) throw new Error(`找不到关联决策 ${peerId}`);
        const field = action === 'link' ? 'related' : 'conflicts';
        target[field] = [...new Set([...(target[field] || []), peerId])];
        peer[field] = [...new Set([...(peer[field] || []), target.id])];
        peer.updatedAt = at;
      }
      target.updatedAt = at;
      changedArchive = archived.includes(target);
    }
    if (changedArchive) writeTextAtomic(path.join(root, DECISIONS_ARCHIVE_FILE), `${JSON.stringify({ version: 1, decisions: archived }, null, 2)}\n`);
    writeTextAtomic(path.join(root, DECISIONS_FILE), `${JSON.stringify({ version: 1, decisions: rows }, null, 2)}\n`);
    let indexWarning = '';
    try { writeDecisionIndex(root, rows, archived); }
    catch (error) { indexWarning = `决策已保存，但搜索文本索引更新失败：${error?.message || error}`; }
    return { ...(item.action === 'record' ? item : (rows.find((row) => row.id === item.id) || archived.find((row) => row.id === item.id))), created: item.action === 'record', indexWarning };
  });
}

function captureCandidate(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || [...s].length > 500) return null;
  const allergy = /我对(.{1,80}?)过敏/u.exec(s);
  if (allergy) return { kind: 'confirmed', layer: 'profile', body: `对${allergy[1]}过敏`, source: s, reason: '明确的过敏信息' };
  const patterns = [
    { layer: 'profile', re: /^(我(?:(?:今天|今晚|明天|这次|这周|这几天|暂时|最近))?(?:(?:一直|长期)?(?:不喜欢|不习惯|不能吃|不吃)|讨厌|(?:一直|长期)?喜欢|更喜欢|偏好|(?:一直|长期)?习惯|不希望|更希望|希望|更想要|想要))[，,:：\s]*(.+)$/u },
    { layer: 'rules', re: /^((?:以后(?:请|要|都)?|今后(?:请|要|都)?)(?:记得|尽量|不要|别|请))[，,:：\s]*(.+)$/u },
    { layer: 'work', re: /(?:我现在在做|我目前负责|当前项目是|这个项目的目标是)[，,:：\s]*(.+)$/u },
  ];
  for (const { layer, re } of patterns) {
    const match = re.exec(s);
    if (match) {
      const body = (match[2] ? `${match[1]}${match[2]}` : match[1]).replace(/[。！？!?]+$/u, '').trim();
      if (body && [...body].length <= 300) {
        if (/(今天|今晚|明天|这次|这周|这几天|暂时|本次|当前|最近)/u.test(s)) {
          const days = /这周|这几天/u.test(s) ? 7 : (/今天|今晚|明天/u.test(s) ? 1 : 3);
          return { kind: 'temporary', layer: 'episodes', body, source: s, expiresInMs: days * 86400_000, reason: '包含短期时间范围' };
        }
        if (/(一直|长期|平时|通常|固定|每次都|以后都|我习惯|我不习惯)/u.test(s)) {
          return { kind: 'confirmed', layer, body, source: s, reason: '明确的长期习惯或规则' };
        }
        return { kind: 'candidate', layer, body, source: s, reason: '无法确认是长期偏好还是当次想法' };
      }
    }
  }
  return null;
}

function readLayerCandidates(root) {
  const data = readObject(path.join(root, CANDIDATES_FILE), { version: 1, candidates: [] });
  if (!Array.isArray(data.candidates)) throw new Error('分层记忆候选格式错误，拒绝覆盖');
  return data.candidates;
}

function candidatesMarkdown(rows) {
  const lines = ['# 分层记忆候选', ''];
  for (const row of rows) lines.push(`## ${row.id} · ${row.status}`, `- 目标层：${row.layer}`, `- 内容：${row.body}`, `- 来源原话：${row.source}`, `- 原因：${row.reason}`, `- 时间：${row.createdAt}${row.expiresAt ? `｜到期：${new Date(row.expiresAt).toISOString()}` : ''}`, '');
  return `${lines.join('\n').trimEnd()}\n`;
}

function writeTemporaryLayers(root, rows) {
  writeTextAtomic(path.join(root, TEMPORARY_FILE), `${JSON.stringify({ version: 1, entries: rows }, null, 2)}\n`);
  const lines = ['# 临时意愿和短期记忆', ''];
  for (const row of rows) lines.push(`## ${row.id}`, `- ${row.body}｜来源：${row.source}｜到期：${row.expiresAt}`, '');
  writeTextAtomic(path.join(root, TEMPORARY_MD), `${lines.join('\n').trimEnd()}\n`);
}

export function captureLayeredPreferences(root, rounds = [], now = new Date()) {
  const candidates = rounds.slice(-8).map((round) => ({ candidate: captureCandidate(round?.user), eventKey: roundEventKey(round) })).filter((row) => row.candidate);
  if (!candidates.length) return { added: 0, candidates: [] };
  return withPondLock(root, () => {
    const added = [];
    const pending = readLayerCandidates(root);
    const temporaryData = readObject(path.join(root, TEMPORARY_FILE), { version: 1, entries: [] });
    if (!Array.isArray(temporaryData.entries)) throw new Error('临时分层记忆格式错误，拒绝覆盖');
    const temporary = temporaryData.entries;
    const captureData = readObject(path.join(root, CAPTURED_SIGNALS_FILE), { version: 1, events: [] });
    if (!Array.isArray(captureData.events)) throw new Error('自动收集事件格式错误，拒绝覆盖');
    const seenEvents = new Set(captureData.events);
    const freshEvents = [];
    for (const { candidate, eventKey } of candidates) {
      const event = `layer:${eventKey}`;
      if (seenEvents.has(event)) continue;
      const key = candidate.body.toLowerCase();
      const file = path.join(root, LAYER_DIR, LAYER_FILES[candidate.layer]);
      const old = readTextMaybe(file, '');
      if (old.toLowerCase().includes(key)
        || pending.some((row) => String(row.body || '').toLowerCase() === key)
        || temporary.some((row) => String(row.body || '').toLowerCase() === key && Date.parse(row.expiresAt) > now.getTime())) continue;
      if (candidate.kind === 'confirmed') {
        const row = `- [${isoNow(now)}][weight=9][source=user] ${candidate.body}`;
        writeTextAtomic(file, old.trim() ? `${old.trimEnd()}\n${row}\n` : `# ${candidate.layer}\n\n${row}\n`);
      } else if (candidate.kind === 'temporary') {
        const daysMs = candidate.expiresInMs;
        const entry = { id: `T-${randomUUID().slice(0, 8)}`, layer: candidate.layer, body: candidate.body, source: candidate.source,
          createdAt: isoNow(now), expiresAt: new Date(now.getTime() + daysMs).toISOString(), status: 'temporary' };
        temporary.push(entry);
      } else {
        pending.push({ id: `C-${randomUUID().slice(0, 8)}`, layer: candidate.layer, body: candidate.body, source: candidate.source,
          reason: candidate.reason, createdAt: isoNow(now), status: 'pending' });
      }
      added.push(candidate);
      seenEvents.add(event);
      freshEvents.push(event);
    }
    if (added.some((item) => item.kind === 'candidate')) {
      writeTextAtomic(path.join(root, CANDIDATES_FILE), `${JSON.stringify({ version: 1, candidates: pending }, null, 2)}\n`);
      writeTextAtomic(path.join(root, CANDIDATES_MD), candidatesMarkdown(pending));
    }
    if (added.some((item) => item.kind === 'temporary')) writeTemporaryLayers(root, temporary);
    if (freshEvents.length) writeTextAtomic(path.join(root, CAPTURED_SIGNALS_FILE), `${JSON.stringify({ version: 1, events: [...seenEvents] }, null, 2)}\n`);
    return { added: added.length, candidates: added, pending: added.filter((item) => item.kind === 'candidate').length,
      temporary: added.filter((item) => item.kind === 'temporary').length, confirmed: added.filter((item) => item.kind === 'confirmed').length };
  });
}

export function reviewLayerCandidate(root, id, action, now = new Date()) {
  return withPondLock(root, () => {
    const rows = readLayerCandidates(root);
    const candidate = rows.find((row) => row.id === id);
    if (!candidate || candidate.status !== 'pending') throw new Error(`找不到待确认候选 ${id}`);
    if (action === 'confirm') {
      const file = path.join(root, LAYER_DIR, LAYER_FILES[candidate.layer]);
      const old = readTextMaybe(file, '');
      if (!old.toLowerCase().includes(candidate.body.toLowerCase())) {
        const line = `- [${isoNow(now)}][weight=8][source=user] ${candidate.body}`;
        writeTextAtomic(file, old.trim() ? `${old.trimEnd()}\n${line}\n` : `# ${candidate.layer}\n\n${line}\n`);
      }
      candidate.status = 'confirmed';
      candidate.confirmedAt = isoNow(now);
    } else if (action === 'dismiss') {
      candidate.status = 'dismissed';
      candidate.dismissedAt = isoNow(now);
    } else throw new Error('action 只能是 confirm / dismiss');
    writeTextAtomic(path.join(root, CANDIDATES_FILE), `${JSON.stringify({ version: 1, candidates: rows }, null, 2)}\n`);
    writeTextAtomic(path.join(root, CANDIDATES_MD), candidatesMarkdown(rows));
    return candidate;
  });
}

export function pendingLayerCandidates(root) {
  return readLayerCandidates(root).filter((row) => row.status === 'pending').slice(-100).reverse();
}

function decisionCandidateFromRound(round) {
  const texts = [round?.user, round?.assistant].filter(Boolean).map((text) => String(text).replace(/\s+/g, ' ').trim());
  const marker = /(?:我决定(?:了|要)?|我们决定(?:了|要)?|最终决定(?:是)?|最后决定(?:是)?|我选择(?:了)?|我们选择(?:了)?|我打算|以后改为|以后不再|决定采用|决定暂缓|决定停止|决定继续)([^。！？!?]{4,180})/u;
  for (const text of texts) {
    const match = marker.exec(text);
    if (!match) continue;
    const body = match[1].replace(/^[，,:：\s]+/u, '').trim();
    if ([...body].length < 4) continue;
    return { title: `待核实：${body.slice(0, 70)}`, conclusion: body.slice(0, 500), evidence: text.slice(0, 1000) };
  }
  return null;
}

function emotionsFromRound(round) {
  const text = String(round?.assistant || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const cues = [
    ['安心', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(安心|放心|踏实)/u],
    ['开心', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(开心|高兴|愉快)/u],
    ['得意', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(得意|自豪|骄傲|满意)/u],
    ['被陪伴', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(被陪伴|有人陪着|不孤单)/u],
    ['难过', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(难过|伤心|低落)/u],
    ['焦虑', /(?:我(?:现在)?|我也|也|还)?(?:觉得|感到)?\s*(?:有点|很|特别|非常)?\s*(焦虑|紧张|不安)/u],
  ];
  const found = [];
  for (const [name, pattern] of cues) {
    const match = pattern.exec(text);
    if (!match) continue;
    const prefix = text.slice(Math.max(0, match.index - 5), match.index);
    if (/(?:不|没|并不|不太|不是)$/u.test(prefix)) continue;
    const intensity = /非常|特别/u.test(match[0]) ? 9 : (/很/u.test(match[0]) ? 8 : (/有点/u.test(match[0]) ? 4 : 6));
    found.push({ name, intensity, cause: String(round?.user || match[0]).slice(0, 300) });
  }
  return found;
}

function roundEventKey(round) {
  const stable = [round?._sid, round?._id, round?.id].filter(Boolean).join(':');
  const source = stable || [round?.ms, round?.user, round?.assistant].join('\n');
  return createHash('sha256').update(String(source)).digest('hex');
}

/** Deterministically backfill explicit emotion statements and consequential decisions from persisted turns. */
export function captureConversationSignals(root, rounds = [], now = new Date()) {
  let emotionRows = [];
  try { emotionRows = readEmotions(root, now.getTime()); } catch { /* 情绪文件损坏不能阻止决策补记 */ }
  let emotions = 0;
  let decisions = 0;
  const captureData = readObject(path.join(root, CAPTURED_SIGNALS_FILE), { version: 1, events: [] });
  if (!Array.isArray(captureData.events)) throw new Error('自动收集事件格式错误，拒绝覆盖');
  const seenEvents = new Set(captureData.events);
  let ledgerChanged = false;
  for (const round of rounds.slice(-12)) {
    const eventKey = roundEventKey(round);
    for (const emotion of emotionsFromRound(round)) {
      const event = `emotion:${eventKey}:${emotion.name}`;
      if (seenEvents.has(event)) continue;
      try {
        setEmotion(root, emotion, now);
        emotionRows = [...emotionRows.filter((row) => row.name !== emotion.name), { ...emotion, updatedAt: isoNow(now) }];
        emotions += 1;
        seenEvents.add(event);
        ledgerChanged = true;
      } catch { /* a failed emotion write must not block decision capture */ }
    }
    const decision = decisionCandidateFromRound(round);
    if (decision) {
      const event = `decision:${eventKey}`;
      if (seenEvents.has(event)) continue;
      try {
        const result = mutateDecision(root, {
          action: 'record',
          status: 'candidate',
          automatic: true,
          confidence: 35,
          title: decision.title,
          conclusion: decision.conclusion,
          evidence: decision.evidence,
          rationale: '从会话中的决定用语自动补记，待主人确认。',
          uncertainty: '本地规则无法判断这是长期决策还是当次安排。',
        }, now);
        if (result.created) decisions += 1;
        seenEvents.add(event);
        ledgerChanged = true;
      } catch { /* malformed decision data must not block the next captured round */ }
    }
  }
  if (ledgerChanged) writeTextAtomic(path.join(root, CAPTURED_SIGNALS_FILE), `${JSON.stringify({ version: 1, events: [...seenEvents] }, null, 2)}\n`);
  return { emotions, decisions };
}

export function addLayerMemory(root, { layer, body, weight = 6, source = 'user' }, now = new Date()) {
  if (!Object.hasOwn(LAYER_FILES, layer)) throw new Error('layer 只能是 profile / rules / work / episodes');
  const text = cleanLine(body, '内容', 1000);
  const score = clamp(weight, 1, 10);
  if (!Number.isFinite(score)) throw new Error('weight 要在 1 到 10 之间');
  const sourceText = cleanLine(source, '来源', 100);
  return withPondLock(root, () => {
    const file = path.join(root, LAYER_DIR, LAYER_FILES[layer]);
    const old = readTextMaybe(file, '');
    if (old.toLowerCase().includes(text.toLowerCase())) return { added: false, layer, body: text };
    const row = `- [${isoNow(now)}][weight=${score}][source=${sourceText}] ${text}`;
    writeTextAtomic(file, old.trim() ? `${old.trimEnd()}\n${row}\n` : `# ${layer}\n\n${row}\n`);
    return { added: true, layer, body: text };
  });
}

function layerTokens(text) {
  const normalized = String(text || '').toLowerCase();
  const tokens = new Set(normalized.match(/[\p{L}\p{N}]{2,}/gu) || []);
  const chinese = normalized.match(/[\u4e00-\u9fff]+/g) || [];
  for (const segment of chinese) for (let i = 0; i + 1 < segment.length; i++) tokens.add(segment.slice(i, i + 2));
  return tokens;
}

export function selectMemoryLayers(root, query = '', { budget = 1800, now = Date.now() } = {}) {
  const terms = layerTokens(query);
  const files = Object.entries(LAYER_FILES).map(([kind, name]) => ({ kind, name, text: readTextMaybe(path.join(root, LAYER_DIR, name), '') }));
  const rows = [];
  for (const file of files) {
    for (const line of file.text.split(/\r?\n/)) {
      if (!line.startsWith('- ')) continue;
      const score = [...layerTokens(line)].reduce((n, term) => n + (terms.has(term) ? (term.length > 2 ? 2 : 1) : 0), 0);
      const weight = Number(/\[weight=(\d+)\]/.exec(line)?.[1] || 5);
      const ageMatch = /\[(\d{4}-\d{2}-\d{2})/.exec(line);
      const ageDays = ageMatch ? Math.max(0, (now - Date.parse(`${ageMatch[1]}T00:00:00Z`)) / 86400000) : 0;
      const recency = 1 + 0.15 * Math.exp(-ageDays / 45);
      const priority = (terms.size ? score * 4 : 0) + weight * 0.25 + recency + (file.kind === 'rules' ? 1 : 0);
      rows.push({ text: `[${file.kind}] ${line.slice(2)}`, priority, kind: file.kind });
    }
  }
  const tempData = readObject(path.join(root, TEMPORARY_FILE), { version: 1, entries: [] });
  if (Array.isArray(tempData.entries)) {
    for (const item of tempData.entries) {
      if (item.status !== 'temporary' || Date.parse(item.expiresAt) <= now) continue;
      rows.push({ text: `[temporary · 到期 ${item.expiresAt}] ${item.body}`, priority: 5, kind: 'temporary' });
    }
  }
  for (const item of pendingLayerCandidates(root)) {
    rows.push({ text: `[待确认候选 ${item.id} · ${item.layer}] ${item.body}`, priority: 4, kind: 'candidate' });
  }
  rows.sort((a, b) => b.priority - a.priority || a.text.localeCompare(b.text));
  const chosen = [];
  let used = 0;
  for (const row of rows) {
    const cost = [...row.text].length + 1;
    if (used + cost > budget) continue;
    chosen.push(row.text);
    used += cost;
  }
  return chosen;
}

export function decisionGraph(root) {
  return [...readArchivedDecisions(root), ...readDecisions(root)]
    .map((d) => ({ id: d.id, title: d.title, status: d.status, confidence: d.confidence, related: d.related || [], conflicts: d.conflicts || [] }));
}

export function findDecisionConflicts(root, query = '') {
  const rows = [...readArchivedDecisions(root), ...readDecisions(root)].filter((row) => row.status !== 'rejected');
  const q = String(query || '').toLowerCase();
  const known = [];
  const candidates = [];
  const opposites = [
    ['应该', '不应该'], ['可以', '不可以'], ['支持', '反对'], ['保留', '删除'],
    ['增加', '减少'], ['继续', '停止'], ['适合', '不适合'], ['安全', '不安全'],
    ['会成功', '会失败'], ['同意', '不同意'], ['接受', '拒绝'], ['有必要', '没必要'],
  ];
  const hasPolarity = (text, positive, negative) => {
    const stripped = text.replaceAll(negative, '');
    return { positive: stripped.includes(positive), negative: text.includes(negative) };
  };
  const hasOpposite = (a, b) => opposites.some(([positive, negative]) => {
    const pa = hasPolarity(a, positive, negative), pb = hasPolarity(b, positive, negative);
    return (pa.positive && pb.negative) || (pa.negative && pb.positive);
  });
  const signatures = rows.map((row) => opposites.map(([positive, negative]) => {
    const polarity = hasPolarity(row.conclusion, positive, negative);
    return polarity.positive ? '+' : polarity.negative ? '-' : '.';
  }).join(''));
  const tokenRows = rows.map((row) => ({ row, tokens: layerTokens(`${row.title} ${row.conclusion}`) }));
  const postings = new Map();
  for (let i = 0; i < tokenRows.length; i++) {
    const terms = new Set([...tokenRows[i].tokens, ...(tokenRows[i].row.keywords || []).map((x) => String(x).toLowerCase())]);
    for (const term of terms) {
      if (!postings.has(term)) postings.set(term, []);
      postings.get(term).push(i);
    }
  }
  const pairs = new Set();
  for (const indices of postings.values()) {
    const groups = new Map();
    for (const index of indices) {
      const signature = signatures[index];
      if (!groups.has(signature)) groups.set(signature, []);
      groups.get(signature).push(index);
    }
    const variants = [...groups.entries()];
    for (let a = 0; a < variants.length; a++) for (let b = a + 1; b < variants.length; b++) {
      const [leftSignature, leftIndices] = variants[a];
      const [rightSignature, rightIndices] = variants[b];
      if (!hasOppositeSignature(leftSignature, rightSignature)) continue;
      for (const leftIndex of leftIndices) for (const rightIndex of rightIndices) {
        const left = Math.min(leftIndex, rightIndex), right = Math.max(leftIndex, rightIndex);
        pairs.add(`${left}:${right}`);
      }
    }
  }
  const indexById = new Map(rows.map((row, index) => [row.id, index]));
  for (let index = 0; index < rows.length; index++) {
    for (const peerId of rows[index].conflicts || []) {
      const peerIndex = indexById.get(peerId);
      if (peerIndex === undefined || peerIndex === index) continue;
      pairs.add(`${Math.min(index, peerIndex)}:${Math.max(index, peerIndex)}`);
    }
  }
  for (const pair of pairs) {
      const [i, j] = pair.split(':').map(Number);
      const left = rows[i], right = rows[j];
      if (q && ![left, right].some((row) => `${row.title} ${row.conclusion} ${(row.keywords || []).join(' ')}`.toLowerCase().includes(q))) continue;
      const linked = (left.conflicts || []).includes(right.id) || (right.conflicts || []).includes(left.id);
      if (linked) { known.push({ left: left.id, right: right.id, reason: '已标记冲突' }); continue; }
      const common = (left.keywords || []).filter((word) => (right.keywords || []).some((other) => other.toLowerCase() === word.toLowerCase()));
      const titleTokens = [...tokenRows[i].tokens];
      const rightTokens = tokenRows[j].tokens;
      const overlap = titleTokens.filter((term) => rightTokens.has(term)).length;
      if ((common.length || overlap >= 2) && hasOpposite(left.conclusion, right.conclusion)) {
        candidates.push({ left: left.id, right: right.id, reason: common.length ? `共同关键词：${common.join('、')}` : '结论包含相反表达' });
      }
  }
  return { known, candidates };
}

function hasOppositeSignature(left, right) {
  for (let index = 0; index < left.length; index++) {
    if ((left[index] === '+' && right[index] === '-') || (left[index] === '-' && right[index] === '+')) return true;
  }
  return false;
}
