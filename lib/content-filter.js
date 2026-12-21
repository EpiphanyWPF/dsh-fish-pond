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

export function scanText(text) {
  const t = String(text || '').toLowerCase();
  const hits = [];
  for (const w of BLOCK_WORDS) {
    if (t.includes(w.toLowerCase())) hits.push(w);
  }
  return { blocked: hits.length > 0, hits };
}
