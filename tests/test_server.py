"""Real HTTP tests for fixed-source serving and mutable PDF snapshots."""
import json
import shutil
import subprocess
import io
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
from io import StringIO
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import urlopen, Request

ROOT = Path(__file__).resolve().parents[1]


class KeybindingCatalogTests(unittest.TestCase):
    def test_commented_default_config_is_loaded_beside_server_and_can_be_overridden(self):
        import server
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'viewer.json').write_text(
                '{\n  "keybindings": {\n    // "nextPage": ["N"]\n    "reload": ["J"] // Local binding\n  }\n}',
                encoding='utf-8')
            explicit = root / 'custom.json'
            explicit.write_text('{"keybindings":{"reload":["K"]}}', encoding='utf-8')
            fake = SimpleNamespace(server_port=8000, serve_forever=lambda: None, server_close=lambda: None)
            with patch.object(server, 'ROOT', root), patch.object(server, 'create_server', return_value=fake) as create:
                with redirect_stdout(io.StringIO()):
                    server.main([])
                    self.assertEqual(create.call_args.kwargs['keybindings'], {'reload': ['J']})
                    server.main(['--config', str(explicit)])
                    self.assertEqual(create.call_args.kwargs['keybindings'], {'reload': ['K']})
            explicit.write_text('{"keybindings":{"reload":["R//text"]}}', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'R//text'):
                server.read_keybindings(explicit)

    @unittest.skipUnless(shutil.which('node'), 'requires Node to inspect browser defaults')
    def test_browser_defaults_are_accepted_by_the_server_config(self):
        from server import KEY_ACTIONS, read_keybindings
        defaults = subprocess.check_output(['node', '--input-type=module', '-e',
            'import { SHORTCUTS } from "./viewer-keybindings.mjs";'
            'const keybindings = Object.fromEntries(Object.entries(SHORTCUTS)'
            '.map(([action, [, ...chords]]) => [action, chords]));'
            'process.stdout.write(JSON.stringify({keybindings}));'],
            cwd=ROOT, timeout=5)
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'viewer.json'
            config.write_bytes(defaults)
            canonical = read_keybindings(config)
            template = ROOT / 'viewer.json'
            self.assertEqual(read_keybindings(template), {})
            examples = [line.strip()[3:] for line in template.read_text(encoding='utf-8').splitlines()
                        if line.strip().startswith('// "')]
            config.write_text('{"keybindings":{' + ','.join(examples) + '}}', encoding='utf-8')
            self.assertEqual(read_keybindings(config), canonical)
        self.assertEqual(set(canonical), KEY_ACTIONS)
        self.assertEqual(canonical, json.loads(defaults)['keybindings'])


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue((ROOT / 'server.py').exists(), 'server implementation is missing')
        import server
        self.module = server
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pdf = Path(self.tmp.name) / 'a space ü.pdf'
        self.pdf.write_bytes(b'%PDF-first')
        self.now = [0.0]
        self.http = server.create_server(self.pdf, port=0, clock=lambda: self.now[0])
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)
        self.base = f'http://127.0.0.1:{self.http.server_port}'

    def stop(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()

    def get(self, path):
        return urlopen(self.base + path, timeout=3)

    def ready(self):
        with self.get('/api/source') as response:
            first = json.load(response)
        self.assertFalse(first['ready'])
        self.now[0] += 2.1
        with self.get('/api/source') as response:
            return json.load(response)

    def test_current_bytes_atomic_replacement_and_versions(self):
        first = self.ready()
        with self.get('/api/pdf') as response:
            self.assertEqual(response.read(), b'%PDF-first')
            self.assertEqual(response.headers['X-PDF-Version'], first['version'])
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
        replacement = self.pdf.with_suffix('.new')
        replacement.write_bytes(b'%PDF-replaced')
        replacement.replace(self.pdf)
        second = self.ready()
        self.assertNotEqual(second['version'], first['version'])
        with self.get('/api/pdf') as response:
            self.assertEqual(response.read(), b'%PDF-replaced')

    def test_busy_and_missing_are_retryable(self):
        with self.assertRaises(HTTPError) as caught:
            self.get('/api/pdf')
        self.assertEqual(caught.exception.code, 503)
        caught.exception.close()
        self.ready()
        self.pdf.unlink()
        with self.get('/api/source') as response:
            status = json.load(response)
            self.assertTrue(status['available'])
            self.assertFalse(status['ready'])
            self.assertNotIn(str(self.pdf), json.dumps(status))
        with self.assertRaises(HTTPError) as caught:
            self.get('/api/pdf')
        self.assertEqual(caught.exception.code, 503)
        caught.exception.close()

    def test_terminal_debug_accepts_bounded_same_origin_events_only_when_enabled(self):
        def post(data, origin):
            request = Request(self.base + '/api/debug', data=data, method='POST',
                              headers={'Origin': origin, 'Content-Type': 'application/json'})
            return urlopen(request, timeout=3)

        def rejected(code, data, origin):
            with self.assertRaises(HTTPError) as caught:
                post(data, origin)
            self.assertEqual(caught.exception.code, code)
            caught.exception.close()

        rejected(404, b'{"message":"off"}', self.base)
        self.http.debug = True
        rejected(403, b'{"message":"cross-origin"}', 'https://example.test')
        rejected(413, b'x' * 2049, self.base)
        rejected(400, b'{}', self.base)
        with patch('sys.stderr', new_callable=StringIO) as terminal:
            with post(json.dumps({'message': 'rendered\u001b[0m'}).encode(), self.base) as response:
                self.assertEqual(response.status, 204)
            line = terminal.getvalue()
        self.assertIn('[viewer] "rendered', line)
        self.assertNotIn(chr(27), line)

    def test_security_policy_and_cross_origin_pdf_protection(self):
        with self.get('/') as response:
            policy = response.headers['Content-Security-Policy']
            self.assertIn("script-src 'self'", policy)
            self.assertIn("frame-ancestors 'none'", policy)
            self.assertNotIn("'unsafe-eval'", policy)
            self.assertEqual(response.headers['Referrer-Policy'], 'no-referrer')
        with self.get('/pdfjs-worker.mjs') as response:
            self.assertIn("script-src 'self'", response.headers['Content-Security-Policy'])
        self.ready()
        request = Request(self.base + '/api/pdf', headers={'Sec-Fetch-Site': 'cross-site'})
        with self.assertRaises(HTTPError) as caught:
            urlopen(request, timeout=3)
        self.assertEqual(caught.exception.code, 403)
        caught.exception.close()
        with self.get('/api/pdf') as response:
            self.assertEqual(response.headers['Cross-Origin-Resource-Policy'], 'same-origin')

    def test_oversized_pdf_is_refused_and_a_replacement_can_load(self):
        with patch('file_snapshot.MAX_PDF_BYTES', 32, create=True):
            self.pdf.write_bytes(b'%PDF-' + b'0' * 40)
            self.ready()
            with self.assertRaises(HTTPError) as caught:
                self.get('/api/pdf')
            self.assertEqual(caught.exception.code, 413)
            caught.exception.close()
            self.pdf.write_bytes(b'%PDF-replacement')
            self.ready()
            with self.get('/api/pdf') as response:
                self.assertEqual(response.read(), b'%PDF-replacement')

    def test_pdf_response_does_not_buffer_a_second_snapshot(self):
        self.ready()
        with self.http.pdf_response:
            with self.assertRaises(HTTPError) as caught:
                self.get('/api/pdf')
            self.assertEqual(caught.exception.code, 503)
            self.assertEqual(caught.exception.headers['Retry-After'], '1')
            caught.exception.close()
        with self.get('/api/pdf') as response:
            self.assertEqual(response.read(), b'%PDF-first')
            self.assertIn('attachment', response.headers['Content-Disposition'])

    def test_static_allowlist_and_mime(self):
        for path in ['/', '/viewer-entry.mjs', '/viewer.mjs', '/viewer-core.mjs', '/viewer-panels.mjs',
                     '/viewer-page-surface.mjs', '/viewer-links.mjs', '/viewer-keybindings.mjs',
                     '/pdfjs-url-compat.mjs', '/pdfjs-worker.mjs',
                     '/pdfjs/pdf.mjs', '/pdfjs/pdf.worker.mjs']:
            with self.get(path) as response:
                self.assertEqual(response.status, 200)
                if path.endswith('.mjs'):
                    self.assertEqual(response.headers['Content-Type'], 'text/javascript; charset=utf-8')
        for path in ['/server.py', '/viewer.json', '/AGENTS.md', '/.git/config', '/pdfjs/../server.py',
                     '/api/pdf?path=/etc/passwd', '/viewer-panels.mjs?extra=1',
                     '/viewer-page-surface.mjs?extra=1', '/sub/viewer-page-surface.mjs', '/viewer-links.mjs?extra=1', '/pdfjs/pdf.sandbox.mjs', '/pdfjs/', '/%2e%2e/server.py']:
            with self.assertRaises(HTTPError) as caught:
                self.get(path)
            self.assertEqual(caught.exception.code, 404)
            caught.exception.close()

    def test_configured_symlink_keeps_following_its_published_path(self):
        from file_snapshot import PDFSource
        link = Path(self.tmp.name) / 'published.pdf'
        try:
            link.symlink_to(self.pdf)
        except OSError:
            self.skipTest('symlinks unavailable on this runtime/filesystem')
        captured = []
        def fake_server(path, **kwargs):
            captured.append(path)
            return SimpleNamespace(server_port=8000, serve_forever=lambda: None, server_close=lambda: None)
        with patch.object(self.module, 'create_server', fake_server), redirect_stdout(io.StringIO()):
            self.module.main([str(link)])
        source = PDFSource(captured[0], clock=lambda: self.now[0])
        self.now[0] += 2.1
        self.assertEqual(source.snapshot()[0], b'%PDF-first')
        other = Path(self.tmp.name) / 'other.pdf'
        other.write_bytes(b'%PDF-published-second')
        replacement = link.with_suffix('.new')
        replacement.symlink_to(other)
        replacement.replace(link)
        self.assertFalse(source.status()['ready'])
        self.now[0] += 2.1
        self.assertEqual(source.snapshot()[0], b'%PDF-published-second')

    def test_default_http_port_accepts_bare_localhost_host(self):
        # Exercise browser Host spelling without requiring a privileged port bind.
        self.http.server_port = 80
        for host in ['127.0.0.1', 'localhost', '127.0.0.1:80', 'localhost:80']:
            with urlopen(Request(self.base + '/', headers={'Host': host})) as response:
                self.assertEqual(response.status, 200)
        with self.assertRaises(HTTPError) as caught:
            urlopen(Request(self.base + '/', headers={'Host': 'unrelated.example'}))
        self.assertEqual(caught.exception.code, 403)
        caught.exception.close()

    def test_no_configured_source(self):
        other = self.module.create_server(None, port=0)
        thread = threading.Thread(target=other.serve_forever, daemon=True)
        thread.start()
        try:
            base = f'http://127.0.0.1:{other.server_port}'
            with urlopen(base + '/api/source') as response:
                self.assertFalse(json.load(response)['available'])
            with self.assertRaises(HTTPError) as caught:
                urlopen(base + '/api/pdf')
            self.assertEqual(caught.exception.code, 404)
            caught.exception.close()
        finally:
            other.shutdown()
            other.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()
