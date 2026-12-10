"""PDF BuildView local server for reading PDFs and previewing rebuilt documents."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sys
import threading
import time
from urllib.parse import urlsplit

from file_snapshot import PDFSource, NotReady, PDFTooLarge

ROOT = Path(__file__).resolve().parent
DEBUG_LIMIT = 2048
CONFIG_LIMIT = 32 * 1024
CONFIG_TOKENS = re.compile(r'"(?:[^"\\]|\\.)*"|//[^\r\n]*')
KEY_ACTIONS = frozenset('prevPage nextPage prevScreen nextScreen firstPage lastPage back forward mode reload help '
                        'zoomIn zoomOut scrollUp scrollDown crosshairLeft crosshairRight '
                        'crosshairUp crosshairDown'.split())
KEY_MODIFIERS = ('Ctrl', 'Alt', 'Shift', 'Meta')
NAMED_KEYS = ('ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End',
              'PageUp', 'PageDown', 'Plus', 'Equal', 'Minus', *(f'F{i}' for i in range(1, 13)))
KEY_NAMES = {key.lower(): key for key in NAMED_KEYS}
CONTENT_POLICY = (
    "default-src 'none'; script-src 'self'; worker-src 'self'; "
    "style-src 'self' 'unsafe-inline'; font-src 'self' data: blob:; img-src 'self' data: blob:; "
    "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
ASSETS = {'/': 'index.html', '/index.html': 'index.html',
          '/viewer-entry.mjs': 'viewer-entry.mjs',
          '/viewer.mjs': 'viewer.mjs', '/viewer-core.mjs': 'viewer-core.mjs',
          '/viewer-keybindings.mjs': 'viewer-keybindings.mjs',
          '/viewer-panels.mjs': 'viewer-panels.mjs',
          '/viewer-page-surface.mjs': 'viewer-page-surface.mjs',
          '/viewer-links.mjs': 'viewer-links.mjs',
          '/pdfjs-url-compat.mjs': 'pdfjs-url-compat.mjs',
          '/pdfjs-worker.mjs': 'pdfjs-worker.mjs'}
for name in ('pdf.mjs', 'pdf.worker.mjs'):
    ASSETS['/pdfjs/' + name] = 'pdfjs/' + name


def unique_json_object(pairs):
    """Build a JSON object or raise ValueError on a repeated member name."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'Duplicate configuration key {key!r}')
        result[key] = value
    return result


def canonical_chord(chord):
    """Return a canonical key chord or raise ValueError for unsupported syntax."""
    if not isinstance(chord, str):
        raise ValueError('each shortcut must be a string')
    *modifiers, key = chord.split('+')
    modifiers = [part.title() for part in modifiers]
    if len(set(modifiers)) != len(modifiers) or not set(modifiers) <= set(KEY_MODIFIERS):
        raise ValueError(f'invalid modifiers in {chord!r}')
    canonical_key = key.upper() if re.fullmatch(r'[a-zA-Z0-9]', key) else KEY_NAMES.get(key.lower())
    if canonical_key is None:
        raise ValueError(f'unsupported key in {chord!r}')
    return '+'.join([*(part for part in KEY_MODIFIERS if part in modifiers), canonical_key])


def read_keybindings(path):
    """Read bounded UTF-8 JSON with line comments and validate shortcut overrides.

    Args:
        path (Path): Administrator-supplied configuration file.

    Raises:
        OSError: The file could not be read.
        ValueError: Invalid JSON, unsupported keys/actions, or duplicate bindings.
    """
    if not path.is_file():
        raise ValueError('configuration must be a regular file')
    with path.open('rb') as stream:
        data = stream.read(CONFIG_LIMIT + 1)
    if len(data) > CONFIG_LIMIT:
        raise ValueError(f'configuration exceeds {CONFIG_LIMIT} bytes')
    # Match quoted strings as whole tokens so // inside a string stays literal.
    # Keep comments' character positions for JSON error messages.
    source = CONFIG_TOKENS.sub(
        lambda match: ' ' * len(match[0]) if match[0].startswith('//') else match[0],
        data.decode('utf-8'))
    config = json.loads(source, object_pairs_hook=unique_json_object)
    if not isinstance(config, dict) or set(config) - {'keybindings'}:
        raise ValueError('expected a JSON object with an optional "keybindings" member')
    bindings = config.get('keybindings', {})
    if not isinstance(bindings, dict):
        raise ValueError('"keybindings" must be an object')
    overrides, owners = {}, {}
    for action, chords in bindings.items():
        if action not in KEY_ACTIONS:
            raise ValueError(f'Unknown shortcut action {action!r}')
        if not isinstance(chords, list):
            raise ValueError(f'{action}: expected an array of shortcuts')
        overrides[action] = []
        for chord in chords:
            try:
                normalized = canonical_chord(chord)
            except ValueError as error:
                raise ValueError(f'{action}: {error}') from error
            if normalized in owners:
                raise ValueError(f'Duplicate shortcut {normalized} for {action} and {owners[normalized]}')
            owners[normalized] = action
            overrides[action].append(normalized)
    return overrides


class ViewerHandler(BaseHTTPRequestHandler):
    """Serve only application assets and the server-configured PDF pathname."""

    def log_message(self, format, *args):
        """Show requests in verbose mode, omitting routine source polling."""
        if self.server.verbose and getattr(self, 'path', None) not in ('/api/source', '/api/debug'):
            print('[http]', json.dumps(format % args), file=sys.stderr, flush=True)

    def valid_host(self):
        """Return whether the request names one of this server's loopback hosts."""
        allowed = {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}
        if self.server.server_port == 80:
            allowed.update({'127.0.0.1', 'localhost'})
        return self.headers.get('Host') in allowed

    def do_POST(self):
        """Accept a bounded browser trace from the same origin in debug mode."""
        if not self.valid_host():
            self.reply(403, b'Use the printed localhost URL.')
            return
        if not self.server.debug or self.path != '/api/debug':
            self.reply(404, b'Unknown resource')
            return
        if self.headers.get('Origin') != 'http://' + self.headers['Host']:
            self.reply(403, b'Browser diagnostics require a same-origin request')
            return
        if self.headers.get_content_type() != 'application/json':
            self.reply(415, b'Browser diagnostics require JSON')
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if size > DEBUG_LIMIT:
                self.reply(413, b'Browser trace exceeds size limit')
                return
            if size < 1:
                raise ValueError('Missing message')
            self.connection.settimeout(2)
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict) or not isinstance(payload.get('message'), str) or not payload['message']:
                raise ValueError('Missing message')
        except (ValueError, OSError, RecursionError):
            self.reply(400, b'Invalid browser trace')
            return
        print('[viewer]', json.dumps(payload['message'], ensure_ascii=True), file=sys.stderr, flush=True)
        self.reply(204, b'')

    def reply(self, code, data, content_type='text/plain; charset=utf-8', **headers):
        """Send an uncached response, tolerating a disconnected browser.

        Args:
            code (int): HTTP response status.
            data (bytes): Complete response body.
            content_type (str): MIME type for the response.
            **headers: Additional string headers; underscores become hyphens.
        """
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Content-Security-Policy', CONTENT_POLICY)
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        for name, value in headers.items():
            self.send_header(name.replace('_', '-'), value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            pass

    def serve_pdf(self):
        """Hold one snapshot at a time through the HTTP write."""
        source = self.server.pdf_source
        if not source:
            self.reply(404, b'No PDF configured. Start with: sh run.sh /path/to/document.pdf')
            return
        if not self.server.pdf_response.acquire(blocking=False):
            self.reply(503, b'Another PDF read is in progress; waiting to retry', Retry_After='1')
            return
        try:
            self.connection.settimeout(10)
            try:
                data, version = source.snapshot()
            except PDFTooLarge as error:
                self.reply(413, str(error).encode('utf-8'))
                return
            except NotReady as error:
                self.reply(503, str(error).encode('utf-8'), Retry_After='1')
                return
            self.reply(200, data, 'application/pdf', X_PDF_Version=version,
                       Content_Disposition='attachment; filename="document.pdf"')
        finally:
            self.server.pdf_response.release()

    def do_GET(self):
        """Serve allowed assets/API routes with errors for unknown or busy sources."""
        if not self.valid_host():
            self.reply(403, b'Use the printed localhost URL.')
            return
        parts = urlsplit(self.path)
        if parts.query or parts.fragment or parts.scheme or parts.netloc:
            self.reply(404, b'Unknown resource')
            return
        if parts.path.startswith('/api/') and self.headers.get('Sec-Fetch-Site') in ('same-site', 'cross-site'):
            self.reply(403, b'Use the viewer on this origin.')
            return
        source = self.server.pdf_source
        if parts.path == '/api/source':
            status = source.status() if source else dict(available=False, ready=False, version=None, mode=None)
            if self.server.debug:
                status['debug'] = True
            if self.server.keybindings:
                status['keybindings'] = self.server.keybindings
            self.reply(200, json.dumps(status).encode('utf-8'), 'application/json')
        elif parts.path == '/api/pdf':
            self.serve_pdf()
        elif parts.path in ASSETS:
            try:
                data = (ROOT / ASSETS[parts.path]).read_bytes()
            except OSError:
                self.reply(404, b'Viewer asset not found')
                return
            mime = 'text/javascript; charset=utf-8' if parts.path.endswith('.mjs') else 'text/html; charset=utf-8'
            self.reply(200, data, mime)
        else:
            self.reply(404, b'Unknown resource')


def create_server(pdf=None, *, port=8000, clock=time.monotonic, verbose=False, debug=False, keybindings=None):
    """Create a loopback HTTP server with an optional fixed PDF source.

    Args:
        pdf (str | os.PathLike | None): Published pathname, or None for no source.
        port (int): TCP port; zero requests an ephemeral port for tests.
        clock (Callable[[], float]): Monotonic source-readiness clock.
        verbose (bool): Log HTTP activity in the terminal.
        debug (bool): Enable terminal browser diagnostics and verbose logs.
        keybindings (dict[str, list[str]] | None): Validated keyboard overrides.

    Returns:
        ThreadingHTTPServer: Caller owns serve_forever and server_close.

    Raises:
        OSError: The loopback socket cannot be bound or opened.
    """
    http = ThreadingHTTPServer(('127.0.0.1', port), ViewerHandler)
    http.verbose, http.debug = verbose or debug, debug
    http.keybindings = keybindings
    http.pdf_response = threading.BoundedSemaphore()
    http.pdf_source = PDFSource(pdf, clock=clock) if pdf is not None else None
    return http


def main(argv=None):
    """Validate CLI arguments and serve until interrupted, closing the socket.

    Args:
        argv (list[str] | None): CLI arguments, or None to use sys.argv.

    Raises:
        SystemExit: Help was requested or CLI/path/socket validation failed.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument('--config', type=Path, help='Viewer configuration file (default: viewer.json beside server.py)')
    parser.add_argument('-v', '--verbose', action='store_true', help='Log HTTP requests')
    parser.add_argument('-d', '--debug', action='store_true', help='Log browser diagnostics and HTTP requests')
    parser.add_argument('PDF', nargs='?', type=Path, help='Optional PDF to re-read from disk')
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('--port must be between 1 and 65535')
    config = args.config if args.config is not None else ROOT / 'viewer.json'
    try:
        keybindings = read_keybindings(config) if args.config is not None or config.exists() else None
    except (OSError, ValueError, RecursionError) as error:
        parser.error(f'Cannot load configuration {config}: {error}')
    if args.PDF is not None:
        # Opening is deliberately deferred: an existing PDF may be locked by its
        # generator at startup. Report that through the retryable endpoint.
        try:
            # Preserve the published pathname, including a replaceable symlink.
            args.PDF = args.PDF.absolute()
            if not args.PDF.is_file():
                parser.error('PDF must be a regular file')
        except OSError:
            parser.error('PDF does not exist or cannot be accessed')
    try:
        http = create_server(args.PDF, port=args.port, verbose=args.verbose, debug=args.debug, keybindings=keybindings)
    except OSError as error:
        parser.error(f'Cannot start server: {error}')
    print(f'Viewer: http://127.0.0.1:{http.server_port}/', flush=True)
    if args.verbose or args.debug:
        print(f'Python: {sys.version.split()[0]} ({sys.platform})', flush=True)
    if args.debug:
        print('Browser rendering diagnostics: enabled', flush=True)
    if args.PDF is not None:
        print(f'PDF: {args.PDF}', flush=True)
        print('Readiness: Windows writer exclusion' if os_native_windows() else
              'Readiness: stable-file heuristic (no guarantee all writers are closed)', flush=True)
    try:
        http.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        http.server_close()


def os_native_windows():
    """Return whether this interpreter uses the native Windows backend."""
    return sys.platform == 'win32'


if __name__ == '__main__':
    main()
