"""Capture a changing PDF without confusing stable metadata with valid PDF data.

Native Windows excludes writers during capture. POSIX uses a metadata heuristic;
PDF parsing/rendering remains the browser's responsibility on both platforms.
"""
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import threading
import time


class NotReady(OSError):
    """The configured file is unavailable, changing, or held by a writer."""


def identity(info):
    """Return a file-version key without exposing its pathname.

    Args:
        info (os.stat_result): Metadata from stat or fstat for the observed file.

    Returns:
        tuple: Device, inode, size, modification time, and change/creation time.
    """
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def snapshot_stream(path):
    """Open a binary snapshot stream, excluding writers on native Windows.

    Args:
        path (pathlib.Path): Filename to open, retaining symlink semantics.

    Yields:
        BinaryIO: The original open stream, closed on normal and exceptional exit.

    Raises:
        OSError: Opening or bridging the file handle failed, including a Windows
            sharing violation. POSIX opening does not exclude other writers.
    """
    if os.name != 'nt':
        with path.open('rb') as stream:
            yield stream
        return

    # Import only on native Windows, including when launched from Cygwin.
    import ctypes
    from ctypes import wintypes
    import msvcrt

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                       wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    # GENERIC_READ; FILE_SHARE_READ | FILE_SHARE_DELETE; OPEN_EXISTING.
    handle = create(str(path), 0x80000000, 0x1 | 0x4, None, 3, 0x80, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        close(handle)
        raise
    # fd now owns exactly that HANDLE. Do not close it and reopen the pathname.
    try:
        stream = os.fdopen(fd, 'rb')
    except BaseException:
        os.close(fd)
        raise
    with stream:
        yield stream


def read_snapshot(path):
    """Capture bytes and metadata through one handle, closed before returning.

    Args:
        path (pathlib.Path): Filename to capture.

    Returns:
        tuple[bytes, tuple]: Complete bytes and their handle-derived version key.

    Raises:
        NotReady: The open file's metadata or length changed during the read.
        OSError: Opening, reading, or querying the stream failed.

    The caller must compare the captured identity with the current pathname to
    detect replacement; this function only checks the captured open file.
    """
    with snapshot_stream(path) as stream:
        before = identity(os.fstat(stream.fileno()))
        data = stream.read()
        after = identity(os.fstat(stream.fileno()))
    if before != after or len(data) != after[2]:
        raise NotReady('PDF changed while being read')
    return data, after


class PDFSource:
    """Track a fixed pathname with a monotonic quiet period before capture.

    All observations/captures are serialized across HTTP request threads.
    Readiness is a quiet-period heuristic, not PDF validity or generator exit.

    Args:
        path (str | os.PathLike): Fixed published pathname to reopen on each read.
        clock (Callable[[], float]): Monotonic seconds; injectable in tests.
        settle_seconds (float): Required quiet period; production uses two seconds.
    """

    def __init__(self, path, *, clock=time.monotonic, settle_seconds=2.0):
        """Initialize readiness observation without opening the file for reading."""
        self.path = Path(path)
        self.clock = clock
        self.settle_seconds = settle_seconds
        self._key = None
        self._since = clock()
        self._lock = threading.RLock()
        self.status()

    def status(self):
        """Observe metadata and return the source's current readiness.

        Returns:
            dict: available denotes a configured source even if currently missing;
            ready denotes two seconds (or settle_seconds) of unchanged metadata;
            version is an opaque string or None when unavailable; mode is windows
            or stable. This method does not probe Windows writer sharing.
        """
        with self._lock:
            now = self.clock()
            try:
                key = identity(self.path.stat())
                if not self.path.is_file():
                    raise OSError('Not a regular file')
            except OSError:
                self._key = None
                self._since = now
                return dict(available=True, ready=False, version=None,
                            mode='windows' if os.name == 'nt' else 'stable')
            if key != self._key:
                self._key, self._since = key, now
            version = hashlib.sha256(repr(key).encode('ascii')).hexdigest()
            return dict(available=True, ready=now - self._since >= self.settle_seconds,
                        version=version, mode='windows' if os.name == 'nt' else 'stable')

    def snapshot(self):
        """Capture a quiet, unchanged file and associate its bytes with a version.

        Returns:
            tuple[bytes, str]: Snapshot bytes and their opaque version marker.

        Raises:
            NotReady: File is missing, changing, unreadable, or write-locked, or
                its pathname was replaced during capture. Callers may retry.
        """
        with self._lock:
            status = self.status()
            if not status['ready']:
                raise NotReady('PDF is missing or still being written; waiting for stable output')
            expected = self._key
            try:
                data, captured = read_snapshot(self.path)
                current = identity(self.path.stat())
            except OSError as error:
                raise NotReady('PDF is unavailable or open for writing; waiting to retry') from error
            if captured != expected or current != captured:
                self.status()
                raise NotReady('PDF changed or was replaced while being read; waiting to retry')
            return data, status['version']
