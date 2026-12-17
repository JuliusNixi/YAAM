/* Offline integration checks for the real pinned Mermaid library. Uses the
 * real preload with the shared Python renderer only; no user settings, chat
 * files, provider processes or visible windows.
 * Run: node_modules/.bin/electron tests/mermaid-preview.electron.cjs */
const { app, BrowserWindow, ipcMain } = require("electron");
const { renderContentSync } = require("../src/main/content-renderer");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const scratch = fsSync.mkdtempSync(path.join(os.tmpdir(), "YAAM-mermaid-preview-"));
app.setPath("userData", path.join(scratch, "user-data"));
app.setPath("sessionData", path.join(scratch, "session-data"));
app.commandLine.appendSwitch("disable-background-networking");
app.on("window-all-closed", () => {});
let win;

async function evaluate(code) { return win.webContents.executeJavaScript(code); }
async function settled(ids) {
  return evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    const check = () => {
      const figures = ${JSON.stringify(ids)}.map(id => document.getElementById(id));
      if (figures.every(f => f && ['ready', 'error'].includes(f.dataset.mermaidState) && (!f.querySelector('img') || f.querySelector('img').complete))) {
        resolve(figures.map(f => {
          const image = f.querySelector('img');
          const labels = image ? [...new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1)), 'image/svg+xml').querySelectorAll('text')].map(n => n.textContent).join(' ') : '';
          return {state:f.dataset.mermaidState,text:f.textContent,src:image?.src,width:image?.naturalWidth,height:image?.naturalHeight,source:f.dataset.mermaidSource,labels};
        }));
      } else if (Date.now() > deadline) reject(new Error('Preview timeout: ' + document.body.innerText));
      else setTimeout(check, 30);
    };
    check();
  })`);
}

app.whenReady().then(async () => {
  const copied = [];
  ipcMain.on("engine:parse-transcript-sync", (event, source) => {
    event.returnValue = typeof source === "string" && source.startsWith("\u001eYAAM_RENDER:")
      ? renderContentSync(JSON.parse(source.slice("\u001eYAAM_RENDER:".length))) : { chunks: null };
  });
  ipcMain.handle("output:copy-code", (_event, source) => { copied.push(source); return { ok: true }; });
  const script = pathToFileURL(path.resolve(__dirname, "../src/renderer/js/mermaid-preview.js")).href;
  const markdownScript = new URL("markdown.js", script).href;
  const transcriptScript = new URL("llm-output.js", script).href;
  await fs.writeFile(path.join(scratch, "index.html"), `<!doctype html><html><body><main id="chat"></main><main id="workflow"></main><script>function t(key){return key === 'Could not render the diagram.' ? 'Diagramma non valido.' : key}function add(id,source,surface='chat'){const f=document.createElement('figure');f.className='markdown-mermaid-preview';f.id=id;f.dataset.mermaidSource=source;f.innerHTML='<figcaption>Mermaid preview</figcaption><div class="markdown-mermaid-stage"></div>';document.getElementById(surface).append(f);return f}</script><script src="${script}"></script></body></html>`);
  win = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, "../src/main/preload.js"), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: `mermaid-offline-${Date.now()}` } });
  const network = [];
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    if (/^https?:/.test(details.url)) { network.push(details.url); callback({ cancel: true }); }
    else callback({});
  });
  const errors = [];
  win.webContents.on("console-message", (event) => { if (event.level === "error") errors.push(event.message); });
  await win.loadFile(path.join(scratch, "index.html"));
  for (const url of [markdownScript, transcriptScript]) {
    await evaluate(`new Promise((resolve, reject) => { const script=document.createElement('script'); script.src=${JSON.stringify(url)}; script.onload=()=>resolve(true); script.onerror=()=>reject(new Error('Could not load renderer script')); document.head.append(script); })`);
  }
  const source = 'flowchart TD\nStart["Caccia al tesoro"] --> A["Leggi il primo indizio"]\nA --> B{"Hai trovato il posto?"}\nB -->|Sì| C["Premio finale"]\nB -->|No| A';
  await evaluate(`add('flow', ${JSON.stringify(source)}); add('sequence', 'sequenceDiagram\\nAlice->>Bob: Ciao!\\nBob-->>Alice: Risposta', 'workflow')`);
  const [flow, sequence] = await settled(["flow", "sequence"]);
  assert.equal(flow.state, "ready", JSON.stringify({ flow, errors }));
  assert.equal(sequence.state, "ready", JSON.stringify({ sequence, errors }));
  assert.ok(flow.width > 100 && flow.height > 100);
  assert.equal(flow.source, source, "Original source remains exact");
  assert.match(flow.labels.replace(/\s/g, ""), /Cacciaaltesoro/);
  assert.match(sequence.labels, /Ciao!/);
  assert.equal(await evaluate("document.querySelectorAll('main svg,main iframe,main script').length"), 0);
  assert.equal(await evaluate("document.querySelector('.markdown-mermaid-renderer').contentDocument === null"), true);
  process.stdout.write("PASS real Mermaid flowchart and sequence diagram become inert images on both surfaces\n");

  await evaluate(`add('cached', ${JSON.stringify(source)}); add('invalid', 'flowchart TD\\nA[broken'); add('large', 'x'.repeat(100001))`);
  const [cached, invalid, large] = await settled(["cached", "invalid", "large"]);
  assert.equal(cached.src, flow.src, "Identical diagrams reuse the cached render");
  assert.equal(invalid.state, "error");
  assert.match(invalid.text, /Diagramma non valido/);
  assert.equal(large.state, "error");
  process.stdout.write("PASS bounded inputs, localized invalid syntax, and shared result cache\n");

  const attack = '%%{init: {"securityLevel":"loose", "secure":[], "htmlLabels":true, "dompurifyConfig":{"ADD_TAGS":["script"]}}}%%\nflowchart TD\nA["<b>HTML label</b>"] --> B["Fine"]\nclick A "https://example.invalid/leak" "Visit"';
  await evaluate(`add('attack', ${JSON.stringify(attack)}); const race = add('race', 'flowchart TD\\nA[Old] --> B'); YAAMMermaidPreview.scan(race); race.dataset.mermaidSource = 'flowchart TD\\nA[New] --> B'; const removed = add('removed', 'flowchart TD\\nA[Detached] --> B'); YAAMMermaidPreview.scan(removed); removed.remove(); window.removed = removed;`);
  const [attackResult, raceResult] = await settled(["attack", "race"]);
  assert.equal(attackResult.state, "ready", JSON.stringify({ attackResult, errors }));
  assert.doesNotMatch(decodeURIComponent(attackResult.src), /<foreignObject|<script|href="https?:|onclick=/i);
  assert.equal(raceResult.state, "ready");
  assert.match(raceResult.labels, /New/);
  assert.doesNotMatch(raceResult.labels, /Old/);
  assert.equal(await evaluate("window.removed.querySelector('img') === null"), true);
  assert.deepEqual(network, [], "No network requests, even for diagram links");
  process.stdout.write("PASS directive security overrides stay locked, no network, and streaming races stay isolated\n");

  const chartSources = [
    'pie showData\n title Afternoon\n "Lemons" : 42\n "Notebook" : 35\n "Dolphin" : 18',
    'xychart-beta\n title "Lemon weights"\n x-axis ["90-99", "100-109", "110-119", "120-129"]\n y-axis "Frequency" 0 --> 14\n bar [2, 5, 9, 13]',
    'timeline\n title Today\n morning\n : 08:14 coffee\n : 09:02 lost pencil\n afternoon\n : 16:10 notebook: "a busy day"\n evening\n : 19:22 a dolphin jumps',
  ];
  const finalCharts = chartSources.map((code, index) => `## Chart ${index + 1}\n\nDescription ${index + 1}.\n\n\`\`\`mermaid\n${code}\n\`\`\``).join('\n\n') + '\n\nUse `matplotlib` for more charts.';
  const transcript = '<<<YAAM_THINK>>>\nDraft\n\n```mermaid\npie title Draft\n Lemons 35\n```\n\nSave to `.\n<<<END_YAAM_THINK>>>\n\n' + finalCharts;
  for (const surface of ['chat', 'workflow']) {
    const ids = chartSources.map((_, index) => `chart-${surface}-${index}`);
    const state = await evaluate(`(() => {
      const holder=document.createElement('section');holder.id=${JSON.stringify('message-' + surface)};
      holder.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(transcript)});
      document.getElementById(${JSON.stringify(surface)}).append(holder);
      const figures=[...holder.querySelectorAll('.markdown-mermaid-preview')];
      figures.forEach((figure,index)=>{figure.id=${JSON.stringify(ids)}[index]});
      return {count:figures.length,insideThinking:figures.some(figure=>figure.closest('.execution-thinking')),
        headings:[...holder.querySelectorAll('h2')].map(node=>node.textContent),footer:holder.textContent.includes('Use matplotlib for more charts.'),
        exactAnswer:YAAMLlmOutput.answerText(${JSON.stringify(transcript)})===${JSON.stringify(finalCharts)}};
    })()`);
    assert.deepEqual(state, { count: 3, insideThinking: false, headings: ['Chart 1', 'Chart 2', 'Chart 3'], footer: true, exactAnswer: true });
    const charts = await settled(ids);
    for (let index = 0; index < charts.length; index++) {
      const chart = charts[index];
      assert.equal(chart.state, 'ready', `${surface} chart ${index + 1}`);
      assert.ok(chart.width > 100 && chart.height > 100);
      assert.equal(chart.source, chartSources[index]);
    }
    assert.match(charts[0].labels, /Lemons/);
    assert.match(charts[1].labels, /Lemon weights/);
    for (const label of ['08:14 coffee', '09:02 lost pencil', '16:10 notebook', 'a busy day', '19:22 a dolphin jumps']) {
      assert.ok(charts[2].labels.replace(/\s/g, '').includes(label.replace(/\s/g, '')), `${label}: ${charts[2].labels}`);
    }
    await evaluate(`for(const id of ${JSON.stringify(ids)}) document.getElementById(id).nextElementSibling.querySelector('.markdown-code-copy').click();`);
    const deadline = Date.now() + 5000;
    while (copied.length < chartSources.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(copied.splice(0), chartSources);
  }
  assert.deepEqual(network, []);
  process.stdout.write('PASS incomplete Grok inline thought: pie, histogram and timeline render outside reasoning with complete text and exact code copy on both surfaces\n');
  await fs.writeFile(path.join(scratch, "flow.svg"), decodeURIComponent(flow.src.slice(flow.src.indexOf(",") + 1)));
  win.destroy();
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(0);
}).catch(async (error) => {
  process.stderr.write(`${error.stack || error}\n`);
  if (win && !win.isDestroyed()) win.destroy();
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  app.exit(1);
});
