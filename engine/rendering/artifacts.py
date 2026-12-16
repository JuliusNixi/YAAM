"""File recognition, validation and preview generation for every YAAM surface."""
from __future__ import annotations

import base64
import csv
import codecs
import html
import io
import json
import os
import re
import shutil
import stat
import subprocess
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname

from engine.chat_isolation import require_path_readable
from engine.chat_scope import attachment_path_is_authorized
from engine.i18n import ui_catalog, translate
from engine.paths import ENGINE_ROOT
from engine.rendering import render_content, preview_svg
from engine.rendering.media_preview import MEDIA, MediaPreviewError, playback
from engine.rendering.pptx_preview import presentation_html, slide_cover
from engine.rendering.latex_preview import MAX_TEX_BYTES, preview_latex

MAX_FILE = 32 * 1024 * 1024
MAX_TEXT = 2 * 1024 * 1024
TEXT_CHUNK_BYTES = 64 * 1024
PAGED_TEXT = set('html htm csv tsv'.split())
MAX_INLINE_DOCUMENT = 512 * 1024
IMAGE = set('png jpg jpeg jpe jfif gif webp bmp tif tiff avif heic heif'.split())
OFFICE = set('doc docx xls xlsx ppt rtf odt'.split())
TEXT = {'txt':'', 'md':'markdown', 'markdown':'markdown', 'json':'json', 'xml':'xml',
        'yaml':'yaml', 'yml':'yaml', 'py':'python', 'c':'c', 'h':'c', 'cpp':'cpp',
        'cc':'cpp', 'cxx':'cpp', 'hpp':'cpp', 'java':'java', 'js':'javascript',
        'mjs':'javascript', 'cjs':'javascript', 'css':'css', 'ts':'typescript',
        'tsx':'typescript', 'jsx':'javascript', 'sh':'bash', 'log':'', 'toml':'ini', 'tex':'latex'}
# Mermaid sources publish as diagrams: the renderer hydrates the same figure
# used by fenced ```mermaid blocks, so show_file(.mmd) matches a chat answer.
MERMAID = set('mmd mermaid'.split())
FONT = {'ttf', 'otf'}
SUPPORTED = IMAGE | OFFICE | set(MEDIA) | set(TEXT) | MERMAID | FONT | {'pdf', 'svg', 'html', 'htm', 'csv', 'tsv', 'pptx'}
MERMAID_LIBRARY = ENGINE_ROOT / 'node_modules/mermaid/dist/mermaid.min.js'
# Public Mermaid library URLs that generated HTML pages commonly reference.
# Preview frames have no network: the pinned local bundle is served instead.
_MERMAID_CDN = (
    r"https?://(?:"
    r"(?:cdn\.jsdelivr\.net/npm|unpkg\.com|esm\.sh|cdn\.skypack\.dev|esm\.run)/mermaid"
    r"(?:@[\w.^~<>=*+-]*)?(?:/dist/mermaid(?:\.core|\.esm)?(?:\.min)?\.m?js)?(?:/\+esm)?"
    r"|cdnjs\.cloudflare\.com/ajax/libs/mermaid/[\w.-]+/mermaid(?:\.core|\.esm)?(?:\.min)?\.m?js"
    r")(?:\?[^\s'\"`<>]*)?"
)
_MERMAID_SCRIPT = re.compile(r"<script\b[^>]*?\bsrc\s*=\s*([\"']?)" + _MERMAID_CDN + r"\1[^>]*>[^<]*</script\s*>", re.I | re.S)
_MERMAID_PRELOAD = re.compile(r"<link\b[^>]*?\bhref\s*=\s*([\"']?)" + _MERMAID_CDN + r"\1[^>]*>", re.I | re.S)
_IMPORT_MAP = re.compile(r"<script\b[^>]*\btype\s*=\s*([\"']?)importmap\1[^>]*>(.*?)</script\s*>", re.I | re.S)
_MODULE_NAMESPACE = "{default: globalThis.mermaid, ...globalThis.mermaid}"


def _mermaid_import_patterns(specifier):
    name = r"[A-Za-z_$][\w$]*"
    return [
        (re.compile(r"\bimport\s+(?:(\*\s+as\s+)?(" + name + r")|\{\s*default\s+as\s+(" + name + r")\s*\})\s+from\s+([\"'])" + specifier + r"\4\s*;?"),
         lambda match: "const " + (match.group(2) or match.group(3)) + " = " + (_MODULE_NAMESPACE if match.group(1) else "globalThis.mermaid") + ";"),
        (re.compile(r"\bimport\s+([\"'])" + specifier + r"\1\s*;?"), lambda match: ""),
        (re.compile(r"\bimport\s*\(\s*([\"'])" + specifier + r"\1\s*\)"), lambda match: "Promise.resolve(" + _MODULE_NAMESPACE + ")"),
    ]


def offline_mermaid(source):
    """Rewrite references to the public Mermaid library into the bundled one.

    Returns the HTML and whether the bundled library must be injected before
    it. Classic script tags are removed (the frame provides the global), ESM
    imports of the library become bindings to that global, and an import map
    entry pointing at the library makes the bare "mermaid" specifier local too.
    Other remote resources are left untouched and stay blocked by the frame.
    """
    referenced = False

    def drop(match):
        nonlocal referenced
        referenced = True
        return ""
    result = _MERMAID_SCRIPT.sub(drop, source)
    result = _MERMAID_PRELOAD.sub(drop, result)
    specifiers = [_MERMAID_CDN]
    if any(re.search(_MERMAID_CDN, block.group(2)) for block in _IMPORT_MAP.finditer(result)):
        specifiers.append("mermaid")
    for specifier in specifiers:
        for pattern, replacement in _mermaid_import_patterns(specifier):
            result, count = pattern.subn(replacement, result)
            referenced = referenced or count > 0
    return result, referenced


def data_uri(mime, data):
    return 'data:' + mime + ';base64,' + base64.b64encode(data).decode('ascii')


def codec(payload):
    binary = os.environ.get('YAAM_RENDER_NODE') or shutil.which('node')
    if not binary:
        raise ValueError('The bundled document codec runtime is unavailable')
    result = subprocess.run([binary, '--max-old-space-size=256', str(Path(__file__).with_name('document-adapter.cjs'))],
                            input=json.dumps(payload), capture_output=True, text=True, encoding='utf-8',
                            env={**os.environ, 'ELECTRON_RUN_AS_NODE':'1'}, timeout=20)
    parsed = json.loads(result.stdout)
    if not parsed.get('ok'):
        raise ValueError(parsed.get('code', 'DOCUMENT_INVALID'))
    return parsed['value']


def parse_document(extension, data, catalog=None, *, first_only=False):
    ext = extension.decode('ascii', 'ignore') if isinstance(extension, bytes) else str(extension or '')
    ext = ext.lower().lstrip('.')
    if ext == 'tex':
        return preview_latex(data)
    if ext == 'pptx' or (ext == 'ppt' and data.startswith(b'PK\x03\x04')):
        return {'kind': 'html', 'html': presentation_html(data, catalog if catalog is not None else ui_catalog(), MAX_INLINE_DOCUMENT, first_only=first_only), 'truncated': False,
                'noticeKey': 'This preview may differ from the original document layout.'}
    options = {}
    if ext == 'ppt':
        options = {'firstOnly': first_only, 'htmlLimit': MAX_INLINE_DOCUMENT,
                   'slideLabel': translate('Slide {number}', {'number': '{number}'}, catalog=catalog if catalog is not None else ui_catalog())}
    return codec({'extension': ext, 'bytes': base64.b64encode(data).decode('ascii'), **options})


def preview_location(root, source):
    if not isinstance(root, str) or not isinstance(source, str) or not source or len(source) > 32768 or re.search(r'[\x00-\x1f\x7f-\x9f]', source):
        raise ValueError('Invalid preview path')
    base = Path(root).resolve(strict=True)
    if source.lower().startswith('sandbox:/') and not source.lower().startswith('sandbox://'):
        source = source[8:]
    if source.lower().startswith('file:'):
        url = urlsplit(source)
        if url.netloc not in ('', 'localhost') or url.query or url.fragment:
            raise ValueError('Invalid file URL')
        source = url2pathname(url.path)
    elif re.match(r'^[a-z][a-z0-9+.-]*:', source, re.I) and not (os.name == 'nt' and re.match(r'^[a-z]:[\\/]', source, re.I)):
        raise ValueError('Invalid path scheme')
    if source.startswith(('//', '\\\\')) or re.search(r'[\x00-\x1f\x7f-\x9f]', source):
        raise ValueError('Invalid local path')
    if os.name == 'nt' and ':' in os.path.splitdrive(source)[1]:
        raise ValueError('Invalid file stream')
    raw = Path(source) if Path(source).is_absolute() else base / source
    return base, raw.absolute()


def source_path(root, source):
    base, candidate = preview_location(root, source)
    target = candidate.resolve(strict=True)
    if target == base or (not target.is_relative_to(base)
                          and not attachment_path_is_authorized(candidate, resolved_path=target)):
        raise ValueError('Outside project')
    require_path_readable(target)
    return base, candidate, target


def text_encoding(ext, prefix, offset=0):
    if ext == 'txt' and prefix[:2] in (codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE):
        if offset % 2:
            raise ValueError('Invalid UTF-16 preview offset')
        if offset == 0:
            return 'utf-16'
        return 'utf-16-le' if prefix.startswith(codecs.BOM_UTF16_LE) else 'utf-16-be'
    return 'utf-8' if offset else 'utf-8-sig'


def read_file(root, source, options=None):
    options = options or {}
    base, candidate, target = source_path(root, source)
    fd = os.open(target, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ValueError('Invalid preview file size')
        ext = target.suffix.lower()[1:]
        version = ':'.join(str(value) for value in (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns))
        if options.get('version') and options['version'] != version:
            raise ValueError('File changed during preview; reload it')
        # A fallback card needs metadata only, including empty or large files.
        if ext not in SUPPORTED:
            return target, ext, b'', {'size':before.st_size}
        # Do not allocate the entire file (or run a syntax highlighter) for a
        # large log, source file, JSON or Markdown document. Each request reads
        # at most 64 KiB; a fresh process cannot retain previous chunks either.
        threshold = MAX_TEXT if ext in {'html', 'htm'} else TEXT_CHUNK_BYTES
        if ext == 'tex':
            threshold = MAX_TEX_BYTES
        if ext in set(TEXT) | PAGED_TEXT | MERMAID and before.st_size > threshold:
            offset = options.get('offset', 0)
            if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0 or offset >= before.st_size:
                raise ValueError('Invalid preview offset')
            encoding = text_encoding(ext, stream.read(2) if ext == 'txt' else b'', offset)
            stream.seek(offset)
            data = stream.read(min(TEXT_CHUNK_BYTES, before.st_size - offset))
            decoder = codecs.getincrementaldecoder(encoding)('strict')
            text = decoder.decode(data, final=offset + len(data) >= before.st_size)
            consumed = len(data) - len(decoder.getstate()[0])
            if '\0' in text:
                raise ValueError('Invalid text')
            after = target.stat()
            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or candidate.resolve(strict=True) != target or Path(root).resolve(strict=True) != base:
                raise ValueError('File changed during preview')
            return target, ext, b'', {'text':text, 'offset':offset, 'nextOffset':offset + consumed,
                                     'totalBytes':before.st_size, 'version':version, 'hasMore':offset + consumed < before.st_size}
        if before.st_size > MAX_FILE:
            return target, ext, b'', {'size':before.st_size, 'limited':True}
        if not before.st_size and ext not in ('txt', 'tex'):
            raise ValueError('Invalid preview file size')
        if ext in TEXT or ext in {'html', 'htm', 'csv', 'tsv', 'svg'}:
            if before.st_size > (512000 if ext == 'svg' else MAX_TEXT):
                return target, ext, b'', {'size':before.st_size, 'limited':True}
        data = stream.read(before.st_size + 1)
        after = target.stat()
        if len(data) != before.st_size or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or candidate.resolve(strict=True) != target or Path(root).resolve(strict=True) != base:
            raise ValueError('File changed during preview')
    return target, ext, data, {}


def safe_style(value):
    if not isinstance(value, str) or len(value) > 300:
        return ''
    allowed = []
    for part in value.split(';'):
        if ':' not in part:
            continue
        name, style_value = (piece.strip() for piece in part.split(':', 1))
        name = name.lower()
        if name in ('color', 'background-color') and re.fullmatch(r'#[0-9A-Fa-f]{6}', style_value):
            allowed.append(name + ':' + style_value)
        elif name == 'font-weight' and re.fullmatch(r'bold|[1-9]00', style_value):
            allowed.append(name + ':' + style_value)
        elif name == 'font-style' and style_value == 'italic':
            allowed.append('font-style:italic')
        elif name == 'text-decoration' and style_value == 'underline':
            allowed.append('text-decoration:underline')
        elif name == 'text-align' and style_value in ('left', 'center', 'right', 'justify'):
            allowed.append('text-align:' + style_value)
        elif name == 'vertical-align' and style_value in ('top', 'middle', 'bottom'):
            allowed.append('vertical-align:' + style_value)
        elif name == 'font-size' and re.fullmatch(r'\d+(?:\.\d+)?pt', style_value):
            size = float(style_value[:-2])
            if 6 <= size <= 96:
                allowed.append('font-size:' + style_value)
    return ';'.join(allowed)


def cell_html(value, width=1, height=1):
    attrs = ''
    if width > 1:
        attrs += f' colspan="{width}"'
    if height > 1:
        attrs += f' rowspan="{height}"'
    if isinstance(value, dict):
        style = safe_style(str(value.get('style') or ''))
        if style:
            attrs += ' style="' + html.escape(style, quote=True) + '"'
        value = value.get('text', '')
    return '<td' + attrs + '>' + html.escape(str(value)) + '</td>'


def sheet_rows_html(rows, merges, start, stop, columns=None):
    stop = min(stop, len(rows))
    spans = {}
    for top, left, bottom, right in merges:
        if bottom < start or top >= stop or (columns is not None and left >= columns):
            continue
        first, end = max(top, start), min(bottom + 1, stop)
        width = (min(right + 1, columns) if columns is not None else right + 1) - left
        for r in range(first, end):
            spans[r, left] = (top, width, end - first if r == first else 0)
    parts = []
    for r in range(start, stop):
        parts.append('<tr>')
        c = 0
        count = len(rows[r]) if columns is None else min(len(rows[r]), columns)
        while c < count:
            origin, width, height = spans.get((r, c), (r, 1, 1))
            if height:
                parts.append(cell_html(rows[origin][c], width, height))
            c += width
        parts.append('</tr>')
    return ''.join(parts)


def table_html(sheets, start=0, stop=None):
    parts = []
    for index, sheet in enumerate(sheets):
        rows = sheet.get('rows') or []
        table = sheet_rows_html(rows, sheet.get('merges', ()), start, len(rows) if stop is None else stop)
        parts.append('<details class="YAAM-sheet"' + (' open' if index == 0 else '') + '><summary>' + html.escape(sheet.get('name', '')) + '</summary><div class="YAAM-table-scroll"><table>' + table + '</table></div></details>')
    return ''.join(parts)


def table_thumbnail(rows, merges=()):
    from itertools import islice
    body = sheet_rows_html(list(islice(rows, 6)), merges, 0, 6, 4)
    return '<table class="chat-attachment-sheet">' + body + '</table>'


def spreadsheet_page(sheets, page):
    """Bound the DOM independently of the parser's total-cell memory budget."""
    counts = [max(1, (len(sheet.get('rows', [])) + 99) // 100) for sheet in sheets]
    total = max(1, sum(counts))
    number = min(max(int(page or 1), 1), total)
    remaining = number - 1
    for sheet, count in zip(sheets, counts):
        if remaining < count:
            rendered = table_html([sheet], remaining * 100, (remaining + 1) * 100)
            if len(rendered) > MAX_INLINE_DOCUMENT:
                raise ValueError('Rendered document exceeds preview limit')
            return {'html':rendered, 'page':number, 'pages':total}
        remaining -= count
    return {'html':'', 'page':1, 'pages':1}


def spreadsheet_html(table):
    payload = json.dumps(table).replace('<', '\\u003c')
    return '''<div class="YAAM-pdf-controls"><button id="previous">←</button><span id="page"></span><button id="next">→</button></div><div id="sheet"></div><script>(()=>{let state=''' + payload + ''';let waiting=false;function paint(){document.getElementById('sheet').innerHTML=state.html;document.getElementById('page').textContent=state.page+' / '+state.pages;document.getElementById('previous').disabled=waiting||state.page<=1;document.getElementById('next').disabled=waiting||state.page>=state.pages;}function go(page){waiting=true;paint();parent.postMessage({type:'YAAM-artifact-page',page},'*');}document.getElementById('previous').onclick=()=>go(state.page-1);document.getElementById('next').onclick=()=>go(state.page+1);addEventListener('message',e=>{if(e.source!==parent||e.data?.type!=='YAAM-artifact-page-result')return;waiting=false;if(e.data.result?.table)state=e.data.result.table;paint();});paint();})();</script>'''


def pdf_preview(data, page, thumbnail=False):
    # Share the same MuPDF binding used by the Python study window.
    from engine.study_docs import _fitz, StudyDocsError
    try:
        fitz = _fitz()
    except StudyDocsError as error:
        if not isinstance(error.__cause__, ImportError):
            raise
        # The app can run with a bare or newly recreated Python environment.
        # Use the bundled PDF.js codec on already authorized bytes rather than
        # making every inline PDF depend on that interpreter's binary wheels.
        return codec({'op': 'pdf', 'bytes': base64.b64encode(data).decode('ascii'),
                      'page': int(page or 1), 'thumbnail': thumbnail})
    with fitz.open(stream=data, filetype='pdf') as document:
        if document.needs_pass or not document.page_count:
            raise ValueError('PDF cannot be previewed')
        number = min(max(int(page or 1), 1), document.page_count)
        sheet = document[number - 1]
        scale = min(2, (256 if thumbnail else 1600) / max(sheet.rect.width, sheet.rect.height))
        pix = sheet.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        return {'src':data_uri('image/png', pix.tobytes('png')), 'page':number,
                'pages':document.page_count, 'text':'' if thumbnail else sheet.get_text()[:200000]}


def pdf_html(result, catalog=None):
    text_label = html.escape(translate('Text', catalog=catalog))
    # Interaction only: pagination asks Python to render the requested page.
    payload = json.dumps(result).replace('<', '\\u003c')
    return '''<div class="YAAM-pdf-controls"><button id="previous">←</button><span id="page"></span><button id="next">→</button></div><img id="pdf-page" alt="PDF"><details><summary>''' + text_label + '''</summary><pre id="pdf-text"></pre></details><script>(()=>{let state=''' + payload + ''';let waiting=false;const prev=document.getElementById('previous'),next=document.getElementById('next');function paint(){document.getElementById('pdf-page').src=state.src;document.getElementById('pdf-text').textContent=state.text;document.getElementById('page').textContent=state.page+' / '+state.pages;prev.disabled=waiting||state.page<=1;next.disabled=waiting||state.page>=state.pages;}function go(page){waiting=true;paint();parent.postMessage({type:'YAAM-artifact-page',page},'*');}prev.onclick=()=>go(state.page-1);next.onclick=()=>go(state.page+1);addEventListener('message',e=>{if(e.source!==parent||e.data?.type!=='YAAM-artifact-page-result')return;waiting=false;if(e.data.result?.pdf)state=e.data.result.pdf;paint();});paint();})();</script>'''


def preview_file(root, source, options=None, *, catalog=None):
    options = options or {}
    thumbnail = options.get('thumbnail') is True
    target, ext, data, page = read_file(root, source, options)
    result = {'ok':True, 'name':target.name, 'path':str(target), 'extension':ext, 'd3':'', 'mermaid':'', 'kind':'html'}
    if catalog is None:
        catalog = ui_catalog()

    def render_preview(op, source, **settings):
        return render_content({'op': op, 'source': source, 'options': settings,
                               'labels': catalog['translations']})['value']

    def limited(notice='This file is too large for an inline preview. Open or save the original file.'):
        return {**result, 'kind':'fallback', 'limited':True, 'noticeKey':notice,
                'html':render_preview('fallback', str(target))}
    def code_thumbnail(source):
        excerpt = '\n'.join(source[:2048].split('\n')[:10])
        return {**result, 'kind':'markup', 'html':render_preview('code', excerpt, language=TEXT.get(ext, ''), thumbnail=True)}

    def grid(rows, merges=()):
        return {**result, 'kind':'markup', 'html':table_thumbnail(rows, merges)}

    if 'text' in page:
        if thumbnail:
            if ext in {'csv', 'tsv'}:
                return grid(csv.reader(io.StringIO(page['text']), delimiter='\t' if ext == 'tsv' else ','))
            return code_thumbnail(page['text'])
        return {**result, 'kind':'text-page', 'html':'', 'textPage':page}
    if page.get('limited'):
        return limited()
    if ext not in SUPPORTED:
        return {**result, 'kind':'fallback', 'html':render_preview('fallback', str(target))}
    if ext in {'html', 'htm'}:
        result['html'], mermaid = offline_mermaid(data.decode('utf-8-sig', errors='strict'))
        result['d3'] = (ENGINE_ROOT / 'node_modules/d3/dist/d3.min.js').read_text(encoding='utf-8')
        if mermaid:
            result['mermaid'] = MERMAID_LIBRARY.read_text(encoding='utf-8')
    elif ext in MERMAID:
        text = data.decode('utf-8-sig', errors='strict')
        if '\0' in text:
            raise ValueError('Invalid text')
        result['html'] = render_preview('mermaid', text)
        result['kind'] = 'markup'
    elif ext == 'tex':
        result['kind'] = 'markup'
        result['html'] = preview_latex(data, thumbnail=thumbnail)['html']
    elif ext in TEXT:
        text = data.decode(text_encoding(ext, data), errors='strict')
        if '\0' in text:
            raise ValueError('Invalid text')
        if thumbnail and TEXT[ext] != 'markdown':
            return code_thumbnail(text)
        result['html'] = render_preview('markdown', text, hideFrontmatter=True, previews=False) if TEXT[ext] == 'markdown' else render_preview('code', text, language=TEXT[ext])
        result['kind'] = 'markup'
    elif ext == 'svg':
        image = preview_svg(data.decode('utf-8-sig'))
        if not image:
            raise ValueError('Invalid SVG')
        attributes = ' class="markdown-image"' if thumbnail else ''
        if thumbnail:
            result['kind'] = 'markup'
        result['html'] = '<img' + attributes + ' src="' + html.escape(image['src'], quote=True) + '" alt="' + html.escape(image['title'], quote=True) + '">'
    elif ext in FONT:
        specimen = codec({'extension': ext, 'bytes': base64.b64encode(data).decode('ascii'), 'thumbnail': thumbnail})
        result['kind'] = 'markup'
        result['html'] = '<img class="markdown-image" src="' + specimen['src'] + '" alt="' + html.escape(specimen['alt'], quote=True) + '">'
    elif ext in IMAGE:
        size = 96 if thumbnail else 1600
        try:
            from PIL import Image, ImageOps
            with Image.open(io.BytesIO(data)) as image:
                if image.width * image.height > 40000000:
                    raise ValueError('Image exceeds pixel limit')
                if not thumbnail and ext in {'gif', 'webp'} and getattr(image, 'is_animated', False):
                    src = data_uri('image/' + ext, data)
                else:
                    image = ImageOps.exif_transpose(image)
                    image.thumbnail((size, size))
                    output = io.BytesIO(); image.convert('RGBA').save(output, format='PNG')
                    src = data_uri('image/png', output.getvalue())
        except (ImportError, OSError, SyntaxError):
            # Pillow is optional in the app's interpreter. Use the same bundled
            # byte decoder as attachment previews when it is absent or cannot
            # read a format, without changing the original file or its grant.
            src = codec({'op':'image', 'bytes':base64.b64encode(data).decode('ascii'), 'thumbnail':thumbnail})['src']
        result['kind'] = 'markup'
        result['html'] = '<img class="markdown-image" data-YAAM-file="' + html.escape(str(target), quote=True) + '" src="' + src + '" alt="' + html.escape(target.name, quote=True) + '">'
    elif ext in MEDIA:
        try:
            playback_mime, data, error_key = playback(ext, data)
        except MediaPreviewError as error:
            return limited(str(error))
        tag = 'video' if playback_mime.startswith('video/') else 'audio'
        controls = ' muted' if thumbnail and tag == 'video' else ' controls'
        message = html.escape(translate(error_key, catalog=catalog), quote=True)
        result['html'] = '<' + tag + controls + ' playsinline preload="metadata" data-media-error="' + message + '" src="' + data_uri(playback_mime, data) + '"></' + tag + '>'
        if thumbnail:
            result['kind'] = 'markup'
    elif ext == 'pdf':
        pdf = pdf_preview(data, options.get('page', 1), thumbnail)
        if thumbnail:
            return {**result, 'kind':'markup', 'html':'<img class="markdown-image" alt="" src="' + pdf['src'] + '">'}
        result['pdf'] = pdf
        result['html'] = pdf_html(result['pdf'], catalog)
    elif ext in OFFICE or ext == 'pptx':
        try:
            if thumbnail and (ext == 'pptx' or (ext == 'ppt' and data.startswith(b'PK\x03\x04'))):
                cover = slide_cover(data)
                if cover:
                    return {**result, 'kind':'markup', 'html':'<img class="markdown-image" alt="" src="' + cover + '">'}
            content = parse_document(ext, data, catalog, first_only=thumbnail)
        except ValueError as error:
            if 'DOCUMENT_TOO_LARGE' in str(error):
                return limited()
            raise
        if content['kind'] == 'spreadsheet':
            if thumbnail:
                sheets = content['sheets']
                sheet = next((sheet for sheet in sheets if sheet.get('rows')), {})
                return grid(sheet.get('rows', []), sheet.get('merges', ()))
            try:
                result['table'] = spreadsheet_page(content['sheets'], options.get('page', 1))
            except ValueError:
                return limited()
            result['html'] = spreadsheet_html(result['table'])
        else:
            result['html'] = '<pre>' + html.escape(content['text']) + '</pre>' if content['kind'] == 'text' else content['html']
            if len(result['html']) > MAX_INLINE_DOCUMENT:
                return limited()
        if content.get('truncated'):
            result['html'] += '<p>' + html.escape(translate('Preview is truncated.', catalog=catalog)) + '</p>'
        result['noticeKey'] = content.get('noticeKey', '')
    elif ext in {'csv', 'tsv'}:
        text = data.decode('utf-8-sig', errors='strict')
        reader = csv.reader(io.StringIO(text), delimiter='\t' if ext == 'tsv' else ',')
        if thumbnail:
            return grid(reader)
        rows = []
        for row in reader:
            if len(rows) >= 1000:
                result['truncated'] = True; break
            rows.append([value[:10000] for value in row[:100]])
        result['html'] = table_html([{'name':target.name, 'rows':rows}])
    if len(result['html']) > 48 * 1024 * 1024:
        raise ValueError('Rendered preview exceeds size limit')
    return result
