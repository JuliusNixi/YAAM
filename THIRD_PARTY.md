# Componenti di terze parti

Il codice di YAAM è distribuito con licenza [AGPL-3.0-only](LICENSE). I componenti di terze parti mantengono i rispettivi avvisi di copyright e le loro condizioni.

## Dove trovare licenze e sorgenti

- Gli installer includono la licenza di [Electron](https://github.com/electron/electron) e gli avvisi di Chromium in `LICENSES.chromium.html`. Il runtime Node.js fa parte di Electron.
- Nelle risorse dell’app, `npm-components.json` elenca le versioni e gli archivi dei pacchetti JavaScript inclusi. I pacchetti conservano i loro avvisi. Il [lockfile npm](package-lock.json) include anche le dipendenze di compilazione.
- `python-components.json` riporta la distribuzione [CPython standalone](https://github.com/astral-sh/python-build-standalone/releases), il suo hash e i riferimenti ai pacchetti su PyPI. Le cartelle `*.dist-info` contengono i metadati e le licenze fornite dagli autori. Le versioni e gli hash sono registrati nei [lockfile per piattaforma](packaging).
- [PyMuPDF](https://github.com/pymupdf/PyMuPDF/tree/1.28.2) e [MuPDF](https://mupdf.com/) sono utilizzati sotto GNU AGPL v3. [Sorgenti di PyMuPDF 1.28.2](https://pypi.org/project/PyMuPDF/1.28.2/#files).
- Le anteprime LaTeX usano [pypandoc-binary](https://pypi.org/project/pypandoc-binary/1.17/) e [Pandoc](https://github.com/jgm/pandoc/tree/3.9). Per Pandoc sono disponibili [sorgenti](https://hackage.haskell.org/package/pandoc-3.9/pandoc-3.9.tar.gz), [licenza GPL](https://github.com/jgm/pandoc/blob/3.9/COPYING.md) e [attribuzioni](https://github.com/jgm/pandoc/blob/3.9/COPYRIGHT).
- [Sharp](https://github.com/lovell/sharp) usa [libvips](https://github.com/libvips/libvips). Gli installer Linux includono il backend WebAssembly di Sharp per evitare [il conflitto con GLib in Electron](https://sharp.pixelplumbing.com/install/#electron-and-linux). Su Windows e macOS si usa il backend nativo.
- [PyAV](https://github.com/PyAV-Org/PyAV) usa [FFmpeg](https://ffmpeg.org/download.html). I binari e i file di licenza forniti dai pacchetti rimangono separati dal codice dell’applicazione.
- In Windows, i prerequisiti Visual C++ e WebView2 Evergreen sono distribuzioni Microsoft con le rispettive condizioni. In Linux, i pacchetti di sistema vengono forniti dai repository della distribuzione.

## Interfaccia e contenuti

L’interfaccia usa [Tailwind CSS](https://tailwindcss.com/), [daisyUI](https://daisyui.com/), [Monaco Editor](https://github.com/microsoft/monaco-editor) e [xterm.js](https://xtermjs.org/). Le anteprime includono [KaTeX](https://github.com/KaTeX/KaTeX), [Highlight.js](https://highlightjs.org/), [Mermaid](https://mermaid.js.org/), [D3](https://d3js.org/), [PDF.js](https://mozilla.github.io/pdf.js/) e [SheetJS](https://sheetjs.com/).

Icone di [Icons8](https://icons8.com/), Google Antigravity e Qwen. I nomi e i marchi dei provider appartengono ai rispettivi titolari. Le CLI dei provider e le credenziali degli utenti non fanno parte degli installer.
