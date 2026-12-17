import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.rendering import render_content, render_markdown, render_output
from engine.rendering.artifacts import SUPPORTED, preview_file, spreadsheet_page, MAX_FILE, TEXT_CHUNK_BYTES
from engine.print_dialog import _Api, render_page


class ContentRenderingTests(unittest.TestCase):
    def setUp(self):
        # Rendering parity has a fixed language; the dedicated i18n suite checks
        # selected/custom catalogs independently of the developer's settings.
        catalog = patch('engine.print_dialog.ui_catalog', return_value={'language': 'en', 'translations': {}})
        catalog.start()
        self.addCleanup(catalog.stop)
        self.temp = tempfile.TemporaryDirectory(prefix='rendering-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def put(self, name, content):
        path = self.root / name
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        return path

    def preview(self, name, options=None):
        return preview_file(str(self.root), name, options)

    def test_tex_document_thumbnail_and_source_fallback(self):
        source = r"""\documentclass{article}
\title{Oscillatore armonico}
\begin{document}\maketitle
\section{Posizione}Il moto è periodico, con $x(t)=A\cos(\omega t)$.
\begin{equation} E = \frac{m v^2}{2} \end{equation}
\begin{enumerate}\item Ampiezza\item Periodo\end{enumerate}
\end{document}"""
        target = self.put('oscillatore.TEX', source)
        document = self.preview(target.name)
        self.assertEqual(document['kind'], 'markup')
        for token in ('Oscillatore armonico', 'Il moto è periodico', '<math display="inline"',
                      '<math display="block"', '<mfrac>', '<ol>', '<li>'):
            self.assertIn(token, document['html'])
        self.assertIn('<math', self.preview(target.name, {'thumbnail': True})['html'])
        self.assertEqual(target.read_text(), source)
        self.put('formula.tex', r'\frac{1}{2}')
        self.assertIn('<mfrac>', self.preview('formula.tex')['html'])
        self.put('fragment.tex', r'\begin{tikzpicture}\draw (0,0) -- (1,1);\end{tikzpicture}')
        self.assertIn(r'\draw', self.preview('fragment.tex')['html'])
        self.put('large.tex', '% note\n' * 80000)
        self.assertEqual(self.preview('large.tex')['kind'], 'text-page')

    def test_tex_preview_uses_only_the_selected_text(self):
        other = self.put('another.tex', 'Other file contents')
        source = '\\section{Main}\nHello\n\\input{' + str(other) + '}\n' + r'\includegraphics{https://example.invalid/plot.png}'
        self.put('main.tex', source)
        result = self.preview('main.tex')['html']
        self.assertIn('<h1>Main', result)
        self.assertNotIn('Other file contents', result)
        self.assertNotIn('<img', result)

    def test_markdown_and_code_use_one_engine_with_math_svg_and_escaping(self):
        rendered = render_markdown('# Titolo\n\n**Testo** $x^2$\n\n```svg\n<svg><circle r="10"/></svg>\n```\n\n<script>bad()</script>')
        for expected in ('<h1>Titolo</h1>', '<strong>Testo</strong>', 'class="katex"', 'markdown-svg-image', '&lt;script&gt;'):
            self.assertIn(expected, rendered)
        self.assertNotIn('<script>', rendered)

    def test_assistant_code_blocks_highlight_ocaml(self):
        source = 'let name = function Some x -> x | None -> "<λ>"'
        for language in ('ocaml', 'OCaml', 'ml'):
            with self.subTest(language=language):
                rendered = render_output(f'```{language}\n{source}\n```', groupActivity=True)
                self.assertIn('<span class="markdown-code-language">OCaml</span>', rendered)
                self.assertIn('<span class="hljs-keyword">let</span>', rendered)
                self.assertIn('<span class="hljs-type">Some</span>', rendered)
                self.assertIn('<span class="hljs-string">&quot;&lt;λ&gt;&quot;</span>', rendered)

    def test_notebook_image_sources_preserve_literals_and_enforce_safe_urls(self):
        source = '![dot](attachment:dot.png)\n\n`![dot](attachment:dot.png)`'
        mapped = render_markdown(source, imageSources={'attachment:dot.png': 'https://yaam-notebook.invalid/image'})
        self.assertIn('<img src="https://yaam-notebook.invalid/image"', mapped)
        self.assertIn('<code>![dot](attachment:dot.png)</code>', mapped)
        self.assertNotIn('markdown-preview-path', mapped)
        self.assertNotIn('markdown-image-preview', mapped)
        unsafe = render_markdown(source, imageSources={'attachment:dot.png': 'javascript:alert(1)'})
        self.assertNotIn('<img', unsafe)

    def test_notebook_html_links_are_opt_in_safe_and_preserve_literals(self):
        anchor = '<A HREF="https://dev.realworldocaml.org/?a=1&amp;b=2" onclick="bad()" title="OCaml">Real World OCaml</A>'
        rendered = render_markdown(anchor, htmlLinks=True)
        self.assertIn('<a href="https://dev.realworldocaml.org/?a=1&amp;b=2" title="OCaml" rel="noopener noreferrer">Real World OCaml</a>', rendered)
        self.assertNotIn('onclick', rendered)
        self.assertNotIn('<A ', render_markdown(anchor))
        literals = render_markdown('`' + anchor + '`\n\n```html\n' + anchor + '\n```', htmlLinks=True)
        self.assertNotIn('<a href=', literals)
        for href in ['javascript:bad()', 'java&#x73;cript:bad()', 'data:text/html,bad', 'file:///tmp/test', '//example.org', 'https://good.test/&#10;bad']:
            self.assertNotIn('<a ', render_markdown('<a href="' + href + '">label</a>', htmlLinks=True))
        self.assertIn('<a href="https://example.org"', render_markdown("<a href='https://example.org'>label</a>", htmlLinks=True))
        self.assertNotIn('<script>', render_markdown('<script>bad()</script>', htmlLinks=True))

    def test_explicit_files_inline_and_activity_paths_never_publish(self):
        marker = '[Report](report.md)'
        self.assertIn('data-preview-path="report.md"', render_output(marker))
        for source in ['report.md', '`' + marker + '`', '<<<YAAM_TOOL:cat>>>\n' + marker + '\n<<<END_YAAM_TOOL>>>',
                       '<<<YAAM_THINK>>>\n' + marker + '\n<<<END_YAAM_THINK>>>']:
            self.assertNotIn('data-preview-path=', render_output(source))

    def test_every_supported_file_preview_retains_its_visible_path_in_chat_and_print(self):
        for extension in sorted(SUPPORTED):
            target = 'output/report.' + extension
            for source in ['[Report](' + target + ')', ':codex-file-citation{path="' + target + '" purpose="output"}']:
                with self.subTest(extension=extension, source=source):
                    rendered = render_output(source, groupActivity=True)
                    self.assertIn('class="markdown-preview-path"', rendered)
                    self.assertIn('<code>' + target + '</code>', rendered)
                    page = render_page(source)
                    payload = json.loads(page.rsplit('const payload = ', 1)[1].split(';\n', 1)[0])
                    self.assertEqual(payload['html'], rendered)

    def test_file_references_in_prose_keep_complete_sentences_without_preview_blocks(self):
        for source, beginning, ending in [
            ('Added [chat-history-actions.electron.cjs](/project/tests/chat-history-actions.electron.cjs).',
             '<p>Added ', '</span>.</p>'),
            ('Aggiunto [test_provider_compact.py](/project/tests/test_provider_compact.py), con protocolli simulati.',
             '<p>Aggiunto ', '</span>, con protocolli simulati.</p>'),
            ('[Report](output/report.md) — testo dopo il riferimento.',
             '<p>', '</span> — testo dopo il riferimento.</p>'),
            ('Apri [primo](output/first.md) e [secondo](output/second.md); entrambi verificati.',
             '<p>Apri ', '</span>; entrambi verificati.</p>'),
        ]:
            with self.subTest(source=source):
                rendered = render_markdown(source)
                self.assertTrue(rendered.startswith(beginning))
                self.assertTrue(rendered.endswith(ending))
                self.assertEqual(rendered.count('<p>'), 1)
                self.assertIn('data-output-link=', rendered)
                self.assertNotIn('data-preview-path=', rendered)
                self.assertNotIn('<figure', rendered)
                page = render_page(source)
                payload = json.loads(page.rsplit('const payload = ', 1)[1].split(';\n', 1)[0])
                self.assertEqual(payload['html'], render_output(source, groupActivity=True))
                self.assertIn(rendered, payload['html'])

    def test_file_references_preserve_lists_headings_quotes_and_tables(self):
        for source, element in [
            ('- Added [test](tests/test.py), con verifiche.', 'li'),
            ('## Modifiche in [test](tests/test.py)', 'h2'),
            ('> Vedi [test](tests/test.py).', 'blockquote'),
            ('| File | Stato |\n| --- | --- |\n| [test](tests/test.py) | Verificato |', 'td'),
        ]:
            with self.subTest(source=source):
                rendered = render_markdown(source)
                self.assertIn('<' + element, rendered)
                self.assertIn('data-output-link="tests/test.py"', rendered)
                self.assertNotIn('data-preview-path=', rendered)
                self.assertNotIn('<p>.</p>', rendered)
        for source in ['[Report](output/report.md)', '- [Report](output/report.md)', '> [Report](output/report.md)',
                       ':codex-file-citation{path="output/report.md" purpose="output"}']:
            with self.subTest(standalone=source):
                self.assertIn('data-preview-path="output/report.md"', render_markdown(source))

    def test_generated_image_provenance_is_visible_in_shared_rendered_output(self):
        source = '![Image](data:image/png;base64,aGVsbG8= "/tmp/generated image.png")'
        rendered = render_output(source, groupActivity=True)
        self.assertIn('<code>/tmp/generated image.png</code>', rendered)
        self.assertEqual(rendered.count('class="markdown-preview-path"'), 1)
        page = render_page(source)
        payload = json.loads(page.rsplit('const payload = ', 1)[1].split(';\n', 1)[0])
        self.assertEqual(payload['html'], rendered)

    def test_markdown_file_is_rendered_and_never_reads_its_nested_links(self):
        self.put('report.md', '---\nprivate: metadata\n---\n# Resoconto\n\n[Test](unrequested.pdf)')
        result = self.preview('report.md')
        self.assertEqual(result['kind'], 'markup')
        self.assertIn('<h1>Resoconto</h1>', result['html'])
        self.assertNotIn('metadata', result['html'])
        self.assertNotIn('data-preview-path=', result['html'])

    def test_unknown_files_only_use_fallback_and_missing_files_fail(self):
        self.put('archive.custom', b'\0binary')
        result = self.preview('archive.custom')
        self.assertEqual(result['kind'], 'fallback')
        self.assertIn('markdown-output-file', result['html'])
        self.assertIn('data-output-file-action="save"', result['html'])
        with self.assertRaises(FileNotFoundError):
            self.preview('missing.md')
        # The chat card for an unsupported file matches the .zip fallback:
        # badge, name, Save, and no inline content or preview frame.
        archives = ('ZIP', 'RAR', '7Z', 'TAR', 'GZ', 'TGZ')
        for name, badge in ([(f'file.{ext}', ext) for ext in archives]
                            + [('data.bin', 'BIN'), ('README', 'FILE')]):
            with self.subTest(name=name):
                self.put(name, b'\0not-previewable')
                card = self.preview(name)
                self.assertEqual(card['kind'], 'fallback')
                html = card['html']
                self.assertIn('class="markdown-output-file"', html)
                self.assertIn(f'class="markdown-output-file-badge" aria-hidden="true">{badge}</span>', html)
                self.assertIn(f'class="markdown-output-file-name">{name}</span>', html)
                self.assertIn('data-output-file-action="save"', html)
                self.assertNotIn('data-output-file-action="preview"', html)
                self.assertEqual('data-output-file-action="open"' in html, badge in archives)
                self.assertNotIn('not-previewable', html)
                self.assertNotIn('<iframe', html)

    def test_csv_svg_and_media_render_without_file_cards(self):
        self.put('values.csv', 'Nome,Valore\n"a,b",42\n<script>,x')
        self.assertIn('<td>a,b</td>', self.preview('values.csv')['html'])
        self.assertIn('&lt;script&gt;', self.preview('values.csv')['html'])
        self.put('shape.svg', '<svg><circle r="10"/></svg>')
        self.assertIn('data:image/svg+xml', self.preview('shape.svg')['html'])
        self.put('audio.wav', (Path(__file__).parent / 'fixtures/chat-pcm.wav').read_bytes())
        self.assertIn('<audio controls', self.preview('audio.wav')['html'])

    def test_image_preview_works_without_pillow_and_preserves_pixels_and_orientation(self):
        import base64
        import re
        from PIL import Image
        fixtures = []
        for extension, mode in [('png', 'RGBA'), ('jpeg', 'RGB'), ('webp', 'RGBA'),
                                ('gif', 'RGB'), ('bmp', 'RGB'), ('tiff', 'RGBA')]:
            output = io.BytesIO()
            image = Image.new(mode, (2400, 1200), (30, 180, 40, 128) if mode == 'RGBA' else (30, 180, 40))
            exif = Image.Exif(); exif[274] = 6
            image.save(output, format=extension.upper(), **({'exif':exif} if extension == 'jpeg' else {}))
            fixtures.append((self.put('generated image.' + extension, output.getvalue()), output.getvalue(), extension))
        for path, original, extension in fixtures:
            with self.subTest(extension=extension):
                with patch.dict('sys.modules', {'PIL': None}):
                    result = self.preview(path.name)
                    printed = _Api(str(self.root)).preview(path.name)
                self.assertEqual(result, printed)
                self.assertEqual(result['kind'], 'markup')
                self.assertIn('data-YAAM-file="' + str(path) + '"', result['html'])
                src = re.search(r' src="([^"]+)"', result['html']).group(1)
                self.assertTrue(src.startswith('data:image/png;base64,'))
                with Image.open(io.BytesIO(base64.b64decode(src.split(',', 1)[1]))) as preview:
                    self.assertEqual(preview.size, (800, 1600) if extension == 'jpeg' else (1600, 800))
                    pixel = preview.convert('RGBA').getpixel((10, 10))
                    self.assertGreater(pixel[1], pixel[0] + 100)
                    self.assertEqual(pixel[3], 128 if extension in {'png', 'webp', 'tiff'} else 255)
                self.assertEqual(path.read_bytes(), original)

    def test_image_fallback_keeps_gif_and_webp_animation_without_pillow(self):
        import base64
        from PIL import Image
        for extension in ['gif', 'webp']:
            with self.subTest(extension=extension):
                frames = [Image.new('RGB', (64, 32), color) for color in ['green', 'blue']]
                output = io.BytesIO()
                frames[0].save(output, format=extension.upper(), save_all=True, append_images=frames[1:], duration=100, loop=0)
                original = output.getvalue()
                path = self.put('animated.' + extension, original)
                with patch.dict('sys.modules', {'PIL': None}):
                    result = self.preview(path.name)
                self.assertIn('src="data:image/' + extension + ';base64,' + base64.b64encode(original).decode('ascii') + '"', result['html'])
                self.assertEqual(path.read_bytes(), original)

    def test_image_fallback_without_pillow_rejects_corrupt_files_and_pixel_bombs(self):
        import struct
        from PIL import Image
        output = io.BytesIO(); Image.new('RGB', (4, 4), 'green').save(output, format='PNG')
        bomb = bytearray(54); bomb[:2] = b'BM'
        struct.pack_into('<Iii', bomb, 14, 40, 40000000, 2)
        for name, data in [('broken.png', output.getvalue()[:24]), ('broken.gif', b'GIF89a'),
                           ('huge.bmp', bytes(bomb)), ('script.png', b'<svg onload="alert(1)"/>')]:
            self.put(name, data)
            with self.subTest(name=name), patch.dict('sys.modules', {'PIL': None}), self.assertRaises(ValueError):
                self.preview(name)

    def test_mermaid_files_render_as_diagrams_above_their_copyable_source(self):
        source = 'flowchart TD\r\n    A["Inizio"] --> B{"Piove?"}\r\n    B -->|Sì| C["Ombrello"]\r\n'
        for name in ('flusso.mmd', 'flusso.mermaid'):
            with self.subTest(name=name):
                self.put(name, '\ufeff' + source)
                result = self.preview(name)
                self.assertEqual(result['kind'], 'markup')
                self.assertEqual(result['extension'], name.rsplit('.', 1)[1])
                self.assertIn('class="markdown-mermaid-preview" data-mermaid-source="flowchart TD\n', result['html'])
                self.assertIn('data-code-language="mermaid"', result['html'])
                self.assertIn('B --&gt;|Sì| C[&quot;Ombrello&quot;]', result['html'])
                # The enclosing file preview names the file; no nested caption, no active markup.
                self.assertNotIn('<figcaption>', result['html'])
                for forbidden in ('\r', '\ufeff', '<svg', '<script'):
                    self.assertNotIn(forbidden, result['html'])
                self.assertEqual(result['mermaid'], '')
        self.assertTrue({'mmd', 'mermaid'} <= SUPPORTED)
        self.put('empty.mmd', '   \n')
        self.assertNotIn('markdown-mermaid-preview', self.preview('empty.mmd')['html'])
        self.put('binary.mmd', b'flowchart TD\0A-->B')
        with self.assertRaises(ValueError):
            self.preview('binary.mmd')
        self.put('huge.mmd', 'flowchart TD\n' + 'A-->B\n' * 20000)
        self.assertEqual(self.preview('huge.mmd')['kind'], 'text-page')

    def test_html_previews_serve_the_bundled_mermaid_library_offline(self):
        classic = ('<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>'
                   '</head><body><pre class="mermaid">graph TD; A-->B</pre></body></html>')
        module = ('<html><body><div class="mermaid">graph LR; A-->B</div><script type="module">'
                  "import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';"
                  'mermaid.initialize({ startOnLoad: true });</script></body></html>')
        dynamic = '<script>import("https://esm.sh/mermaid@11").then(m => m.default.run())</script>'
        mapped = ('<script type="importmap">{"imports":{"mermaid":"https://unpkg.com/mermaid@10/dist/mermaid.esm.min.mjs"}}</script>'
                  '<link rel="modulepreload" href="https://unpkg.com/mermaid@10/dist/mermaid.esm.min.mjs">'
                  '<script type="module">import * as lib from "mermaid"; lib.default.run();</script>')
        cdnjs = ('<script src="https://cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.1/mermaid.min.js" integrity="sha512-x" '
                 'crossorigin="anonymous" referrerpolicy="no-referrer"></script><div class="mermaid">pie\n "a": 1</div>')
        expectations = {
            'classic.html': (classic, ['<pre class="mermaid">graph TD; A-->B</pre>'], ['jsdelivr', '<script src=']),
            'module.html': (module, ['<script type="module">const mermaid = globalThis.mermaid;mermaid.initialize'], ['jsdelivr', 'import mermaid']),
            'dynamic.html': (dynamic, ['Promise.resolve({default: globalThis.mermaid, ...globalThis.mermaid}).then'], ['esm.sh']),
            'mapped.html': (mapped, ['const lib = {default: globalThis.mermaid, ...globalThis.mermaid}; lib.default.run();'], ['import * as lib', 'modulepreload']),
            'cdnjs.html': (cdnjs, ['<div class="mermaid">pie\n "a": 1</div>'], ['cdnjs', 'integrity']),
        }
        library = (Path(__file__).resolve().parents[1] / 'node_modules/mermaid/dist/mermaid.min.js').read_text(encoding='utf-8')
        self.assertIn('globalThis["mermaid"]', library)
        for name, (source, present, absent) in expectations.items():
            with self.subTest(name=name):
                self.put(name, source)
                result = self.preview(name)
                self.assertEqual(result['kind'], 'html')
                self.assertEqual(result['mermaid'], library)
                self.assertTrue(result['d3'])
                for text in present:
                    self.assertIn(text, result['html'])
                for text in absent:
                    self.assertNotIn(text, result['html'])
        untouched = ('<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>'
                     '<script src="https://cdn.jsdelivr.net/npm/@mermaid-js/mermaid-cli"></script><p class="mermaid">stays</p>')
        self.put('plain.html', untouched)
        result = self.preview('plain.html')
        self.assertEqual(result['mermaid'], '')
        self.assertEqual(result['html'], untouched)
        self.put('notes.md', '```mermaid\ngraph TD; A-->B\n```')
        self.assertEqual(self.preview('notes.md')['mermaid'], '')

    def test_mov_uses_a_browser_compatible_playback_type_without_modifying_the_file(self):
        import base64
        source = (Path(__file__).parent / 'fixtures/chat-green.mov').read_bytes()
        path = self.put('sample.MOV', source)
        result = self.preview('sample.MOV')
        self.assertIn('<video controls playsinline', result['html'])
        self.assertIn('data:video/mp4;base64,' + base64.b64encode(source).decode(), result['html'])
        self.assertNotIn('video/quicktime', result['html'])
        self.assertEqual(path.read_bytes(), source)

    def test_pdf_pages_render_with_same_python_binding_as_study_window(self):
        import pymupdf
        with pymupdf.open() as doc:
            for text in ['Prima pagina', 'Seconda pagina']:
                page = doc.new_page(); page.insert_text((50,50), text)
            self.put('paper.pdf', doc.tobytes())
        first = self.preview('paper.pdf')
        second = self.preview('paper.pdf', {'page':2})
        self.assertEqual(first['pdf']['pages'], 2)
        self.assertIn('Prima pagina', first['pdf']['text'])
        self.assertIn('Seconda pagina', second['pdf']['text'])
        self.assertNotEqual(first['pdf']['src'], second['pdf']['src'])

    def test_pdf_preview_works_without_either_mupdf_import(self):
        import pymupdf
        with pymupdf.open() as doc:
            for text in ['Prima pagina', 'Seconda pagina']:
                page = doc.new_page(); page.insert_text((50, 50), text)
            source = doc.tobytes()
        path = self.put('generated slides.pdf', source)
        with patch.dict('sys.modules', {'pymupdf': None, 'fitz': None}):
            first = self.preview(path.name)
            last = self.preview(path.name, {'page': 99})
        self.assertEqual(first['pdf']['page'], 1)
        self.assertEqual(last['pdf']['page'], 2)
        self.assertEqual(first['pdf']['pages'], 2)
        self.assertIn('Prima pagina', first['pdf']['text'])
        self.assertIn('Seconda pagina', last['pdf']['text'])
        self.assertTrue(first['pdf']['src'].startswith('data:image/png;base64,'))
        self.assertNotEqual(first['pdf']['src'], last['pdf']['src'])
        self.assertIn('YAAM-artifact-page', first['html'])
        self.assertEqual(path.read_bytes(), source)

    def test_pdf_fallback_still_rejects_invalid_and_password_protected_files(self):
        import pymupdf
        self.put('invalid.pdf', b'%PDF-1.4\ninvalid')
        with pymupdf.open() as doc:
            doc.new_page()
            self.put('protected.pdf', doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256,
                                                 owner_pw='owner', user_pw='secret'))
        with patch.dict('sys.modules', {'pymupdf': None, 'fitz': None}):
            for name in ['invalid.pdf', 'protected.pdf']:
                with self.subTest(name=name), self.assertRaises(ValueError):
                    self.preview(name)

    def test_invalid_pdf_does_not_retry_a_working_mupdf_decoder(self):
        self.put('invalid.pdf', b'%PDF-1.4\ninvalid')
        with patch('engine.rendering.artifacts.codec') as fallback:
            with self.assertRaises(Exception):
                self.preview('invalid.pdf')
            fallback.assert_not_called()

    def test_print_uses_same_rendered_html_and_file_service(self):
        self.put('report.md', '# Shared document')
        source = '# Shared heading\n\n[Document](report.md)'
        page = render_page(source)
        payload = json.loads(page.rsplit('const payload = ',1)[1].split(';\n',1)[0])
        self.assertEqual(payload['html'], render_output(source, groupActivity=True))
        self.assertEqual(_Api(str(self.root)).preview('report.md'), self.preview('report.md'))
        self.assertNotIn('function renderBlocks', page)

    def test_file_boundary_rejects_traversal_urls_and_symlinks(self):
        self.put('inside.md', '# safe')
        (self.root / 'escape.md').symlink_to(Path(__file__).resolve())
        for path in ['../outside.md', 'file://server/share.md', 'https://example.com/file.md', 'escape.md']:
            with self.subTest(path=path), self.assertRaises((ValueError, FileNotFoundError)):
                self.preview(path)

    def test_large_utf8_files_page_losslessly_and_reject_stale_or_invalid_offsets(self):
        source = '\ufeff' + ('Pàgina 🧠\n' * 15000)
        target = self.put('large.md', source)
        result = self.preview('large.md')
        self.assertEqual(result['kind'], 'text-page')
        version = result['textPage']['version']
        parts = []
        while True:
            page = result['textPage']
            self.assertLessEqual(len(page['text'].encode()), TEXT_CHUNK_BYTES)
            parts.append(page['text'])
            if not page['hasMore']:
                break
            result = self.preview('large.md', {'offset':page['nextOffset'], 'version':version})
        self.assertEqual(''.join(parts), source.lstrip('\ufeff'))
        for offset in [-1, True, '2', len(source.encode()) + 1]:
            with self.assertRaises(ValueError):
                self.preview('large.md', {'offset':offset})
        target.write_text(source + 'Changed')
        with self.assertRaisesRegex(ValueError, 'changed'):
            self.preview('large.md', {'version':version})

    def test_txt_preview_accepts_empty_files_and_bom_marked_utf16(self):
        self.put('notes.txt', b'')
        self.assertEqual(self.preview('notes.txt')['kind'], 'markup')
        for encoding in ('utf-16-le', 'utf-16-be'):
            self.put('notes.txt', '\ufeffCittà'.encode(encoding))
            self.assertIn('Città', self.preview('notes.txt', {'thumbnail': True})['html'])
            value = 'a' * (TEXT_CHUNK_BYTES // 2 - 2) + '🧠fine'
            self.put('notes.txt', ('\ufeff' + value).encode(encoding))
            first = self.preview('notes.txt')['textPage']
            last = self.preview('notes.txt', {'offset': first['nextOffset'], 'version': first['version']})['textPage']
            self.assertEqual(first['text'] + last['text'], value)
            self.assertFalse(last['hasMore'])

    def test_font_specimens_use_the_selected_face_and_show_symbol_only_fonts(self):
        import base64
        import re
        from PIL import Image
        modules = Path(__file__).resolve().parents[1] / 'node_modules'
        fonts = [
            modules / 'pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf',
            modules / 'pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf',
            modules / 'katex/src/fonts/lib/Extra.otf',
        ]
        thumbnails = []
        for font in fonts:
            target = self.put(font.name, font.read_bytes())
            preview = self.preview(target.name, {'thumbnail': True})
            self.assertEqual(preview['kind'], 'markup')
            self.assertIn('Extra · _' if font.suffix == '.otf' else ' · Aa', preview['html'])
            png = re.search(r'data:image/png;base64,([^"]+)', preview['html']).group(1)
            with Image.open(io.BytesIO(base64.b64decode(png))) as image:
                self.assertEqual(image.size, (144, 96))
                samples = image.convert('L')
                self.assertLess(samples.getextrema()[0], 100)
                thumbnails.append(samples.tobytes())
        self.assertNotEqual(thumbnails[0], thumbnails[1])
        self.put('invalid.ttf', b'not a font')
        with self.assertRaises(ValueError):
            self.preview('invalid.ttf')

    def test_giant_binary_returns_metadata_card_and_spreadsheets_have_bounded_pages(self):
        target = self.root / 'giant.mov'
        with target.open('wb') as stream:
            stream.truncate(MAX_FILE + 1)
        result = self.preview('giant.mov')
        self.assertEqual(result['kind'], 'fallback')
        self.assertTrue(result['limited'])
        sheets = [{'name':'Data', 'rows':[[str(index)] for index in range(10000)]}]
        first = spreadsheet_page(sheets, 1)
        self.assertEqual(first['pages'], 100)
        self.assertEqual(first['html'].count('<tr>'), 100)
        last = spreadsheet_page(sheets, 100)
        self.assertIn('9999', last['html'])
        self.assertNotIn('<td>0</td>', last['html'])

    def test_excel_merges_are_clipped_to_thumbnail_and_page_bounds(self):
        from openpyxl import Workbook
        from openpyxl.styles import Alignment
        from xml.etree import ElementTree

        book = Workbook()
        sheet = book.active
        sheet.merge_cells('B2:F9')
        sheet['B2'] = 'Title'
        sheet['B2'].alignment = Alignment(horizontal='right', vertical='center')
        sheet['G2'] = 'Adjacent'
        sheet.merge_cells('A99:B102')
        sheet['A99'] = 'Across pages'
        sheet['C101'] = 'Next column'
        book.save(self.root / 'merges.xlsx')

        thumb = ElementTree.fromstring(self.preview('merges.xlsx', {'thumbnail': True})['html'])
        title = thumb.findall('tr')[1].findall('td')[1]
        self.assertEqual((title.text, title.get('colspan'), title.get('rowspan')), ('Title', '3', '5'))
        self.assertIn('text-align:right', title.get('style'))
        self.assertIn('vertical-align:middle', title.get('style'))
        self.assertEqual(len(thumb.findall('tr')[-1].findall('td')), 1)

        def page_rows(page):
            preview = self.preview('merges.xlsx', {'page': page})['table']
            return ElementTree.fromstring(preview['html'].replace(' open>', '>')).findall('.//tr')

        first = page_rows(1)
        self.assertEqual([td.text for td in first[1]], [None, 'Title', 'Adjacent'])
        self.assertEqual(first[98][0].get('rowspan'), '2')
        second = page_rows(2)
        self.assertEqual((second[0][0].text, second[0][0].get('rowspan')), ('Across pages', '2'))
        self.assertEqual(second[0][1].text, 'Next column')

    def test_pptx_four_by_three_preserves_layer_order_crop_and_background(self):
        from PIL import Image
        from pptx import Presentation
        from pptx.dml.color import RGBColor
        from pptx.enum.shapes import MSO_SHAPE
        from pptx.util import Inches

        deck = Presentation()
        deck.slide_width, deck.slide_height = Inches(10), Inches(7.5)
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = RGBColor.from_string('263748')
        box = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(1), Inches(1.5), Inches(4), Inches(3))
        box.fill.solid()
        box.fill.fore_color.rgb = RGBColor.from_string('FFEEDD')
        box.text = 'Behind photo'
        image = io.BytesIO()
        Image.new('RGB', (12, 9), '#208540').save(image, 'PNG')
        pic = slide.shapes.add_picture(image, Inches(2), Inches(3), Inches(3), Inches(1.5))
        pic.crop_left = .25
        payload = io.BytesIO()
        deck.save(payload)
        self.put('standard.pptx', payload.getvalue())
        markup = self.preview('standard.pptx')['html']
        self.assertIn('aspect-ratio:9144000/6858000;background-color:#263748', markup)
        self.assertIn('left:10.00000%;top:20.00000%;width:40.00000%;height:40.00000%', markup)
        self.assertIn('background-color:#FFEEDD', markup)
        self.assertLess(markup.index('Behind photo'), markup.index('<img'))
        self.assertIn('left:20.00000%;top:40.00000%;width:30.00000%;height:20.00000%', markup)
        self.assertIn('width:133.33333%', markup)
        self.assertIn('left:-33.33333%', markup)

    def test_rtf_odt_and_pptx_render_in_the_shared_preview(self):
        import io
        import zipfile
        from engine.rendering.artifacts import parse_document
        self.put('note.rtf', r'{\rtf1\ansi\ansicpg1252\uc1{\fonttbl{\f7 SecretFont;}}\b Ciao\b0 \u224? {\field{\*\fldinst HYPERLINK "http://evil.test"}{\fldrslt link}}\par Seconda}')
        rtf = self.preview('note.rtf')
        self.assertEqual(rtf['kind'], 'html')
        self.assertIn('<strong>Ciao</strong>', rtf['html'])
        self.assertIn('à', rtf['html'])
        self.assertIn('link', rtf['html'])
        self.assertIn('Seconda', rtf['html'])
        self.assertNotIn('SecretFont', rtf['html'])
        self.assertNotIn('evil.test', rtf['html'])
        self.assertIn('noticeKey', rtf)
        content = '''<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0">
<office:automatic-styles><style:style style:name="Bold" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles>
<office:body><office:text><text:h text:outline-level="1">Titolo ODT</text:h><text:p>Ciao <text:span text:style-name="Bold">mondo</text:span></text:p></office:text></office:body>
</office:document-content>'''
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w') as archive:
            archive.writestr('mimetype', 'application/vnd.oasis.opendocument.text')
            archive.writestr('content.xml', content)
        self.put('page.odt', buffer.getvalue())
        odt = self.preview('page.odt')
        self.assertEqual(odt['kind'], 'html')
        self.assertIn('<h1>Titolo ODT</h1>', odt['html'])
        self.assertIn('<strong>mondo</strong>', odt['html'])
        self.assertNotIn('<script', odt['html'])
        from pptx import Presentation
        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[0])
        slide.shapes.title.text = 'Presentazione'
        title = slide.shapes.title.text_frame.paragraphs[0].runs[0]
        title.font.bold = True
        from pptx.dml.color import RGBColor
        title.font.color.rgb = RGBColor(0xC0, 0x00, 0x00)
        payload = io.BytesIO()
        deck.save(payload)
        self.put('deck.pptx', payload.getvalue())
        slides = self.preview('deck.pptx')
        self.assertIn('Presentazione', slides['html'])
        self.assertIn('color:#C00000', slides['html'])
        self.assertIn('font-weight:700', slides['html'])
        self.assertIn('Slide 1', slides['html'])
        self.assertIn('class="YAAM-slide"', slides['html'])
        self.put('renamed.ppt', payload.getvalue())
        self.assertEqual(self.preview('renamed.ppt')['html'], slides['html'])
        parsed = parse_document('pptx', payload.getvalue())
        self.assertEqual(parsed['kind'], 'html')
        self.assertIn('Presentazione', parsed['html'])
        self.assertTrue({'rtf', 'odt', 'ppt', 'pptx'} <= SUPPORTED)
        self.put('sheet.ods', b'not-an-ods-file')
        self.assertEqual(self.preview('sheet.ods')['kind'], 'fallback')
        self.put('bad.rtf', b'not rtf document!!')
        with self.assertRaises(ValueError):
            self.preview('bad.rtf')


if __name__ == '__main__':
    unittest.main()
