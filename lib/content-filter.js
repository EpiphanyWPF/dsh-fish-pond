// 18+ 内容词表过滤：写记忆前再扫一遍，命中就整条不写入。
export const BLOCK_WORDS = [
  // 中文：按类收，不追求全，主要是把明显的一层挡住
  '色情', '成人视频', '成人网站', '成人内容', '黄片', '黄网', '黄色网站', '黄色视频', '毛片', '无码', '有码',
  '约炮', '裸聊', '裸照', '裸体', '露点', '走光', '猥亵', '性侵', '强奸', '迷奸', '诱奸', '乱伦',
  '做爱', '性交', '口交', '肛交', '性爱', '自慰', '射精', '精液', '阴茎', '阴道', '阴蒂', '鸡巴',
  '嫖娼', '卖淫', '援交', '包养', '一夜情', '情色', '涩图', '福利姬', '18禁', 'r18', 'r-18',
  '成人动漫', '里番', '同人志', '淫秽', '淫乱', '色图', '骚货', '婊子', '偷拍', '私密照', '裸贷', '催情', '春药', '迷药', '巨乳', '爆乳',
  // 英文
  'porn', 'porno', 'pornhub', 'nsfw', 'hentai', 'onlyfans', 'xxx', 'sex video', 'sex tape', 'nude', 'naked', 'erotic', 'camgirl', 'escort', 'brazzers',
];

function occurrences(t, word) {
  const out = [];
  let i = 0;
  while ((i = t.indexOf(word, i)) !== -1) {
    out.push(i);
    i += word.length;
  }
  return out;
}

// 普通词里也会碰到词表：有没有码率（有码）、无码率（无码）、走光了（走光）、xxx 项目（xxx）。
// 只有每次出现都落在这些普通语境里才放行，真命中一次就算。
function blockedWord(t, w) {
  const word = w.toLowerCase();
  if (word === 'xxx') {
    // M6：先确认真的出现了 xxx，再谈上下文；否则“成年人/AV 接口”之类会被误伤。
    const idxs = occurrences(t, word);
    if (!idxs.length) return false;
    const adult = /(porn|sex|adult|nsfw|hentai|onlyfans|色情|成人|黄片|黄网|18禁)/.test(t)
      || /(?<![a-z])av(?![a-z])/.test(t);
    if (adult) return true;
    const tail = /^xxx\s*(视频|网站|片|电影|漫画|图|video|videos|tube|hub)/;
    return idxs.some((i) => tail.test(t.slice(i)));
  }
  const idxs = occurrences(t, word);
  if (!idxs.length) return false;
  if (word === '有码') return idxs.some((i) => !(t[i - 1] === '没' || t[i + 2] === '率'));
  if (word === '无码') return idxs.some((i) => t[i + 2] !== '率');
  if (word === '走光') return idxs.some((i) => t[i + 2] !== '了');
  return true;
}

export function scanText(text) {
  const t = String(text || '').toLowerCase();
  const hits = [];
  for (const w of BLOCK_WORDS) {
    if (blockedWord(t, w)) hits.push(w);
  }
  return { blocked: hits.length > 0, hits };
}
