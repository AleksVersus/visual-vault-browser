import fs from 'node:fs';
import { connectObsidian, sleep } from './bench_lib.mjs';

const OUT = process.argv[2] ?? 'C:/Users/aleks/AppData/Local/Temp/opencode/stage1_plugin.json';
const MODE = process.argv[3] ?? 'main'; // main | archives

const scenarios = [];
function add(group, folder, flags = {}, repeats = 2, settleMs = 2000) {
  for (let r = 1; r <= repeats; r++) {
    scenarios.push({ group, folder, flags, repeat: r, settleMs });
  }
}

if (MODE === 'main') {
  // --- no tiles: plugin shell + sorting + events only ---
  for (const f of [
    'md-150','md-200','md-300','md-399','md-400','md-401','md-1000','md-5000',
    'img-small-200','img-large-200','img-1000',
    'video-small-150','video-small-300','video-large-200',
    'mixed-200','mixed-1000','mixed-5000',
  ]) add('noTiles', f, { noTiles: true }, 1, 1000);

  // --- H1: md size series, normal vs noTiles already above ---
  for (const f of ['md-150','md-200','md-300','md-399','md-400','md-401','md-1000','md-5000']) {
    add('md-normal', f, {}, 2, 1500);
  }
  // Explicit threshold sensitivity (H1)
  for (const f of ['md-200','md-300','md-399']) add('md-threshold100', f, { virtualizationThreshold: 100 }, 2, 1500);
  add('md-threshold2000', 'md-1000', { virtualizationThreshold: 2000 }, 1, 1500);

  // --- images ---
  for (const f of ['img-small-200','img-large-200','img-1000']) {
    add('img-normal', f, {}, 2, 2000);
    add('img-disabled', f, { disableImages: true }, 2, 2000);
  }
  // mixed also isolates media types, do before archives-only; normal later at end
  // --- videos ---
  for (const f of ['video-small-150','video-small-300','video-large-200']) {
    add('video-normal', f, {}, 2, 2000);
    add('video-disabled', f, { disableVideos: true }, 2, 2000);
  }

  // --- mixed: no tiles / tiles without any media / normal (normal last due to archive queue) ---
  for (const f of ['mixed-200','mixed-1000','mixed-5000']) {
    add('mixed-media-disabled', f, { disableImages: true, disableVideos: true, disableArchives: true }, 2, 2000);
  }
  // --- archives disabled via flag (no archive jobs) ---
  for (const f of ['archive-cbz-200','archive-cbr-200']) {
    add('archive-disabled', f, { disableArchives: true }, 2, 2000);
  }
  // put mixed normal last so archive queue does not hurt other tests
  for (const f of ['mixed-200','mixed-1000','mixed-5000']) {
    add('mixed-normal', f, {}, 1, 2500);
  }
} else if (MODE === 'media') {
  // clean media-disable flags (empty thumb placeholder, no fallback)
  for (const f of ['md-150','md-200','md-300','md-399','md-400','md-401','md-1000','md-5000']) {
    add('noTiles', f, { noTiles: true }, 2, 1000);
  }
  for (const f of ['img-small-200','img-large-200','img-1000']) {
    add('img-normal', f, {}, 2, 2000);
    add('img-disabled', f, { disableImages: true }, 2, 2000);
  }
  for (const f of ['video-small-150','video-small-300','video-large-200']) {
    add('video-normal', f, {}, 2, 2000);
    add('video-disabled', f, { disableVideos: true }, 2, 2000);
  }
  for (const f of ['mixed-200','mixed-1000','mixed-5000']) {
    add('mixed-media-disabled', f, { disableImages: true, disableVideos: true, disableArchives: true }, 2, 2000);
  }
} else if (MODE === 'archives-cbz' || MODE === 'archives-cbr') {
  // Run one archive folder per fresh Obsidian session: disabled first, normal last.
  const f = MODE === 'archives-cbz' ? 'archive-cbz-200' : 'archive-cbr-200';
  add('archive-disabled', f, { disableArchives: true }, 2, 2000);
  add('archive-normal', f, {}, 1, 3000);
} else if (MODE === 'mixed-200' || MODE === 'mixed-1000' || MODE === 'mixed-5000') {
  // One mixed folder per fresh Obsidian session: media-disabled first, normal last.
  add('mixed-media-disabled', MODE, { disableImages: true, disableVideos: true, disableArchives: true }, 2, 2000);
  add('mixed-normal', MODE, {}, 1, 2500);
}

const o = await connectObsidian();

// Ensure plugin loaded, instrumented stats available
await o.evalPage(`(async()=>{
  const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
  await app.plugins.setEnable(true);
  if(!app.plugins.plugins['visual-vault-browser']) await app.plugins.loadPlugin('visual-vault-browser');
  await sl(500);
  if(!globalThis.__benchLT){
    globalThis.__benchLongTasks=[];
    globalThis.__benchLT=new PerformanceObserver((list)=>{
      for(const e of list.getEntries()) globalThis.__benchLongTasks.push({start:e.startTime,duration:e.duration});
    });
    try{ globalThis.__benchLT.observe({entryTypes:['longtask']}); }catch(e){}
  }
  return Object.keys(app.plugins.plugins);
})()`);

const out = {
  meta: {
    startedAt: new Date().toISOString(),
    mode: MODE,
    obsidianVersion: await o.evalPage(`require('electron').ipcRenderer.sendSync ? 'app' : 'app'`),
    appVersion: await o.evalPage(`({v:require('electron').ipcRenderer.sendSync('version')})`).catch(() => null),
    userAgent: await o.evalPage(`navigator.userAgent`),
    inner: await o.evalPage(`({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})`),
  },
  scenarios: [],
};

async function closePluginLeaves() {
  await o.evalPage(`(async()=>{
    const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
    const leaves=app.workspace.getLeavesOfType('visual-vault-browser');
    for(const l of leaves){ try{ l.detach(); }catch(e){} }
    await sl(150);
    return true;
  })()`);
}

// Warm-up one open/close (excluded)
await closePluginLeaves();
await o.evalPage(`(async()=>{
  const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
  globalThis.__vvbBenchFlags={};
  const plugin=app.plugins.plugins['visual-vault-browser'];
  await plugin.openBrowser('_bench/md-150');
  await sl(500);
  for(const l of app.workspace.getLeavesOfType('visual-vault-browser')){ try{l.detach();}catch(e){} }
  await sl(500);
  return true;
})()`);
await sleep(500);

for (const sc of scenarios) {
  await closePluginLeaves();
  await sleep(400);
  // Guard against Electron occluding/minimizing the window and throttling rAF.
  await o.evalPage(`(async()=>{
    if (document.visibilityState !== 'visible') {
      try {
        const w = require('electron').remote.getCurrentWindow();
        w.show(); w.restore(); w.focus();
      } catch (e) {}
      await new Promise(r=>setTimeout(r,500));
    }
    return document.visibilityState;
  })()`);
  const before = await o.sampleSnapshot();
  const pageRes = await o.evalPage(`(async()=>{
    const sl=(ms)=>new Promise(r=>setTimeout(r,ms));
    const flags=${JSON.stringify(sc.flags)};
    globalThis.__vvbBenchFlags=flags;
    globalThis.__vvbBenchStats={renderCalls:0,sortCalls:0,sortMs:0,tileCreateCalls:0};
    globalThis.__benchLongTasks=[];
    const plugin=app.plugins.plugins['visual-vault-browser'];
    const t0=performance.now();
    await plugin.openBrowser('_bench/${sc.folder}');
    const openMs=performance.now()-t0;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const twoRafMs=performance.now()-t0;
    await sl(${sc.settleMs});
    const totalMs=performance.now()-t0;
    const root=document.querySelector('.mfb-root');
    const view=app.workspace.getActiveViewOfType(plugin.constructor) || app.workspace.activeLeaf?.view;
    const tiles=root?.querySelectorAll('.mfb-tile').length ?? -1;
    return {
      openMs,
      twoRafMs,
      totalMs,
      settleMs:${sc.settleMs},
      stats:globalThis.__vvbBenchStats,
      dom:{
        tiles,
        rootNodes:root?.querySelectorAll('*').length ?? -1,
        rootTextLen:root?.innerText?.length ?? -1,
        imgs:root?.querySelectorAll('img').length ?? -1,
        videos:root?.querySelectorAll('video').length ?? -1,
        archives:root?.querySelectorAll('.mfb-archive-mark').length ?? -1,
        fallbacks:root?.querySelectorAll('.mfb-fallback').length ?? -1,
        svgs:root?.querySelectorAll('svg').length ?? -1,
        scrollHeight:root?.querySelector('.mfb-body')?.scrollHeight ?? -1,
        clientHeight:root?.querySelector('.mfb-body')?.clientHeight ?? -1,
      },
      viewType:view?.getViewType?.() ?? null,
      activeTiles:view?.tiles?.size ?? null,
      virtualActive:view?.virtualActive ?? null,
      longTasks:globalThis.__benchLongTasks.slice(),
      longTaskTotalMs:globalThis.__benchLongTasks.reduce((s,t)=>s+t.duration,0),
      longTaskMaxMs:Math.max(0,...globalThis.__benchLongTasks.map(t=>t.duration)),
    };
  })()`);
  const after = await o.sampleSnapshot();
  const row = {
    ...sc,
    page: pageRes,
    ...o.diffSnapshots(before, after),
  };
  out.scenarios.push(row);
  const rkey = Object.keys(row.cpuSecondsByProcess).find(k => k.startsWith('renderer:')) ?? 'renderer';
  console.log(
    sc.group.padEnd(22),
    sc.folder.padEnd(18),
    '#' + sc.repeat,
    'open=' + (pageRes.openMs ?? 0).toFixed(0) + 'ms',
    'tiles=' + pageRes.dom?.tiles,
    'nodes=' + pageRes.dom?.rootNodes,
    'tileCreate=' + pageRes.stats?.tileCreateCalls,
    'sort=' + (pageRes.stats?.sortMs ?? 0).toFixed(1) + 'ms',
    'task=' + (row.perf.TaskDuration ?? 0).toFixed(2) + 's',
    'rendererCPU=' + (row.cpuSecondsByProcess[rkey] ?? 0).toFixed(2) + 's',
    'LT=' + (pageRes.longTasks?.length ?? 0),
  );
  // persist after each scenario in case of interruption
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  await closePluginLeaves();
  await sleep(300);
}

fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log('wrote', OUT);
process.exit(0);
