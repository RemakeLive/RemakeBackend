"""Run only against a disposable, loopback instance built for this lane."""

import json
import pathlib
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from entry import BIN, DOC, config, server, write


def input_values(data):
    if isinstance(data, dict):
        for value in data.values():
            yield from input_values(value)
    elif isinstance(data, list):
        for value in data:
            yield from input_values(value)
    elif isinstance(data, str) and len(data) > 10:
        yield data.encode()
        yield json.dumps(data)[1:-1].encode()


def cli(*args, data=None, ok=True):
    run = subprocess.run(
        [BIN, *args], input=json.dumps(data).encode(), capture_output=True, timeout=30
    )
    if (run.returncode == 0) != ok or (not ok and run.stdout):
        raise AssertionError((args[0], run.returncode, run.stderr[:100]))
    if any(value in run.stderr for value in input_values(data)):
        raise AssertionError("sensitive diagnostic")
    return run.stdout


def fresh():
    tmp = tempfile.TemporaryDirectory()
    return tmp, pathlib.Path(tmp.name) / "store"


def overlay():
    return dict(
        schema="overlay/v1",
        local_id="Reveal_2026",
        stage=dict(
            version=1,
            width=1280,
            height=720,
            scenes=[
                dict(
                    id="live",
                    layers=[
                        dict(id="title", component="label", text="Winner"),
                        dict(id="badge", component="image", asset_sha256="a" * 64),
                    ],
                )
            ],
        ),
    )


def overlay_roundtrip(test, call, owner, other=None):
    path = "documents/reveal"
    document = overlay()
    stage = document["stage"]
    scene = stage["scenes"][0]
    label = scene["layers"][0]
    for invalid in (
        dict(document, local_id="../reveal"),
        dict(document, stage=dict(stage, version=2)),
        dict(document, stage=dict(stage, scenes=[])),
        dict(document, stage=dict(stage, scenes=[dict(scene, layers=[])])),
        dict(document, stage=dict(stage, scenes=[scene, scene])),
        dict(document, stage=dict(stage, scenes=[dict(scene, layers=[label, label])])),
        dict(document, stage=dict(stage, scenes=[dict(scene, layers=[
            dict(label, asset_sha256="https://example.invalid/image.png")
        ])])),
        dict(document, stage=dict(stage, scenes=[dict(scene, layers=[
            dict(label, source="<script></script>")
        ])])),
    ):
        call(owner, "PUT", path, 422, write(invalid))
    test.assertEqual(call(owner, "GET", "documents", 200), [])
    first = call(owner, "PUT", path, 200, write(document))
    backup = call(owner, "GET", "backup", 200)
    test.assertEqual(backup["snapshot"]["records"], [first])
    call(owner, "PUT", path, 409, write(dict(document, local_id="Different"), first["revision"]))
    next_doc = dict(document, stage=dict(stage, width=1920))
    current = call(owner, "PUT", path, 200, write(next_doc, first["revision"]))
    unrelated = call(owner, "PUT", "documents/other", 200, write(DOC))
    request = dict(
        source_revision=first["revision"], expected_revision=current["revision"], backup=backup
    )
    if other is not None:
        call(None, "POST", path, 401, request)
        test.assertEqual(call(other, "GET", "documents", 200), [])
        call(other, "GET", path, 404)
        call(other, "DELETE", f"{path}?expected_revision={current['revision']}", 404)
        call(other, "POST", path, 422, request)
        call(other, "PUT", path, 200, write(next_doc))
        call(other, "POST", path, 422, request)
        test.assertEqual(call(other, "GET", path, 200)["document"], next_doc)
    call(owner, "POST", path, 422, dict(request, source_revision=0))
    call(owner, "POST", path, 404, dict(request, source_revision=99))
    call(owner, "POST", path, 422, dict(request, backup=dict(backup, mac="0" * 64)))
    restored = call(owner, "POST", path, 200, request)
    test.assertEqual(restored, dict(first, revision=current["revision"] + 1))
    call(owner, "POST", path, 409, request)
    test.assertEqual(call(owner, "GET", path, 200), restored)
    again = call(owner, "POST", path, 200, dict(request, expected_revision=restored["revision"]))
    test.assertEqual(again, dict(restored, revision=restored["revision"] + 1))
    test.assertEqual(call(owner, "GET", "documents", 200), [again, unrelated])
    call(owner, "DELETE", f"{path}?expected_revision={again['revision']}", 204)
    call(owner, "GET", path, 404)
    call(owner, "POST", path, 404, dict(request, expected_revision=again["revision"]))
    test.assertEqual(call(owner, "GET", "documents", 200), [unrelated])


class Local(unittest.TestCase):
    def setUp(self):
        folder, self.root = fresh()
        self.addCleanup(folder.cleanup)
        self.cfg = json.loads(cli("config", "local"))
        cli("init", self.root, "local", data=self.cfg)

    def test_overlay_recovery(self):
        with server(self.cfg, self.root) as call:
            overlay_roundtrip(self, call, None)

    def test_private_boundary_and_binding(self):
        cli("check", self.root, data=self.cfg)
        for invalid in (
            dict(self.cfg, mode="hosted"),
            dict(self.cfg, mode="other"),
            dict(self.cfg, bind="0.0.0.0"),
            dict(self.cfg, public_origin="https://cloud.example.org"),
            dict(self.cfg, **config()[0]),
            config()[0],
            json.loads(cli("config", "local")),
        ):
            cli("check", self.root, data=invalid, ok=False)
        with server(self.cfg, self.root) as call:
            call(None, "GET", "documents", 200)
            call(None, "GET", "session", 404)
            call(None, "GET", "catalog", 200)
            call("other", "GET", "documents", 401)
            for header in (
                {"Host": "wrong.invalid"},
                {"Origin": "https://example.invalid"},
                {"Sec-Fetch-Site": "same-origin"},
                {"Forwarded": "for=127.0.0.1"},
                {"Cookie": "session=unused"},
            ):
                call(None, "GET", "documents", 403, extra=header)
        cli("check", self.root, "extra", data=self.cfg, ok=False)

    def test_cli_restore(self):
        with server(self.cfg, self.root) as call:
            call(None, "PUT", "documents/ui", 200, write(DOC))
            backup = call(None, "GET", "backup", 200)
            self.assertEqual(backup["snapshot"]["owner"], "local")
        export = json.loads(cli("backup-export", self.root, data=dict(config=self.cfg)))
        self.assertEqual(export, backup)
        dest = self.root.parent / "other"
        cli("init", dest, "local", data=self.cfg)
        for bad in (dict(backup, mac="0" * 64), dict(backup, schema="future")):
            cli("backup-import", dest, data=dict(config=self.cfg, backup=bad), ok=False)
        request = dict(config=self.cfg, backup=backup)
        cli("backup-import", dest, data=request)
        cli("backup-import", dest, data=request, ok=False)
        with server(self.cfg, dest) as call:
            self.assertEqual(call(None, "GET", "backup", 200), backup)
            call(None, "PUT", "documents/ui", 409, write(DOC))
            call(None, "DELETE", "documents/ui?expected_revision=1", 204)

    def test_same_config_restore_with_pinned_catalog(self):
        review = dict(publishers={}, reviews=[])
        pin = cli("review", self.root, data=review).decode().strip()
        cfg = dict(self.cfg, catalog_sha256=pin)
        with server(cfg, self.root) as call:
            call(None, "PUT", "documents/ui", 200, write(DOC))
        backup = json.loads(cli("backup-export", self.root, data=dict(config=cfg)))
        dest = self.root.parent / "restore"
        cli("init", dest, "local", data=cfg)
        cli("backup-import", dest, data=dict(config=cfg, backup=backup))
        self.assertEqual(
            json.loads(cli("backup-export", dest, data=dict(config=cfg))), backup
        )
        # Documents carry no publisher approval. Require explicit review on the new store.
        for command in ("check", "serve"):
            cli(command, dest, data=cfg, ok=False)
        cli("review", dest, data=review)
        cli("check", dest, data=cfg)
        with server(cfg, dest) as call:
            self.assertEqual(call(None, "GET", "backup", 200), backup)
            self.assertEqual(call(None, "GET", "catalog", 200), [])

    def test_interrupted_bootstrap_recovers_only_an_empty_unbound_store(self):
        ddl = (pathlib.Path(__file__).resolve().parents[1] / "migrations/003.sql").read_text()
        for suffix, extra in enumerate((
            "",
            "INSERT INTO deleted_revision VALUES ('local',1)",
            "CREATE TABLE other(data TEXT)",
            "INSERT INTO instance VALUES (1,'other','sqlite')",
        )):
            with self.subTest(suffix=suffix):
                dest = self.root.parent / f"interrupted-{suffix}"
                dest.mkdir(mode=0o700)
                with sqlite3.connect(dest / "minimal-v4.sqlite3") as db:
                    db.executescript(ddl + extra)
                cli("init", dest, "local", data=self.cfg, ok=not extra)
                cli("init", dest, "local", data=self.cfg, ok=False)
                if not extra:
                    cli("check", dest, data=self.cfg)
                    cli("check", dest, data=json.loads(cli("config", "local")), ok=False)
        empty = self.root.parent / "unrelated"
        empty.mkdir(mode=0o700)
        cli("init", empty, "local", data=self.cfg, ok=False)
        self.assertFalse(list(empty.iterdir()))

    def test_upgrade_resumes_at_last_committed_step(self):
        for version in (3, 4, 5):
            with self.subTest(version=version):
                dest = self.root.parent / f"version-{version}"
                cli("init", dest, "local", data=self.cfg)
                file = dest / "minimal-v4.sqlite3"
                with sqlite3.connect(file) as db:
                    if version < 4:
                        db.execute("DROP TABLE catalog")
                    if version < 5:
                        db.execute("DROP TABLE overlay_tokens")
                    db.execute(f"PRAGMA user_version={version}")
                # Leave a conflicting table at step six to interrupt the upgrade.
                cli("migrate", dest, data=self.cfg, ok=False)
                self.assertEqual(json.loads(cli("status", dest))["version"], 5)
                with sqlite3.connect(file) as db:
                    db.execute("DROP TABLE overlay_events")
                cli("migrate", dest, data=self.cfg)
                cli("check", dest, data=self.cfg)
                self.assertFalse(json.loads(cli("status", dest))["pending"])

    def test_reviewed_upgrade(self):
        with server(self.cfg, self.root) as call:
            record = call(None, "PUT", "documents/ui", 200, write(DOC))
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.executescript(
                "DROP TABLE catalog; DROP TABLE IF EXISTS overlay_tokens; DROP TABLE IF EXISTS overlay_events; PRAGMA user_version=3;"
            )
        self.assertTrue(json.loads(cli("status", self.root))["pending"])
        cli("check", self.root, data=self.cfg, ok=False)
        cli("migrate", self.root, data=config()[0], ok=False)
        for _ in range(2):
            cli("migrate", self.root, data=self.cfg)
        self.assertFalse(json.loads(cli("status", self.root))["pending"])
        with server(self.cfg, self.root) as call:
            self.assertEqual(call(None, "GET", "documents/ui", 200), record)


class Hosted(unittest.TestCase):
    def setUp(self):
        folder, self.root = fresh()
        self.addCleanup(folder.cleanup)
        self.cfg = json.loads(cli("config", "hosted"))
        cli("init", self.root, "hosted", data=self.cfg)
        cli("check", self.root, data=self.cfg)
        cli("migrate", self.root, data=self.cfg)

    def test_overlay_recovery(self):
        users = [
            dict(email=name + "@example.invalid", password=secrets.token_hex(24))
            for name in ("one", "two")
        ]
        for user in users:
            cli("user-add", self.root, data=dict(config=self.cfg, credentials=user))
        with server(self.cfg, self.root) as call:
            tokens = [call(None, "POST", "session", 200, user)["token"] for user in users]
            overlay_roundtrip(self, call, *tokens)

    def test_unicode_password_and_partial_cleanup(self):
        credentials = dict(email="operator@example.invalid", password="é" * 7)
        request = dict(config=self.cfg, credentials=credentials)
        cli("user-add", self.root, data=request, ok=False)
        file = self.root / "minimal-v4.sqlite3"
        with sqlite3.connect(file) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM user").fetchone()[0], 0)
            # Simulate storage failure after Better Auth commits the new identity.
            db.execute(
                "CREATE TRIGGER cleanup_failure BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT,'test cleanup failure'); END"
            )
        credentials["password"] = "é" * 8
        result = subprocess.run(
            [BIN, "user-add", self.root],
            input=json.dumps(request).encode(),
            capture_output=True,
            timeout=30,
        )
        with sqlite3.connect(file) as db:
            owner = "u-" + db.execute("SELECT id FROM user").fetchone()[0]
            self.assertEqual(
                db.execute("SELECT count(*) FROM session").fetchone()[0], 1
            )
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(
            result.stderr.decode(),
            f"Account {owner} created. Signup session revocation unconfirmed. Do not retry user-add.\n",
        )

    def test_hosted_identity_and_revocation(self):
        users = [
            dict(email=name + "@example.invalid", password=secrets.token_hex(24))
            for name in ("one", "two")
        ]
        ids = [
            cli("user-add", self.root, data=dict(config=self.cfg, credentials=u))
            .decode()
            .strip()
            for u in users
        ]
        self.assertNotEqual(*ids)
        # Restore only into an offline checkpoint retaining the original UUIDs.
        dest = self.root.parent / "identity-checkpoint"
        dest.mkdir(mode=0o700)
        with (
            sqlite3.connect(self.root / "minimal-v4.sqlite3") as src,
            sqlite3.connect(dest / "minimal-v4.sqlite3") as copy,
        ):
            src.backup(copy)
        with server(self.cfg, self.root) as call:
            call(None, "GET", "session", 401)
            call(None, "DELETE", "session", 401)
            call(
                None,
                "POST",
                "session",
                401,
                dict(users[0], password=secrets.token_hex(24)),
            )
            call(None, "POST", "session", 422, dict(users[0], owner=ids[1]))
            for method, path in [
                ("GET", "documents"),
                ("GET", "documents/a"),
                ("PUT", "documents/a"),
                ("DELETE", "documents/a?expected_revision=1"),
                ("GET", "backup"),
                ("POST", "backup"),
                ("GET", "catalog"),
            ]:
                call(None, method, path, 401)
            a, b = [call(None, "POST", "session", 200, u) for u in users]
            self.assertEqual([a["owner"], b["owner"]], ids)
            session = call(a["token"], "GET", "session", 200)
            self.assertEqual(session, dict(owner=ids[0], expires_at=a["expires_at"]))
            call(a["token"], "PUT", "documents/a", 200, write(DOC))
            backup = call(a["token"], "GET", "backup", 200)
            self.assertEqual(backup["snapshot"]["owner"], ids[0])
            call(b["token"], "GET", "documents/a", 404)
            call(b["token"], "POST", "backup", 422, backup)
            call(b["token"], "DELETE", "documents/a?expected_revision=1", 404)
            call(b["token"], "PUT", "documents/a", 200, write(dict(DOC, theme="light")))
            call(b["token"], "GET", "catalog", 200)
        self.assertEqual(
            json.loads(
                cli(
                    "backup-export",
                    self.root,
                    data=dict(config=self.cfg, token=a["token"]),
                )
            ),
            backup,
        )
        cli(
            "backup-import",
            self.root,
            data=dict(config=self.cfg, token=b["token"], backup=backup),
            ok=False,
        )
        with server(self.cfg, self.root) as call:
            self.assertEqual(call(a["token"], "GET", "backup", 200), backup)
            call(a["token"], "DELETE", "session", 204)
            call(a["token"], "GET", "documents", 401)
            call(b["token"], "GET", "session", 200)
        with server(self.cfg, dest) as call:
            call(a["token"], "GET", "documents", 401)
            restored = call(None, "POST", "session", 200, users[0])
            call(restored["token"], "POST", "backup", 201, backup)
            self.assertEqual(call(restored["token"], "GET", "backup", 200), backup)
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("UPDATE session SET expires_at=1")
        with server(self.cfg, self.root) as call:
            call(b["token"], "GET", "session", 401)
        cli(
            "backup-export",
            self.root,
            data=dict(config=self.cfg, token=a["token"]),
            ok=False,
        )

    def test_throttle_restart_and_missing_identity_store(self):
        with server(self.cfg, self.root) as call:
            for _ in range(10):
                call(
                    None,
                    "POST",
                    "session",
                    401,
                    dict(email="invalid", password="invalid"),
                )
        with server(self.cfg, self.root) as call:
            call(
                None, "POST", "session", 429, dict(email="invalid", password="invalid")
            )
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("DROP TABLE session")
        cli("check", self.root, data=self.cfg, ok=False)
        cli("migrate", self.root, data=self.cfg, ok=False)

    def test_reject_cross_mode_and_public_misconfiguration(self):
        for cfg in [
            config()[0],
            json.loads(cli("config", "local")),
            dict(self.cfg, secret=self.cfg["recovery_key"]),
            dict(self.cfg, accounts=[]),
            dict(self.cfg, secret=secrets.token_hex(32)),
            dict(self.cfg, public_origin="https://cloud.example.org", port=5001),
        ]:
            cli("check", self.root, data=cfg, ok=False)
        for i, origin in enumerate(
            (
                "http://example.org",
                "https://example.org/path",
                "https://user@example.org",
                "https://127.0.0.1",
            )
        ):
            cli(
                "init",
                self.root.parent / str(i),
                "hosted",
                data=dict(self.cfg, public_origin=origin, port=5001),
                ok=False,
            )
        public = dict(self.cfg, public_origin="https://cloud.example.org", port=5001)
        proxy = self.root.parent / "proxy"
        cli("init", proxy, "hosted", data=public)
        cli("check", proxy, data=public)
        with server(public, proxy) as call:
            call(None, "GET", "documents", 403)
            call(None, "GET", "documents", 403, extra={"Host": "cloud.example.org"})
            call(
                None,
                "GET",
                "documents",
                401,
                extra={"Host": "cloud.example.org", "X-Forwarded-Proto": "https"},
            )


if __name__ == "__main__":
    if sys.argv[1:] == ["sqlite"]:
        cli("config", "hosted", ok=False)
        unittest.main(argv=sys.argv[:1], defaultTest="Local", verbosity=2)
    else:
        assert sys.argv[1:] == ["hosted"]
        unittest.main(argv=sys.argv[:1], verbosity=2)
