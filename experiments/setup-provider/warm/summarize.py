"""Pair by fixture, revision and stage. Timings are milliseconds."""
import json
import sys
from collections import defaultdict
from statistics import median

rows = defaultdict(lambda: defaultdict(dict))
for file in sys.argv[1:]:
    with open(file) as data:
        for line in data:
            name, revision, mode, times = json.loads(line)
            if revision:
                for phase, ms in times.items():
                    pair = rows[name, phase][revision]
                    assert mode not in pair
                    pair[mode] = ms

print("fixture stage local provider median(B-A) B_faster")
for (name, phase), pairs in sorted(rows.items()):
    assert set(pairs) == set(range(1, 7))
    b = [pair["B"] for pair in pairs.values()]
    if phase in ("stage", "provider"):
        print(name, phase, "-", round(median(b), 2))
    else:
        a = [pair["A"] for pair in pairs.values()]
        diffs = [y-x for x, y in zip(a, b)]
        print(name, phase, round(median(a), 2), round(median(b), 2),
              round(median(diffs), 2), sum(d < 0 for d in diffs))
