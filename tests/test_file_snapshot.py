"""Readiness tests use an injected monotonic clock; Win32 integration is conditional."""
from pathlib import Path
import os
import sys
import ctypes
from contextlib import contextmanager
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch, MagicMock


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(Path('file_snapshot.py').exists(), 'snapshot implementation is missing')
        from file_snapshot import PDFSource, NotReady
        self.NotReady = NotReady
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'document.pdf'
        self.path.write_bytes(b'%PDF-initial')
        self.now = [0.0]
        self.source = PDFSource(self.path, clock=lambda: self.now[0])

    def settle(self):
        self.source.status()
        self.now[0] += 2.1

    def test_debounce_changes_and_recovery(self):
        self.assertFalse(self.source.status()['ready'])
        self.now[0] = 1.9
        self.assertFalse(self.source.status()['ready'])
        self.now[0] = 2.0
        self.assertTrue(self.source.status()['ready'])
        self.path.write_bytes(b'%PDF-more-data')
        self.assertFalse(self.source.status()['ready'])
        self.settle()
        data, version = self.source.snapshot()
        self.assertEqual(data, b'%PDF-more-data')
        self.assertEqual(version, self.source.status()['version'])
        self.path.unlink()
        self.assertFalse(self.source.status()['ready'])
        self.path.write_bytes(b'%PDF-restored')
        self.settle()
        self.assertEqual(self.source.snapshot()[0], b'%PDF-restored')

    def test_pdf_size_limit_accepts_exact_boundary(self):
        import file_snapshot
        self.assertEqual(file_snapshot.MAX_PDF_BYTES, 256 * 1024 * 1024)
        self.settle()
        with patch.object(file_snapshot, 'MAX_PDF_BYTES', self.path.stat().st_size):
            self.assertEqual(self.source.snapshot()[0], b'%PDF-initial')

    def test_invalid_pdf_bytes_are_left_for_pdfjs_validation(self):
        self.path.write_bytes(b'corrupt unfinished output')
        self.settle()
        self.assertEqual(self.source.snapshot()[0], b'corrupt unfinished output')

    def test_reject_changed_during_read(self):
        import file_snapshot
        self.settle()
        original = file_snapshot.read_snapshot
        def changing(path):
            result = original(path)
            path.write_bytes(b'%PDF-changed-after-read')
            return result
        with patch.object(file_snapshot, 'read_snapshot', changing):
            with self.assertRaises(self.NotReady):
                self.source.snapshot()

    def test_reject_atomic_replacement_during_read(self):
        import file_snapshot
        self.settle()
        original = file_snapshot.read_snapshot
        def replacing(path):
            result = original(path)
            other = path.with_suffix('.new')
            other.write_bytes(b'%PDF-other')
            other.replace(path)
            return result
        with patch.object(file_snapshot, 'read_snapshot', replacing):
            with self.assertRaises(self.NotReady):
                self.source.snapshot()

    def test_failed_read_closes_the_snapshot_stream(self):
        import file_snapshot
        opened = []
        @contextmanager
        def broken_stream(path):
            with path.open('rb') as stream:
                opened.append(stream)
                def fail(_size):
                    raise OSError('read interrupted')
                yield SimpleNamespace(fileno=stream.fileno, read=fail)
        with patch.object(file_snapshot, 'snapshot_stream', broken_stream):
            with self.assertRaises(OSError):
                file_snapshot.read_snapshot(self.path)
        self.assertTrue(opened[0].closed)

    def test_sharing_failure_is_retryable(self):
        self.settle()
        with patch('file_snapshot.read_snapshot', side_effect=PermissionError('busy')):
            with self.assertRaises(self.NotReady):
                self.source.snapshot()
        self.assertEqual(self.source.snapshot()[0], b'%PDF-initial')

    def test_mock_windows_capture_uses_deny_write_flags_and_same_handle(self):
        # Verify the ABI call boundary on POSIX; this is NOT native Windows proof.
        import file_snapshot
        kernel = MagicMock()
        kernel.CreateFileW.return_value = 1234
        descriptor = os.open(self.path, os.O_RDONLY)
        bridge = SimpleNamespace(open_osfhandle=MagicMock(return_value=descriptor))
        with patch.object(file_snapshot.os, 'name', 'nt'), patch.object(os, 'O_BINARY', 0, create=True), \
             patch.object(ctypes, 'WinDLL', return_value=kernel, create=True), patch.dict(sys.modules, msvcrt=bridge):
            with file_snapshot.snapshot_stream(self.path) as stream:
                self.assertEqual(stream.read(), b'%PDF-initial')
                self.assertEqual(stream.fileno(), descriptor)
        kernel.CreateFileW.assert_called_once_with(str(self.path), 0x80000000, 0x1 | 0x4, None, 3, 0x80, None)
        bridge.open_osfhandle.assert_called_once_with(1234, os.O_RDONLY)
        kernel.CloseHandle.assert_not_called()  # The descriptor owns the HANDLE.
        with self.assertRaises(OSError):
            os.fstat(descriptor)

    def test_mock_windows_handle_closed_if_descriptor_conversion_fails(self):
        import file_snapshot
        kernel = MagicMock()
        kernel.CreateFileW.return_value = 1234
        bridge = SimpleNamespace(open_osfhandle=MagicMock(side_effect=OSError('conversion failed')))
        with patch.object(file_snapshot.os, 'name', 'nt'), patch.object(os, 'O_BINARY', 0, create=True), \
             patch.object(ctypes, 'WinDLL', return_value=kernel, create=True), patch.dict(sys.modules, msvcrt=bridge):
            with self.assertRaises(OSError):
                with file_snapshot.snapshot_stream(self.path):
                    self.fail('conversion should not yield a stream')
        kernel.CloseHandle.assert_called_once_with(1234)

    @unittest.skipUnless(os.name == 'nt', 'requires a real native Windows runtime')
    def test_real_windows_multiple_writers_block_snapshot(self):
        self.settle()
        with self.path.open('ab') as first, self.path.open('ab') as second:
            first.flush()
            second.flush()
            with self.assertRaises(self.NotReady):
                self.source.snapshot()
        self.settle()
        self.assertEqual(self.source.snapshot()[0], b'%PDF-initial')

    @unittest.skipUnless(os.name == 'nt', 'requires a real native Windows runtime')
    def test_real_windows_writable_mapping_blocks_snapshot(self):
        import mmap
        self.settle()
        with self.path.open('r+b') as stream:
            mapping = mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_WRITE)
        try:
            with self.assertRaises(self.NotReady):
                self.source.snapshot()
        finally:
            mapping.close()


if __name__ == '__main__':
    unittest.main()
