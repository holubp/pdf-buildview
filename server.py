"""Local-only PDF viewer server with one optional, fixed, reloadable PDF source."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit

from file_snapshot import PDFSource, NotReady

ROOT = Path(__file__).resolve().parent
ASSETS = {'/': 'index.html', '/index.html': 'index.html',
          '/viewer.mjs': 'viewer.mjs', '/viewer-core.mjs': 'viewer-core.mjs',
          '/viewer-panels.mjs': 'viewer-panels.mjs',
          '/viewer-page-surface.mjs': 'viewer-page-surface.mjs',
          '/viewer-links.mjs': 'viewer-links.mjs'}
for name in ('pdf.mjs', 'pdf.worker.mjs', 'pdf.sandbox.mjs'):
    ASSETS['/pdfjs/' + name] = 'pdfjs/' + name


class ViewerHandler(BaseHTTPRequestHandler):
    """Serve only application assets and the server-configured PDF pathname."""

    def log_message(self, *args):
        """Suppress routine request logs so polling does not fill the terminal."""
        # Polling once per second should not fill the terminal with access logs.
        pass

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
        for name, value in headers.items():
            self.send_header(name.replace('_', '-'), value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        """Serve allowed assets/API routes with errors for unknown or busy sources."""
        allowed_hosts = {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}
        if self.server.server_port == 80:
            allowed_hosts.update({'127.0.0.1', 'localhost'})
        if self.headers.get('Host') not in allowed_hosts:
            self.reply(403, b'Use the printed localhost URL.')
            return
        parts = urlsplit(self.path)
        if parts.query or parts.fragment or parts.scheme or parts.netloc:
            self.reply(404, b'Unknown resource')
            return
        source = self.server.pdf_source
        if parts.path == '/api/source':
            status = source.status() if source else dict(available=False, ready=False, version=None, mode=None)
            self.reply(200, json.dumps(status).encode('utf-8'), 'application/json')
        elif parts.path == '/api/pdf':
            if not source:
                self.reply(404, b'No PDF configured. Start with: sh run.sh /path/to/document.pdf')
                return
            try:
                data, version = source.snapshot()
            except NotReady as error:
                self.reply(503, str(error).encode('utf-8'), Retry_After='1')
                return
            self.reply(200, data, 'application/pdf', X_PDF_Version=version)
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


def create_server(pdf=None, *, port=8000, clock=time.monotonic):
    """Create a loopback HTTP server with an optional fixed PDF source.

    Args:
        pdf (str | os.PathLike | None): Published pathname, or None for no source.
        port (int): TCP port; zero requests an ephemeral port for tests.
        clock (Callable[[], float]): Monotonic source-readiness clock.

    Returns:
        ThreadingHTTPServer: Caller owns serve_forever and server_close.

    Raises:
        OSError: The loopback socket cannot be bound or opened.
    """
    http = ThreadingHTTPServer(('127.0.0.1', port), ViewerHandler)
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
    parser.add_argument('PDF', nargs='?', type=Path, help='Optional PDF to re-read from disk')
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('--port must be between 1 and 65535')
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
        http = create_server(args.PDF, port=args.port)
    except OSError as error:
        parser.error(f'Cannot start server: {error}')
    print(f'Viewer: http://127.0.0.1:{http.server_port}/', flush=True)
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
