# Third-party notices

YAAM’s own code is licensed under [AGPL-3.0-only](LICENSE). Third-party components retain their original copyright notices and license terms.

## Runtimes and package inventories

- **Electron and Node.js.** The installers include the [Electron](https://github.com/electron/electron) license. You’ll find the Chromium notices in `LICENSES.chromium.html`. Electron provides the Node.js runtime.
- **JavaScript packages.** In the app’s resources, `npm-components.json` lists the version and source archive of each bundled package. The packages retain their own notices. The [npm lockfile](package-lock.json) also lists build dependencies.
- **Python packages.** The `python-components.json` file identifies the [standalone CPython distribution](https://github.com/astral-sh/python-build-standalone/releases), its checksum, and the packages on PyPI. Each `*.dist-info` directory contains the metadata and license files supplied by the package authors. The [platform lockfiles](packaging) record the package versions and hashes.

## Documents, images, and media

- **PDF.** YAAM uses [PyMuPDF](https://github.com/pymupdf/PyMuPDF/tree/1.28.2) and [MuPDF](https://mupdf.com/) under the GNU AGPL v3. The [PyMuPDF 1.28.2 source distribution](https://pypi.org/project/PyMuPDF/1.28.2/#files) is available on PyPI.
- **LaTeX.** Previews use [pypandoc-binary](https://pypi.org/project/pypandoc-binary/1.17/) and [Pandoc 3.9](https://github.com/jgm/pandoc/tree/3.9). See the [Pandoc source archive](https://hackage.haskell.org/package/pandoc-3.9/pandoc-3.9.tar.gz), [GPL license](https://github.com/jgm/pandoc/blob/3.9/COPYING.md), and [copyright notices and credits](https://github.com/jgm/pandoc/blob/3.9/COPYRIGHT).
- **Images.** [Sharp](https://github.com/lovell/sharp) uses [libvips](https://github.com/libvips/libvips). The Linux installers include Sharp’s WebAssembly backend to avoid a [GLib conflict with Electron](https://sharp.pixelplumbing.com/install/#electron-and-linux). Windows and macOS use the native backend.
- **Audio and video.** [PyAV](https://github.com/PyAV-Org/PyAV) uses [FFmpeg](https://ffmpeg.org/download.html). The binaries and license files supplied by these packages remain separate from YAAM’s application code.

## Platform dependencies

On Windows, Microsoft distributes the Visual C++ Redistributable and the WebView2 Evergreen Runtime under their respective terms. On Linux, system packages come from the distribution’s repositories.

## User interface and previews

YAAM’s interface uses [Tailwind CSS](https://tailwindcss.com/), [daisyUI](https://daisyui.com/), [Monaco Editor](https://github.com/microsoft/monaco-editor), and [xterm.js](https://xtermjs.org/).

Previews use [KaTeX](https://github.com/KaTeX/KaTeX), [Highlight.js](https://highlightjs.org/), [Mermaid](https://mermaid.js.org/), [D3](https://d3js.org/), [PDF.js](https://mozilla.github.io/pdf.js/), and [SheetJS](https://sheetjs.com/).

## Icons and trademarks

Icons come from [Icons8](https://icons8.com/), Google Antigravity, and Qwen. Provider names and trademarks belong to their respective owners. YAAM’s installers do not include provider CLIs or user credentials.
