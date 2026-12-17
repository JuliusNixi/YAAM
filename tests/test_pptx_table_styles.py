import io
import unittest
from zipfile import ZipFile

from lxml import html
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Inches

from engine.rendering.pptx_preview import NS, presentation_html


class TableStyleTests(unittest.TestCase):
    def test_table_style_precedence(self):
        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        known = '{AB123456-0000-0000-0000-000000000001}'
        unknown = '{AB123456-0000-0000-0000-000000000002}'
        for index, (first_row, style_id) in enumerate([('1', known), ('0', known), (None, known), ('1', unknown)]):
            table = slide.shapes.add_table(2, 2, 0, Inches(index), Inches(5), Inches(1)).table
            props = table._tbl.tblPr
            if first_row is None:
                props.attrib.pop('firstRow', None)
            else:
                props.set('firstRow', first_row)
            props.find('a:tableStyleId', NS).text = style_id
            for cell in table.iter_cells():
                cell.text = 'Test'
            override = table.cell(0, 1)
            override.fill.solid()
            override.fill.fore_color.rgb = RGBColor.from_string('CCDD33')
            override.text_frame.paragraphs[0].runs[0].font.color.rgb = RGBColor.from_string('552211')
            transparent = table.cell(1, 1)
            transparent.fill.background()
            transparent.text_frame.paragraphs[0].font.color.rgb = RGBColor.from_string('334455')

        styles = f'''<a:tblStyleLst xmlns:a="{NS['a']}" def="{known}">
          <a:tblStyle styleId="{known}" styleName="Sample">
            <a:wholeTbl><a:tcTxStyle><a:srgbClr val="123456"/></a:tcTxStyle>
              <a:tcStyle><a:fillRef idx="1"><a:srgbClr val="E2E8F0"/></a:fillRef></a:tcStyle></a:wholeTbl>
            <a:firstRow><a:tcTxStyle><a:fontRef idx="minor"><a:srgbClr val="000000"/></a:fontRef>
              <a:schemeClr val="lt1"/></a:tcTxStyle>
              <a:tcStyle><a:fill><a:solidFill><a:srgbClr val="1E3A5F"/></a:solidFill></a:fill></a:tcStyle></a:firstRow>
          </a:tblStyle></a:tblStyleLst>'''
        original, fixture = io.BytesIO(), io.BytesIO()
        deck.save(original)
        with ZipFile(original) as source, ZipFile(fixture, 'w') as dest:
            for entry in source.infolist():
                data = styles if entry.filename == 'ppt/tableStyles.xml' else source.read(entry)
                dest.writestr(entry, data)
        preview = presentation_html(fixture.getvalue(), {'translations': {}}, 65536)
        enabled, disabled, implicit_off, missing = html.fromstring(preview).findall('.//table')

        def property_of(node, prop):
            return dict(item.split(':', 1) for item in node.get('style', '').split(';') if item).get(prop)

        def colors(table, row, column):
            cell = table.findall('tr')[row].findall('td')[column]
            ink = property_of(cell.find('.//span'), 'color') or property_of(cell.find('p'), 'color')
            return property_of(cell, 'background-color'), ink

        self.assertEqual(colors(enabled, 0, 0), ('#1E3A5F', '#FFFFFF'))
        self.assertEqual(colors(enabled, 1, 0), ('#E2E8F0', '#123456'))
        self.assertEqual(colors(disabled, 0, 0), ('#E2E8F0', '#123456'))
        self.assertEqual(colors(implicit_off, 0, 0), ('#E2E8F0', '#123456'))
        self.assertEqual(colors(missing, 0, 0), (None, '#000000'))  # Master text color.
        for table in (enabled, disabled, implicit_off, missing):
            self.assertEqual(colors(table, 0, 1), ('#CCDD33', '#552211'))
            self.assertEqual(colors(table, 1, 1), (None, '#334455'))
