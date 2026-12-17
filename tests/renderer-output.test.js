const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const context = vm.createContext({ katex: require('../src/renderer/vendor/katex/katex.min.js') });
context.window = context;
const transcriptCache = new Map();
context.YAAMParseTranscript = source => {if (!transcriptCache.has(source)) transcriptCache.set(source, JSON.stringify(require('../src/main/engine').parseTranscript(source).chunks));return transcriptCache.get(source);};
context.YAAMPreviewSvg = source => JSON.stringify(require('../src/main/content-renderer').renderContentSync({op:'svg', source}).value);

for (const file of ['markdown.js', 'llm-output.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'engine/rendering', file), 'utf8'), context, { filename: file });
}
const md = (text) => context.renderMarkdown(text);
const output = (text) => context.formatExecutionHtml(text);
const parse = (text) => JSON.parse(JSON.stringify(context.YAAMLlmOutput.parseTranscript(text)));
const answer = (text) => context.YAAMLlmOutput.answerText(text);
const starts = { think: '<<<YAAM_THINK>>>', tool: '<<<YAAM_TOOL:' };
const endThink = '<<<END_YAAM_THINK>>>';
const endTool = '<<<END_YAAM_TOOL>>>';

test('saved Codex wait copies are hidden while the child report and parent tool result remain', () => {
  const id = '01a1040d-7345-7f02-8ee9-7f07c0f0922b';
  const report = 'Prima: **01:16:03**.\nDopo: **01:17:12**.\n\nAttesa: **60,0019 secondi**.';
  const raw = JSON.stringify({agentsStates: {[id]: {status: 'completed', message: report}}, receiverThreadIds: [id]}, null, 2);
  const source = report + '\n\n' + raw;
  assert.equal(answer(source), report);
  assert.doesNotMatch(output(source), /agentsStates|receiverThreadIds/);
  assert.match(output(source), /60,0019 secondi/);
  const tool = `${starts.tool}Result · wait>>>\n\`\`\`\n${raw}\n\`\`\`\n${endTool}`;
  assert.equal(parse(tool)[0].type, 'tool');
  assert.match(output(tool), /agentsStates/);
});

test('Codex collaboration JSON examples, standalone objects and incomplete copies remain visible', () => {
  const id = '01a1040d-7345-7f02-8ee9-7f07c0f0922b', report = 'Attesa conclusa.';
  const raw = JSON.stringify({agentsStates: {[id]: {status: 'completed', message: report}}, receiverThreadIds: [id]}, null, 2);
  for (const source of [raw, report + '\n\n```json\n' + raw + '\n```', report + '\n\n' + raw.slice(0, -1),
    report + '\n\n' + raw.replace(id, 'different-child')]) assert.equal(answer(source), source.trim());
});

test('legacy explicit Codex answers are cleaned in child seeds, parent prompts and compaction summaries', () => {
  const {seed} = require('../src/renderer/js/chat-subagent-conversation');
  const ctx = require('../src/renderer/js/chat-context');
  const id = '01a1040d-7345-7f02-8ee9-7f07c0f0922b', report = 'Attesa conclusa: 60,0019 secondi.';
  const source = report + '\n\n' + JSON.stringify({agentsStates:{[id]:{status:'completed',message:report}},receiverThreadIds:[id]}, null, 2);
  const item = {id,status:'completed',nativeStatus:'completed',answerText:source,output:source,input:'Attendi 60 secondi.'};
  const messages = [{role:'assistant',content:source,answerText:source,subagents:[item]}];
  const child = seed({id:'parent',provider:'openai',messages:[]}, item, 'fixture-child', answer);
  assert.doesNotMatch(child.messages.at(-1).answerText, /agentsStates|receiverThreadIds/);
  assert.doesNotMatch(ctx.buildPrompt(messages, {text:'Continua.'}, answer), /agentsStates|receiverThreadIds/);
  assert.equal(ctx.collectSubagentSummaries(messages, {answerText:answer})[0].result, report);
  assert.doesNotMatch(JSON.stringify(ctx.buildCompactionPlan(messages, null, answer)), /agentsStates|receiverThreadIds/);
  assert.equal(item.answerText, source);
});

test('pascal Text JSON wrappers unwrap to ordinary markdown messages', () => {
  const source = JSON.stringify({ type: 'Text', text: '**Subagent started**\n\nAll tests passed.' }, null, 2);
  assert.deepEqual(parse(source).map((chunk) => chunk.type), ['md']);
  assert.equal(answer(source), '**Subagent started**\n\nAll tests passed.');
  assert.match(output(source), /<strong>Subagent started<\/strong>/);
  assert.doesNotMatch(output(source), /"type"/);
});

test('all heading levels, strong/emphasis, strike, quotes and rules render as blocks', () => {
  const html = md('# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six\n\n**bold** *em* ~~gone~~\n\n> quote\n\n---');
  for (let level = 1; level <= 6; level++) assert.match(html, new RegExp(`<h${level}>`));
  assert.match(html, /<strong>bold<\/strong> <em>em<\/em> <del>gone<\/del>/);
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.doesNotMatch(html, /<p><(?:h\d|pre|ul|table|blockquote)>/);
});

test('document previews hide complete YAML frontmatter, including multiline metadata and Windows line endings', () => {
  const body = '# Visible body\n\n**Keep this text**\n\n---\n\nFinal paragraph.';
  const header = '---\n# Metadata\ntype: rule\ndescription: |\n  Private description\n  ---\n  Still metadata\ntags:\n  - example\n---\n\n';
  for (const source of [header + body, '\uFEFF' + (header + body).replaceAll('\n', '\r\n'), '\n\n' + header + body,
    '---\ntype: rule\n...\n' + body, '---\n---\n' + body]) {
    assert.equal(context.renderMarkdown(source, { hideFrontmatter: true }), md(body));
  }
  assert.equal(context.renderMarkdown('---\ntype: rule\n---', { hideFrontmatter: true }), '');
  assert.match(md(header + body), /type: rule/, 'chat/default rendering keeps literal metadata');
  assert.match(output(header + body), /type: rule/, 'workflow output rendering is unchanged');
});

test('document frontmatter handling preserves unclosed headers, ordinary rules and examples inside code', () => {
  for (const source of ['---\ntype: rule\n\nKeep the unfinished document.',
    '---\nOrdinary prose.\n---\nMore text.', '# Heading\n\n---\ntype: example\n---',
    'Paragraph\n\n---\n\nAnother paragraph.']) {
    assert.equal(context.renderMarkdown(source, { hideFrontmatter: true }), md(source));
  }
  const code = context.renderMarkdown('```yaml\n---\ntype: rule\n---\n```', { hideFrontmatter: true });
  assert.match(code, /<code class="language-yaml">---\ntype: rule\n---<\/code>/);
});

test('ordered, nested, unordered and task lists keep their hierarchy', () => {
  const html = md('3. Third\n   - Child\n   - Next\n4. Fourth\n\n- [x] Done\n- [ ] Pending');
  assert.match(html, /<ol start="3"><li>Third<ul><li>Child<\/li><li>Next<\/li><\/ul><\/li><li>Fourth<\/li><\/ol>/);
  assert.equal((html.match(/type="checkbox"/g) || []).length, 2);
  assert.match(html, /disabled checked/);
});

test('tables preserve escaped pipes and code, use alignment, and get a scroll wrapper', () => {
  const html = md('| Name | Value |\n| :--- | ---: |\n| a\\|b | `x|y` |\n| bold | **3** |');
  assert.match(html, /class="markdown-table-scroll"><table>/);
  assert.match(html, /<td class="markdown-align-left">a\|b<\/td>/);
  assert.match(html, /<td class="markdown-align-right"><code>x\|y<\/code><\/td>/);
  assert.match(html, /<strong>3<\/strong>/);
});

test('variable-length and tilde fences preserve internal backticks and their language', () => {
  const html = md('````js\nconst x = "```";\n<tag>\n````\n\n~~~python\nprint("ok")\n~~~');
  assert.match(html, /<pre><code class="language-js">const x = &quot;```&quot;;\n&lt;tag&gt;<\/code><\/pre>/);
  assert.match(html, /<pre><code class="language-python">print\(&quot;ok&quot;\)<\/code><\/pre>/);
  assert.match(md('`` `value` ``'), /<code>`value`<\/code>/);
});

test('streaming unfinished fenced code remains escaped code without stray fence syntax', () => {
  const html = md('```html\n<div onclick="bad()">\n**literal**');
  assert.match(html, /<pre><code class="language-html">&lt;div onclick=&quot;bad\(\)&quot;&gt;/);
  assert.doesNotMatch(html, /<strong>|<div onclick|```html/);
});

test('code execution metadata distinguishes complete shell fences without adding execution to the shared renderer', () => {
  for (const language of ['bash', 'sh', 'zsh', 'cmd', 'dos', 'powershell', 'ps1']) {
    const source = '```' + language + '\nprintf "<literal>"\n';
    assert.match(md(source), new RegExp(`data-code-language="${language}" data-code-complete="false"`));
    const complete = md(source + '```');
    assert.match(complete, new RegExp(`data-code-language="${language}" data-code-complete="true"`));
    assert.doesNotMatch(complete, /chat-code-run|onclick=|<script|<literal>/);
    assert.match(output(source + '```'), /data-code-complete="true"/);
  }
  assert.match(md('    printf ok'), /data-code-language="" data-code-complete="false"/);
});

test('links support balanced parentheses and titles; code and escaped markup remain literal', () => {
  const html = md('[**Docs**](https://example.com/a_(b)?x=1&y=2 "Title")\n\n`**raw**` \\*literal\\* snake_case_name');
  assert.match(html, /href="https:\/\/example.com\/a_\(b\)\?x=1&amp;y=2" title="Title" rel="noopener noreferrer"><strong>Docs<\/strong><\/a>/);
  assert.match(html, /<code>\*\*raw\*\*<\/code> \*literal\* snake_case_name/);
});

test('explicit local file links retain escaped targets without browser navigation', () => {
  for (const [source, target] of [
    ['[Immagine](file:///Users/utente/caffè.png)', 'file:///Users/utente/caffè.png'],
    ['[Dati](../files/dati.csv)', '../files/dati.csv'],
    ['[Archivio](/tmp/report.zip)', '/tmp/report.zip']]) {
    const html = md(source);
    assert.ok(html.includes(`data-preview-path="${target}"`));
    assert.doesNotMatch(html, /<a |href=|<iframe|<object/);
  }
  const escaped = md('[File](file:///tmp/a&quot;onclick=&quot;bad.pdf)');
  assert.match(escaped, /data-preview-path="file:\/\/\/tmp\/a&quot;onclick=&quot;bad.pdf"/);
  assert.doesNotMatch(escaped, /"onclick="|<a |href=/);
});

test('explicit document links and citations request inline previews through the shared engine', () => {
  for (const extension of ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'md', 'png', 'svg', 'html', 'mp3', 'pptx', 'zip']) {
    const target = `output/document.${extension}`;
    for (const source of [fileCitation(target), `[Document](${target})`]) {
      const html = md(source);
      assert.match(html, /class="markdown-artifact-preview"/);
      assert.ok(html.includes(`data-preview-path="${target}"`));
      assert.doesNotMatch(html, /data-output-file-action/);
      assert.equal(answer(source), source);
    }
  }
});

test('file links inside sentences keep text and punctuation together without block previews', () => {
  const target = '/project/tests/chat-history-actions.electron.cjs';
  for (const [prefix, suffix] of [['Added ', '.'], ['Aggiunto ', ', con protocolli simulati.'], ['', ' — testo dopo il riferimento.']]) {
    const source = `${prefix}[test](${target})${suffix}`;
    const html = md(source);
    assert.ok(html.startsWith(`<p>${prefix}`));
    assert.ok(html.endsWith(`</span>${suffix}</p>`));
    assert.match(html, /data-output-link="\/project\/tests\/chat-history-actions.electron.cjs"/);
    assert.doesNotMatch(html, /markdown-artifact-preview|<figure|<p>[.,]/);
    assert.equal((html.match(/<p>/g) || []).length, 1);
    assert.equal(output(source), `<div class="markdown-body">${html}</div>`);
    assert.equal(answer(source), source);
  }
});

test('document paths in code, math, escaped syntax and ordinary text remain inert', () => {
  const link = '[Document](sandbox:/Users/utente/file.pdf)';
  const citation = ':codex-file-citation{path="/tmp/file.pdf" purpose="output"}';
  for (const marker of [link, citation]) {
    for (const source of [`\`${marker}\``, `\`\`\`text\nSee ${marker} here\n\`\`\``, `    See ${marker} here`, `\tSee ${marker} here`, `\\(${marker}\\)`, `$$${marker}$$`, `\\${marker}`]) {
      assert.doesNotMatch(md(source), /markdown-artifact-preview|data-output-file-action/, source);
      assert.doesNotMatch(output(source), /markdown-artifact-preview|data-output-file-action/, source);
      assert.equal(answer(source), source.trim());
    }
  }
  for (const source of ['/tmp/file.pdf', 'sandbox:/Users/utente/file.docx', 'output/budget.xlsx', '<<<YAAM_TOOL:read_file>>>\n/tmp/tool.pdf\n<<<END_YAAM_TOOL>>>']) {
    assert.doesNotMatch(output(source), /markdown-artifact-preview|data-output-file-action/);
  }
  for (const source of ['[Doc](https://example.test/a.pdf)', '[Doc](javascript:alert(1))', '[Doc](file://server/a.pdf)', '[Doc](sandbox://server/a.pdf)', '[Doc](//server/a.pdf)', '[Doc](file:///tmp/a.pdf?download=1)', '![Doc](/tmp/a.pdf)']) {
    assert.doesNotMatch(md(source), /markdown-artifact-preview|data-output-file-action/);
  }
});

test('unsupported executable and data links retain only their inert labels', () => {
  for (const target of ['javascript:alert(1)', 'data:text/html,test', 'vbscript:msgbox(1)', 'custom:command']) {
    assert.equal(md(`[**Etichetta**](${target})`), '<p><strong>Etichetta</strong></p>');
  }
  assert.match(md('[Source](https://example.com/report.pdf)'), /<a href="https:\/\/example.com\/report.pdf"/);
  const local = md('![File](file:///tmp/image.png)');
  assert.match(local, /markdown-image-pending/);
  assert.match(local, /data-YAAM-file="\/tmp\/image.png"/);
  assert.doesNotMatch(local, /src=/);
  assert.match(local, /class="markdown-preview-path"><span class="markdown-file-reference"[^>]*><code>\/tmp\/image.png<\/code>/);
  assert.equal(md('`[File](sandbox:/mnt/data/report.pdf)`'), '<p><code>[File](sandbox:/mnt/data/report.pdf)</code></p>');
});

test('complete visualize markers request bounded previews without loading files in the parser', () => {
  const target = '/Users/example/Desktop/testYAAM/output/grafici-casuali.html';
  const source = `Ecco il grafico.\n\nvisualize{"path":"${target}"}\n\n**Fine**`;
  const preview = path => `<figure class="markdown-artifact-preview" data-preview-path="${path}"><figcaption>Preview</figcaption><div class="markdown-artifact-stage"><p class="markdown-preview-status" role="status">Loading...</p></div><div class="markdown-preview-path"><span class="markdown-file-reference" data-output-link="${path}" role="link" tabindex="0" title="Cmd/Ctrl + click to open"><code>${path}</code></span></div></figure>`;
  const expected = `<p>Ecco il grafico.</p>${preview(target)}<p><strong>Fine</strong></p>`;
  assert.equal(md(source), expected);
  assert.equal(output(source), `<div class="markdown-body">${expected}</div>`);
  assert.equal(answer(source), source);
  assert.doesNotMatch(output(source), /|||<iframe|<object|<script|href=/);
  const escapedTarget = '/tmp/<<<YAAM_THINK>>> <img onerror="bad()"> & chart.html';
  const special = `visualize${JSON.stringify({ path: escapedTarget })}`;
  assert.equal(parse(special).length, 1);
  assert.equal(parse(special)[0].type, 'md');
  assert.match(output(special), /&lt;&lt;&lt;YAAM_THINK&gt;&gt;&gt; &lt;img onerror=&quot;bad\(\)&quot;&gt; &amp; chart.html/);
  assert.doesNotMatch(output(special), /execution-thinking|<img|<script/);
  assert.equal(md('visualize{"path":"/tmp/a&amp;b.html"}'), preview('/tmp/a&amp;amp;b.html'));
});

test('visualize markers remain literal in code, math and explicitly escaped text', () => {
  const marker = 'visualize{"path":"/tmp/chart.html"}';
  for (const source of [`\`${marker}\``, `\`\`\`text\n${marker}\n\`\`\``, `    ${marker}`, `\\(${marker}\\)`, `$$${marker}$$`, `\\${marker}`]) {
    assert.doesNotMatch(md(source), /markdown-file-reference/, source);
    assert.doesNotMatch(output(source), /markdown-file-reference/, source);
    assert.equal(answer(source), source.trim());
  }
  assert.match(md(`\`${marker}\``), /<code>visualize\{&quot;path&quot;:&quot;\/tmp\/chart.html&quot;\}<\/code>/);
});

test('partial and malformed visualize markers preserve their escaped text without interpreting their payload', () => {
  const marker = 'visualize{"path":"/tmp/chart.html"}';
  for (let end = 0; end < marker.length; end += 1) {
    assert.doesNotThrow(() => output(marker.slice(0, end)));
    assert.doesNotMatch(output(marker.slice(0, end)), /markdown-file-reference/);
  }
  for (const payload of ['{bad json}', '{}', 'null', '[{"path":"/tmp/chart.html"}]', '{"path":12}', '{"path":"javascript:alert(1)"}', '{"path":"https://example.com/chart.html"}', '{"path":"/tmp/\\nchart.html"}']) {
    const raw = `visualize${payload}`;
    assert.equal(md(raw), `<p>${context.escapeHtml(raw)}</p>`);
    assert.equal(answer(raw), raw);
  }
  const incomplete = 'visualize{"path":"/tmp/<script>bad()</script>**literal**';
  assert.equal(md(incomplete), `<p>${context.escapeHtml(incomplete)}</p>`);
  assert.doesNotMatch(md(incomplete), /<script|<strong|markdown-file-reference/);
});

const fileCitation = target => `:codex-file-citation{path=${JSON.stringify(target)} purpose="output"}`;
const followup = (label, prompt) => `:codex-followup[${label}]{prompt=${JSON.stringify(prompt)}}`;

test('file citation references remain inert until the Python preview request', () => {
  for (const target of ['/tmp/report caffè.xlsx', 'output/report.xlsx', 'file:///tmp/report%20caff%C3%A8.xlsx', 'output/archive.zip']) {
    const source = fileCitation(target), html = md(source);
    assert.match(html, /^<figure class="markdown-artifact-preview"/);
    assert.ok(html.includes(`data-preview-path="${context.escapeHtml(target)}"`));
    assert.doesNotMatch(html, /data-output-file-action|<iframe|<script|<object/);
    assert.equal(output(source), `<div class="markdown-body">${html}</div>`);
    assert.equal(answer(source), source);
  }
});

test('followups render inline escaped labels and preserve quoted prompts without executing actions', () => {
  const prompt = 'Confronta "A" e "B"; percorso C:\\temp\\file.\nPoi {riassumi} caffè ☕ & <script>bad()</script>.';
  const source = followup('Confronta [A e B] <img src=x> **ora**', prompt);
  const html = md(source);
  assert.match(html, /^<p><span class="markdown-followup-wrap"><button type="button" class="markdown-followup"/);
  assert.ok(html.includes(`data-followup-prompt="${context.escapeHtml(prompt)}"`));
  assert.match(html, /title="Use suggestion"><span class="menu-icon-rename" aria-hidden="true"><\/span>Confronta \[A e B\] &lt;img src=x&gt; \*\*ora\*\*<\/button>/);
  assert.match(html, /<span class="markdown-output-action-status" role="status" hidden><\/span><\/span><\/p>$/);
  assert.doesNotMatch(html, /<img|<script|<strong|href=/);
  assert.equal(answer(source), source);
  const group = md(source + ' ' + followup('Riassumi', 'Dammi un riassunto.'));
  assert.equal((group.match(/<p>/g) || []).length, 1);
  assert.equal((group.match(/class="markdown-followup"/g) || []).length, 2);
  const singleQuoted = ":codex-followup[Mostra\\] altro]{prompt='Dimmi \\'ciao\\' e {altro}'}";
  assert.match(md(singleQuoted), /data-followup-prompt="Dimmi &#39;ciao&#39; e \{altro\}"/);
  assert.match(md(singleQuoted), /Mostra\] altro<\/button>/);
  assert.match(md(':codex-followup[Unicode]{prompt="caf\\u00e8"}'), /data-followup-prompt="cafè"/);
});

test('directives in code, math or escaped text stay inert and preserve transcript markers', () => {
  const markers = [fileCitation('/tmp/<<<YAAM_THINK>>>.xlsx'), followup('Suggerimento', '<<<YAAM_TOOL:literal>>>\n<<<END_YAAM_TOOL>>>')];
  for (const marker of markers) {
    for (const source of [`\`${marker}\``, `\`\`\`text\n${marker}\n\`\`\``, `    ${marker}`, `\\(${marker}\\)`, `$$${marker}$$`, `\\${marker}`]) {
      assert.doesNotMatch(md(source), /class="markdown-artifact-preview"|class="markdown-followup"/, source);
      assert.doesNotMatch(output(source), /class="markdown-artifact-preview"|class="markdown-followup"|execution-thinking|execution-tool/, source);
      assert.equal(answer(source), source.trim());
    }
    assert.equal(md('\\' + marker), `<p>${context.escapeHtml(marker)}</p>`);
    assert.match(md('\\\\' + marker), /class="markdown-artifact-preview"|class="markdown-followup"/);
  }
});

test('partial directives remain literal through every stream prefix, including protocol syntax in payloads', () => {
  for (const source of [
    fileCitation('/tmp/<<<YAAM_THINK>>> <tag> **literal**.xlsx'),
    followup('Una [scelta] **letterale**', '<<<YAAM_THINK>>>\n<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:literal>>>'),
  ]) {
    for (let end = 0; end < source.length; end += 1) {
      const partial = source.slice(0, end);
      assert.doesNotMatch(output(partial), /class="markdown-artifact-preview"|class="markdown-followup"|execution-thinking|execution-tool/);
      assert.equal(answer(partial), partial.trim());
      assert.equal(md(partial), partial ? `<p>${context.escapeHtml(partial)}</p>` : '');
    }
    assert.equal(parse(source).length, 1);
    assert.equal(parse(source)[0].type, 'md');
    assert.equal(answer(source), source);
  }
});

test('malformed directive attributes and nonlocal paths remain fully literal', () => {
  const malformed = [
    ':codex-file-citation{}', ':codex-file-citation{path="output/a.xlsx"}',
    ':codex-file-citation{path="output/a.xlsx" purpose="input"}',
    ':codex-file-citation{path="output/a.xlsx" purpose="output" extra="bad"}',
    ':codex-file-citation{path="output/a.xlsx" path="output/b.xlsx" purpose="output"}',
    ':codex-file-citation{path="output/a.xlsx"purpose="output"}',
    ':codex-file-citation{path=output/a.xlsx purpose="output"}',
    ':codex-followup[**Label**]{prompt="one" prompt="two"}',
    ':codex-followup[**Label**]{prompt="one" extra="two"}',
    ':codex-followup[**Label**]{prompt=unquoted}',
    ':codex-followup[**Label**]{prompt="bad\\q"}',
    ':codex-followup[**Label**]{prompt=""}', ':codex-followup[]{prompt="hello"}',
    ':codex-followup[ ]{prompt="hello"}', ':codex-followup[Label]{prompt="   "}',
    ':codex-followup[**Label**]{Prompt="hello"}',
    ...['https://example.test/a.xlsx', 'javascript:alert(1)', 'data:text/plain,file', '//example.test/a.xlsx', '\\\\server\\a.xlsx', 'file://server/a.xlsx', 'file:////server/a.xlsx', 'file:///tmp/a.xlsx?download=1', 'file:///tmp/a.xlsx#part', 'file:///tmp/a%0a.xlsx', 'file:///tmp/%broken.xlsx', '/tmp/a\n.xlsx', ' output/a.xlsx', 'output/', '.', '..'].map(fileCitation),
  ];
  for (const source of malformed) {
    assert.equal(md(source), `<p>${context.escapeHtml(source)}</p>`, source);
    assert.equal(answer(source), source);
  }
});

test('directive source, decoded prompt and label bounds reject oversized payloads without losing text', () => {
  assert.match(md(followup('x'.repeat(2000), 'p'.repeat(8192))), /class="markdown-followup"/);
  const overhead = fileCitation('output/.txt').length;
  const atLimit = fileCitation('output/' + 'a'.repeat(32768 - overhead) + '.txt');
  assert.equal(atLimit.length, 32768);
  assert.match(md(atLimit), /class="markdown-artifact-preview"/);
  for (const source of [fileCitation('output/' + 'a'.repeat(32769 - overhead) + '.txt'), followup('x'.repeat(2001), 'hello'), followup('Label', 'p'.repeat(8193))]) {
    assert.equal(md(source), `<p>${context.escapeHtml(source)}</p>`);
    assert.equal(answer(source), source);
  }
});

test('directive paths, labels, prompts and translated action labels cannot inject HTML', () => {
  context.t = key => `${key} <img onerror="bad()">`;
  try {
    for (const source of [fileCitation('/tmp/a" onmouseover="bad()&.xlsx'), followup('<script>bad()</script>', '" autofocus onfocus="bad()')]) {
      const html = md(source);
      assert.doesNotMatch(html, /<img|<script|" autofocus|" onmouseover=/);
      assert.match(html, /&lt;img onerror=&quot;bad\(\)&quot;&gt;/);
    }
    assert.match(md(fileCitation('/tmp/a&amp;b.xlsx')), /data-preview-path="\/tmp\/a&amp;amp;b.xlsx"/);
  } finally { delete context.t; }
});

test('image URLs and alt/title attributes cannot inject executable HTML', () => {
  const html = md('![a" onerror="alert(1)](https://example.com/pic.png "x")\n\n<img src=x onerror=alert(2)>');
  assert.match(html, /alt="a&quot; onerror=&quot;alert\(1\)"/);
  assert.doesNotMatch(html, /alt="a" onerror=|<img src=x|<script/);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.doesNotMatch(md('[bad](javascript:alert(1)) ![bad](file:///etc/passwd)'), /href=|<img/);
  assert.doesNotMatch(md('![bad](data:image/svg+xml;base64,PHN2Zz4=)'), /<img/);
});

test('generated base64 and HTTPS images render, partial base64 payload is withheld', () => {
  const html = md('![Generated](data:image/png;base64,aGVsbG8=)\n\n![Remote](https://example.com/a_(b).png)');
  assert.equal((html.match(/class="markdown-image"/g) || []).length, 2);
  assert.match(html, /src="data:image\/png;base64,aGVsbG8="/);
  assert.match(html, /src="https:\/\/example.com\/a_\(b\).png"/);
  const partial = md('Image coming\n\n![Generated](data:image/png;base64,aGVsb');
  assert.match(partial, /Image coming/);
  assert.doesNotMatch(partial, /base64|aGVsb|<img/);
});

test('standalone LLM file references use inline previews, and tool logs stay inert', () => {
  const pdf = md('File: `/tmp/report.pdf`');
  assert.match(pdf, /class="markdown-artifact-preview" data-preview-path="\/tmp\/report\.pdf"/);
  assert.match(pdf, /<figcaption>report\.pdf<\/figcaption>/);
  assert.doesNotMatch(pdf, /<iframe|<script/);
  const linked = md('Clip: `file:///tmp/song.wav`');
  assert.match(linked, /data-preview-path="\/tmp\/song\.wav"/);
  assert.match(md('Diagram: `/tmp/flow.mmd`'), /data-preview-path="\/tmp\/flow\.mmd"/);
  assert.match(md('Page: `/tmp/grafico.html`'), /data-preview-path="\/tmp\/grafico\.html"/);
  assert.match(md('image: `/tmp/photo.heic`'), /markdown-image-pending/);
  assert.match(md('image: `/tmp/photo.heic`'), /data-YAAM-file="\/tmp\/photo.heic"/);
  assert.match(md('image: `/tmp/photo.tiff`'), /data-YAAM-file="\/tmp\/photo.tiff"/);
  assert.doesNotMatch(md('See File: `/tmp/report.pdf` later'), /markdown-artifact-preview/);
  assert.doesNotMatch(md('File: `/etc/passwd`'), /markdown-artifact-preview/);
  assert.doesNotMatch(context.YAAMMarkdown.render('File: `/tmp/report.pdf`', { previews: false }), /markdown-artifact-preview/);
  const tool = '<<<YAAM_TOOL:Result · Shell>>>\nFile: `/tmp/secret.pdf`\n<<<END_YAAM_TOOL>>>';
  assert.doesNotMatch(output(tool), /markdown-artifact-preview/);
  assert.match(output('Ho letto il file.\n\nFile: `/tmp/report.pdf`'), /data-preview-path="\/tmp\/report\.pdf"/);
});

test('oversized generated images from disk paths render as pending previews without file:// src', () => {
  const unix = md('![fox](</tmp/fox.jpg> "/tmp/fox.jpg")');
  assert.match(unix, /class="markdown-image markdown-image-pending"/);
  assert.match(unix, /data-YAAM-file="\/tmp\/fox.jpg"/);
  assert.doesNotMatch(unix, /src=/);
  const shorthand = md('image: `/Users/me/.grok/sessions/x/images/1.jpg`');
  assert.match(shorthand, /data-YAAM-file="\/Users\/me\/\.grok\/sessions\/x\/images\/1\.jpg"/);
  assert.match(shorthand, /markdown-image-pending/);
  assert.doesNotMatch(md('image: `/etc/passwd`'), /<img/);
  assert.doesNotMatch(md('See image: `/tmp/fox.jpg` in a sentence'), /<img/);
});

test('generated images keep a local disk path for Show in explorer', () => {
  const unix = md('![Delfino](data:image/png;base64,aGVsbG8= "/Users/me/.grok/sessions/x/images/1.png")');
  assert.match(unix, /data-YAAM-file="\/Users\/me\/\.grok\/sessions\/x\/images\/1\.png"/);
  assert.match(unix, /title="\/Users\/me\/\.grok\/sessions\/x\/images\/1\.png"/);
  const windows = md('![Delfino](data:image/png;base64,aGVsbG8= "C:\\Users\\me\\.codex\\generated_images\\1.png")');
  assert.ok(windows.includes('data-YAAM-file="C:\\Users\\me\\.codex\\generated_images\\1.png"'));
  assert.doesNotMatch(md('![Delfino](data:image/png;base64,aGVsbG8=)'), /data-YAAM-file/);
  assert.doesNotMatch(md('![Delfino](data:image/png;base64,aGVsbG8= "javascript:alert(1)")'), /data-YAAM-file/);
  assert.doesNotMatch(md('![Delfino](data:image/png;base64,aGVsbG8= "images/1.png")'), /data-YAAM-file/);
  const injected = md('![x](data:image/png;base64,aGVsbG8= "/tmp/pic.png&quot; onerror=&quot;alert(1)")');
  assert.match(injected, /data-YAAM-file="\/tmp\/pic.png&quot; onerror=&quot;alert\(1\)"/);
  assert.doesNotMatch(injected, / onerror="alert/);
});

test('inline file images always expose their path using the shared preview footer', () => {
  const sources = [
    ['![Local](</tmp/image with spaces.png>)', '/tmp/image with spaces.png'],
    ['![File URL](file:///tmp/image%20with%20spaces.png)', '/tmp/image with spaces.png'],
    ['image: `/tmp/generated.png`', '/tmp/generated.png'],
    ['![Generated](data:image/png;base64,aGVsbG8= "/tmp/generated.png")', '/tmp/generated.png'],
    ['![Windows](data:image/png;base64,aGVsbG8= "C:\\Users\\me\\image.png")', 'C:\\Users\\me\\image.png'],
    ['![Remote](https://example.test/image.png)', 'https://example.test/image.png'],
  ];
  for (const [source, target] of sources) {
    for (const html of [md(source), output(source)]) {
      assert.match(html, /class="markdown-image-preview"/, source);
      assert.match(html, /class="markdown-preview-path"/, source);
      assert.ok(html.includes(`<code>${context.escapeHtml(target)}</code>`), source);
      assert.equal((html.match(/class="markdown-preview-path"/g) || []).length, 1, source);
    }
  }
  // Byte-only images have no location: never fabricate one or show a data URI.
  assert.doesNotMatch(md('![Embedded](data:image/png;base64,aGVsbG8=)'), /markdown-preview-path/);
  const injected = md('![Generated](data:image/png;base64,aGVsbG8= "/tmp/<script>&amp; image.png")');
  assert.match(injected, /<code>\/tmp\/&lt;script&gt;&amp; image.png<\/code>/);
  assert.doesNotMatch(injected, /<script>/);
  const linked = md('[![Remote](https://example.test/image.png)](https://example.test/page)');
  assert.equal((linked.match(/<a\b/g) || []).length, 1);
  assert.match(linked, /<code>https:\/\/example.test\/image.png<\/code>/);
});

test('KaTeX renders all math delimiters and math fences, including multiline display', () => {
  for (const source of ['$x^2$', '\\(x^2\\)', '$$x^2$$', '\\[x^2\\]', '```latex\nx^2\n```']) {
    assert.match(md(source), /class="katex/);
  }
  const html = md('Before\n\n\\[\n\\frac{1}{2}\n\\]\n\nAfter');
  assert.match(html, /katex-display/);
  assert.doesNotMatch(html, /<p><span class="katex-display"/);
  assert.doesNotMatch(md('Prices $5 and $10; \\$20'), /class="katex/);
  assert.doesNotMatch(md('`$x$`'), /class="katex/);
});

test('math retains its escaped LaTeX source for contextual copying', () => {
  const source = String.raw`\frac{x}{2} + \text{"<&>"}`;
  const html = md(`$${source}$`);
  assert.match(html, /class="markdown-math" data-latex="\\frac\{x\}\{2\} \+ \\text\{&quot;&lt;&amp;&gt;&quot;\}"/);
  assert.doesNotMatch(html, /data-latex="[^"]*"<&>"/);
});

test('KaTeX does not enable trusted HTML or javascript links', () => {
  assert.doesNotMatch(md('$\\href{javascript:alert(1)}{x}$'), /href="javascript:/);
  assert.doesNotMatch(md('$\\htmlClass{bad}{x}$'), /class="bad"/);
  assert.doesNotThrow(() => md('$\\notARealCommand{x}$'));
});

test('canonical transcript shows distinct reasoning, tool/MCP/skill and final answer sections', () => {
  const source = `${starts.think}\nReasoning${endThink}\n\n${starts.tool}mcp__search>>>\n\`query\`\n${endTool}\n\n${starts.tool}Skill: images>>>\n\`details\`\n${endTool}\n\n## Result\n\nDone`;
  const chunks = parse(source);
  assert.deepEqual(chunks.map((item) => item.type), ['thinking', 'tool', 'tool', 'md']);
  assert.equal(chunks[1].title, 'mcp__search');
  assert.equal(chunks[2].title, 'Skill: images');
  assert.equal(answer(source), '## Result\n\nDone');
  const html = output(source);
  assert.match(html, /execution-thinking" open/);
  assert.equal((html.match(/execution-tool/g) || []).length, 2);
  assert.doesNotMatch(html, /&lt;&lt;&lt;YAAM|END_YAAM/);
});

test('legacy record separator and line markers retain compatibility', () => {
  const source = '\x1eYAAM:THINK\nReasoning\n\x1eYAAM:/THINK\n\x1eYAAM:TOOL:read_file\n`path`\n\x1eYAAM:/TOOL\nAnswer';
  assert.deepEqual(parse(source).map((item) => item.type), ['thinking', 'tool', 'md']);
  assert.equal(answer(source), 'Answer');
  assert.equal(answer('YAAM:THINK\nReasoning\nYAAM:/THINK\nAnswer'), 'Answer');
  assert.equal(answer('The name YAAM:THINK is text.'), 'The name YAAM:THINK is text.');
  assert.equal(answer('YAAM:THINKING is an identifier'), 'YAAM:THINKING is an identifier');
});

test('protocol-looking strings inside code/math and escaped markers are preserved literally', () => {
  const source = ['```txt', starts.think, 'text', endThink, '```', '', `\`${starts.tool}literal>>>\``, '', `\\${starts.think}`, '', `\\(${starts.think}\\)`].join('\n');
  assert.deepEqual(parse(source).map((item) => item.type), ['md']);
  assert.equal(answer(source), source);
  assert.doesNotMatch(output(source), /execution-thinking|execution-tool/);
  assert.match(output(source), /&lt;&lt;&lt;YAAM_THINK&gt;&gt;&gt;/);
  assert.deepEqual(parse(`Code: \`${starts.think}`).map((item) => item.type), ['md']);
});

test('tool detail fences containing marker syntax do not terminate the tool', () => {
  const source = `${starts.tool}mcp__read>>>\n\`\`\`\`txt\n\`\`\`\n${endTool}\n${starts.think}\n\`\`\`\`\n${endTool}\nFinal`;
  const chunks = parse(source);
  assert.deepEqual(chunks.map((item) => item.type), ['tool', 'md']);
  assert.match(chunks[0].text, /END_YAAM_TOOL/);
  assert.equal(answer(source), 'Final');
});

test('a truncated reasoning fence cannot swallow a separately fenced final answer', () => {
  for (const fence of ['```', '~~~', '````']) {
    const thought = `Draft\n${fence}svg\n<svg xmlns="http://www.w3.`;
    const final = `Here is the SVG.\n\n${fence}svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>\n${fence}\n\nDone.`;
    const source = `${starts.think}\n${thought}\n${endThink}\n\n${final}`;
    const chunks = parse(source);
    assert.deepEqual(chunks.map(item => item.type), ['thinking', 'md']);
    assert.equal(chunks[0].text.trim(), thought);
    assert.equal(chunks[0].complete, true);
    assert.equal(answer(source), final);
    assert.match(output(source), /<\/details><div class="markdown-body"><p>Here is the SVG\./);
    assert.doesNotMatch(output(source), /END_YAAM_THINK/);
    const finalOpening = source.indexOf(`${fence}svg`, source.indexOf(endThink)) + fence.length + 3;
    for (let end = finalOpening; end <= source.length; end++) {
      const partial = parse(source.slice(0, end));
      assert.deepEqual(partial.map(item => item.type), ['thinking', 'md']);
      assert.equal(partial[0].text.trim(), thought);
      assert.doesNotThrow(() => output(source.slice(0, end)));
    }
  }
});

test('complete literal examples inside reasoning keep their boundaries and source', () => {
  for (const body of [
    `\`\`\`txt\n${endThink}\n\`\`\``,
    `\`\`\`\`txt\n${endThink}\n\`\`\`svg\n<svg/>\n\`\`\`\``,
    `\`\`\`txt\n${endThink}\n\`\`\`svg\n<svg/>\n\`\`\``,
    `$$\n${endThink}\n$$`,
    `\`${endThink}\``,
  ]) {
    const source = `${starts.think}\n${body}\n${endThink}\nFinal`;
    const chunks = parse(source);
    assert.deepEqual(chunks.map(item => item.type), ['thinking', 'md']);
    assert.equal(chunks[0].text.trim(), body);
    assert.equal(answer(source), 'Final');
  }
  const source = `${starts.think}\n\`\`\`txt\n\\${endThink}\n\`\`\`svg\n<svg/>\n\`\`\``;
  assert.deepEqual(parse(source).map(item => item.type), ['thinking']);
});

test('unfinished thought fences cannot absorb later tools, commentary and reasoning sections', () => {
  for (const fence of ['```', '~~~', '````']) {
    for (const commentary of ['', 'I am creating the documents.\n\n']) {
      const thought = `Document draft\n\n${fence}xml\n<?xml version="1.`;
      const toolBody = '```\nCheck document dependencies\n```';
      const source = `${starts.think}\n${thought}\n${endThink}\n\n${commentary}` +
        `${starts.tool}run_terminal_command>>>\n${toolBody}\n${endTool}\n\n` +
        `${starts.think}\nReady to create the files.\n${endThink}\n\n` +
        '## Documents\n\n[Word](/tmp/report.docx) and [PDF](/tmp/report.pdf).';
      const chunks = parse(source);
      assert.deepEqual(chunks.map(item => item.type), ['thinking', ...(commentary ? ['md'] : []), 'tool', 'thinking', 'md']);
      assert.ok(chunks.every(item => item.complete));
      assert.equal(chunks[0].text.trim(), thought);
      assert.equal(chunks.find(item => item.type === 'tool').text.trim(), toolBody);
      assert.equal(answer(source), commentary + '## Documents\n\n[Word](/tmp/report.docx) and [PDF](/tmp/report.pdf).');
      assert.doesNotMatch(output(source), /END_YAAM|&lt;&lt;&lt;YAAM_/);
      assert.equal((output(source).match(/class="markdown-file-reference"/g) || []).length, 2);
      assert.doesNotMatch(output(source), /class="markdown-artifact-preview"/);
      const toolStart = source.indexOf(`${starts.tool}run_terminal_command>>>`) + `${starts.tool}run_terminal_command>>>`.length;
      for (let end = toolStart; end <= source.length; end++) {
        const partial = parse(source.slice(0, end));
        assert.equal(partial[0].text.trim(), thought);
        assert.equal(partial[0].complete, true);
        assert.ok(partial.some(item => item.type === 'tool'));
        assert.doesNotThrow(() => output(source.slice(0, end)));
      }
    }
  }
});

test('an interrupted thought can transition directly to another thought', () => {
  const first = 'Draft\n```xml\n<?xml version="1.';
  const second = 'Continue with a different approach.';
  const source = `${starts.think}\n${first}\n${endThink}\n\n${starts.think}\n${second}\n${endThink}\n\nDone.`;
  assert.deepEqual(parse(source).map(item => [item.type, item.text.trim(), item.complete]), [
    ['thinking', first, true], ['thinking', second, true], ['md', 'Done.', true],
  ]);
});

test('complete thought code examples containing section transitions remain literal', () => {
  for (const marker of [`${starts.tool}literal>>>`, starts.think]) {
    const body = `\`\`\`\`txt\nExample protocol:\n${endThink}\n\n${marker}\n\`\`\`\nLiteral detail\n\`\`\`\`\n`;
    const source = `${starts.think}\n${body}${endThink}\nFinal.`;
    assert.deepEqual(parse(source).map(item => item.type), ['thinking', 'md']);
    assert.equal(parse(source)[0].text, body);
    assert.equal(answer(source), 'Final.');
  }
});

test('inline code keeps soft line breaks but cannot consume later paragraphs', () => {
  assert.equal(md('A `one\ntwo` example.'), '<p>A <code>one two</code> example.</p>');
  assert.equal(md('A ``one `\ntwo`` example.'), '<p>A <code>one ` two</code> example.</p>');
  for (const blank of ['\n\n', '\n \t\n', '\r\n\t\r\n']) {
    const html = md('A `unfinished' + blank + '## A heading\n\nUse `matplotlib` now.');
    assert.match(html, /<p>A `unfinished<\/p><h2>A heading<\/h2>/);
    assert.match(html, /Use <code>matplotlib<\/code> now/);
    assert.doesNotMatch(html, /<code>unfinished/);
  }
});

test('an incomplete inline thought cannot swallow a final chart or its text', () => {
  const chart = '```mermaid\npie showData\n title Afternoon\n "Lemons" : 42\n "Notes" : 35\n```';
  for (const ticks of ['`', '``']) {
    for (const footer of ['Done.', 'Use `matplotlib` to edit it.']) {
      const thought = `Draft chart\n\nSave the file ${ticks}.`;
      const final = `## Pie chart\n\nInvented data.\n\n${chart}\n\n${footer}`;
      const source = `${starts.think}\n${thought}\n${endThink}\n\n${final}`;
      assert.deepEqual(parse(source).map(item => item.type), ['thinking', 'md']);
      assert.equal(parse(source)[0].text.trim(), thought);
      assert.equal(answer(source), final);
      const html = output(source);
      assert.match(html, /<\/details><div class="markdown-body"><h2>Pie chart<\/h2>/);
      assert.equal((html.match(/class="markdown-mermaid-preview"/g) || []).length, 1);
      assert.doesNotMatch(html, /END_YAAM_THINK/);
      for (let end = 0; end <= source.length; end++) assert.doesNotThrow(() => output(source.slice(0, end)));
    }
  }
});

test('valid multiline inline examples keep literal markers protected during streaming', () => {
  const body = `A \`first line\n${endThink}\nlast line\` example.`;
  const prefix = `${starts.think}\n${body}`;
  for (let end = starts.think.length + 1; end <= prefix.length; end++) {
    assert.deepEqual(parse(prefix.slice(0, end)).map(item => item.type), ['thinking']);
  }
  const source = `${prefix}\n${endThink}\n\nFinal.`;
  assert.equal(parse(source)[0].text.trim(), body);
  assert.equal(answer(source), 'Final.');
  assert.match(output(source), /<code>first line &lt;&lt;&lt;END_YAAM_THINK&gt;&gt;&gt; last line<\/code>/);
});

test('reasoning chart drafts keep copyable source while final charts receive previews', () => {
  const draft = '```mermaid\npie title Draft\n Lemons 35\n```';
  const chart = '```mermaid\npie showData\n title Final\n "Lemons" : 42\n```';
  const source = `${starts.think}\n${draft}\n\nSave to \`.\n${endThink}\n\n## Result\n\n${chart}`;
  const html = output(source);
  const [thought, final] = html.split('</details>');
  assert.doesNotMatch(thought, /markdown-mermaid-preview/);
  assert.match(thought, /data-code-language="mermaid"/);
  assert.match(thought, /markdown-code-copy/);
  assert.match(final, /markdown-mermaid-preview/);
  assert.equal((html.match(/class="markdown-mermaid-preview"/g) || []).length, 1);
  assert.match(md(draft), /markdown-mermaid-preview/); // Normal Markdown behavior remains unchanged.
  const nested = `[Draft\n${draft}\n](https://example.test)`;
  assert.doesNotMatch(output(`${starts.think}\n${nested}\n${endThink}\nFinal`), /markdown-mermaid-preview/);
});

test('each prefix of a streamed transcript is renderable; partial markers never flash', () => {
  const source = `${starts.think}\nThinking\n${endThink}\n${starts.tool}mcp__search>>>\n\`query\`\n${endTool}\nAnswer`;
  for (let end = 0; end <= source.length; end += 1) assert.doesNotThrow(() => output(source.slice(0, end)));
  assert.equal(answer('Answer\n<<<END_YAAM_THI'), 'Answer');
  assert.equal(output('<<<YAAM_TOOL:mcp__se'), '');
  assert.equal(parse(`${starts.think}\nPartial`)[0].complete, false);
});

test('malformed historical section transitions preserve later sections', () => {
  const source = `${starts.tool}old>>>\n\`detail\`\n${starts.think}\nThought${endThink}\nAnswer${endTool}`;
  assert.deepEqual(parse(source).map((item) => item.type), ['tool', 'thinking', 'md']);
  assert.equal(answer(source), 'Answer');
});

test('tool titles and translation labels are escaped; renderer does not depend on workflow initialization', () => {
  const html = output(`${starts.tool}<img src=x onerror=alert(1)>>>>\n\`body\`\n${endTool}`);
  assert.match(html, /<summary>&lt;img/);
  assert.doesNotMatch(html, /<summary><img/);
  context.t = () => '<script>bad()</script>';
  assert.doesNotMatch(output(`${starts.think}\nThought${endThink}`), /<script>/);
  delete context.t;
  assert.equal(typeof context.formatExecutionHtml, 'function');
});

test('chat groups consecutive whiteboard snapshots to the last image', () => {
  const png = (payload) => `data:image/png;base64,${payload}`;
  const tool = `${starts.tool}YAAM_whiteboard · YAAM_whiteboard>>>\n\`\`\`\n{"action":"read"}\n\`\`\`\n${endTool}`;
  const source = [
    'Apro la lavagna.',
    tool,
    `![image](${png('aaaa')})`,
    tool,
    `![image](${png('bbbb')})`,
    tool,
    `![image](${png('cccc')})\n\nHo aperto la lavagna.`,
  ].join('\n\n');
  const chat = context.YAAMLlmOutput.formatHtml(source, { groupActivity: true });
  assert.equal((chat.match(/class="markdown-image"/g) || []).length, 1);
  assert.match(chat, /src="data:image\/png;base64,cccc"/);
  assert.doesNotMatch(chat, /base64,aaaa|base64,bbbb/);
  assert.match(chat, /Ho aperto la lavagna/);
  assert.match(chat, /chat-activity/);
  const workflow = context.YAAMLlmOutput.formatHtml(source);
  assert.equal((workflow.match(/class="markdown-image"/g) || []).length, 3);
  const other = context.YAAMLlmOutput.formatHtml(
    `![one](${png('aaaa')})\n\n![two](${png('bbbb')})`,
    { groupActivity: true },
  );
  assert.equal((other.match(/class="markdown-image"/g) || []).length, 2);
  const withPaths = source.replaceAll(/\)\n/g, ' "/tmp/whiteboard.png")\n');
  const withPathHtml = context.YAAMLlmOutput.formatHtml(withPaths, { groupActivity: true });
  assert.equal((withPathHtml.match(/class="markdown-image"/g) || []).length, 1);
  assert.match(withPathHtml, /<code>\/tmp\/whiteboard.png<\/code>/);
});

test('empty historical tool folds explain missing details without inventing results or changing the answer', () => {
  const source = `${starts.tool}Web search>>>\n \n${endTool}\nFinal answer`;
  for (const groupActivity of [false, true]) {
    const html = context.YAAMLlmOutput.formatHtml(source, { groupActivity });
    assert.match(html, /execution-tool-empty/);
    assert.match(html, /The transcript contains no details for this tool call\./);
    assert.doesNotMatch(html, /Waiting for tool details/);
  }
  assert.equal(answer(source), 'Final answer');
  assert.equal(parse(source)[0].text, ' \n');
  const pending = `${starts.tool}Web search>>>\n`;
  assert.match(output(pending), /Waiting for tool details…/);
  assert.doesNotMatch(output(pending + 'Search query: Minecraft'), /execution-tool-empty/);
  context.t = key => key === 'The transcript contains no details for this tool call.'
    ? 'La trascrizione non contiene dettagli per questa chiamata allo strumento. <literal>' : key;
  try {
    const html = output(source);
    assert.match(html, /La trascrizione non contiene dettagli/);
    assert.match(html, /&lt;literal&gt;/);
    assert.doesNotMatch(html, /<literal>/);
  } finally { delete context.t; }
});

test('fences stay inside their list or quote; indented code keeps Markdown literal', () => {
  assert.match(md('- Item\n  ```js\n  let x = 1;\n  ```'), /<ul><li><p>Item<\/p><div class="markdown-code-block" data-code-language="js" data-code-complete="true">.*?<pre><code class="language-js">let x = 1;<\/code><\/pre><\/div><\/li><\/ul>/);
  assert.match(md('> ```js\n> let x = 1;\n> ```'), /^<blockquote><div class="markdown-code-block" data-code-language="js" data-code-complete="true">.*?<pre><code class="language-js">let x = 1;<\/code><\/pre><\/div><\/blockquote>$/);
  assert.match(md('    code $x$\n    **literal**'), /<pre><code>code \$x\$\n\*\*literal\*\*<\/code><\/pre>/);
  const code = `    ${starts.think}\n    Literal marker\n    ${endThink}`;
  assert.deepEqual(parse(code).map((item) => item.type), ['md']);
  assert.doesNotMatch(output(code), /execution-thinking/);
});

test('escaped entities render once and cannot obfuscate dangerous URL schemes', () => {
  assert.equal(md('&lt;b&gt; &amp; &#x3c;i&#x3e;'), '<p>&lt;b&gt; &amp; &lt;i&gt;</p>');
  assert.match(md('[a](https://example.com/?x=1&amp;y=2)'), /href="https:\/\/example.com\/\?x=1&amp;y=2"/);
  assert.doesNotMatch(md('[a](&#106;avascript:alert(1))'), /href=/);
  assert.doesNotMatch(md('[a](https://example.com/&#10;javascript:bad)'), /href=/);
  assert.equal(md('before\\\nafter'), '<p>before<br>after</p>');
});

test('large generated images remain a single image without copying payload into text nodes', () => {
  const payload = 'ABCD'.repeat(20000);
  const html = output(`![Generated](data:image/png;base64,${payload})`);
  assert.equal((html.match(/<img /g) || []).length, 1);
  assert.ok(html.includes(`src="data:image/png;base64,${payload}"`));
  assert.ok(html.length < payload.length + 300);
  assert.equal(output(`![Generated](data:image/png;base64,${payload}`), '');
});

test('oversized data URIs stay out of the DOM and do not swallow later text', () => {
  const payload = 'ABCD'.repeat(40000);
  const html = md(`Intro\n\n![Huge](data:image/png;base64,${payload})\n\nVisible after`);
  assert.match(html, /Intro/);
  assert.match(html, /Visible after/);
  assert.doesNotMatch(html, /<img /);
  assert.match(html, /markdown-image-unavailable/);
});

test('footnotes render numbered references, formatted definitions and unique repeated backlinks', () => {
  const html = md('A note[^one], another[^two], and the first again[^one].\n\n[^one]: **First** definition.\n[^two]: Second definition.');
  assert.equal((html.match(/class="markdown-footnote-ref"/g) || []).length, 3);
  assert.equal((html.match(/class="markdown-footnote-backref"/g) || []).length, 3);
  assert.match(html, /role="doc-noteref">1<\/a>/);
  assert.match(html, /role="doc-noteref">2<\/a>/);
  assert.match(html, /<strong>First<\/strong> definition/);
  assert.match(html, /<section class="markdown-footnotes" role="doc-endnotes" aria-label="Footnotes"><ol>/);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, 5);
  for (const match of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(match[1]));
  assert.doesNotMatch(html, /\[\^one\]|\[\^two\]/);
  const otherIds = [...md('Other[^one].\n\n[^one]: Another message.').matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.ok(otherIds.every(id => !ids.includes(id)));
});

test('multiline footnotes keep paragraphs and code; references inside code or math stay literal', () => {
  const html = md('See[^long]. `[^literal]`\n\n    [^literal]\n\n[^long]: First paragraph.\n\n    Second paragraph with `code`.\n\n    ```js\n    const value = "[^literal]";\n    ```\n\n[^literal]: Must stay unused.');
  assert.match(html, /First paragraph\.<\/p><p>Second paragraph with <code>code<\/code>/);
  assert.match(html, /class="language-js">const value = &quot;\[\^literal\]&quot;;/);
  assert.match(html, /<code>\[\^literal\]<\/code>/);
  assert.equal((html.match(/role="doc-noteref"/g) || []).length, 1);
  assert.doesNotMatch(html, /Must stay unused/);
  assert.doesNotMatch(md('$x^{[^x]}$\n\n[^x]: Unused.'), /markdown-footnote-ref|markdown-footnotes/);
  assert.match(md('Missing[^none].'), /Missing\[\^none\]/);
});

test('footnote definitions in fenced or indented code are not extracted', () => {
  const source = '```text\n[^one]: Literal definition.\n```\n\n    [^two]: Also literal.\n\nReferences[^one][^two].';
  const html = md(source);
  assert.match(html, /\[\^one\]: Literal definition/);
  assert.match(html, /\[\^two\]: Also literal/);
  assert.doesNotMatch(html, /markdown-footnotes|role="doc-noteref"/);
});

test('footnote references inside definitions are finite and preserve all backlinks', () => {
  const html = md('Start[^a].\n\n[^a]: To B[^b] and back to A[^a].\n[^b]: To A[^a].');
  assert.equal((html.match(/class="markdown-footnote-ref"/g) || []).length, 4);
  assert.equal((html.match(/class="markdown-footnote-backref"/g) || []).length, 4);
  assert.equal((html.match(/id="YAAM-footnote-\d+-note-/g) || []).length, 2);
});

test('bare details and summary render a safe disclosure with Markdown and preserve following text', () => {
  const html = md('<details>\n<summary>Scopri **il tesoro**</summary>\n\nUn biscotto e un biglietto.\n\n- Una perla\n- Due monete\n\n</details>\n\nDopo.');
  assert.match(html, /^<details class="markdown-details"><summary>Scopri <strong>il tesoro<\/strong><\/summary><p>Un biscotto/);
  assert.match(html, /<ul><li>Una perla<\/li><li>Due monete<\/li><\/ul><\/details><p>Dopo\.<\/p>$/);
  assert.doesNotMatch(html, /&lt;details|&lt;summary/);
  const inline = md('<details open><summary>Title</summary>**Body**</details> Tail');
  assert.equal(inline, '<details class="markdown-details" open><summary>Title</summary><p><strong>Body</strong></p></details><p> Tail</p>');
});

test('nested, streamed and list-contained disclosures keep their block structure', () => {
  const source = '<details>\n<summary>Outer</summary>\n\n<details open>\n<summary>Inner</summary>\n\nContent[^note].\n\n</details>\n</details>\n\n[^note]: A note.';
  const html = md(source);
  assert.equal((html.match(/<details class="markdown-details"/g) || []).length, 2);
  assert.match(html, /<\/details><\/details><section class="markdown-footnotes"/);
  for (let end = 0; end <= source.length; end += 1) assert.doesNotThrow(() => md(source.slice(0, end)));
  assert.match(md('- Item\n  <details>\n  <summary>More</summary>\n  Text\n  </details>'), /<ul><li><p>Item<\/p><details class="markdown-details"><summary>More<\/summary><p>Text<\/p><\/details><\/li><\/ul>/);
});

test('details never enables arbitrary HTML, attributes or raw code markup', () => {
  const html = md('<details onclick="alert(1)"><summary>Bad</summary><script>alert(2)</script></details>\n\n<details>\n<summary><img src=x onerror=alert(3)> Text</summary>\n\n<iframe src="https://evil.test"></iframe>\n\n</details>');
  assert.doesNotMatch(html, /<details onclick|<script|<img src=x|<iframe/);
  assert.match(html, /&lt;details onclick=/);
  assert.match(html, /<summary>&lt;img src=x onerror=alert\(3\)&gt; Text<\/summary>/);
  assert.match(md('<details><summary onclick="alert(1)">Bad</summary>Body</details>'), /&lt;summary onclick=/);
  assert.doesNotMatch(md('```html\n<details><summary>Literal</summary>Text</details>\n```\n\n`<details>`\n\n\\<details>'), /<details class=/);
});

test('footnote labels and localized accessibility text cannot inject HTML', () => {
  context.t = () => '<img src=x onerror=alert(1)>';
  try {
    const html = md('Safe[^<bad>].\n\n[^<bad>]: <script>alert(1)</script>');
    assert.match(html, /role="doc-noteref">1<\/a>/);
    assert.doesNotMatch(html, /<img|<script|id="[^"]*<bad>/);
    assert.match(html, /aria-label="&lt;img src=x onerror=alert\(1\)&gt;"/);
  } finally { delete context.t; }
});

test('syntax highlighting uses each declared language safely and retains unknown-language source', () => {
  const highlighted = vm.createContext({hljs:require('@highlightjs/cdn-assets/highlight.min.js')});
  vm.runInContext(fs.readFileSync(path.join(root,'engine/rendering/markdown.js'),'utf8'),highlighted);
  const samples = [
    ['java', 'public class Main { String name = "delfino"; }'],
    ['python', 'def hello():\n    print("caffè")'],
    ['javascript', 'const answer = 42; // comment'],
    ['html', '<script>alert("literal")</script>'],
    ['css', 'body { color: red; }'],
    ['sql', 'SELECT name FROM dolphins WHERE id = 1;'],
    ['json', '{"name":"delfino","age":5}'],
    ['yaml', 'name: delfino\nactive: true'],
    ['xml', '<root><name>delfino</name></root>'],
  ];
  for (const [lang, source] of samples) {
    const rendered = highlighted.renderMarkdown('```' + lang + '\n' + source + '\n```');
    assert.match(rendered, /class="hljs-/, lang);
    assert.match(rendered, /class="markdown-code-copy"/, lang);
    assert.doesNotMatch(rendered, /<script>|<root>/);
    const code = rendered.match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)[1].replace(/<[^>]*>/g,'');
    assert.equal(highlighted.decodeMarkdownEntities(code),source,lang);
  }
  const plain = highlighted.renderMarkdown('```unknown\n<script>literal()</script>\n```');
  assert.match(plain,/&lt;script&gt;literal\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(plain,/class="hljs-|<script>/);
});

test('published Mermaid files render the fenced-block figure without a caption and keep the exact source', () => {
  const source = 'flowchart TD\r\n  A["Inizio"] --> B{"Piove?"}\r\n\r\n';
  const html = context.YAAMMarkdown.previewMermaid(source);
  assert.match(html, /^<figure class="markdown-mermaid-preview" data-mermaid-source="flowchart TD\n  A\[&quot;Inizio&quot;\] --&gt; B\{&quot;Piove\?&quot;\}"><div class="markdown-mermaid-stage"><span class="markdown-preview-status" role="status">Loading...<\/span><\/div><\/figure>/);
  assert.doesNotMatch(html, /<figcaption>/);
  assert.match(html, /data-code-language="mermaid"/);
  assert.equal(html.match(/<code class="language-mermaid">([\s\S]*?)<\/code>/)[1], 'flowchart TD\n  A[&quot;Inizio&quot;] --&gt; B{&quot;Piove?&quot;}');
  assert.match(md('```mermaid\nflowchart TD\n A-->B\n```'), /<figcaption>Mermaid preview<\/figcaption>/);
  assert.doesNotMatch(context.YAAMMarkdown.previewMermaid('x'.repeat(100001)), /markdown-mermaid-preview/);
  assert.doesNotMatch(context.YAAMMarkdown.previewMermaid('  \n'), /markdown-mermaid-preview/);
  assert.doesNotMatch(context.YAAMMarkdown.previewMermaid('<script>alert(1)</script>'), /<script>/);
  for (const name of ['flusso.mmd', 'flusso.mermaid']) assert.match(context.YAAMMarkdown.fallbackFile('/tmp/' + name), /data-output-file-action="preview"/);
});
