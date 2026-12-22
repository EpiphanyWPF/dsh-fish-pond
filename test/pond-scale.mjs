import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'pond-scale-'));
process.env.DSH_HOME=path.join(tmp,'home');
const cwd=path.join(tmp,'ws');
const root=path.join(cwd,'dafeiyu');
const count=3000;
const {sessionsDirName}=await import('../lib/util.js');
const dirName=sessionsDirName(cwd);
const dir=path.join(process.env.DSH_HOME,'sessions',dirName);
try {
  fs.mkdirSync(root,{recursive:true});
  const fish={name:'验收',pondId:'pond-scale',pondRoot:root,presetId:'fish-pond',dataDir:'dafeiyu'};
  fs.writeFileSync(path.join(root,'fish.json'),JSON.stringify(fish));
  const sessions={};
  const now=Date.now();
  for(let i=0;i<count;i++){
    const id='session-'+i;
    const sub=path.join(dir,id);
    fs.mkdirSync(sub,{recursive:true});
    const f=path.join(sub,'session.v4.jsonl');
    const scheduled=i!==0;
    const time=now-(count-i)*1000;
    const data={source:{kind:scheduled?'schedule':'user'},content:[{type:'text',text:scheduled?'[SCHEDULE REMINDER]\n【鱼塘心跳】':'最后一次真人聊天'}]};
    fs.writeFileSync(f,[{type:'session',id,agentPreset:'fish-pond'},{type:'user/message',time,data}].map(m=>JSON.stringify(m)).join('\n'));
    fs.utimesSync(f,time/1000,time/1000);
    sessions[dirName.toLowerCase()+'/'+i]={rootKey:process.platform==='win32'?root.toLowerCase():root,pondId:fish.pondId,presetId:'fish-pond',dataDir:fish.dataDir};
  }
  const claims=path.join(dir,'../.fish-pond-claims.json');
  fs.writeFileSync(claims,JSON.stringify({version:1,sessions}));
  const mtime=fs.statSync(claims).mtimeMs;
  for(const src of [...process.argv.slice(2),'.']){
    const {recentChat}=await import(pathToFileURL(path.resolve(src,'lib/chat-memory.js')));
    const times=[];
    let result;
    for(let i=0;i<6;i++) {
      const start=performance.now();
      result=recentChat(root,cwd);
      times.push(Math.round(performance.now()-start));
    }
    const cold=times.shift();
    const sorted=times.slice().sort((a,b)=>a-b);
    console.log(JSON.stringify({src,count,cold,hot:times,p50:sorted[2],max:sorted.at(-1),last:result.lastUser,scanned:result.sessionCount,claimsUnchanged:fs.statSync(claims).mtimeMs===mtime}));
    if(src==='.') {
      assert.equal(result.lastUser,'最后一次真人聊天');
      assert.equal(fs.statSync(claims).mtimeMs,mtime);
    }
  }
} finally {
  fs.rmSync(tmp,{recursive:true,force:true});
}
