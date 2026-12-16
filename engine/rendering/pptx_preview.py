"""Render a bounded, static PowerPoint slide canvas from presentation, layout and master parts."""
import base64
import html
import io
import posixpath
import re
from functools import lru_cache
from itertools import islice
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from engine.i18n import translate

NS = {
    'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
    'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
}
PRESENTATION = 'ppt/presentation.xml'


def presentation_archive(data):
    archive = ZipFile(io.BytesIO(data))
    entries = archive.infolist()
    if len(entries) > 4096 or sum(entry.file_size for entry in entries) > 50 * 1024 * 1024:
        archive.close()
        raise ValueError('DOCUMENT_TOO_LARGE')
    if PRESENTATION not in archive.namelist():
        archive.close()
        raise ValueError('DOCUMENT_INVALID')
    return archive


def raster(archive, name, limit, *, scale=False):
    if name not in archive.NameToInfo or limit < 1:
        return ''
    size = archive.getinfo(name).file_size
    if size > limit and (not scale or size > 16 * 1024 * 1024):
        return ''
    data = archive.read(name)
    if data.startswith(b'\xff\xd8\xff'):
        mime = 'jpeg'
    elif data.startswith(b'\x89PNG\r\n\x1a\n'):
        mime = 'png'
    elif data.startswith((b'GIF87a', b'GIF89a')):
        mime = 'gif'
    else:
        return ''
    if size > limit:
        # A camera-sized picture can still fit its box at preview resolution.
        try:
            from PIL import Image
            with Image.open(io.BytesIO(data)) as original:
                if original.width * original.height > 32_000_000:
                    return ''
                for side in (960, 480, 240):
                    original.thumbnail((side, side))
                    stream = io.BytesIO()
                    if 'A' in original.getbands() or 'transparency' in original.info:
                        original.save(stream, 'PNG')
                        mime = 'png'
                    else:
                        original.convert('RGB').save(stream, 'JPEG', quality=80)
                        mime = 'jpeg'
                    data = stream.getvalue()
                    if len(data) <= limit:
                        break
                else:
                    return ''
        except ImportError:
            return ''
        except (Image.DecompressionBombError, OSError, ValueError):
            return ''
    return 'data:image/' + mime + ';base64,' + base64.b64encode(data).decode('ascii')


def slide_cover(data):
    with presentation_archive(data) as archive:
        for name in ('docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png'):
            src = raster(archive, name, 256 * 1024)
            if src:
                return src
    return ''


def xml_part(archive, name):
    if archive.getinfo(name).file_size > 4 * 1024 * 1024:
        raise ValueError('DOCUMENT_TOO_LARGE')
    data = archive.read(name)
    if b'<!DOCTYPE' in data.upper() or b'\x00' in data:
        raise ValueError('DOCUMENT_INVALID')
    return ET.fromstring(data)


def relationships(archive, part):
    directory, name = posixpath.split(part)
    rels = posixpath.join(directory, '_rels', name + '.rels')
    if rels not in archive.NameToInfo:
        return {}
    # Targets are archive entries only. Never resolve a relationship on disk.
    return {rel.get('Id'): (rel.get('Type', '').rsplit('/', 1)[-1],
                            posixpath.normpath(posixpath.join(directory, rel.get('Target', ''))).lstrip('/'))
            for rel in xml_part(archive, rels) if rel.get('TargetMode') != 'External'}


def child(element, path):
    return element.find(path, NS) if element is not None else None


def attrs(element):
    return element.attrib if element is not None else {}


def number(values, key, default=0):
    try:
        # Keep malformed dimensions out of CSS and bound arithmetic on document input.
        return max(-10**12, min(10**12, int(values.get(key, default))))
    except (ValueError, TypeError):
        return default


def attr_style(styles):
    return ' style="' + html.escape(';'.join(f'{k}:{v}' for k, v in styles.items()), quote=True) + '"' if styles else ''


def local(node):
    return node.tag.rsplit('}', 1)[-1]


def color(fill, palette):
    if fill is None:
        return ''
    # tcTxStyle can contain a font reference before its own text color.
    node = next((c for c in fill if local(c) in ('srgbClr', 'schemeClr', 'sysClr')), None)
    if node is None:
        return ''
    value = node.get('val', '')
    if local(node) == 'schemeClr':
        value = palette.get(value, '')
    elif local(node) == 'sysClr':
        value = node.get('lastClr', '')
    if not re.fullmatch('[a-fA-F0-9]{6}', value):
        return ''
    rgb = [int(value[i:i+2], 16) for i in (0, 2, 4)]
    for adjust in node:
        factor = number(adjust.attrib, 'val') / 100000
        if local(adjust) in ('shade', 'lumMod'):
            rgb = [c * factor for c in rgb]
        elif local(adjust) == 'tint':
            rgb = [c + (255-c) * factor for c in rgb]
        elif local(adjust) == 'lumOff':
            rgb = [c + 255 * factor for c in rgb]
    return '#' + ''.join(f'{min(255,max(0,round(c))):02X}' for c in rgb)


def placeholder(shape):
    return child(shape, '*/p:nvPr/p:ph')


def shapes(part):
    tree = child(part, 'p:cSld/p:spTree')
    return list(tree) if tree is not None else []


def cell_background(properties, palette, inherited=''):
    if properties is not None:
        for node in properties:
            if local(node) == 'solidFill':
                return color(node, palette)
            if local(node) in ('noFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'):
                return ''
    return inherited


class Slide:
    def __init__(self, archive, read, rels, presentation, part, width, height, table_styles):
        self.archive, self.rels = archive, rels
        self.width, self.height = width, height
        self.presentation = presentation
        self.table_styles = table_styles
        def related(source, kind):
            return next((target for role, target in rels(source).values() if role == kind), None)
        layout = related(part, 'slideLayout')
        master = related(layout, 'slideMaster')
        theme = read(related(master, 'theme'))
        self.format_scheme = child(theme, 'a:themeElements/a:fmtScheme')
        self.layers = [(name, read(name)) for name in (master, layout, part)]
        self.master, self.layout, self.slide = (node for _, node in self.layers)
        self.layout_slots = {}
        self.master_slots = {}
        for node in shapes(self.layout):
            ph = placeholder(node)
            if ph is not None:
                self.layout_slots[ph.get('idx', '0')] = node
        for node in shapes(self.master):
            ph = placeholder(node)
            if ph is not None:
                self.master_slots[ph.get('type', 'obj')] = node
        scheme = child(theme, 'a:themeElements/a:clrScheme')
        palette = {local(c): color(c, {}).lstrip('#') for c in scheme} if scheme is not None else {}
        aliases = {'tx1':'dk1', 'tx2':'dk2', 'bg1':'lt1', 'bg2':'lt2'}
        aliases.update(attrs(child(self.master, 'p:clrMap')))
        for layer in (self.layout, self.slide):
            aliases.update(attrs(child(layer, 'p:clrMapOvr/a:overrideClrMapping')))
        self.palette = {**palette, **{k:palette.get(v, '') for k,v in aliases.items()}}
        self.fonts = {code: attrs(child(theme, f'a:themeElements/a:fontScheme/a:{kind}Font/a:latin')).get('typeface', '')
                      for code, kind in [('+mj-lt','major'), ('+mn-lt','minor')]}
        self.omitted = False

    def length(self, emu):
        return f'{emu * 100 / self.width:.5f}cqw'

    def run_style(self, pr):
        style = {}
        if pr is None:
            return style
        if 'sz' in pr.attrib:
            style['font-size'] = self.length(127 * number(pr.attrib, 'sz', 1800))
        if 'b' in pr.attrib:
            style['font-weight'] = '700' if pr.get('b') in ('true','1') else '400'
        if 'i' in pr.attrib:
            style['font-style'] = 'italic' if pr.get('i') in ('true','1') else 'normal'
        if 'u' in pr.attrib:
            style['text-decoration'] = 'none' if pr.get('u') == 'none' else 'underline'
        for prop, tag in [('color','solidFill'), ('background-color','highlight')]:
            value = color(child(pr, 'a:' + tag), self.palette)
            if value:
                style[prop] = value
        font = attrs(child(pr, 'a:latin')).get('typeface', '')
        font = self.fonts.get(font, font)
        if re.fullmatch(r"[\w .&()'\-]{1,80}", font):
            style['font-family'] = '"' + font + '",Arial,sans-serif'
        return style

    def text(self, body, ancestors, category, table_text=None):
        if body is None:
            return ''
        paragraphs = []
        for paragraph in body.findall('a:p', NS):
            pr = child(paragraph, 'a:pPr')
            level = min(9, max(1, number(attrs(pr), 'lvl') + 1))
            level_tag = f'a:lvl{level}pPr'
            inherited = [child(self.presentation, 'p:defaultTextStyle/' + level_tag),
                         child(self.master, f'p:txStyles/p:{category}/' + level_tag)]
            inherited.extend(child(shape, 'p:txBody/a:lstStyle/' + level_tag) for shape in ancestors)
            direct = [child(body, 'a:lstStyle/' + level_tag), pr]
            style = {}
            for source in inherited:
                style.update(self.run_style(child(source, 'a:defRPr')))
            if table_text:
                style.update(table_text)
            for source in direct:
                style.update(self.run_style(child(source, 'a:defRPr')))
            bullet = ''
            for source in (s for s in (*inherited, *direct) if s is not None):
                align = {'ctr':'center','r':'right','l':'left','just':'justify'}.get(source.get('algn'))
                if align:
                    style['text-align'] = align
                for prop, key in [('margin-left','marL'), ('text-indent','indent')]:
                    if key in source.attrib:
                        style[prop] = self.length(number(source.attrib, key))
                if child(source, 'a:buNone') is not None:
                    bullet = ''
                marker = child(source, 'a:buChar')
                if marker is not None:
                    bullet = html.escape(marker.get('char','•')) + ' '
            runs = []
            for run in paragraph:
                if local(run) == 'br':
                    runs.append('<br>')
                elif local(run) in ('r','fld'):
                    text = run.findtext('a:t', '', NS)
                    runs.append('<span' + attr_style(self.run_style(child(run, 'a:rPr'))) + '>' + html.escape(text) + '</span>')
            paragraphs.append('<p' + attr_style(style) + '>' + (bullet + ''.join(runs) if runs else '<br>') + '</p>')
        return ''.join(paragraphs)

    def table_region(self, region, fill='', text=None):
        fill = cell_background(child(region, 'a:tcStyle/a:fill'), self.palette, fill)
        ref = child(region, 'a:tcStyle/a:fillRef')
        if ref is not None:
            index = number(ref.attrib, 'idx')
            name, base = ('bgFillStyleLst', 1001) if index >= 1001 else ('fillStyleLst', 1)
            choices = child(self.format_scheme, 'a:' + name)
            fill = ''
            if choices is not None and 0 <= index - base < len(choices):
                choice = choices[index - base]
                if local(choice) == 'solidFill':
                    palette = {**self.palette, 'phClr': color(ref, self.palette).lstrip('#')}
                    fill = color(choice, palette)
        text = dict(text or {})
        props = child(region, 'a:tcTxStyle')
        ink = color(props, self.palette) or color(child(props, 'a:fontRef'), self.palette)
        if ink:
            text['color'] = ink
        for attr, prop, on, off in [('b', 'font-weight', '700', '400'), ('i', 'font-style', 'italic', 'normal')]:
            flag = attrs(props).get(attr)
            if flag in ('on', 'off'):
                text[prop] = on if flag == 'on' else off
        return fill, text

    def table(self, table):
        props = child(table, 'a:tblPr')
        style_id = table.findtext('a:tblPr/a:tableStyleId', '', NS).strip().upper()
        style = self.table_styles.get(style_id)
        whole = self.table_region(child(style, 'a:wholeTbl'))
        header = whole
        if attrs(props).get('firstRow') in ('1', 'true', 'on'):
            header = self.table_region(child(style, 'a:firstRow'), *whole)
        rows = []
        for index, row in enumerate(table.findall('a:tr', NS)):
            row_fill, row_text = header if index == 0 else whole
            cells = []
            for cell in row.findall('a:tc', NS):
                fill = cell_background(child(cell, 'a:tcPr'), self.palette, row_fill)
                cell_style = attr_style({'background-color': fill}) if fill else ''
                text = self.text(child(cell, 'a:txBody'), [], 'otherStyle', row_text)
                cells.append('<td' + cell_style + '>' + text + '</td>')
            rows.append('<tr>' + ''.join(cells) + '</tr>')
        return '<table>' + ''.join(rows) + '</table>'

    def picture(self, part, fill, budget):
        blip = child(fill, 'a:blip')
        _, target = self.rels(part).get(attrs(blip).get('{%(r)s}embed' % NS), ('',''))
        if not target:
            return ''
        src = raster(self.archive, target, max(0, (budget - 300) * 3 // 4), scale=True)
        if not src:
            self.omitted = True
            return ''
        crop = attrs(child(fill, 'a:srcRect'))
        left, top, right, bottom = (number(crop, side) / 100000 for side in ('l','t','r','b'))
        w, h = max(.001, 1-left-right), max(.001, 1-top-bottom)
        style = {'position':'absolute', 'width':f'{100/w:.5f}%', 'height':f'{100/h:.5f}%',
                 'left':f'{-100*left/w:.5f}%', 'top':f'{-100*top/h:.5f}%'}
        return '<img alt=""' + attr_style(style) + ' src="' + src + '">'

    def shape(self, node, part, space, budget, depth=0):
        kind = local(node)
        if kind not in ('sp','pic','graphicFrame','grpSp','cxnSp') or depth > 12:
            return ''
        ph = placeholder(node)
        slot = self.layout_slots.get(ph.get('idx','0')) if ph is not None else None
        role = attrs(placeholder(slot)).get('type', attrs(ph).get('type','obj'))
        master_type = {'ctrTitle':'title','subTitle':'body','obj':'body'}.get(role,role)
        ancestors = [self.master_slots.get(master_type), slot] if ph is not None else []
        chain = [*ancestors, node]
        path = {'grpSp':'p:grpSpPr/a:xfrm','graphicFrame':'p:xfrm'}.get(kind, 'p:spPr/a:xfrm')
        xfrm = next((xf for s in reversed(chain) if (xf := child(s, path)) is not None), None)
        origin_x, origin_y, width, height = space
        off, ext = attrs(child(xfrm, 'a:off')), attrs(child(xfrm, 'a:ext'))
        style = {'left':f'{(number(off,"x")-origin_x)*100/width:.5f}%',
                 'top':f'{(number(off,"y")-origin_y)*100/height:.5f}%',
                 'width':f'{number(ext,"cx",width)*100/width:.5f}%',
                 'height':f'{number(ext,"cy",height)*100/height:.5f}%'}
        xf = attrs(xfrm)
        transforms = []
        if 'rot' in xf:
            transforms.append(f'rotate({number(xf,"rot")/60000:.5f}deg)')
        for axis in ('H','V'):
            if xf.get('flip'+axis) in ('1','true'):
                transforms.append('scale' + ('X' if axis == 'H' else 'Y') + '(-1)')
        if transforms:
            style['transform'] = ' '.join(transforms)
        if kind == 'grpSp':
            off, ext = attrs(child(xfrm,'a:chOff')), attrs(child(xfrm,'a:chExt'))
            inner = (number(off,'x'), number(off,'y'), max(1,number(ext,'cx',width)), max(1,number(ext,'cy',height)))
            content = self.objects(node, part, inner, budget - 250, depth + 1)
        elif kind == 'pic':
            content = self.picture(part, child(node, 'p:blipFill'), budget - 250)
        elif kind == 'graphicFrame':
            table = child(node, 'a:graphic/a:graphicData/a:tbl')
            if table is None:
                return ''
            content = self.table(table)
        else:
            fill = color(child(node,'p:spPr/a:solidFill'), self.palette)
            if not fill and child(node,'p:spPr/a:noFill') is None:
                ref = child(node,'p:style/a:fillRef')
                if number(attrs(ref),'idx'):
                    fill = color(ref, self.palette)
            if fill:
                style['background-color'] = fill
            if attrs(child(node,'p:spPr/a:prstGeom')).get('prst') == 'ellipse':
                style['border-radius'] = '50%'
            ln = child(node,'p:spPr/a:ln')
            stroke = color(child(ln,'a:solidFill'),self.palette)
            if stroke:
                style['border'] = self.length(number(attrs(ln),'w',12700)) + ' solid ' + stroke
            body = child(node,'p:txBody')
            body_pr = {}
            for s in chain:
                body_pr.update(attrs(child(s, 'p:txBody/a:bodyPr')))
            category = {'title':'titleStyle','body':'bodyStyle'}.get(master_type, 'otherStyle') if ph is not None else 'otherStyle'
            content = self.text(body, ancestors, category)
            if content:
                style['display'] = 'flex'
                style['flex-direction'] = 'column'
                style['justify-content'] = {'ctr':'center','b':'flex-end'}.get(body_pr.get('anchor'),'flex-start')
                style['padding'] = ' '.join(self.length(number(body_pr,k,v)) for k,v in
                                            [('tIns',45720),('rIns',91440),('bIns',45720),('lIns',91440)])
        return '<div' + attr_style(style) + '>' + content + '</div>'

    def objects(self, nodes, part, space, budget, depth=0):
        pieces = []
        for node in nodes:
            piece = self.shape(node, part, space, budget, depth)
            if len(piece) > budget:
                self.omitted = True
                continue
            pieces.append(piece)
            budget -= len(piece)
        return ''.join(pieces)

    def render(self, label, budget):
        space = (0,0,self.width,self.height)
        bg_part, bg = next(((part, bg) for part, layer in reversed(self.layers)
                            if (bg := child(layer, 'p:cSld/p:bg')) is not None), (None, None))
        paper = color(child(bg,'p:bgPr/a:solidFill'),self.palette) or color(child(bg,'p:bgRef'),self.palette) or '#FFFFFF'
        style = {'aspect-ratio':f'{self.width}/{self.height}', 'background-color':paper}
        head = '<section class="YAAM-slide" title="' + html.escape(label, quote=True) + '"' + attr_style(style) + '>'
        layers = []
        budget -= len(head) + len('</section>')
        bg_fill = child(bg, 'p:bgPr/a:blipFill')
        if bg_fill is not None:
            background = self.picture(bg_part, bg_fill, budget)
            layers.append(background)
            budget -= len(background)
        for part, layer in self.layers:
            if layer is not self.slide and self.slide.get('showMasterSp') == '0':
                continue
            if layer is self.master and self.layout is not None and self.layout.get('showMasterSp') == '0':
                continue
            nodes = shapes(layer)
            if layer is not self.slide:
                nodes = [node for node in nodes if placeholder(node) is None]
            content = self.objects(nodes, part, space, budget)
            layers.append(content)
            budget -= len(content)
        return head + ''.join(layers) + '</section>'


def presentation_html(data, catalog, limit, *, first_only=False):
    with presentation_archive(data) as archive:
        @lru_cache(maxsize=32)
        def read(name):
            return xml_part(archive, name) if name in archive.NameToInfo else None

        @lru_cache(maxsize=32)
        def rels(name):
            return relationships(archive, name) if name else {}

        presentation = read(PRESENTATION)
        size = attrs(child(presentation,'p:sldSz'))
        width = max(1, number(size,'cx',9144000))
        height = max(1, number(size,'cy',6858000))
        opening = f'<article data-pptx-slides style="--pptx-ratio:{width/height:.8f}">'
        parts = [opening]
        remaining = limit - len(opening) - len('</article>')
        notice = '<p>' + html.escape(translate('Preview is truncated.', catalog=catalog)) + '</p>'
        targets = rels(PRESENTATION)
        styles_part = read(next((target for role, target in targets.values() if role == 'tableStyles'), None))
        table_styles = {}
        if styles_part is not None:
            table_styles = {s.get('styleId').upper(): s for s in styles_part.findall('a:tblStyle', NS)
                            if s.get('styleId')}
            table_styles[''] = table_styles.get(styles_part.get('def', '').upper())
        ids = presentation.findall('p:sldIdLst/p:sldId', NS)
        truncated = not first_only and len(ids) > 200
        for index, slide_id in enumerate(islice(ids, 1 if first_only else 200), 1):
            _, part = targets.get(slide_id.get('{%(r)s}id' % NS), ('', None))
            if read(part) is None:
                raise ValueError('DOCUMENT_INVALID')
            slide = Slide(archive, read, rels, presentation, part, width, height, table_styles)
            label = translate('Slide {number}', {'number':index}, catalog)
            section = slide.render(label, remaining - len(notice))
            if len(section) + len(notice) > remaining:
                truncated = True
                break
            parts.append(section)
            remaining -= len(section)
            truncated |= slide.omitted
        if len(parts) == 1:
            raise ValueError('DOCUMENT_INVALID')
        if truncated and not first_only:
            parts.append(notice)
        return ''.join(parts) + '</article>'
