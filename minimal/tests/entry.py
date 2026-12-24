"""Loopback entry tests. All account keys and publisher keys die with this run."""
import hashlib
import http.client
import json
import pathlib
import secrets
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

BIN = pathlib.Path(__file__).resolve().parents[1] / "target/debug/minimal-cloud"
DOC = {"schema": "preferences/v1", "theme": "dark", "reduced_motion": True}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def config():
    tokens = [secrets.token_hex(32) for _ in range(2)]
    return {"accounts": [
        dict(owner=name, token_sha256=sha(token.encode()), recovery_key=secrets.token_hex(32))
        for name, token in zip(["alice", "bob"], tokens)
    ]}, tokens


@contextmanager
def server(settings):
    with subprocess.Popen([BIN, "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
        try:
            p.stdin.write(json.dumps(settings).encode())
            p.stdin.close()
            host, port = p.stdout.readline().decode().strip().split(":")
            assert host == "127.0.0.1"

            def request(token, method, path, status, data=None):
                client = http.client.HTTPConnection(host, int(port), timeout=3)
                headers = {"Content-Type": "application/json"}
                if token:
                    headers["Authorization"] = "Bearer " + token
                client.request(method, "/v1/" + path, json.dumps(data), headers)
                response = client.getresponse()
                body = response.read()
                client.close()
                print(method, path, response.status)
                if response.status != status:
                    raise AssertionError((response.status, status))
                if status == 200:
                    assert response.getheader("Cache-Control") == "no-store"
                    return json.loads(body)

            yield request
        finally:
            p.terminate()
            p.wait(timeout=3)


class Entry(unittest.TestCase):
    def test_auth_schema_and_zero_providers(self):
        cfg, (a, _) = config()
        with server(cfg) as call:
            for method, path in [("PUT", "document"), ("GET", "backup"),
                                 ("POST", "backup"), ("GET", "catalog")]:
                call(None, method, path, 401)
                call(secrets.token_hex(32), method, path, 401)
            self.assertEqual(call(a, "GET", "catalog", 200), [])
            call(a, "GET", "providers", 404)
            for bad in [dict(DOC, schema="preferences/v2"), dict(DOC, owner="bob"),
                        dict(DOC, theme=""), dict(DOC, reduced_motion=1)]:
                call(a, "PUT", "document", 422, bad)
            call(a, "PUT", "document", 413, "x" * 9000)
            call(a, "GET", "backup", 404)

    def test_isolated_restore_and_restart(self):
        cfg, (a, b) = config()
        with server(cfg) as call:
            call(a, "PUT", "document", 200, DOC)
            expected = call(a, "PUT", "document", 200, DOC)
            self.assertEqual(expected, dict(document=DOC, owner="alice", revision=2))
            backup = call(a, "GET", "backup", 200)
            call(b, "POST", "backup", 422, backup)
            call(b, "GET", "backup", 404)
            call(a, "POST", "backup", 409, backup)
        with server(cfg) as call:
            call(a, "POST", "backup", 422, dict(backup, schema="backup/v2"))
            call(a, "POST", "backup", 422, dict(backup, mac="00"*32))
            for patch in [dict(owner="bob"), dict(revision=3), dict(document=dict(DOC, theme="light"))]:
                call(a, "POST", "backup", 422, dict(backup, snapshot=backup["snapshot"] | patch))
            call(a, "GET", "backup", 404)
            call(a, "POST", "backup", 201, backup)
            self.assertEqual(call(a, "GET", "backup", 200), backup)

    def test_review_and_local_verification(self):
        cfg, (a, _) = config()
        key = Ed25519PrivateKey.generate()
        cfg["publishers"] = {"fixture": key.public_key().public_bytes_raw().hex()}
        data = b"inert synthetic fixture"
        release = dict(publisher="fixture", plugin="clock", version=[1, 0, 0],
                       commit="a"*40, sha256=sha(data))
        signature = key.sign(b"minimal-cloud/release/v1\0" +
                             json.dumps(release, separators=(",", ":")).encode()).hex()
        review = dict(release=release, signature=signature, approved=False)
        cfg["reviews"] = [review]
        with server(cfg) as call:
            self.assertEqual(call(a, "GET", "catalog", 200), [])
        review["approved"] = True
        with server(cfg) as call:
            listing, = call(a, "GET", "catalog", 200)
            self.assertEqual(listing["review"], review)
            self.assertEqual(listing["source"], "https://github.com/fixture/clock/tree/" + "a"*40)
            self.assertEqual(listing["artifact"], "https://github.com/fixture/clock/releases/download/v1.0.0/clock.plugin")
        with tempfile.TemporaryDirectory() as folder:
            file = pathlib.Path(folder) / "fixture"
            def verifies():
                return subprocess.run([BIN, "verify", sha(data), file], capture_output=True,
                                      timeout=4, input=json.dumps(cfg).encode()).returncode == 0
            file.write_bytes(data)
            self.assertTrue(verifies())
            file.write_bytes(b"changed")
            self.assertFalse(verifies())
            file.write_bytes(data)
            review["approved"] = False
            self.assertFalse(verifies())
            review["approved"] = True
            review["artifact"] = "https://example.invalid/unreviewed"
            self.assertFalse(verifies())
            del review["artifact"]
            cfg["reviews"].append(review)
            self.assertFalse(verifies())
            cfg["reviews"].pop()
            release["commit"] = "b"*40
            self.assertFalse(verifies())

    def test_reject_ambiguous_identity(self):
        cfg, _ = config()
        cfg["accounts"] *= 2
        p = subprocess.run([BIN, "serve"], input=json.dumps(cfg).encode(), capture_output=True, timeout=3)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(p.stdout, b"")


if __name__ == "__main__":
    unittest.main(verbosity=2)
