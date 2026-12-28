"""Loopback entry tests. All account keys and publisher keys die with this run."""

import hashlib
import hmac
import http.client
import json
import pathlib
import secrets
import sqlite3
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

BIN = pathlib.Path(__file__).resolve().parents[1] / "target/debug/minimal-cloud"
DOC = {"schema": "preferences/v1", "theme": "dark", "reduced_motion": True}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def config():
    tokens = [secrets.token_hex(32) for _ in range(2)]
    return {
        "accounts": [
            dict(
                owner=name,
                token_sha256=sha(token.encode()),
                recovery_key=secrets.token_hex(32),
            )
            for name, token in zip(["alice", "bob"], tokens)
        ]
    }, tokens


@contextmanager
def server(settings, root=None):
    with tempfile.TemporaryDirectory() as folder:
        if root is None:
            root = pathlib.Path(folder) / "fresh"
            subprocess.run([BIN, "init", root], check=True)
        with running(settings, root) as call:
            yield call


@contextmanager
def running(settings, root):
    with subprocess.Popen(
        [BIN, "serve", root], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as p:
        try:
            p.stdin.write(json.dumps(settings).encode())
            p.stdin.close()
            host, port = p.stdout.readline().decode().strip().split(":")
            assert host == "127.0.0.1"

            def request(token, method, path, status, data=None, extra=None):
                client = http.client.HTTPConnection(host, int(port), timeout=15)
                headers = {"Content-Type": "application/json", **(extra or {})}
                if token:
                    headers["Authorization"] = "Bearer " + token
                body = data if isinstance(data, bytes) else json.dumps(data)
                url = path if path.startswith("/") else "/v1/" + path
                client.request(method, url, body, headers)
                try:
                    response = client.getresponse()
                    body = response.read()
                finally:
                    client.close()
                print(method, path, response.status)
                if response.status not in (
                    status if isinstance(status, tuple) else (status,)
                ):
                    raise AssertionError((response.status, status))
                if response.status == 200:
                    assert response.getheader("Cache-Control") == "no-store"
                    return json.loads(body)

            request.process = p
            request.host = host
            request.port = int(port)
            yield request
        finally:
            p.terminate()
            p.wait(timeout=3)


def write(document, revision=0):
    return dict(expected_revision=revision, document=document)


def signed(cfg, records):
    # Independently generate authenticated fixtures, including malformed snapshots.
    account = cfg["accounts"][0]
    snapshot = dict(owner=account["owner"], records=records)
    data = (
        b"minimal-cloud/backup/v2\0"
        + json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False).encode()
    )
    mac = hmac.digest(bytes.fromhex(account["recovery_key"]), data, "sha256").hex()
    return dict(schema="backup/v2", snapshot=snapshot, mac=mac)


class Entry(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name) / "fresh"
        subprocess.run([BIN, "init", self.root], check=True)
        self.file = self.root / "minimal-v4.sqlite3"

    def test_maximum_checkpoint_can_be_imported_and_restored(self):
        cfg, (owner, other) = config()

        def compact(value):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()

        envelope_limit = 256 * 1024
        record_count = 64
        empty_bytes = len(compact(signed(cfg, [])))
        commas = record_count - 1
        record_bytes, remainder = divmod(envelope_limit - empty_bytes - commas, record_count)
        records = []
        with server(cfg, self.root) as call:
            for index in range(record_count):
                layers = [
                    dict(id=f"layer-{i}", component="label", text="é" * 512 if i < 3 else "")
                    for i in range(4)
                ]
                document = dict(
                    schema="overlay/v1",
                    local_id=f"overlay-{index}",
                    stage=dict(
                        version=1, width=1280, height=720, scenes=[dict(id="live", layers=layers)]
                    ),
                )
                id_ = f"overlay-{index:056d}"
                record = dict(id=id_, revision=1, document=document)
                chars, odd = divmod(record_bytes + (index < remainder) - len(compact(record)), 2)
                self.assertIn(chars, range(1, 512))
                layers[-1]["text"] = "é" * chars + "x" * odd
                path = f"documents/{id_}"
                self.assertEqual(call(owner, "PUT", path, 200, compact(write(document))), record)
                records.append(record)

            checkpoint = call(owner, "GET", "backup", 200)
            self.assertEqual(checkpoint["snapshot"]["records"], records)
            self.assertEqual(len(compact(checkpoint)), envelope_limit)
            self.assertGreater(len(json.dumps(checkpoint).encode()), 512 * 1024)

            last = records[-1]
            path = f"documents/{last['id']}"
            restore = dict(source_revision=1, expected_revision=2, backup=checkpoint)
            oversized = deepcopy(last)
            oversized["document"]["stage"]["scenes"][0]["layers"][-1]["text"] += "x"
            call(owner, "PUT", path, 413, compact(write(oversized["document"], 1)))
            self.assertEqual(call(owner, "GET", "backup", 200), checkpoint)
            oversized_checkpoint = signed(cfg, [*records[:-1], oversized])
            self.assertEqual(len(compact(oversized_checkpoint)), envelope_limit + 1)

            document = deepcopy(last["document"])
            document["stage"]["scenes"][0]["layers"][-1]["text"] = "changed"
            call(owner, "PUT", path, 200, compact(write(document, 1)))
            call(other, "GET", "backup", 404)
            call(other, "POST", path, 422, restore)
            call(owner, "POST", path, 413, dict(restore, backup=oversized_checkpoint))
            self.assertEqual(call(owner, "GET", path, 200)["document"], document)
            restored = dict(checkpoint["snapshot"]["records"][-1], revision=3)
            self.assertEqual(call(owner, "POST", path, 200, restore), restored)
            self.assertEqual(call(owner, "GET", path, 200), restored)
            self.assertEqual(len(compact(call(owner, "GET", "backup", 200))), envelope_limit)

            for recovery_path, payload in (("backup", checkpoint), (path, restore)):
                body = compact(payload)
                above_limit = body + b" " * (1024 * 1024 + 1 - len(body))
                call(owner, "POST", recovery_path, 413, above_limit)

        with server(cfg) as destination:
            destination(other, "POST", "backup", 422, checkpoint)
            destination(owner, "POST", "backup", 413, oversized_checkpoint)
            destination(owner, "GET", "backup", 404)
            destination(owner, "POST", "backup", 201, checkpoint)
            self.assertEqual(destination(owner, "GET", "backup", 200), checkpoint)

    def test_auth_schema_and_zero_providers(self):
        cfg, (a, _) = config()
        with server(cfg) as call:
            for method, path in [
                ("PUT", "documents/home"),
                ("GET", "documents/home"),
                ("DELETE", "documents/home?expected_revision=1"),
                ("GET", "documents"),
                ("GET", "backup"),
                ("POST", "backup"),
                ("GET", "catalog"),
            ]:
                call(None, method, path, 401)
                call(secrets.token_hex(32), method, path, 401)
            self.assertEqual(call(a, "GET", "catalog", 200), [])
            call(a, "GET", "providers", 404)
            for bad in [
                dict(DOC, schema="preferences/v2"),
                dict(DOC, owner="bob"),
                dict(DOC, theme=""),
                dict(DOC, reduced_motion=1),
            ]:
                call(a, "PUT", "documents/home", 422, write(bad))
            call(a, "PUT", "documents/home", 413, "x" * 9000)
            call(a, "GET", "backup", 404)

    def test_automation_profile_upgrade_and_verified_restore(self):
        cfg, (owner, other) = config()
        path = "documents/automations"
        rates = dict(chat=1, follow=1, gift=10, join=0, like=0, share=1)
        rules = dict(actions=[], events=[], variables={}, rates=rates, stage=False)
        plain = dict(schema="automation/v1", workspace=rules)
        profiles = dict(activeId="default", packs=[])
        current = dict(schema="automation/v2", workspace=dict(rules, profiles=profiles))
        transitional = dict(current, schema="automation/v1")
        with server(cfg, self.root) as call:
            for invalid in [
                transitional,
                dict(plain, workspace=dict(rules, profiles=None)),
                dict(current, workspace=rules),
                dict(current, workspace=dict(rules, profiles=None)),
            ]:
                call(owner, "PUT", path, 422, write(invalid))
            call(owner, "PUT", path, 200, write(plain))
            call(owner, "PUT", path, 200, write(plain, 1))
            backup = call(owner, "GET", "backup", 200)
            call(owner, "PUT", path, 422, write(transitional, 2))
            call(owner, "PUT", path, 409, write(current, 1))
            call(owner, "PUT", path, 200, write(current, 2))
            saved = call(owner, "PUT", path, 200, write(current, 3))
            call(owner, "PUT", path, 409, write(plain, 4))
            self.assertEqual(call(owner, "GET", path, 200), saved)
            restore = dict(source_revision=2, expected_revision=4, backup=backup)
            call(other, "POST", path, 422, restore)
            restored = call(owner, "POST", path, 200, restore)
            self.assertEqual(restored, dict(id="automations", revision=5, document=plain))

            previous = dict(id="automations", revision=3, document=transitional)
            restore = dict(source_revision=3, expected_revision=5, backup=signed(cfg, [previous]))
            forged = deepcopy(restore)
            forged["backup"]["snapshot"]["records"][0]["document"] = current
            call(owner, "POST", path, 422, forged)
            restored = call(owner, "POST", path, 200, restore)
            self.assertEqual(restored, dict(id="automations", revision=6, document=current))
            self.assertEqual(call(owner, "GET", "backup", 200), signed(cfg, [restored]))
            call(owner, "PUT", path, 409, write(plain, 6))
            call(owner, "PUT", path, 200, write(current, 6))

    def test_verified_recovery_upgrades_only_catalog_bearing_v1(self):
        cfg, (owner, _) = config()
        rates = dict(chat=1, follow=1, gift=10, join=0, like=0, share=1)
        rules = dict(actions=[], events=[], variables={}, rates=rates, stage=False)
        plain = dict(schema="automation/v1", workspace=rules)
        profiles = dict(activeId="default", packs=[])
        catalog = dict(plain, workspace=dict(rules, profiles=profiles))
        records = [
            dict(id="plain", revision=2, document=plain),
            dict(id="automations", revision=4, document=catalog),
        ]
        checkpoint = signed(cfg, records)
        upgraded = deepcopy(records)
        upgraded[1]["document"]["schema"] = "automation/v2"
        with server(cfg, self.root) as call:
            call(owner, "POST", "backup", 201, checkpoint)
            self.assertEqual(call(owner, "GET", "documents", 200), upgraded)
            self.assertEqual(call(owner, "GET", "backup", 200), signed(cfg, upgraded))

    def test_isolated_restore_and_restart(self):
        cfg, (a, b) = config()
        with server(cfg, self.root) as call:
            put = lambda key, data, rev=0: call(
                a, "PUT", "documents/" + key, 200, write(data, rev)
            )
            put("home", DOC)
            records = [
                put("home", DOC, 1),
                put("ideas", {"schema": "note/v1", "text": "Tea ☕"}),
                put("today", {"schema": "task/v1", "title": "Read", "done": False}),
            ]
            self.assertEqual(records[0], dict(id="home", revision=2, document=DOC))
            backup = call(a, "GET", "backup", 200)
            self.assertEqual(backup, signed(cfg, records))
            call(b, "POST", "backup", 422, backup)
            call(b, "GET", "backup", 404)
            call(b, "PUT", "documents/home", 200, write(dict(DOC, theme="light")))
            call(a, "POST", "backup", 409, backup)
            call.process.kill()
            call.process.wait(timeout=3)
        with server(cfg, self.root) as call:
            self.assertEqual(call(a, "GET", "documents", 200), records)
            self.assertEqual(call(a, "GET", "backup", 200), backup)
            self.assertEqual(
                call(b, "GET", "documents", 200)[0]["document"]["theme"], "light"
            )
        with server(cfg) as call:
            for bad in [
                dict(backup, schema="backup/v1"),
                dict(backup, mac="00" * 32),
                dict(backup, snapshot=dict(backup["snapshot"], owner="bob")),
                signed(cfg, records + records),
                signed(cfg, []),
                signed(cfg, [records[0], dict(records[1], revision=0)]),
                signed(cfg, [dict(records[0], id="../x")]),
                signed(cfg, [dict(records[0], document=dict(DOC, schema="new/v1"))]),
                signed(
                    cfg, [dict(records[0], document={"schema": "note/v1", "text": " "})]
                ),
            ]:
                call(a, "POST", "backup", 422, bad)
            call(a, "GET", "backup", 404)
            call(a, "POST", "backup", 201, backup)
            self.assertEqual(call(a, "GET", "backup", 200), backup)
            call(a, "PUT", "documents/home", 409, write(DOC, 1))
            call(a, "PUT", "documents/home", 200, write(DOC, 2))

    def test_pinned_sdk_examples_and_deletion(self):
        cfg, (a, b) = config()
        cfg["accounts"][0]["recovery_key"] = bytes(range(32)).hex()
        spec = json.loads((BIN.parents[2] / "openapi.json").read_text())
        expected = spec["paths"]["/v1/backup"]["get"]["responses"]["200"]["content"][
            "application/json"
        ]["example"]
        path = "documents/clock"
        with server(cfg, self.root) as call:
            for record in expected["snapshot"]["records"]:
                name = "documents/" + record["id"]
                self.assertEqual(
                    call(a, "PUT", name, 200, write(record["document"])), record
                )
                self.assertEqual(call(a, "GET", name, 200), record)
            self.assertEqual(call(a, "GET", "backup", 200), expected)
            call(b, "GET", path, 404)
            call(b, "DELETE", path + "?expected_revision=1", 404)
            for q in [
                "",
                "?expected_revision=0",
                "?expected_revision=1&expected_revision=2",
            ]:
                call(a, "DELETE", path + q, 400)
            call(a, "DELETE", path + "?expected_revision=2", 409)
            call(a, "DELETE", path + "?expected_revision=1", 204)
            call(a, "GET", path, 404)
            self.assertEqual(
                len(call(a, "GET", "backup", 200)["snapshot"]["records"]), 4
            )
        with server(cfg, self.root) as call:
            item = call(
                a,
                "PUT",
                path,
                200,
                write(expected["snapshot"]["records"][1]["document"]),
            )
            self.assertGreater(item["revision"], 1)
            call(a, "DELETE", path + "?expected_revision=1", 409)
            call(a, "PUT", path, 409, write(item["document"], 1))
            for record in call(a, "GET", "documents", 200):
                call(
                    a,
                    "DELETE",
                    f"documents/{record['id']}?expected_revision={record['revision']}",
                    204,
                )
            call(a, "GET", "backup", 404)
            call(a, "POST", "backup", 409, expected)
        with server(cfg) as call:
            call(a, "POST", "backup", 201, expected)
            self.assertEqual(call(a, "GET", "backup", 200), expected)

    def test_product_values_are_typed_and_inert(self):
        cfg, (a, _) = config()
        plugin = dict(
            schema="plugin-selection/v1",
            plugin_id="acme.clock",
            version="1.2.3",
            enabled=True,
        )
        variable = dict(schema="variable/v1", name="counter", value=42)
        with server(cfg) as call:
            for doc in [
                dict(plugin, version="latest"),
                dict(plugin, plugin_id="../x"),
                dict(plugin, url="https://example.invalid"),
                dict(variable, name="7invalid"),
                dict(variable, type="secret"),
                dict(variable, value=1.5),
                dict(variable, value=2**53),
                dict(variable, value=["x"] * 17),
                dict(variable, value=["x" * 33]),
                dict(variable, value={"secret": "blocked"}),
                dict(variable, value=None),
            ]:
                call(a, "PUT", "documents/item", 422, write(doc))
            for i, value in enumerate([True, 42, "hello", ["first", "second"]]):
                doc = dict(variable, value=value)
                self.assertEqual(
                    call(a, "PUT", "documents/item", 200, write(doc, i))["document"],
                    doc,
                )
            call(a, "PUT", "documents/clock", 200, write(plugin))
            self.assertEqual(call(a, "GET", "catalog", 200), [])

    def test_killed_before_commit(self):
        cfg, (a, _) = config()
        path = "documents/home"
        with server(cfg, self.root) as call:
            original = call(a, "PUT", path, 200, write(DOC))
            # Hold a read transaction so SQLite cannot finish the writer's commit.
            with sqlite3.connect(self.file) as reader, ThreadPoolExecutor(1) as pool:
                reader.execute("BEGIN")
                reader.execute("SELECT owner FROM snapshots").fetchall()
                pending = pool.submit(
                    call, a, "PUT", path, 200, write(dict(DOC, theme="light"), 1)
                )
                journal = pathlib.Path(str(self.file) + "-journal")
                deadline = time.monotonic() + 2
                while not journal.exists() and time.monotonic() < deadline:
                    time.sleep(0.005)
                self.assertTrue(journal.exists())
                self.assertFalse(pending.done())
                call.process.kill()
                with self.assertRaises(
                    (http.client.RemoteDisconnected, ConnectionResetError)
                ):
                    pending.result(timeout=3)
                call.process.wait(timeout=3)
        with server(cfg, self.root) as call:
            self.assertEqual(call(a, "GET", "documents", 200), [original])
            self.assertEqual(call(a, "PUT", path, 200, write(DOC, 1))["revision"], 2)

    def test_revision_race_and_constraints(self):
        cfg, (a, _) = config()
        with server(cfg, self.root) as first, server(cfg, self.root) as second:
            path = "documents/note"
            note = {"schema": "note/v1", "text": "start"}
            for text in [" ", "x" * 513, "x\0"]:
                first(a, "PUT", path, 422, write(dict(note, text=text)))
            first(a, "PUT", "documents/Bad", 422, write(note))
            first(a, "PUT", path, 200, write(note))
            second(a, "PUT", path, 409, write(DOC, 1))

            def update(pair):
                call, text = pair
                return call(a, "PUT", path, (200, 409), write(dict(note, text=text), 1))

            with ThreadPoolExecutor(2) as pool:
                results = list(pool.map(update, [(first, "left"), (second, "right")]))
            (winner,) = [r for r in results if r]
            self.assertEqual(winner["revision"], 2)
            self.assertEqual(first(a, "GET", "documents", 200), [winner])
            rows = [dict(winner, id=f"d-{i}") for i in range(64)]
        with server(cfg) as call:
            call(a, "POST", "backup", 422, signed(cfg, rows + [winner]))
            call(a, "POST", "backup", 201, signed(cfg, rows))
            call(a, "PUT", path, 422, write(note))
            self.assertEqual(call(a, "GET", "documents", 200), rows)

    def test_corrupt_store_fails_closed(self):
        cfg, (a, _) = config()
        with server(cfg, self.root) as call:
            call(a, "PUT", "documents/home", 200, write(DOC))
        with sqlite3.connect(self.file) as db:
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE snapshots SET owner='other'")
            db.execute("UPDATE snapshots SET envelope=replace(envelope,'dark','light')")
        with server(cfg, self.root) as call:
            call(a, "GET", "backup", 500)
            call(a, "PUT", "documents/home", 500, write(DOC, 1))
        with sqlite3.connect(self.file) as db:
            self.assertIn(
                "light", db.execute("SELECT envelope FROM snapshots").fetchone()[0]
            )

    def test_only_explicit_fresh_store(self):
        cfg, _ = config()
        for command in [["init", self.root], ["serve", self.root / "absent"]]:
            p = subprocess.run(
                [BIN, *command],
                input=json.dumps(cfg).encode(),
                capture_output=True,
                timeout=3,
            )
            self.assertNotEqual(p.returncode, 0)
        self.assertFalse((self.root / "absent").exists())
        with sqlite3.connect(self.file) as db:
            db.execute("PRAGMA user_version=99")
        before = self.file.read_bytes()
        p = subprocess.run(
            [BIN, "serve", self.root],
            input=json.dumps(cfg).encode(),
            capture_output=True,
            timeout=3,
        )
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(before, self.file.read_bytes())

    def test_review_and_local_verification(self):
        cfg, (a, _) = config()
        key = Ed25519PrivateKey.generate()
        cfg["publishers"] = {"fixture": key.public_key().public_bytes_raw().hex()}
        data = b"inert synthetic fixture"
        release = dict(
            publisher="fixture",
            plugin="clock",
            version=[1, 0, 0],
            commit="a" * 40,
            sha256=sha(data),
        )
        signature = key.sign(
            b"minimal-cloud/release/v1\0"
            + json.dumps(release, separators=(",", ":")).encode()
        ).hex()
        review = dict(release=release, signature=signature, approved=False)

        def publish(*reviews, valid=True):
            policy = dict(publishers=cfg["publishers"], reviews=reviews)
            p = subprocess.run(
                [BIN, "review", self.root],
                input=json.dumps(policy).encode(),
                capture_output=True,
                timeout=3,
            )
            self.assertEqual(p.returncode == 0, valid)
            if valid:
                return p.stdout.decode().strip()
            self.assertEqual(p.stdout, b"")

        def startup_fails(settings):
            p = subprocess.run(
                [BIN, "serve", self.root],
                input=json.dumps(settings).encode(),
                timeout=3,
                capture_output=True,
            )
            self.assertNotEqual(p.returncode, 0)
            self.assertEqual(p.stdout, b"")

        cfg["catalog_sha256"] = publish(review)
        with server(cfg, self.root) as call:
            self.assertEqual(call(a, "GET", "catalog", 200), [])
        review["approved"] = True
        cfg["catalog_sha256"] = publish(review)
        publish(review, review, valid=False)
        publish(
            dict(review, artifact="https://example.invalid/unreviewed"), valid=False
        )
        publish(dict(review, release=dict(release, commit="b" * 40)), valid=False)
        publish(dict(review, signature="00" * 64), valid=False)
        startup_fails(dict(cfg, publishers={"fixture": "00" * 32}))
        startup_fails(dict(cfg, catalog_sha256="00" * 32))
        with server(dict(cfg, catalog_sha256=None), self.root) as call:
            self.assertEqual(call(a, "GET", "catalog", 200), [])
        with server(cfg, self.root) as call:
            (listing,) = call(a, "GET", "catalog", 200)
            self.assertEqual(listing["review"], review)
            self.assertEqual(
                listing["source"], "https://github.com/fixture/clock/tree/" + "a" * 40
            )
            self.assertEqual(
                listing["artifact"],
                "https://github.com/fixture/clock/releases/download/v1.0.0/clock.plugin",
            )
            call(a, "PUT", "documents/home", 200, write(DOC))
            backup = call(a, "GET", "backup", 200)
            self.assertNotIn("fixture", json.dumps(backup))
        file = self.root.parent / "fixture"

        def verifies():
            return (
                subprocess.run(
                    [BIN, "verify", self.root, sha(data), file],
                    capture_output=True,
                    timeout=4,
                    input=json.dumps(cfg).encode(),
                ).returncode
                == 0
            )

        file.write_bytes(data)
        self.assertTrue(verifies())
        file.write_bytes(b"changed")
        self.assertFalse(verifies())
        file.write_bytes(data)
        with server(cfg, self.root) as call:
            self.assertEqual(call(a, "GET", "catalog", 200), [listing])
            new_pin = publish(dict(review, approved=False))
            call(a, "GET", "catalog", 503)
            self.assertEqual(call(a, "GET", "backup", 200), backup)
        self.assertFalse(verifies())
        startup_fails(cfg)
        cfg["catalog_sha256"] = new_pin
        with server(cfg, self.root) as call:
            self.assertEqual(call(a, "GET", "catalog", 200), [])
        self.assertFalse(verifies())
        with sqlite3.connect(self.file) as db:
            db.execute("UPDATE catalog SET reviews=?", ("corrupt",))
        startup_fails(cfg)
        self.assertNotIn(data, self.file.read_bytes())

    def test_reject_ambiguous_identity(self):
        cfg, _ = config()
        cfg["accounts"] *= 2
        p = subprocess.run(
            [BIN, "serve", self.root],
            input=json.dumps(cfg).encode(),
            capture_output=True,
            timeout=3,
        )
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(p.stdout, b"")


if __name__ == "__main__":
    unittest.main(verbosity=2)
