"""Compare local server workflow wall time. Pass old and current compiled binaries."""

import pathlib
import importlib
import statistics
import sys
import time

sys.path.insert(0, str(pathlib.Path("minimal/tests").resolve()))
entry = importlib.import_module("entry")
binaries = {
    "durable": pathlib.Path(sys.argv[1]).resolve(),
    "current": pathlib.Path(sys.argv[2]).resolve(),
}
samples = {name: [] for name in binaries}
for n in range(11):
    config, (token, _) = entry.config()
    for name in list(binaries)[:: 1 if n % 2 == 0 else -1]:
        entry.BIN = binaries[name]
        start = time.perf_counter_ns()
        with entry.server(config) as call:
            record = call(
                token, "PUT", "documents/desktop", 200, entry.write(entry.DOC)
            )
            assert call(token, "GET", "documents", 200) == [record]
            backup = call(token, "GET", "backup", 200)
        with entry.server(config) as call:
            call(token, "POST", "backup", 201, backup)
            assert call(token, "GET", "backup", 200) == backup
        ms = (time.perf_counter_ns() - start) / 1e6
        print(name, n, f"{ms:.3f} ms")
        if n:
            samples[name].append(ms)
for name, times in samples.items():
    print(name, "median ms", round(statistics.median(times), 3))
