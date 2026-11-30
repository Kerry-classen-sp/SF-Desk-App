// App Store screenshots of SF Desk, with company and people names blurred:
//   node scripts/app-store-screenshots.mjs [http://localhost:3000]
// Needs SF Desk running and signed in with the Salesforce CLI, and Google Chrome. It opens each tab in headless
// Chrome at the iPad (2752x2064) and Mac (2880x1800) screenshot sizes, blurs every text that isn't SF Desk's own
// wording (account, opportunity, meeting and people names), and saves dist/screenshots/{ipad,mac}/NN-tab.png.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] || 'http://localhost:3000';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'dist/screenshots');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;

const DEVICES = [
  { name: 'ipad', width: 1376, height: 1032 },
  { name: 'mac', width: 1440, height: 900 },
];
const VIEWS = [
  { name: 'deals', run: 'showDashboard()', then: "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Quarter')?.click()" },
  { name: 'calendar', run: 'showCalendar()' },
  { name: 'accounts', run: 'showMain()', then: "document.querySelector('#accounts .acct')?.click()" },
  { name: 'ds-time', run: 'showTime()' },
  { name: 'tes', run: 'showTes()' },
];

// SF Desk's own words: everything in the page's source, plus dates. Text made only of these stays readable.
const source = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const vocab = new Set((source.match(/[A-Za-z][A-Za-z']*/g) || []).map((w) => w.toLowerCase()));
for (const w of 'jan feb mar apr may jun jul aug sep oct nov dec mon tue wed thu fri sat sun am pm mst mdt pst pdt cst cdt est edt'.split(' ')) vocab.add(w);
// Names that appear in the source's comments, and the company itself.
for (const w of ['sailpoint', 'kerry', 'classen', 'kclassen']) vocab.delete(w);

function mask(vocabList) {
  const vocab = new Set(vocabList);
  const blur = (e) => { e.style.filter = 'blur(10px)'; };
  const unknown = (text) => (text.match(/[A-Za-z][A-Za-z'’]*/g) || []).some((w) => !vocab.has(w.toLowerCase().replace(/[’']s$/, '')));
  for (const e of document.querySelectorAll('#who, .acct .n, .acct .m, .group, .ev .s')) blur(e);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const p = n.parentElement;
    if (!p || ['SCRIPT', 'STYLE', 'OPTION'].includes(p.tagName) || !n.textContent.trim() || !unknown(n.textContent)) continue;
    if (p.closest('svg')) { blur(p); continue; }
    const s = document.createElement('span');
    s.textContent = n.textContent;
    blur(s);
    n.replaceWith(s);
  }
  for (const sel of document.querySelectorAll('select')) if (unknown(sel.selectedOptions[0]?.textContent || '')) blur(sel);
  // Field values (phone numbers, websites, revenue) can identify a company even without letters.
  for (const i of document.querySelectorAll('input:not([type=checkbox]):not([type=radio]), textarea')) if (i.value.trim()) blur(i);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sfdesk-shots-'));
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--hide-scrollbars', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  try {
    let target;
    for (let i = 0; i < 50 && !target; i++) {
      await sleep(200);
      target = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
    }
    if (!target) throw new Error('Chrome did not start.');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0, inflight = 0, lastNet = Date.now();
    const waiting = new Map();
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
      // An alert or confirm would block the page: dismiss it.
      if (msg.method === 'Page.javascriptDialogOpening') ws.send(JSON.stringify({ id: ++id, method: 'Page.handleJavaScriptDialog', params: { accept: false } }));
      if (msg.method === 'Network.requestWillBeSent') { inflight++; lastNet = Date.now(); }
      if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') { inflight = Math.max(0, inflight - 1); lastNet = Date.now(); }
    };
    const send = (method, params = {}) => new Promise((r, j) => {
      const n = ++id;
      const timer = setTimeout(() => { waiting.delete(n); j(new Error(`${method} timed out`)); }, 90000);
      waiting.set(n, (msg) => { clearTimeout(timer); msg.error ? j(new Error(`${method}: ${msg.error.message}`)) : r(msg.result); });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    // Long-lived requests (event streams) keep inflight above 0, so after 45 seconds it goes ahead anyway.
    const settle = async () => {
      const start = Date.now();
      while (Date.now() - start < 45000) {
        await sleep(300);
        const loading = await evaluate("[...document.querySelectorAll('.empty, .loading')].some((e) => /Loading/.test(e.textContent))");
        if (!loading && (!inflight || Date.now() - start > 15000) && Date.now() - lastNet > 2000) return;
      }
    };
    await send('Network.enable');
    await send('Page.enable');

    for (const d of DEVICES) {
      fs.mkdirSync(path.join(OUT, d.name), { recursive: true });
      await send('Emulation.setDeviceMetricsOverride', { width: d.width, height: d.height, deviceScaleFactor: 2, mobile: false });
      console.log(`${d.name}: signing in...`);
      await send('Page.navigate', { url: `${BASE}/login` });
      await settle();
      const me = await evaluate("fetch('/api/me').then((r) => r.json())");
      if (!me.connected) throw new Error('SF Desk is not connected to Salesforce. Open it and connect first.');
      for (const [i, v] of VIEWS.entries()) {
        console.log(`${d.name}: ${v.name}...`);
        await evaluate(v.run);
        await settle();
        if (v.then) { await evaluate(v.then); await settle(); }
        await evaluate(`(${mask})(${JSON.stringify([...vocab])})`);
        await sleep(300);
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        const file = path.join(OUT, d.name, `${String(i + 1).padStart(2, '0')}-${v.name}.png`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        console.log(`Saved ${path.relative(ROOT, file)}`);
        await send('Page.navigate', { url: `${BASE}/` });
        await settle();
      }
    }
    ws.close();
  } finally {
    chrome.kill();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
