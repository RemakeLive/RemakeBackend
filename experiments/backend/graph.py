"""Compare package edges. For individual compilation units use inventory.py."""
import csv
import re
import subprocess
import sys

def graph(flags):
    cmd = ["cargo", "tree", "--locked", "--offline", "-p", "cloud-api", "-e",
           "normal,build", "--prefix", "depth", "--format", "{p}"]
    edges = set()
    stack = []
    for line in subprocess.check_output(cmd + flags, text=True).splitlines():
        depth, name = re.match(r"^(\d+)(\S+ v\S+)", line).groups()
        stack = stack[:int(depth)]
        if stack:
            edges.add((stack[-1], name))
        stack.append(name)
    return edges

a = graph([])
b = graph(["--no-default-features", "--features", "prebind-migrations,prebind-catalog"])
writer = csv.writer(sys.stdout, lineterminator="\n")
writer.writerow(["parent", "dependency", "mode"])
for edge in sorted(a | b):
    writer.writerow([*edge, "both" if edge in a & b else "local" if edge in a else "provider"])
