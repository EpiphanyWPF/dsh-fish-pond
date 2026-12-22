// Real files and Node processes. The schedule adapter only injects host faults.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const source = path.resolve(process.argv[2] || '.');
const lib = name => import(pathToFileURL(path.join(source, 'lib', name + '.js')));
const { initFish, syncWakeSchedule } = await lib('init');
const { withPondLock, pondLockFile, acquirePondLock } = await lib('lock');
const { sessionsDirName, writeTextAtomic } = await lib('util');
const { importSessions } = await lib('import');
const { commitRecords } = await lib('commit');
const { registerFishTools } = await lib('tools');
const { createSessionScope, claimsFilePath } = await lib('pond-scope');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pond-rc-'));
process.env.DSH_HOME = path.join(tmp, 'home');
const read = f => fs.readFileSync(f, 'utf8');
const json = f => JSON.parse(read(f));
function put(f, text) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
const fails = [];
function check(name, passed, details = '') {
  console.log(passed ? 'PASS' : 'FAIL', name, details);
  if (!passed) fails.push(name);
}
function row(text, n = 0) {
  return { type: 'user/message', time: 1797800000000 + n * 60000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } };
}
function session(ws, id, rows) {
  const file = path.join(process.env.DSH_HOME, 'sessions', sessionsDirName(ws), 'session-' + id, 'session.v4.jsonl');
  put(file, [{ type: 'session', id: 'session-' + id, agentPreset: 'fish-pond' }, ...rows].map(v => JSON.stringify(v)).join('\n') + '\n');
  return file;
}
function history(name, initial, change, opts = {}) {
  const ws = path.join(tmp, name);
  const root = path.join(ws, 'fish');
  const run = more => importSessions(root, { workspaceCwd: ws, ...more });
  const md = path.join(root, 'memory/imported-sessions.md');
  const manifest = path.join(root, '.imported-sessions.json');
  session(ws, 'source', initial);
  assert.equal(run({maxMessageChars: 20000}).ok, true);
  change({run, ws, manifest, md});
  const old = [read(md), read(manifest)];
  const result = run({force: true, maxMessageChars: 20000, ...opts});
  check(name, !result.ok && read(md) === old[0] && read(manifest) === old[1],
    'force=' + result.ok + ' bytes=' + Buffer.byteLength(old[0]) + '->' + fs.statSync(md).size);
}
try {
  const rows = [row('红石'), row('青石', 1), row('紫石', 2)];
  history('increment-then-force', rows, ({ws,run}) => {session(ws,'source',rows.slice(1));run({});});
  history('same-time-overwrite', rows, ({ws}) => session(ws,'source',[row('替换'), ...rows.slice(1)]));
  history('limit-regression', [row('长'.repeat(5000))], ({ws,run}) => {
    session(ws,'source',[row('长'.repeat(5000)),row('短',1)]);run({});
  }, {maxMessageChars: 1200});
  history('partial-manifest', rows, ({ws,run,manifest}) => {
    const f = session(ws,'lost',[row('账外旧记录')]); run({});
    fs.unlinkSync(f);
    const m = json(manifest); delete m.sessions[sessionsDirName(ws)+'/session-lost']; put(manifest, JSON.stringify(m));
  });
  for (const mode of ['renamed-id', 'legacy-id', 'ordinary', 'partial-list', 'delete-noop', 'lost-schedule', 'timer']) {
    const ws = path.join(tmp, mode), root = path.join(ws, 'fish');
    const {fish} = initFish(root, {name:'鱼',wake_enabled:mode==='timer'});
    const file = path.join(root,'fish.json');
    if (mode==='legacy-id') fish.legacyWakeIds=['known'];
    else if (mode!=='timer') fish.wakeTaskId='known';
    put(file,JSON.stringify(fish));
    let tasks = mode==='timer' ? [] : [{
      id:'known', title:'另一个标题', prompt:'旧任务', kind:'rrule',
      target:{kind:'new',create:{cwd:ws,agentPreset:'fish-pond'}},
    }];
    if(mode==='ordinary') tasks.push({...tasks[0],id:'ordinary',prompt:'核对 〔鱼窝标识：'+fish.pondId+'〕'});
    let later, edits=0;
    const schedule = {
      list:async()=>{
        if (mode==='lost-schedule') fs.rmSync(pondLockFile(root), {force:true});
        return {items:tasks,total:mode==='partial-list'?tasks.length+1:tasks.length};
      },
      edit: async ({id}) => { edits++; if(mode!=='delete-noop') tasks=tasks.filter(t=>t.id!==id); },
      create: async req => {
        later = new Promise(resolve=>setTimeout(()=>{
          try {withPondLock(root,()=>writeTextAtomic(path.join(root,'fresh'),'ok'));resolve(true);}
          catch {resolve(false);}
        },10));
        const task={...req,id:'new',rrule:req.timing.rrule,status:'active'};
        tasks.push(task);return task;
      }
    };
    const {runWithLock}=await lib('lock');
    const lock=acquirePondLock(root);
    let res;
    try {res=await runWithLock(lock,()=>syncWakeSchedule(schedule,{fish,root,workspaceCwd:ws}));}
    catch (e){res={ok:false,code:e.code};}
    finally{lock.release();}
    const pass=mode==='timer'?await later:
      ['lost-schedule','partial-list'].includes(mode)?!res.ok&&!edits:
      mode==='delete-noop'?!res.ok&&json(file).wakePending==='disable':
      mode==='ordinary'?res.ok&&tasks.length===1&&tasks[0].id==='ordinary':res.ok&&tasks.length===0;
    check(mode,pass,'ok='+res.ok+' edits='+edits+' left='+tasks.length);
  }
  // A second real Node process reaps an expired lock, commits and exits.
  // Inject the hand-off after writing a temporary file, before the atomic rename.
  for (const kind of ['commit', 'init', 'import', 'brief']) {
    const ws=path.join(tmp,'lost-'+kind), root=path.join(ws,'pond');
    initFish(root,{name:'原鱼',wake_enabled:false});
    const target=path.join(root, {commit:'memory/long-term.md',init:'fish.json',import:'memory/imported-sessions.md',brief:'brief.md'}[kind]);
    if(kind==='import') session(ws,'lost',[row('不能覆盖接管者')]);
    const original=fs.writeFileSync;
    let switched=false, error;
    const { buildBrief }=await lib('brief');
    fs.writeFileSync=function(file,...args) {
      const result=original(file,...args);
      if (!switched && String(file).startsWith(target+'.') && String(file).endsWith('.tmp')) {
        switched=true;
        const script=`
          import fs from 'node:fs';
          import {withPondLock} from ${JSON.stringify(pathToFileURL(path.join(source,'lib/lock.js')).href)};
          import {recoverPending} from ${JSON.stringify(pathToFileURL(path.join(source,'lib/commit.js')).href)};
          const root=${JSON.stringify(root)};
          withPondLock(root,()=>{
            recoverPending(root);
            fs.writeFileSync(${JSON.stringify(target)}, 'successor');
          }, {timeoutMs:1000,hardStaleMs:1});`;
        const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8'});
        assert.equal(child.status,0,child.stderr);
      }
      return result;
    };
    try {
      if(kind==='commit') commitRecords(root,[{kind:'longterm',action:'insert',section:'我记得的事',body:'原事务',source:'user',evidence:'临时测试'}]);
      if(kind==='import') importSessions(root,{workspaceCwd:ws});
      if(kind==='init') initFish(root,{name:'修改'});
      if(kind==='brief') buildBrief(root);
    } catch (e){error=e;}
    finally {fs.writeFileSync=original;}
    check('handoff-'+kind, switched && error?.code==='LOCK_LOST' && read(target)==='successor',
      'child='+switched+' code='+error?.code+' successor='+ (fs.existsSync(target)&&read(target)==='successor'));
  }
  const ws=path.join(tmp,'multi'), a=path.join(ws,'a'), b=path.join(ws,'b');
  const fishA=initFish(a,{name:'甲',wake_enabled:false},{dataDir:'a'}).fish;
  const fishB=initFish(b,{name:'乙',wake_enabled:false},{dataDir:'b'}).fish;
  const tools=(cwd,dataDir)=>{
    const map=new Map();
    registerFishTools({tools:{register(def){map.set(def.name,def);}},workingDirectory:{ensure:async()=>cwd}}, {dataDir});
    return (tool,id,args={},events=[])=>map.get(tool).execute(args,{agent:{session:{id,snapshotEvents:()=>events}}});
  };
  const brief=path.join(a,'brief.md'), prior=fs.statSync(brief).mtimeMs;
  const text=await tools(ws,'a')('fish_brief','session-unknown');
  check('unclaimed-multi',!text.includes('# brief') && prior===fs.statSync(brief).mtimeMs);
  const scope=createSessionScope({root:a,cwd:ws});
  const decision=scope.decide({wsName:sessionsDirName(ws),dirName:'session-both',headerPreset:'fish-pond',getText:()=>fishA.pondId+' '+fishB.pondId});
  check('two-markers',!decision.include);
  const copyWs=path.join(tmp,'copy'), copy=path.join(copyWs,'a');
  fs.cpSync(a,copy,{recursive:true});
  const copyConfig=path.join(copy,'fish.json');
  put(copyConfig,JSON.stringify({...fishA,wakeTaskId:'original',legacyWakeIds:['old'],wakeReviewIds:['review']}));
  const copied=await tools(copyWs,'a')('fish_brief','session-copy');
  check('copy-before-init',!copied.includes('# brief'));
  await tools(copyWs,'a')('fish_init','session-copy',{name:'副本',wake_enabled:false});
  const reset=json(copyConfig);
  check('copy-reset',reset.pondId!==fishA.pondId && !reset.wakeTaskId && !reset.legacyWakeIds && !reset.wakeReviewIds && json(path.join(a,'fish.json')).pondId===fishA.pondId);
  const ownerWs=path.join(tmp,'owned'), owner=path.join(ownerWs,'a');
  const init=tools(ownerWs,'a');
  await init('fish_init','session-owned',{name:'甲',wake_enabled:false});
  const legacy=path.join(ownerWs,'legacy','fish.json');
  put(legacy,JSON.stringify({name:'旧',custom:'保留'}));
  const before=read(legacy);
  const out=await tools(ownerWs,'legacy')('fish_init','session-owned',{name:'误改'});
  check('legacy-owner',read(legacy)===before&&out.includes('不能初始化'));
  const legacyFish={...json(path.join(owner,'fish.json'))};
  delete legacyFish.pondRoot;
  put(legacy,JSON.stringify(legacyFish));
  const stale=read(legacy);
  await tools(ownerWs,'legacy')('fish_init','session-dup',{name:'误改'});
  check('missing-root-duplicate',read(legacy)===stale);
  const errWs=path.join(tmp,'error'),errRoot=path.join(errWs,'a');
  initFish(errRoot,{name:'未改'});
  const invalid=tools(errWs,'a');
  const priorClaims=read(claimsFilePath());
  await assert.rejects(invalid('fish_init','session-err',{name:'未改',sleep_start:'25:00'}));
  check('invalid-init',read(claimsFilePath())===priorClaims);
  const oldConfig=read(path.join(errRoot,'fish.json'));
  put(claimsFilePath(),JSON.stringify({sessions:{[sessionsDirName(errWs).toLowerCase()+'/err']:null}}));
  await invalid('fish_init','session-err',{name:'不能修改'});
  check('invalid-claim-entry',read(path.join(errRoot,'fish.json'))===oldConfig);
  put(claimsFilePath(),priorClaims);
  const receiptFish={...json(path.join(errRoot,'fish.json')),wakeTaskId:'schedule-test'};
  put(path.join(errRoot,'fish.json'),JSON.stringify(receiptFish));
  const delivered=[{type:'user/message',data:{source:{kind:'schedule'},content:[{
    type:'text',text:'[SCHEDULE REMINDER]\nschedule_id_json: "schedule-test"\noccurrence_at: 2026-12-22T06:26:00.000Z\n〔鱼窝标识：'+receiptFish.pondId+'〕'
  }]}}];
  const first=await invalid('fish_brief','session-first',{},delivered);
  const retry=await invalid('fish_brief','session-first',{},delivered);
  const duplicate=await invalid('fish_brief','session-second',{},delivered);
  check('same-occurrence',first.includes('# brief') && retry.includes('# brief') && duplicate.includes('停止重复执行'));
  const badEvent={type:'user/message',data:{source:{kind:'schedule'},content:[{type:'text',text:'[SCHEDULE REMINDER]\nschedule_id_json: "other"\n〔鱼窝标识：pond-other〕'}]}};
  let refused=false;
  try {await invalid('fish_brief','session-cross',{},[badEvent]);}catch(e){refused=e.message.includes('自动唤醒');}
  check('foreign-wake',refused);
  const malformed=path.join(tmp,'malformed');
  const malformedRoot=path.join(malformed,'fish');
  session(malformed,'good',rows);
  put(session(malformed,'broken',rows),'{bad header\n'+JSON.stringify(row('部分损坏')));
  const forced=importSessions(malformedRoot,{workspaceCwd:malformed,force:true,allowShrink:true});
  check('first-force-bad-header',!forced.ok && !fs.existsSync(path.join(malformedRoot,'memory/imported-sessions.md')));
  const upgradeWs=path.join(tmp,'upgrade');
  const old=path.join(upgradeWs,'fish');
  put(path.join(old,'state.json'),JSON.stringify({name:'老鱼',wakes:42}));
  put(path.join(old,'fish.json'),JSON.stringify({name:'老鱼',custom:'自定义',wakeEnabled:false}));
  put(path.join(old,'persona.md'),'手写人设');
  put(path.join(old,'memory/long-term.md'),'不改旧历史');
  await tools(upgradeWs,'fish')('fish_init','session-upgrade',{name:'老鱼',wake_enabled:false});
  check('upgrade-data',json(path.join(old,'fish.json')).custom==='自定义' && json(path.join(old,'state.json')).wakes===42
    && read(path.join(old,'persona.md'))==='手写人设' && read(path.join(old,'memory/long-term.md'))==='不改旧历史');
  const normal=path.join(tmp,'normal'), normalRoot=path.join(normal,'pond');
  const run=options=>importSessions(normalRoot,{workspaceCwd:normal,...options});
  session(normal,'old',rows);
  assert.ok(run({}).ok);
  const oldText=read(path.join(normalRoot,'memory/imported-sessions.md'));
  session(normal,'old',rows.slice(1));
  assert.ok(run({force:true,allowShrink:true}).ok);
  const backups=path.join(normalRoot,'memory/backups');
  check('explicit-shrink-backup',fs.readdirSync(backups).some(name=>name.endsWith('.md') && read(path.join(backups,name))===oldText)
    && run({force:true}).ok);
  const simpleWs=path.join(tmp,'ordinary-title');
  const simpleRoot=path.join(simpleWs,'fish');
  put(path.join(simpleRoot,'fish.json'),JSON.stringify({name:'阿兰'}));
  const migrated=initFish(simpleRoot,{name:'阿兰',wake_enabled:false});
  let deleted=false;
  const ordinary={id:'ordinary',title:'鱼塘心跳 · 阿兰',prompt:'整理周报',kind:'rrule',
    target:{kind:'new',create:{cwd:simpleWs,agentPreset:'fish-pond'}}};
  const refusal=await syncWakeSchedule({list:async()=>[ordinary],edit:async()=>{deleted=true;}},{
    workspaceCwd:simpleWs,root:simpleRoot,fish:migrated.fish,legacyAdopt:true,legacyName:'阿兰'
  });
  check('ordinary-title',!refusal.ok && !deleted);
} finally {
  fs.rmSync(tmp, {recursive:true,force:true});
}
assert.deepEqual(fails, []);
