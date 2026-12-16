"""Read a self-contained LaTeX document as static HTML with native MathML."""
import html
import os
import re
import subprocess
from html.parser import HTMLParser
from importlib.resources import files
from xml.etree import ElementTree as ET

MAX_TEX_BYTES = 512 * 1024
_TAGS = set("""
    header section article h1 h2 h3 h4 h5 h6 div span p br hr strong em b i u s small sup sub
    blockquote pre code ol ul li dl dt dd figure figcaption table caption thead tbody tfoot tr td th
    math semantics annotation mrow mi mn mo mtext ms mspace mfrac msqrt mroot mstyle mpadded
    mphantom mfenced menclose msub msup msubsup munder mover munderover mmultiscripts mprescripts
    none mtable mtr mtd maligngroup malignmark
""".split())
_ATTRS = set("""
    display mathvariant mathsize mathcolor stretchy fence separator form accent accentunder
    lspace rspace linethickness notation columnalign rowalign columnspan rowspan colspan
    columnspacing rowspacing movablelimits largeop encoding start
""".split())


class _StaticBody(HTMLParser):
    """Keep document text, structure and MathML. Rebuild every node and attribute."""

    def __init__(self):
        super().__init__()
        self.article = ET.Element('article', {'class': 'latex-document'})
        self.stack = [self.article]
        self.in_body = False
        self.skip = ''

    def handle_starttag(self, tag, attrs):
        if tag == 'body':
            self.in_body = True
        if not self.in_body or self.skip:
            return
        if tag in ('script', 'style', 'iframe', 'object'):
            self.skip = tag
        elif tag == 'img':
            attrs = dict(attrs)
            self.handle_data(attrs.get('alt') or attrs.get('src') or '')
        elif tag in _TAGS:
            attributes = {name: value for name, value in attrs if name in _ATTRS and value is not None}
            element = ET.SubElement(self.stack[-1], tag, attributes)
            if tag not in ('br', 'hr'):
                self.stack.append(element)

    def handle_endtag(self, tag):
        if self.skip:
            if self.skip == tag:
                self.skip = ''
        elif tag == 'body':
            self.in_body = False
        elif len(self.stack) > 1 and self.stack[-1].tag == tag:
            self.stack.pop()

    def handle_data(self, data):
        if self.in_body and not self.skip:
            node = self.stack[-1]
            if len(node):
                node[-1].tail = (node[-1].tail or '') + data
            else:
                node.text = (node.text or '') + data


def _static_body(output, thumbnail):
    parser = _StaticBody()
    parser.feed(output.decode('utf-8'))
    parser.close()
    body = parser.article
    if not ''.join(body.itertext()).strip():
        return ''
    if thumbnail:
        del body[4:]
    return ET.tostring(body, method='html', encoding='unicode')


def preview_latex(data, *, thumbnail=False):
    if len(data) > MAX_TEX_BYTES:
        raise ValueError('LaTeX document too large')
    source = data.decode('utf-8-sig')
    if '\0' in source:
        raise ValueError('Invalid LaTeX text')
    fragment = source.strip()
    # A .tex file may contain just one un-delimited mathematical expression.
    math_delimiter_or_document = r'\\(?:[()[\]]|begin|end|text\w*|documentclass|section|input|include)'
    math_operator = r'\\(?:frac|sqrt|int|sum|lim|partial|alpha|omega)\b|[_^=]'
    if ('\n' not in fragment and '$' not in fragment
            and not re.search(math_delimiter_or_document, fragment) and re.search(math_operator, fragment)):
        fragment = '\\[' + fragment + '\\]'
    markup = ''
    try:
        pandoc = files('pypandoc').joinpath('files', 'pandoc.exe' if os.name == 'nt' else 'pandoc')
        # Only stdin is supplied to the sandboxed reader. Includes and image
        # references cannot grant access to neighbouring documents or URLs.
        result = subprocess.run(
            [str(pandoc), '--sandbox', '--from=latex', '--to=html5', '--mathml', '--standalone',
             '--wrap=none', '+RTS', '-M128m', '-K8m', '-RTS'],
            input=fragment.encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
        )
        if result.returncode == 0 and len(result.stdout) <= 2 * 1024 * 1024:
            markup = _static_body(result.stdout, thumbnail)
    except (ImportError, OSError, RecursionError, subprocess.TimeoutExpired):
        pass
    if not markup:
        literal = source[:2048] if thumbnail else source
        markup = '<pre class="latex-source"><code>' + html.escape(literal) + '</code></pre>'
    return {'kind': 'latex', 'html': markup, 'text': source}
