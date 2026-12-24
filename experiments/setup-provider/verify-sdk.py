"""Compare pinned provider sources with TikTools' release index using local Git clones."""
import hashlib
import json
import subprocess
import sys

TIKTOOLS = "ccebdbcbc0a9662d6ecdc4ecd47e68c8de3174d9"
PREBIND = "a2a5f38cea76cf24376676974bcfa05b383ba429"
INDEX = "8643971e40f1963d06982ea35a4193a848287b6b57d0c805f1108e88c6478869"


def read(repo, revision, path):
    return subprocess.check_output(["git", "-C", repo, "show", f"{revision}:{path}"])


def verify(data, digest, name):
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"checksum mismatch for {name}")


if len(sys.argv) != 3:
    raise SystemExit("usage: verify-sdk.py <plugins-example-tiktools> <prebind>")
_, plugins, sdk = sys.argv
release = json.loads(read(plugins, TIKTOOLS, "vendor/prebind-sdk/release.json"))
if release["version"] != "v0.1.0-rc.3" or release["sdk_index_sha256"] != INDEX:
    raise SystemExit("unexpected SDK release metadata")
index = read(plugins, TIKTOOLS, "vendor/prebind-sdk/sdk.json")
verify(index, INDEX, "sdk.json")
count = 0
for path, digest in json.loads(index)["files"].items():
    if path.startswith("crates/"):
        verify(read(plugins, TIKTOOLS, "vendor/prebind-sdk/" + path), digest, path)
        verify(read(sdk, PREBIND, path), digest, path)
        count += 1
print(f"Verified {count} SDK files in both checkouts")
