import fs from 'node:fs';
import { connectObsidian, sleep } from './bench_lib.mjs';

const OUT = process.argv[2] ?? 'C:/Users/aleks/AppData/Local/Temp/opencode/stage1_fe.json';
const folders = [
  'md-150',
  'md-200',
  'md-300',
  'md-399',
  'md-400',
  'md-401',
  'md-1000',
  'md-5000',
  'img-small-200',
  'img-large-200',
  'img-1000',
  'video-small-150',
  'video-small-300',
  'archive-cbz-200',
  'archive-cbr-200',
  'mixed-200',
  'mixed-1000',
  'mixed-5000',
];

const o = await connectObsidian();
const loadedPlugins = await o.evalPage(`JSON.stringify(Object.keys(app.plugins.plugins))`);
if (loadedPlugins !== '[]') throw new Error('Expected plugin to be unloaded for safe-mode: ' + loadedPlugins);

await o.evalPage(`(async()=>{
  const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
  app.workspace.leftSplit.expand();
  await sl(1000);
  const root=document.querySelector('.workspace-leaf-content[data-type="file-explorer"]');
  const titles=[...root.querySelectorAll('.nav-folder-title')];
  for(const el of titles){
    const p=el.dataset.path;
    if(p && p.startsWith('_bench/') && !el.parentElement.classList.contains('is-collapsed')) el.click();
  }
  await sl(800);
  globalThis.__benchLongTasks=[];
  if(!globalThis.__benchLT){
    globalThis.__benchLT=new PerformanceObserver((list)=>{
      for(const e of list.getEntries()) globalThis.__benchLongTasks.push({start:e.startTime,duration:e.duration});
    });
    try{ globalThis.__benchLT.observe({entryTypes:['longtask']}); }catch(e){}
  }
  return {root:!!root, titles:titles.length};
})()`);

const results = {
  meta: {
    startedAt: new Date().toISOString(),
    obsidian: await o.evalPage(`require('electron').ipcRenderer.sendSync ? '1' : '1'`),
  },
  results: {},
};

// idle baseline
{
  const b = await o.sampleSnapshot();
  const ltBefore = await o.evalPage(`globalThis.__benchLongTasks.length`);
  await sleep(3000);
  const a = await o.sampleSnapshot();
  const ltAfter = await o.evalPage(`globalThis.__benchLongTasks.length`);
  results.idle3s = { ...o.diffSnapshots(b, a), longTasks: ltAfter - ltBefore };
}

for (const folder of folders) {
  // ensure collapsed
  await o.evalPage(`(async()=>{
    const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
    const el=document.querySelector('.nav-folder-title[data-path="_bench/${folder}"]');
    if(el && el.parentElement && !el.parentElement.classList.contains('is-collapsed')){ el.click(); await sl(400); }
    return true;
  })()`);
  await sleep(300);
  const b = await o.sampleSnapshot();
  const page = await o.evalPage(`(async()=>{
    const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
    const root=document.querySelector('.workspace-leaf-content[data-type="file-explorer"]');
    const el=root.querySelector('.nav-folder-title[data-path="_bench/${folder}"]');
    if(!el) return {error:'folder not found'};
    globalThis.__benchLongTasks=[];
    const nav=root.querySelector('.nav-files-container');
    const before={scrollH:nav?.scrollHeight, files:root.querySelectorAll('.nav-file-title').length, nodes:root.querySelectorAll('*').length};
    const t0=performance.now();
    el.click();
    // wait until folder expanded and layout settles for 3 raf frames
    const deadline=t0+5000;
    let stable=0; let lastH=nav?.scrollHeight ?? 0;
    while(performance.now()<deadline){
      await new Promise(requestAnimationFrame);
      const h=nav?.scrollHeight ?? 0;
      if(h===lastH) stable++; else { stable=0; lastH=h; }
      if(stable>=3 && !el.closest('.nav-folder').classList.contains('is-collapsed')) break;
    }
    const renderMs=performance.now()-t0;
    await sl(1500);
    const cont=el.closest('.nav-folder');
    return {
      renderMs,
      collapsed: cont.classList.contains('is-collapsed'),
      scrollHeight: nav?.scrollHeight ?? null,
      before,
      filesInDom: root.querySelectorAll('.nav-file-title').length,
      foldersInDom: root.querySelectorAll('.nav-folder-title').length,
      nodesInDom: root.querySelectorAll('*').length,
      folderTextLen: cont.innerText.length,
      longTasks: globalThis.__benchLongTasks.slice(),
      longTaskTotalMs: globalThis.__benchLongTasks.reduce((s,t)=>s+t.duration,0),
      longTaskMaxMs: Math.max(0,...globalThis.__benchLongTasks.map(t=>t.duration)),
    };
  })()`);
  await sleep(1000);
  const a = await o.sampleSnapshot();
  results.results[folder] = {
    page,
    ...o.diffSnapshots(b, a),
  };
  console.log(folder, 'renderMs=' + (page.renderMs ?? 'ERR').toFixed?.(1), 'nodes=' + page.nodesInDom, 'filesDom=' + page.filesInDom, 'rendererCPU=' + (results.results[folder].cpuSecondsByProcess['renderer:9136'] ?? 0).toFixed(3));
  // collapse again
  await o.evalPage(`(async()=>{
    const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
    const el=document.querySelector('.nav-folder-title[data-path="_bench/${folder}"]');
    if(el && el.parentElement && !el.parentElement.classList.contains('is-collapsed')){ el.click(); await sl(300); }
    return true;
  })()`);
  await sleep(300);
}

fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log('wrote', OUT);
process.exit(0);
