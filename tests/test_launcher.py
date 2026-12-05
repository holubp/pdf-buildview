"""Launcher arguments tested through actual shell/Python subprocesses."""
from pathlib import Path
import os
import json
import sys
import socket
import subprocess
import tempfile
import unittest
from urllib.request import urlopen
import time

ROOT = Path(__file__).resolve().parents[1]
RUN = ROOT / 'run.sh'


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(RUN.exists(), 'launcher implementation is missing')

    def test_help_and_invalid_arguments(self):
        result = subprocess.run(['sh', str(RUN), '--help'], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn('PDF', result.stdout)
        self.assertIn('--verbose', result.stdout)
        self.assertIn('--debug', result.stdout)
        for args in [['--port', 'bad'], ['--port', '70000'], ['--port'], ['--wat'], ['missing.pdf'], ['a', 'b']]:
            result = subprocess.run(['sh', str(RUN), *args], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0, args)
            self.assertNotIn('Traceback', result.stderr)

    def test_launch_from_other_directory_with_relative_space_unicode_and_dash(self):
        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / '-my ü document.pdf'
            pdf.write_bytes(b'%PDF-test')
            config = Path(directory) / 'viewer settings.json'
            config.write_text('{"keybindings":{"reload":["ctrl+shift+l"],"nextPage":[]}}', encoding='utf-8')
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
            process = subprocess.Popen(['sh', str(RUN), '-v', '--debug', '--port', str(port),
                                        '--config', config.name, '--', pdf.name],
                                       cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                for _ in range(60):
                    if process.poll() is not None:
                        self.fail(process.stderr.read().decode())
                    try:
                        with urlopen(f'http://127.0.0.1:{port}/api/source', timeout=.2) as response:
                            state = json.load(response)
                            self.assertTrue(state['available'])
                            self.assertTrue(state['debug'])
                            self.assertEqual(state['keybindings'], {'reload': ['Ctrl+Shift+L'], 'nextPage': []})
                        break
                    except OSError:
                        time.sleep(.05)
                else:
                    self.fail('server did not start')
                def wait_for_pdf(expected):
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        with urlopen(f'http://127.0.0.1:{port}/api/source', timeout=1) as response:
                            status = json.load(response)
                        if status['ready']:
                            with urlopen(f'http://127.0.0.1:{port}/api/pdf', timeout=1) as response:
                                self.assertEqual(response.read(), expected)
                                self.assertEqual(response.headers['X-PDF-Version'], status['version'])
                                self.assertEqual(response.headers['Cache-Control'], 'no-store')
                            return
                        time.sleep(.1)
                    self.fail('PDF did not become ready')
                wait_for_pdf(b'%PDF-test')
                replacement = pdf.with_suffix('.new')
                replacement.write_bytes(b'%PDF-atomic-replacement')
                replacement.replace(pdf)
                wait_for_pdf(b'%PDF-atomic-replacement')
            finally:
                process.terminate()
                process.communicate(timeout=5)

    def test_invalid_keybindings_fail_before_startup(self):
        examples = [
            ('{"keybindings":{"unknown":["X"]}}', 'unknown'),
            ('{"keybindings":{"reload":["Escape"]}}', 'Escape'),
            ('{"keybindings":{"reload":["R"],"help":["r"]}}', 'R'),
            ('{"keybindings":{"reload":[],"reload":[]}}', 'reload'),
        ]
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'viewer.json'
            for content, invalid in examples:
                with self.subTest(content=content):
                    config.write_text(content, encoding='utf-8')
                    result = subprocess.run(['sh', str(RUN), '--config', str(config)], capture_output=True,
                                            text=True, timeout=5)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn(invalid, result.stderr)
                    self.assertNotIn('Traceback', result.stderr)

    def test_cygwin_converts_script_and_pdf_for_selected_python_runtime(self):
        # These are shell-boundary tests with stubs, not real Cygwin validation.
        for runtime in ['posix', 'nt']:
            for filename in [r'C:\Users\me\a space ü.pdf', 'C:/Users/me/a space ü.pdf',
                             '/cygdrive/c/a space ü.pdf', r'C:\work\$(not-a-command).pdf']:
                with self.subTest(runtime=runtime, filename=filename), tempfile.TemporaryDirectory() as directory:
                    directory = Path(directory)
                    interpreter = directory / 'chosen Python'
                    interpreter.write_text('#!' + sys.executable + '\n' +
                        'import json, os, sys\n'
                        'if sys.argv[1] == "-c":\n'
                        '    if "os.name" in sys.argv[2]: print(os.environ["TEST_RUNTIME"])\n'
                        'else:\n'
                        '    open(os.environ["TEST_ARGS"], "w").write(json.dumps(sys.argv[1:]))\n')
                    uname = directory / 'uname'
                    uname.write_text('#!/bin/sh\necho CYGWIN_NT-10.0\n')
                    cygpath = directory / 'cygpath'
                    cygpath.write_text('#!' + sys.executable + '\n' +
                        'import json, os, sys\n'
                        'with open(os.environ["TEST_CONVERSIONS"], "a") as out: out.write(json.dumps(sys.argv[1:]) + "\\n")\n'
                        'print("converted:" + sys.argv[-1])\n')
                    for executable in [interpreter, uname, cygpath]:
                        executable.chmod(0o700)
                    arguments, conversions = directory / 'args', directory / 'conversions'
                    env = dict(os.environ, PYTHON=str(interpreter), TEST_RUNTIME=runtime,
                               TEST_ARGS=str(arguments), TEST_CONVERSIONS=str(conversions),
                               PATH=str(directory) + os.pathsep + os.environ['PATH'])
                    config = r'C:\work\viewer settings.json'
                    result = subprocess.run(['sh', str(RUN), '--config', config, filename], cwd=directory,
                                            env=env, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    forwarded = json.loads(arguments.read_text())
                    self.assertEqual(forwarded[-1], 'converted:' + filename)
                    self.assertIn('--config=converted:' + config, forwarded)
                    self.assertTrue(forwarded[0].startswith('converted:'))
                    calls = [json.loads(line) for line in conversions.read_text().splitlines()]
                    self.assertEqual(len(calls), 3)
                    self.assertTrue(all(call[0] == ('-aw' if runtime == 'nt' else '-au') for call in calls))

    def test_python_is_an_executable_not_a_shell_expression(self):
        env = dict(os.environ, PYTHON='python3 --version')
        result = subprocess.run(['sh', str(RUN), '--help'], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Python', result.stderr)


if __name__ == '__main__':
    unittest.main()
