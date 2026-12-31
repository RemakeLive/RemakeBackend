"""Prepare REMAKE_WEB_MEMBERSHIP after verifying a payment and its owner.

Run serially from a single operator account. Use private files outside Git:
  umask 077
  python3 grant-supporter.py < request.json > next-membership.json

stdin: membership (latest deployed object), owner, provider (stable slug),
payment_id, beta_expires_at (account expiry in Unix seconds or null), optional days (default 60).
stdout: only the updated membership object. Deploy only after a zero exit status.
If publishing fails, retry the same input using the same private ledger.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from contextlib import closing

DAY = 86_400
MAX_TIME = 253_402_300_799
OWNER = re.compile(r"u-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def require(ok):
    if not ok:
        raise ValueError


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def valid_time(value):
    return type(value) is int and 0 < value <= MAX_TIME


def validate(data):
    require(data.keys() <= {
        "membership", "owner", "provider", "payment_id", "beta_expires_at", "days"
    })
    require(OWNER.fullmatch(data["owner"]))
    require(re.fullmatch(r"[a-z0-9_-]{1,64}", data["provider"]))
    payment = data["payment_id"]
    require(type(payment) is str and 0 < len(payment) <= 512)
    require(payment.isprintable() and payment.strip() == payment)
    require(data["beta_expires_at"] is None or valid_time(data["beta_expires_at"]))
    require(type(data.get("days", 60)) is int and data.get("days", 60) > 0)
    policy = data["membership"]
    require(policy.keys() <= {"beta", "supporters"})
    if "beta" in policy:
        beta = policy["beta"]
        require(type(beta) is dict)
        require(beta.keys() == {"start", "end"})
        require(type(beta["start"]) is int and valid_time(beta["end"]))
        require(0 <= beta["start"] < beta["end"] <= MAX_TIME - 30 * DAY)
    for owner, expiry in policy.get("supporters", {}).items():
        require(OWNER.fullmatch(owner) and valid_time(expiry))


def ledger():
    folder = Path.home() / ".local/state/remakelive-studio"
    path = folder / "supporters.sqlite3"
    for parent in path.resolve().parents:
        git = parent / ".git"
        require(not git.is_file() and not (git / "HEAD").exists())
    folder.mkdir(parents=True, mode=0o700, exist_ok=True)
    for item in (folder, path):
        if item == path and not path.is_symlink() and not path.exists():
            path.touch(mode=0o600, exist_ok=False)
        info = item.lstat()
        require(not item.is_symlink() and info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return sqlite3.connect(path)


def grant(db, data):
    owner = data["owner"]
    account = hashlib.sha256(owner.encode()).digest()
    receipt = hashlib.sha256((data["provider"] + "\0" + data["payment_id"]).encode()).digest()
    days = data.get("days", 60)
    grants = data["membership"].setdefault("supporters", {})
    current = grants.get(owner, 0)
    # Commit before emitting the JSON. A retry reproduces the original expiry
    # even if the clock has advanced or publication failed after this write.
    db.execute("BEGIN IMMEDIATE")
    db.execute("""CREATE TABLE IF NOT EXISTS receipts (
        receipt BLOB PRIMARY KEY, account BLOB, days INTEGER, previous INTEGER, expiry INTEGER
    )""")
    row = db.execute(
        "SELECT account, days, previous, expiry FROM receipts WHERE receipt = ?", (receipt,)
    ).fetchone()
    # A stale snapshot must not overwrite a later grant for this owner.
    latest, = db.execute(
        "SELECT MAX(expiry) FROM receipts WHERE account = ?", (account,)
    ).fetchone()
    now = int(time.time())
    if row:
        require(row[:2] == (account, days))
        require(current == row[2] or current >= row[3])
        expiry = max(current, row[3])
        require(expiry >= latest)
    else:
        require((latest or 0) <= max(now, current))
        expiry = max(now, current, data["beta_expires_at"] or 0) + days * DAY
        require(valid_time(expiry))
        db.execute("INSERT INTO receipts VALUES (?, ?, ?, ?, ?)",
                   (receipt, account, days, current, expiry))
    grants[owner] = expiry
    db.commit()
    return data["membership"]


if __name__ == "__main__":
    os.umask(0o077)
    try:
        require(len(sys.argv) == 1 and not sys.stdout.isatty())
        request = json.load(sys.stdin, object_pairs_hook=unique_object)
        validate(request)
        with closing(ledger()) as database:
            policy = grant(database, request)
        json.dump(policy, sys.stdout, separators=(",", ":"))
        sys.stdout.write("\n")
        sys.stdout.flush()
    except (ValueError, TypeError, KeyError, AttributeError, OSError, sqlite3.Error, RecursionError):
        sys.exit("Grant failed. Check the request, private ledger and redirected output.")
