"""Export the exact Cargo build units rather than deduplicated package names."""
import csv
import json
import sys
from pathlib import Path

writer = csv.writer(sys.stdout, lineterminator="\n")
writer.writerow(["lane", "unit", "name", "version", "target", "features", "seconds", "frontend", "codegen"])
for argument in sys.argv[1:]:
    lane, path = argument.split("=",1)
    data = Path(path).read_text().split("const UNIT_DATA = ",1)[1]
    units, _ = json.JSONDecoder().raw_decode(data)
    print(lane, len(units), "units", file=sys.stderr)
    for u in sorted(units,key=lambda u: -u["duration"]):
        parts = {k:round(v["end"] - v["start"],3) for k,v in (u["sections"] or [])}
        writer.writerow([lane, u["i"], u["name"], u["version"], u["target"],
                         " ".join(u["features"]), u["duration"], parts.get("frontend",""), parts.get("codegen","")])
