"""Run from this directory once measurements have been collected."""
import csv
from collections import defaultdict
import json
import statistics
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
data_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else root

subprocess.run([sys.executable, root / "../setup-provider/warm/summarize.py",
                data_dir / "reload.jsonl", data_dir / "warm.jsonl", data_dir / "edit-test.jsonl"], check=True)

for filename in ["rebuild.jsonl", "ipc.csv"]:
    groups = defaultdict(list)
    with open(data_dir / filename) as f:
        if filename.endswith(".csv"):
            reader = csv.reader(f)
            names = next(reader)[2:-1]
            for row in reader:
                groups[row[0]].append(list(map(float,row[2:-1])))
        else:
            names = ["build_ms", "stage_ms", "sum_ms"]
            for key, _, build, stage in map(json.loads, f):
                groups[key].append([build, stage, build + stage])
    for key, data in groups.items():
        print(key, len(data), dict(zip(names,[round(statistics.median(c), 3) for c in zip(*data)])))
