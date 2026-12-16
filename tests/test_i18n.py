import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.i18n import ui_catalog, translate


class I18nTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='YAAM-i18n-python-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        (self.home / '.YAAM/lang').mkdir(parents=True)
        (self.home / '.YAAM/YAAM-general-settings.json').write_text(json.dumps({'language': 'it'}))
        (self.home / '.YAAM/lang/it.json').write_text(json.dumps({'lang_name': 'Italiano', 'translations': {'Send': 'Manda', 'Page {{page}} of {{pages}}': '{pages}'}}))

    def test_standalone_windows_share_the_selected_catalog_and_custom_overrides(self):
        catalog = ui_catalog(self.home)
        self.assertEqual(catalog['language'], 'it')
        self.assertEqual(translate('Send', catalog=catalog), 'Manda')
        self.assertEqual(translate('Page {{page}} of {{pages}}', {'page': 2, 'pages': 3}, catalog), 'Pagina 2 di 3')
        self.assertEqual(translate('{name} / {other}', {'name': '{other}', 'other': 'B'}, catalog), '{other} / B')

    def test_conflicting_groups_preserve_the_original_file_for_diagnosis(self):
        from engine.languages import load
        path = self.home / '.YAAM/lang/it.json'
        for table in ({'chat_composer': {'Send': 'Uno'}, 'ui_common': {'Send': 'Due'}},
                      {'chat_composer': {'Send': 'Uno'}, 'Send': 'Due'},
                      {'chat_composer': ['Uno']}):
            with self.subTest(table=table):
                original = json.dumps({'lang_name': 'Italiano', 'translations': table})
                path.write_text(original)
                self.assertFalse(load(self.home)['ok'])
                self.assertEqual(path.read_text(), original)
                self.assertEqual(ui_catalog(self.home)['translations']['Send'], 'Invia')

    def test_corrupt_pack_uses_bundled_italian(self):
        (self.home / '.YAAM/lang/it.json').write_text('{broken')
        self.assertEqual(ui_catalog(self.home)['translations']['Send'], 'Invia')

    def test_print_window_translates_its_rendered_controls_and_acknowledgment(self):
        from engine.print_dialog import render_page
        with patch('engine.i18n.Path.home', return_value=self.home):
            page = render_page('<<<YAAM_THINK>>>Thought<<<YAAM_END_THINK>>>', chunks=[{'type': 'thinking', 'text': 'Thought'}])
        self.assertIn('"language": "it"', page)
        self.assertIn('"Send": "Manda"', page)
        self.assertIn('button.textContent = t("OK")', page)
        self.assertNotIn('__I18N__', page)
        self.assertIn('Ragionamento', page)

    def test_study_window_and_whiteboard_translate_controls_and_preserve_literal_titles(self):
        from engine.study_docs import _html as study_page
        from engine.whiteboard import _html as whiteboard_page
        title = '[[text:Undo]] <draft> __STYLE__'
        overrides = {'Pen': 'A "B" & C', 'Could not reach the chat.': 'Test <tag>'}
        (self.home / '.YAAM/lang/it.json').write_text(json.dumps({'translations': overrides}))
        with patch('engine.i18n.Path.home', return_value=self.home):
            study, board = study_page(title), whiteboard_page(title)
        for page in (study, board):
            self.assertIn('<title>[[text:Undo]] &lt;draft&gt; __STYLE__</title>', page)
            self.assertIn('<html lang="it">', page)
        self.assertIn('aria-label="A &quot;B&quot; &amp; C"', board)
        self.assertIn('aria-label="Evidenzia e chiedi una spiegazione"', study)
        self.assertIn('Apri un documento dalla chat.', study)
        self.assertIn(r'Test \u003ctag>', study)

    def test_artifact_controls_use_selected_language_and_preserve_document_content(self):
        from engine.rendering import render_content
        from engine.rendering.artifacts import preview_file, pdf_html
        source = self.home / 'notes.md'
        source.write_text('- [ ] Keep this text')
        catalog = ui_catalog(self.home)
        rendered = preview_file(str(self.home), str(source), catalog=catalog)['html']
        self.assertIn('aria-label="Attività"', rendered)
        self.assertIn('Keep this text', rendered)
        image = render_content({'op': 'markdown', 'source': '![](missing.png)', 'labels': catalog['translations']})
        self.assertIn('Immagine non disponibile', image['value'])
        self.assertIn('<summary>Testo</summary>', pdf_html({'page': 1, 'pages': 1}, catalog))

    def test_cli_run_error_localizes_the_message_and_preserves_its_path(self):
        import io
        from contextlib import redirect_stderr
        from engine.cli import main
        project = self.home / 'demo-{name}'
        project.mkdir()
        settings = self.home / '.YAAM/YAAM-general-settings.json'
        for language, expected in [('it', 'Cartella "YAAM-data" mancante.'),
                                   ('en', 'Missing folder "YAAM-data".')]:
            with self.subTest(language=language):
                settings.write_text(json.dumps({'language': language}))
                output = io.StringIO()
                with patch('engine.i18n.Path.home', return_value=self.home), redirect_stderr(output):
                    self.assertEqual(main(['run', '--project', str(project), '--node', 'example']), 2)
                self.assertIn(expected, output.getvalue())
                self.assertIn(str(project), output.getvalue())

    def test_cli_help_uses_the_selected_catalog(self):
        import io
        from contextlib import redirect_stdout
        from engine.cli import main
        output = io.StringIO()
        with patch('engine.i18n.Path.home', return_value=self.home), redirect_stdout(output), self.assertRaises(SystemExit) as stop:
            main(['run', '--help'])
        self.assertEqual(stop.exception.code, 0)
        self.assertIn('Nome del singolo nodo da eseguire', output.getvalue())
        self.assertTrue(output.getvalue().startswith('uso: '))
        self.assertIn('opzioni:', output.getvalue())
        self.assertIn('mostra questo messaggio di aiuto ed esce', output.getvalue())
