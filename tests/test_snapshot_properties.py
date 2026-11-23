"""Optional generated readiness coverage; stdlib tests work without Hypothesis."""
from pathlib import Path
import tempfile
import unittest

try:
    from hypothesis import given, settings, strategies as st
except ImportError as error:
    raise unittest.SkipTest('optional Hypothesis readiness tests require hypothesis') from error

from file_snapshot import PDFSource


class ReadinessProperties(unittest.TestCase):
    @settings(max_examples=40, deadline=None, database=None, derandomize=True)
    @given(st.lists(st.tuples(st.booleans(), st.floats(min_value=0, max_value=4,
                                                      allow_nan=False, allow_infinity=False)),
                    min_size=1, max_size=16))
    def test_any_observed_write_restarts_the_quiet_period(self, steps):
        """Varied write/timing sequences cannot publish before the quiet period."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'property.pdf'
            payload = b'initial'
            path.write_bytes(payload)
            now = [0.0]
            source = PDFSource(path, clock=lambda: now[0])
            last_change = 0.0
            for changed, elapsed in steps:
                now[0] += elapsed
                if changed:
                    payload += b'x'  # Changed length guarantees a new metadata key.
                    path.write_bytes(payload)
                    last_change = now[0]
                status = source.status()
                self.assertEqual(status['ready'], now[0] - last_change >= 2.0)
                if status['ready']:
                    data, version = source.snapshot()
                    self.assertEqual(data, payload)
                    self.assertEqual(version, status['version'])


if __name__ == '__main__':
    unittest.main()
