// Representative outputs for all 23 categories in the dolphin conversation.
// Modes describe actual support: passing a source-only case is not a preview.
const fence = (language, source) => `~~~${language}\n${source}\n~~~`;
const java = 'public class Main {\n    public static void main(String[] args) {\n        System.out.println("Ciao, oceano!");\n    }\n}';
// Static reproduction of the boat illustration from the dolphin conversation.
// Keep the fixture self-contained: tests must never read or modify a live chat.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"
     viewBox="0 0 480 320" role="img" aria-labelledby="titolo">
  <title id="titolo">Una barchetta sul mare al tramonto</title>

  <defs>
    <linearGradient id="cielo" x2="0" y2="1">
      <stop offset="0%" stop-color="#845ec2"/>
      <stop offset="100%" stop-color="#ffb997"/>
    </linearGradient>
  </defs>

  <!-- Cielo e sole -->
  <rect width="480" height="320" rx="24" fill="url(#cielo)"/>
  <circle cx="350" cy="145" r="46" fill="#ffe8a3"/>

  <!-- Mare -->
  <path d="M0 200 Q120 180 240 200 T480 200 V296
           Q480 320 456 320 H24 Q0 320 0 296Z"
        fill="#287f9e"/>

  <!-- Barchetta -->
  <path d="M170 222 H300 L276 248 H195Z" fill="#493548"/>
  <path d="M232 118 V222" stroke="#493548" stroke-width="5"/>
  <path d="M224 130 L178 211 H224Z" fill="#fff8ec"/>
  <path d="M240 150 L286 211 H240Z" fill="#ffd166"/>

  <!-- Onde -->
  <g fill="none" stroke="#9de0df" stroke-width="3"
     stroke-linecap="round">
    <path d="M40 240 Q65 250 90 240"/>
    <path d="M325 230 Q350 240 375 230"/>
    <path d="M130 280 Q155 290 180 280"/>
    <path d="M280 275 Q305 285 330 275"/>
  </g>

  <!-- Gabbiano -->
  <path d="M90 90 Q103 76 116 90 Q129 76 142 90"
        fill="none" stroke="#493548" stroke-width="3"
        stroke-linecap="round"/>
</svg>`;
const mermaid = 'flowchart LR\n  A[Prompt] --> B[Modello]\n  B --> C[Risposta]';
const html = '<main><h1>Oceano</h1><button onclick="alert(1)">Saluta</button></main>';
const interactive = '<form><label>Numero <input type="number" value="2"></label><output>4</output></form>\n<script>window.fixtureUnexpectedExecution = true;</script>';
const animation = '@keyframes wave { from { transform: translateX(0); } to { transform: translateX(40px); } }\n.dolphin { animation: wave 2s infinite alternate; }';
const structured = [
  ['json', '{"nome":"delfino","attivo":true,"numero":3}'],
  ['yaml', 'nome: delfino\nattivo: true\nnumero: 3'],
  ['xml', '<animali><delfino nome="Blu"/></animali>'],
  ['csv', 'nome,numero\nDelfino,3'],
  ['tsv', 'nome\tnumero\nDelfino\t3'],
];
const srt = '1\n00:00:01,000 --> 00:00:03,000\nCiao oceano!';
const vtt = 'WEBVTT\n\n00:01.000 --> 00:03.000\nCiao oceano!';

module.exports = [
  { id: 1, name: 'Testo semplice', mode: 'rendered', source: 'Il delfino nuota nel mare. 🐬\nSeconda riga: caffè, più, perché.', text: ['🐬', 'caffè, più, perché.'], counts: { p: 1, br: 1 } },
  { id: 2, name: 'Testi creativi', mode: 'rendered', source: '## Una poesia\n\nNel mare blu\nla luna scende\ne il delfino sorride.\n\n— «Buonanotte», disse il polpo.', text: ['Nel mare blu', '«Buonanotte»'], counts: { h2: 1, br: 2 } },
  { id: 3, name: 'Testi professionali', mode: 'rendered', source: '# Relazione di progetto\n\n**Oggetto:** monitoraggio del mare\n\n- Analisi completata\n- Consegna prevista venerdì', text: ['monitoraggio del mare'], counts: { h1: 1, strong: 1, 'ul > li': 2 } },
  { id: 4, name: 'Traduzioni e riscritture', mode: 'rendered', source: 'Italiano: Ciao, oceano!\nEnglish: Hello, ocean!\nالعربية: مرحبًا بالمحيط\n日本語: こんにちは、海！', text: ['Ciao, oceano!', 'Hello, ocean!', 'مرحبًا بالمحيط', 'こんにちは、海！'], counts: { br: 3 } },
  { id: 5, name: 'Markdown', mode: 'rendered', source: '# Titolo\n\n**Grassetto**, *corsivo*, ***entrambi***, ~~barrato~~ e `codice`.\n\n> Una citazione\n\n- Primo\n  - Annidato\n\n1. Un passo\n2. Due passi\n\n- [x] Fatto\n- [ ] Da fare\n\n---\n\nNota.[^n]\n\n[^n]: Testo della nota.', text: ['Annidato', 'Testo della nota.'], counts: { h1: 1, 'strong em': 1, blockquote: 1, 'ul ul': 1, hr: 1, '.markdown-task': 2, '.markdown-footnotes': 1 } },
  { id: 6, name: 'Formule LaTeX', mode: 'rendered', source: String.raw`Inline: \(\frac{a}{b}+\sqrt{x}\).

$$
\begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}
$$

$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$

$$
\begin{aligned}a+b&=c\\x^2-5x+6&=0\end{aligned}
$$`, text: ['Inline:'], counts: { '.markdown-math': 4, '.katex': 4, '.katex-error': 0, '.katex-fallback': 0 } },
  { id: 7, name: 'Codice', mode: 'rendered', source: fence('java', java), code: [java], counts: { '.markdown-code-copy': 1, '.language-java .hljs-keyword': 5 } },
  { id: 8, name: 'Dati strutturati', mode: 'source-only', source: structured.map(([language, code]) => fence(language, code)).join('\n\n'), code: structured.map(([, code]) => code), counts: { '.markdown-code-block': 5 } },
  { id: 9, name: 'Tabelle', mode: 'rendered', source: '| Oggetto | Quantità | Utilità |\n|:---|---:|:---:|\n| Mappa | 1 | Alta |\n| Conchiglie | 12 | Bassa |\n| Biscotti | 5 | Altissima |', text: ['Conchiglie', 'Altissima'], counts: { table: 1, th: 3, td: 9, '.markdown-align-right': 4 } },
  { id: 10, name: 'Immagini generate o modificate', mode: 'rendered', source: '![PNG]({{png}})\n\n![JPEG]({{jpeg}})\n\n![WebP]({{webp}})', images: 3, counts: { 'img.markdown-image': 3 } },
  { id: 11, name: 'Grafica vettoriale SVG', mode: 'preview+source', source: 'Una barchetta al tramonto ⛵\n\n```svg\n' + svg + '\n```', code: [svg], images: 1, imageDimensions: [480, 320], counts: { '.markdown-svg-preview': 1, 'img.markdown-svg-image': 1, '.markdown-code-block': 1, svg: 0 } },
  { id: 12, name: 'Grafici e visualizzazioni', mode: 'raster-preview', source: '## Rilevamenti\n\n![Grafico dei rilevamenti]({{png}})\n\nIl grafico viene fornito come immagine.', images: 1, text: ['Il grafico viene fornito come immagine.'], counts: { h2: 1, img: 1 } },
  { id: 13, name: 'Diagrammi', mode: 'preview-and-source', source: fence('mermaid', mermaid), code: [mermaid], images: 1, counts: { '.markdown-code-block': 1, '.markdown-mermaid-image': 1, svg: 0 } },
  { id: 14, name: 'Documenti PDF e Word', mode: 'file-preview', source: '[Relazione PDF](sandbox:/mnt/data/relazione.pdf)\n\n[Relazione Word](file:///tmp/relazione.docx)', text: ['Relazione PDF', 'Relazione Word', 'sandbox:/mnt/data/relazione.pdf', 'file:///tmp/relazione.docx'], counts: { '.markdown-artifact-preview': 2, '.markdown-output-file': 0, '.markdown-file-reference': 2, '[data-output-file-action="preview"]': 0, object: 0, iframe: 0, a: 0, img: 0 } },
  { id: 15, name: 'Fogli di calcolo', mode: 'file-reference', source: '[Bilancio Excel](sandbox:/mnt/data/bilancio.xlsx)\n\n| Voce | Valore |\n|---|---:|\n| Entrate | 100 |\n| Uscite | 40 |\n\nFormula: `=SUM(B2:B3)`; file: `/mnt/data/bilancio.xlsx`.', text: ['Bilancio Excel', '=SUM(B2:B3)', '/mnt/data/bilancio.xlsx'], counts: { table: 1, input: 0, img: 0 } },
  { id: 16, name: 'Presentazioni', mode: 'file-reference', source: '# Oceano\n\n## Slide 1 — Introduzione\n\n- Delfini\n- Habitat\n\n---\n\n## Slide 2 — Risultati\n\n[Presentazione](sandbox:/mnt/data/oceano.pptx)\n\nFile: `/mnt/data/oceano.pptx`.', text: ['Slide 1 — Introduzione', 'Slide 2 — Risultati', '/mnt/data/oceano.pptx'], counts: { h2: 2, hr: 1, iframe: 0 } },
  { id: 17, name: 'Contenuti interattivi', mode: 'source-only', source: fence('html', interactive) + '\n\nvisualize{"path":"/tmp/grafici-casuali.html"}', code: [interactive], text: ['/tmp/grafici-casuali.html'], counts: { '.markdown-code-block': 1, '.markdown-file-reference': 1, form: 0, input: 0, output: 0, script: 0, iframe: 0 } },
  { id: 18, name: 'Siti e piccole applicazioni', mode: 'source-only', source: [fence('html', html), fence('css', 'main { color: navy; }'), fence('javascript', 'const greeting = "Ciao, oceano!";')].join('\n\n'), code: [html, 'main { color: navy; }', 'const greeting = "Ciao, oceano!";'], counts: { '.markdown-code-block': 3, main: 0 } },
  { id: 19, name: 'Animazioni tramite codice', mode: 'source-only', source: fence('css', animation), code: [animation], counts: { '.markdown-code-block': 1, '.dolphin': 0 } },
  { id: 20, name: 'Materiale didattico', mode: 'rendered', source: '## Esercizio\n\nQuanto vale $2+2$?\n\n<details>\n<summary>Mostra la soluzione</summary>\n\nLa risposta è **4**.\n\n</details>\n\n- [ ] Ripassare la lezione', text: ['Quanto vale', 'La risposta è'], counts: { '.markdown-math': 1, 'details > summary': 1, '.markdown-task': 1 } },
  { id: 21, name: 'Ricerche documentate', mode: 'rendered', source: '## Una fonte\n\nConsulta [Wikipedia](https://it.wikipedia.org/wiki/Delfino). Questa è una nota.[^fonte]\n\n[^fonte]: Il collegamento apre la fonte; il renderer non verifica le affermazioni.', text: ['Il collegamento apre la fonte'], counts: { 'a[href="https://it.wikipedia.org/wiki/Delfino"]': 1, '.markdown-footnotes': 1 } },
  { id: 22, name: 'Musica in forma scritta', mode: 'source-only', source: 'Accordi: **Do – Sol – Lam – Fa**\n\n' + fence('abc', 'X:1\nT:Oceano\nM:4/4\nK:C\nC D E F | G4 |'), code: ['X:1\nT:Oceano\nM:4/4\nK:C\nC D E F | G4 |'], text: ['Do – Sol – Lam – Fa'], counts: { '.markdown-code-block': 1, audio: 0 } },
  { id: 23, name: 'Contenuti per audio e video', mode: 'source-only', source: '## Copione\n\nNarratore: «Benvenuti nell’oceano».\n\n' + fence('srt', srt) + '\n\n' + fence('vtt', vtt), code: [srt, vtt], text: ['«Benvenuti nell’oceano»'], counts: { '.markdown-code-block': 2, audio: 0, video: 0 } },
];
