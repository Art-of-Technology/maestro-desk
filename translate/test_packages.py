import hashlib
import io
import json
import shutil
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from packages import Installer, unpack


def archive(extra=None):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w:gz') as tar:
        for pair in ('en-de', 'de-en'):
            for name in ('model.bin', 'config.json', 'source.spm', 'target.spm'):
                item = tarfile.TarInfo(pair + '/' + name)
                item.size = 2
                tar.addfile(item, io.BytesIO(b'{}'))
        if extra:
            tar.addfile(extra)
    return stream.getvalue()


class PackagesTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.data = archive()
        self.entry = {'name': 'German', 'url': 'https://example.invalid/fixed-package', 'bytes': len(self.data),
                      'files': {f'{pair}/{name}': hashlib.sha256(b'{}').hexdigest()
                                for pair in ('en-de', 'de-en') for name in ('model.bin', 'config.json', 'source.spm', 'target.spm')},
                      'sha256': hashlib.sha256(self.data).hexdigest()}
        self.engine = SimpleNamespace(pairs={('en', 'es'): '/existing/en-es', ('es', 'en'): '/existing/es-en'})
        self.installer = Installer(self.engine, self.root, {'de': self.entry, 'fr': {**self.entry, 'name': 'French'}})
        self.installer.check = lambda folder: None

    def run_install(self, data=None):
        with patch('packages.urllib.request.urlopen', return_value=io.BytesIO(self.data if data is None else data)):
            self.installer.install('de')

    def test_verified_install_activates_both_directions_and_survives_restart(self):
        self.run_install()
        self.assertTrue(self.installer.installed('de'))
        self.assertEqual(self.engine.pairs[('en', 'es')], '/existing/en-es')
        restored = Installer(SimpleNamespace(pairs={}), self.root, {'de': self.entry})
        restored.check = lambda folder: None
        restored.restore()
        self.assertTrue(restored.installed('de'))
        self.assertEqual(restored.listing()['active'], None)

    def test_tampered_or_truncated_download_never_activates(self):
        for data in (b'bad', self.data + b'excess'):
            self.run_install(data)
            self.assertFalse(self.installer.installed('de'))
            self.assertEqual(self.installer.states['de']['status'], 'failed')
            self.assertFalse(list(self.root.glob('.install-*')))

    def test_bad_model_is_not_activated_and_retry_can_succeed(self):
        def fail(folder):
            raise RuntimeError('Model check failed')
        self.installer.check = fail
        self.run_install()
        self.assertFalse(self.installer.installed('de'))
        self.installer.check = lambda folder: None
        self.run_install()
        self.assertTrue(self.installer.installed('de'))

    def test_archive_rejects_traversal_links_and_unexpected_files(self):
        for name, kind in [('../outside', tarfile.REGTYPE), ('en-de/../../outside', tarfile.REGTYPE),
                           ('en-de/code.py', tarfile.REGTYPE), ('en-de/config.json', tarfile.SYMTYPE)]:
            item = tarfile.TarInfo(name)
            item.type, item.linkname = kind, '/outside'
            source = self.root / 'bad.tar.gz'
            source.write_bytes(archive(item))
            destination = self.root / 'unpacked'
            destination.mkdir(exist_ok=True)
            with self.assertRaises(ValueError):
                unpack(source, destination, 'de')
            self.assertFalse(list(destination.iterdir()))

    def test_start_allowlist_single_job_and_idempotency(self):
        with patch('packages.threading.Thread') as worker:
            with self.assertRaises(ValueError):
                self.installer.start('../de')
            self.installer.start('de')
            self.installer.start('de')
            self.assertEqual(worker.call_count, 1)
            with self.assertRaises(RuntimeError):
                self.installer.start('fr')

    def test_insufficient_disk_does_not_queue_job(self):
        with patch('packages.shutil.disk_usage', return_value=SimpleNamespace(free=1)):
            with self.assertRaises(RuntimeError):
                self.installer.start('de')
        self.assertIsNone(self.installer.active)

    def test_restart_marks_interrupted_job_retryable(self):
        self.installer.state('de', 'downloading')
        stage = self.root / '.install-interrupted'
        stage.mkdir()
        self.installer.restore()
        self.assertEqual(self.installer.states['de']['status'], 'failed')
        self.assertFalse(stage.exists())

    def test_failed_worker_start_can_be_retried(self):
        with patch('packages.threading.Thread') as worker:
            worker.return_value.start.side_effect = RuntimeError('No threads available')
            with self.assertRaises(RuntimeError):
                self.installer.start('de')
        self.assertIsNone(self.installer.active)
        self.assertEqual(self.installer.states['de']['status'], 'failed')

    def test_invalid_saved_status_does_not_block_existing_languages(self):
        for value in ('null', '[]', '{"de": "invalid"}', '{"de": {}}', '{"de": {"status": "unknown"}}',
                      '{"de": {"status": "failed", "message": 7}}'):
            (self.root / 'status.json').write_text(value)
            restored = Installer(self.engine, self.root, {'de': self.entry})
            restored.restore()
            self.assertTrue(restored.installed('es'))
            entry = next(item for item in restored.listing()['languages'] if item['code'] == 'de')
            self.assertEqual(entry['status'], 'available')
            self.assertIsNone(entry['message'])

    def test_missing_restored_directions_are_not_activated_and_can_be_repaired(self):
        for missing in (('de-en',), ('de-en', 'en-de')):
            self.run_install()
            for pair in missing:
                shutil.rmtree(self.root / 'de' / pair)
            restored = Installer(SimpleNamespace(pairs={}), self.root, {'de': self.entry})
            restored.check = lambda folder: None
            restored.restore()
            self.assertFalse(restored.installed('de'))
            self.assertEqual(restored.states['de']['status'], 'failed')
            with patch('packages.threading.Thread') as worker:
                restored.start('de')
                worker.return_value.start.assert_called_once()

    def test_restoration_does_not_require_writable_status_storage(self):
        self.run_install()
        restored = Installer(SimpleNamespace(pairs={}), self.root, {'de': self.entry})
        restored.check = lambda folder: None
        with patch.object(Path, 'write_text', side_effect=PermissionError('Read-only storage')):
            restored.restore()
        self.assertTrue(restored.installed('de'))

    def test_failed_status_write_does_not_leave_a_phantom_download(self):
        with patch.object(Path, 'write_text', side_effect=OSError('Storage unavailable')), patch('packages.threading.Thread') as worker:
            with self.assertRaises(OSError):
                self.installer.start('de')
            worker.assert_not_called()
        self.assertIsNone(self.installer.active)
        entry = next(item for item in self.installer.listing()['languages'] if item['code'] == 'de')
        self.assertEqual(entry['status'], 'available')

    def test_changed_persisted_model_is_rejected_before_loading(self):
        self.run_install()
        (self.root / 'de' / 'de-en' / 'model.bin').write_bytes(b'changed model')
        restored = Installer(SimpleNamespace(pairs={}), self.root, {'de': self.entry})
        with patch.object(restored, 'check') as check:
            restored.restore()
            check.assert_not_called()
        self.assertFalse(restored.installed('de'))
        self.assertEqual(restored.states['de']['status'], 'failed')

    def test_download_deadline_does_not_activate_partial_package(self):
        with patch('packages.time.monotonic', side_effect=[0, 0, 1801]):
            self.run_install()
        self.assertFalse(self.installer.installed('de'))
        self.assertEqual(self.installer.states['de']['status'], 'failed')


if __name__ == '__main__':
    unittest.main()
