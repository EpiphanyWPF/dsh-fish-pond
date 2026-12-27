import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// Build dependencies are installed in a temporary directory, outside the plugin package.
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const deps = path.join(os.tmpdir(), 'dsh-fish-pond-promo-deps', 'node_modules');
const require = createRequire(path.join(deps, '_promo-entry.cjs'));
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const outDir = path.join(project, 'promo');
const output = path.join(outDir, 'dsh-fish-pond-promo.mp4');
const wav = path.join(outDir, '.promo-score.wav');
const W = 1280, H = 720, FPS = 24, DURATION = 27;
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const ease = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
const fade = (t, start, end) => ease((t - start) / .65) * (1 - ease((t - end) / .65));
const tx = (x, y, content, size, color = '#f3f6ef', weight = 500, opacity = 1, anchor = 'start', spacing = 0) =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-size="${size}" font-weight="${weight}" letter-spacing="${spacing}" fill="${color}" opacity="${opacity}">${esc(content)}</text>`;

function sceneMarkup(t) {
  const a = fade(t, 0, 4.5), b = fade(t, 4.2, 9), c = fade(t, 8.7, 13.5), d = fade(t, 13.2, 18), e = fade(t, 17.7, 22.2), f = ease((t - 21.8) / .8);
  const wave = Array.from({ length: 7 }, (_, i) => {
    const y = 450 + i * 43 + Math.sin(t * 1.25 + i * .7) * 7;
    return `<path d="M-20 ${y} C220 ${y - 20},420 ${y + 18},650 ${y} S1040 ${y - 20},1310 ${y}" fill="none" stroke="#55c8bd" stroke-opacity="${.14 - i * .012}" stroke-width="2"/>`;
  }).join('');
  const cx = 650 + Math.sin(t * .62) * 165, cy = 394 + Math.cos(t * .81) * 36;
  const fish = `<g transform="translate(${cx} ${cy}) rotate(${Math.sin(t * .62) * 10})" opacity="${Math.max(a,b,c,d,e,f)}">
    <ellipse rx="92" ry="48" fill="#e8eee6"/><path d="M-84 0 Q-145 -52 -175 -33 Q-160 -3 -180 26 Q-143 44 -84 9Z" fill="#e8eee6"/>
    <path d="M-39 -43 C-22 -10 -25 12 -42 43 M13 -46 C-4 -16 0 17 20 46 M57 -33 C43 -10 44 12 61 32" fill="none" stroke="#e17c61" stroke-width="13"/>
    <circle cx="67" cy="-10" r="4" fill="#142a35"/><path d="M79 12 q11 5 18 0" fill="none" stroke="#142a35" stroke-width="3" stroke-linecap="round"/>
  </g>`;
  const rings = Array.from({ length: 5 }, (_, i) => `<ellipse cx="640" cy="431" rx="${120 + i * 57 + (t * 10 % 35)}" ry="${16 + i * 5}" fill="none" stroke="#79d4c5" stroke-opacity="${.18 - i * .025}" stroke-width="1.5"/>`).join('');
  const nodes = [
    [878,278,'安心','#82d7c6'],[1000,344,'偏好','#e99b7a'],[906,422,'决定','#9eafe6'],[1064,455,'经历','#e4c878'],[1040,238,'线索','#83c7dc'],
  ].map(([x,y,l,col],i)=>`<g><circle cx="${x}" cy="${y}" r="${11 + 2*Math.sin(t*2+i)}" fill="${col}" opacity=".95"/><circle cx="${x}" cy="${y}" r="24" fill="none" stroke="${col}" stroke-opacity=".28"/>${tx(x,y+43,l,17,'#c6d9d5',500,.92,'middle')}</g>`).join('');
  const card = (x,y,w,h,tag,title,body,delay=0) => {const p=ease((t-9.05-delay)/.55);return `<g transform="translate(${x} ${y+22*(1-p)})" opacity="${c*p}"><rect width="${w}" height="${h}" rx="18" fill="#173440" stroke="#6cbeb1" stroke-opacity=".28"/><rect x="20" y="18" width="58" height="5" rx="2.5" fill="#e68a6e"/><text x="20" y="53" fill="#82d7c6" font-family="Microsoft YaHei,sans-serif" font-size="14">${tag}</text><text x="20" y="88" fill="#f1f4ee" font-family="Microsoft YaHei,sans-serif" font-size="22" font-weight="600">${title}</text><text x="20" y="119" fill="#a9c0c1" font-family="Microsoft YaHei,sans-serif" font-size="15">${body}</text></g>`;};
  const timeline = [0,1,2,3].map(i=>{const x=700+i*112;return `<circle cx="${x}" cy="410" r="${12+3*Math.sin(t*2-i)}" fill="${i===3?'#e68a6e':'#75cbbb'}"/><text x="${x}" y="452" text-anchor="middle" fill="#a9c0c1" font-size="15" font-family="Microsoft YaHei,sans-serif">${['记住','关联','醒来','接续'][i]}</text>`}).join('');
  const headline = (content, opacity) => tx(92, 185, content, 52, '#f5f5ed', 650, opacity, 'start', 1);
  const sub = (content, opacity) => tx(96, 235, content, 21, '#9fbabd', 400, opacity);
  let content = '';
  content += `<g opacity="${a}">${rings}${fish}${headline('记忆，不该每次从零开始。',a)}${sub('给陪伴留下一条连续生长的线。',a)}</g>`;
  content += `<g opacity="${b}">${headline('把重要的事，温柔收好。',b)}${sub('偏好、情绪与片段，各自有位置。',b)}${card(96,290,350,164,'长期画像','你喜欢安静的早晨','反复出现的偏好，慢慢沉淀',0)}${card(470,330,350,164,'此刻状态','今天更想慢一点','短期感受，留给下一次对话',.17)}${card(844,290,340,164,'关键判断','留住当时的理由','证据、犹豫与结论都可回看',.34)}${fish}</g>`;
  content += `<g opacity="${c}">${headline('换个说法，也能找到。',c)}${sub('从关键词出发，沿着语义与关联继续追寻。',c)}<path d="M575 400 Q710 235 878 278 M575 400 Q760 425 906 422 M878 278 Q960 280 1000 344 M906 422 Q1005 485 1064 455 M1000 344 Q1030 295 1040 238 M1040 238 Q1115 315 1064 455" fill="none" stroke="#73cbbb" stroke-opacity=".56" stroke-width="2" stroke-dasharray="7 8"/>${nodes}<g transform="translate(95 323)"><rect width="390" height="82" rx="19" fill="#183b46" stroke="#79d4c5" stroke-opacity=".4"/><circle cx="32" cy="40" r="13" fill="none" stroke="#80d5c7" stroke-width="2"/><path d="M42 50l12 12" stroke="#80d5c7" stroke-width="3" stroke-linecap="round"/>${tx(75,50,'那次让我安心的决定',21,'#eaf1eb',450)}</g>${fish}</g>`;
  content += `<g opacity="${d}">${headline('心跳醒来，接住上一刻。',d)}${sub('到点唤醒 · 先读鱼窝 · 安全确认后再继续',d)}<circle cx="899" cy="376" r="140" fill="#102c37" stroke="#5ec2b6" stroke-opacity=".32" stroke-width="2"/><circle cx="899" cy="376" r="104" fill="none" stroke="#75cbbb" stroke-opacity=".17" stroke-dasharray="3 10"/><path d="M779 381h55l20-37 31 71 28-54 20 20h66" fill="none" stroke="#e68a6e" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><text x="899" y="415" text-anchor="middle" fill="#eaf2ec" font-family="Microsoft YaHei,sans-serif" font-size="20">稳定 · 可核对</text><path d="M690 490H1110" stroke="#6aaea8" stroke-opacity=".35" stroke-width="2"/>${timeline}${fish}</g>`;
  content += `<g opacity="${e*(1-f)}">${headline('每一段经历，都有来处。',e*(1-f))}${sub('可查、可续，也能在需要时重新确认。',e*(1-f))}<g opacity="${e}"><rect x="720" y="295" width="410" height="175" rx="24" fill="#173640" stroke="#69bdae" stroke-opacity=".3"/><path d="M760 350h260 M760 383h320 M760 416h205" stroke="#a6c1bd" stroke-opacity=".27" stroke-width="7" stroke-linecap="round"/><circle cx="1084" cy="349" r="25" fill="#e4896d" fill-opacity=".94"/><path d="M1073 350l8 8 15-18" fill="none" stroke="#173640" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>${fish}</g></g>`;
  content += `<g opacity="${f}"><circle cx="640" cy="345" r="176" fill="none" stroke="#65b9ad" stroke-opacity=".13"/><circle cx="640" cy="345" r="128" fill="none" stroke="#65b9ad" stroke-opacity=".2"/>${fish}${tx(640,220,'dsh-fish-pond',25,'#86d2c2',600,f,'middle',3)}${tx(640,280,'让记忆，继续生长。',50,'#f4f4eb',650,f,'middle',2)}${tx(640,322,'一个会记得、会回看、会再醒来的 AI 鱼窝',19,'#a9c0c1',400,f,'middle',1)}<rect x="532" y="473" width="216" height="1.5" fill="#dc8d71" opacity="${f}"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#0b1d29"/><stop offset=".54" stop-color="#102b36"/><stop offset="1" stop-color="#101e2b"/></linearGradient><radialGradient id="glow"><stop stop-color="#246a68" stop-opacity=".48"/><stop offset="1" stop-color="#173640" stop-opacity="0"/></radialGradient><linearGradient id="water" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#225b5a" stop-opacity=".18"/><stop offset="1" stop-color="#0b1d29" stop-opacity="0"/></linearGradient><filter id="blur"><feGaussianBlur stdDeviation="28"/></filter></defs><rect width="1280" height="720" fill="url(#bg)"/><ellipse cx="650" cy="390" rx="540" ry="280" fill="url(#glow)"/><rect y="430" width="1280" height="290" fill="url(#water)"/>${wave}<circle cx="1130" cy="128" r="150" fill="#2f8d83" opacity=".08" filter="url(#blur)"/>${content}${tx(90,670,'FISH POND   /   MEMORY THAT CONTINUES',12,'#709397',500,.62,'start',2)}${tx(1190,670,String(Math.floor(t)).padStart(2,'0'),12,'#709397',500,.62,'end',2)}</svg>`;
}

async function makeScore(file) {
  const rate = 48000, samples = rate * DURATION, bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF',0); bytes.writeUInt32LE(36 + samples*2,4); bytes.write('WAVE',8); bytes.write('fmt ',12); bytes.writeUInt32LE(16,16); bytes.writeUInt16LE(1,20); bytes.writeUInt16LE(1,22); bytes.writeUInt32LE(rate,24); bytes.writeUInt32LE(rate*2,28); bytes.writeUInt16LE(2,32); bytes.writeUInt16LE(16,34); bytes.write('data',36); bytes.writeUInt32LE(samples*2,40);
  const notes = [[110,164.81,220],[98,146.83,196],[130.81,196,261.63],[87.31,130.81,174.61],[110,164.81,220],[123.47,185,246.94]];
  for(let i=0;i<samples;i++){
    const t=i/rate, chord=notes[Math.min(5,Math.floor(t/4.5))];
    const attack=Math.min(1,t/1.5), release=Math.min(1,(DURATION-t)/2.2);
    let v=0;
    for(let j=0;j<chord.length;j++){
      const phase=2*Math.PI*chord[j]*t;
      v += (Math.sin(phase)+.24*Math.sin(phase*2.003)+.08*Math.sin(phase*.5))*(.045/(j+1));
    }
    const pulse=Math.max(0,Math.sin(2*Math.PI*(.24+Math.floor(t/4.5)*.025)*t))**8;
    v=(v*attack*release + pulse*.025*attack*release*Math.sin(2*Math.PI*440*t))*Math.min(1,1.8*attack);
    bytes.writeInt16LE(Math.max(-32767,Math.min(32767,Math.round(v*32767))),44+i*2);
  }
  await fs.promises.writeFile(file,bytes);
}

await fs.promises.mkdir(outDir,{recursive:true});
await makeScore(wav);
const ff=spawn(ffmpegPath,['-y','-hide_banner','-loglevel','error','-f','image2pipe','-vcodec','png','-framerate',String(FPS),'-i','pipe:0','-i',wav,'-c:v','libx264','-preset','slow','-crf','17','-pix_fmt','yuv420p','-c:a','aac','-b:a','160k','-shortest','-movflags','+faststart',output],{stdio:['pipe','ignore','inherit']});
ff.on('error',e=>{throw e;});
for(let i=0;i<FPS*DURATION;i++){
  const svg=Buffer.from(sceneMarkup(i/FPS));
  const png=await sharp(svg).png({compressionLevel:2}).toBuffer();
  if(!ff.stdin.write(png)) await new Promise(resolve=>ff.stdin.once('drain',resolve));
}
ff.stdin.end();
const code=await new Promise((resolve,reject)=>{ff.on('close',resolve);ff.on('error',reject);});
await fs.promises.rm(wav,{force:true});
if(code!==0) throw new Error(`ffmpeg exited with ${code}`);
console.log(JSON.stringify({output,seconds:DURATION,fps:FPS,resolution:`${W}x${H}`,bytes:(await fs.promises.stat(output)).size}));
