#!/usr/bin/env python3
"""Time cc without changing the backend's linker arguments."""
import os
import subprocess
import sys
import time

t = time.monotonic()
result = subprocess.run(["cc", *sys.argv[1:]])
elapsed = time.monotonic() - t
with open(os.environ["BACKEND_LINK_LOG"], "a") as log:
    print(round(elapsed, 4), sys.argv[sys.argv.index("-o") + 1] if "-o" in sys.argv else "", file=log)
sys.exit(result.returncode)
