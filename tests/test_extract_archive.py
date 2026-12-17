import gzip
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from engine import extract_archive


class ArchiveReaderTests(unittest.TestCase):
    def test_tar_gzip_use_only_the_standard_library(self):
        body = b'content'
        name = 'documenti/' + 'è' * 64 + '.txt'
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as pack:
            member = tarfile.TarInfo(name)
            member.size = len(body)
            pack.addfile(member, io.BytesIO(body))
        tar = raw.getvalue()
        cases = [('sample.tar', tar, name), ('sample.TAR.GZ', gzip.compress(tar), name),
                 ('sample.tgz', gzip.compress(tar), name), ('sample.txt.gz', gzip.compress(body), 'sample.txt')]
        with patch.object(extract_archive, 'reader', side_effect=AssertionError('unexpected libarchive use')):
            for archive, data, expected in cases:
                with self.subTest(archive=archive), tempfile.TemporaryDirectory() as temporary:
                    folder = Path(temporary)
                    extract_archive.extract(io.BufferedReader(io.BytesIO(data)), folder, archive)
                    self.assertEqual((folder / expected).read_bytes(), body)

    def test_expanded_bytes_and_entry_limits(self):
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode='w') as pack:
                pack.addfile(tarfile.TarInfo('one'))
                pack.addfile(tarfile.TarInfo('two'))
            with patch.object(extract_archive, 'MAX_ENTRIES', 1), self.assertRaises(ValueError):
                extract_archive.extract_tar(io.BytesIO(data.getvalue()), folder)
            with patch.object(extract_archive, 'MAX_BYTES', 8), self.assertRaises(ValueError):
                extract_archive.gunzip(io.BufferedReader(io.BytesIO(gzip.compress(b'123456789'))), io.BytesIO())
