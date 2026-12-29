export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(url) {
  const ws = new WebSocket(url);
  let seq = 0;
  const waiting = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return {
    ws,
    send(method, params = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

export async function connectObsidian(port = 9222) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pageTarget = targets.find((t) => t.type === 'page' && t.url.includes('index.html')) ?? targets.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('No page target');
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const page = await connect(pageTarget.webSocketDebuggerUrl);
  const browser = await connect(version.webSocketDebuggerUrl);
  await page.send('Performance.enable');

  async function evalPage(expression, timeoutMs = 120000) {
    const timer = sleep(timeoutMs).then(() => {
      throw new Error(`evalPage timeout after ${timeoutMs}ms`);
    });
    const res = await Promise.race([
      page.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      }),
      timer,
    ]);
    if (res.exceptionDetails) {
      throw new Error(`Page exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async function perfMetrics() {
    const res = await page.send('Performance.getMetrics');
    const map = {};
    for (const m of res.metrics) map[m.name] = m.value;
    return map;
  }

  async function procInfo() {
    const res = await browser.send('SystemInfo.getProcessInfo');
    const out = {};
    for (const p of res.processInfo ?? []) {
      out[`${p.type}:${p.id}`] = p.cpuTime;
    }
    return out;
  }

  async function sampleSnapshot() {
    const [perf, proc] = await Promise.all([perfMetrics(), procInfo()]);
    return { perf, proc };
  }

  function diffSnapshots(before, after) {
    const perf = {};
    for (const key of [
      'TaskDuration',
      'ScriptDuration',
      'LayoutDuration',
      'RecalcStyleDuration',
      'LayoutCount',
      'RecalcStyleCount',
      'Nodes',
      'JSHeapUsedSize',
      'Documents',
    ]) {
      perf[key] = (after.perf[key] ?? 0) - (before.perf[key] ?? 0);
    }
    const cpuByProcess = {};
    let totalCpu = 0;
    for (const key of new Set([...Object.keys(before.proc), ...Object.keys(after.proc)])) {
      const delta = (after.proc[key] ?? 0) - (before.proc[key] ?? 0);
      if (Math.abs(delta) > 1e-6) cpuByProcess[key] = delta;
      totalCpu += delta;
    }
    return { perf, cpuSecondsByProcess: cpuByProcess, totalCpuSeconds: totalCpu };
  }

  return { page, browser, evalPage, perfMetrics, procInfo, sampleSnapshot, diffSnapshots };
}
