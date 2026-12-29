"""Web origin, overlay relay and catalog capability checks on a disposable instance."""

import hashlib
import http.client
import json
import pathlib
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing, contextmanager

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from entry import BIN, DOC, config, write
from modes import cli, overlay

WEB = "https://remakelive.github.io"
EVIL = "https://evil.example"
FREE_HISTORY = 128
PRO_HISTORY = 512


def browser(origin=WEB, **extra):
    headers = {
        "Origin": origin,
        "Referer": origin + "/remakelive-studio/",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
    }
    headers.update(extra)
    return headers


@contextmanager
def running(settings, root):
    with subprocess.Popen(
        [BIN, "serve", root], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as process:
        try:
            process.stdin.write(json.dumps(settings).encode())
            process.stdin.close()
            host, port = process.stdout.readline().decode().strip().split(":")
            assert host == "127.0.0.1"

            def request(token, method, path, status, data=None, extra=None, raw=False):
                client = http.client.HTTPConnection(host, int(port), timeout=15)
                headers = {"Content-Type": "application/json", **(extra or {})}
                if token:
                    headers["Authorization"] = "Bearer " + token
                body = None if data is None else (
                    data if isinstance(data, bytes) else json.dumps(data)
                )
                url = path if path.startswith("/") else "/v1/" + path
                client.request(method, url, body, headers)
                try:
                    response = client.getresponse()
                    payload = response.read()
                    headers_out = {k.lower(): v for k, v in response.getheaders()}
                finally:
                    client.close()
                if response.status not in (
                    status if isinstance(status, tuple) else (status,)
                ):
                    raise AssertionError((method, path, response.status, status, payload[:200]))
                if raw:
                    return response.status, headers_out, payload
                if response.status == 200 and payload:
                    return json.loads(payload)
                return None

            request.host = host
            request.port = int(port)
            yield request
        finally:
            process.terminate()
            process.wait(timeout=3)


def sse_collect(host, port, path, bucket, stop, last_id=None):
    client = http.client.HTTPConnection(host, port, timeout=20)
    headers = {"Accept": "text/event-stream"}
    if last_id is not None:
        headers["Last-Event-ID"] = str(last_id)
    client.request("GET", path, headers=headers)
    response = client.getresponse()
    bucket["status"] = response.status
    if response.status != 200:
        bucket["body"] = response.read()
        client.close()
        return
    data = b""
    try:
        while not stop.is_set():
            try:
                chunk = response.read(1)
            except (http.client.IncompleteRead, ValueError, OSError):
                break
            if not chunk:
                break
            data += chunk
            while b"\n\n" in data:
                frame, data = data.split(b"\n\n", 1)
                bucket.setdefault("frames", []).append(frame.decode())
    finally:
        client.close()


def wait_for(bucket, predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate(bucket):
            return
        time.sleep(0.05)
    raise AssertionError(bucket)


@contextmanager
def event_stream(call, issued, after=None):
    with closing(http.client.HTTPConnection(call.host, call.port, timeout=8)) as connection:
        headers = {} if after is None else {"Last-Event-ID": str(after)}
        connection.request("GET", issued["events_path"], headers=headers)
        with connection.getresponse() as response:
            assert response.status == 200, response.status
            yield response


def next_event(stream):
    fields = {}
    while line := stream.readline():
        if line == b"\n":
            if fields:
                return int(fields["id"]), fields["event"], json.loads(fields["data"])
        elif not line.startswith(b":"):
            key, value = line.decode().split(":", 1)
            fields[key] = value.strip()
    return None


def seed_history(root, owner, count):
    # Exercise full retention without exhausting the public publish rate limit.
    with sqlite3.connect(root / "minimal-v4.sqlite3") as db:
        db.executemany(
            "INSERT INTO overlay_events(owner,overlay_id,kind,payload) VALUES(?,?,?,?)",
            [(owner, "reveal", "alert", json.dumps(dict(text=str(i)))) for i in range(count)],
        )


def cross_process_relay(first, second, owner, other=None):
    first(owner, "PUT", "documents/relay", 200, write(overlay()))
    if other is not None:
        second(other, "PUT", "documents/relay", 200, write(overlay()))
    issued = first(owner, "POST", "overlays/relay/tokens", 200, {"scene": "live"})
    with event_stream(second, issued) as stream:
        assert next_event(stream) == (0, "hello", {"overlay_id": "relay", "scene": "live"})
        if other is not None:
            first(other, "POST", "overlays/relay/events", 204, {"kind": "alert", "text": "Private"})
        first(owner, "POST", "overlays/relay/events", 204, {"kind": "alert", "text": "First"})
        cursor, kind, payload = next_event(stream)
        assert kind == "alert" and payload["text"] == "First"

    # The next shared event is replayed once after the saved cursor.
    first(owner, "POST", "overlays/relay/events", 204, {"kind": "alert", "text": "Second"})
    with event_stream(second, issued, cursor) as stream:
        next_id, kind, payload = next_event(stream)
        assert next_id > cursor and kind == "alert" and payload["text"] == "Second"
        rotated = first(owner, "POST", f"overlays/relay/tokens/{issued['id']}/rotate", 200)
        first(owner, "POST", "overlays/relay/events", 204, {"kind": "alert", "text": "Third"})
        assert next_event(stream) is None

    with event_stream(second, rotated, next_id) as stream:
        _, kind, payload = next_event(stream)
        assert kind == "alert" and payload["text"] == "Third"
        first(owner, "DELETE", f"overlays/relay/tokens/{rotated['id']}", 204)
        assert next_event(stream) is None
    second(None, "GET", issued["events_path"], 401)
    second(None, "GET", rotated["events_path"], 401)


class LocalWeb(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name) / "store"
        self.cfg = json.loads(cli("config", "local"))
        cli("init", self.root, "local", data=self.cfg)

    def test_native_clients_still_reject_unlisted_browser_headers(self):
        with running(self.cfg, self.root) as call:
            call(None, "GET", "documents", 200)
            call(None, "GET", "documents", 403, extra={"Origin": EVIL})
            call(None, "GET", "documents", 403, extra={"Sec-Fetch-Site": "same-origin"})
            call(None, "GET", "documents", 403, extra={"Cookie": "session=unused"})

    def test_allowlisted_origin_cors_and_documents(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            status, headers, _ = call(
                None, "OPTIONS", "documents", 204, extra=browser(), raw=True
            )
            self.assertEqual(status, 204)
            self.assertEqual(headers["access-control-allow-origin"], WEB)
            self.assertIn("authorization", headers["access-control-allow-headers"])
            listed = call(None, "GET", "documents", 200, extra=browser())
            self.assertEqual(listed, [])
            call(None, "PUT", "documents/desktop", 200, write(DOC), extra=browser())
            self.assertEqual(
                call(None, "GET", "documents", 200, extra=browser())[0]["document"], DOC
            )
            call(None, "GET", "documents", 403, extra=browser(EVIL))
            call(None, "GET", "documents", 401, extra=browser(**{"Authorization": "Bearer deadbeef"}))

    def test_dev_profile_allows_localhost(self):
        cfg = dict(self.cfg, web_dev=True)
        with running(cfg, self.root) as call:
            call(None, "GET", "documents", 200, extra=browser("http://localhost:5173"))
            call(None, "GET", "documents", 403, extra=browser(EVIL))

    def test_rotation_rolls_back_if_replacement_fails_or_old_link_is_inactive(self):
        tokens = "overlays/reveal/tokens"
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(None, "POST", tokens, 200, {"scene": "live"})
            rotate = f"{tokens}/{issued['id']}/rotate"
            active = call(None, "GET", tokens, 200)
            call(None, "GET", issued["document_path"], 200)

            # Force a statement error, an ignored insert, and a zero-row revocation.
            for trigger, status in [
                ("BEFORE INSERT ON overlay_tokens BEGIN SELECT RAISE(ABORT,'fixture'); END", 500),
                ("BEFORE INSERT ON overlay_tokens BEGIN SELECT RAISE(IGNORE); END", 500),
                ("BEFORE UPDATE ON overlay_tokens BEGIN SELECT RAISE(IGNORE); END", 404),
            ]:
                with self.subTest(trigger=trigger):
                    with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
                        db.execute("CREATE TRIGGER rotation_failure " + trigger)
                    try:
                        call(None, "POST", rotate, status)
                        call(None, "GET", issued["document_path"], 200)
                        self.assertEqual(call(None, "GET", tokens, 200), active)
                    finally:
                        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
                            db.execute("DROP TRIGGER rotation_failure")

            new = call(None, "POST", rotate, 200)
            self.assertEqual((new["scene"], new["overlay_id"]), ("live", "reveal"))
            call(None, "GET", issued["document_path"], 401)
            call(None, "GET", new["document_path"], 200)
            call(None, "POST", rotate, 404)
            rows = call(None, "GET", tokens, 200)
            self.assertEqual({row["id"]: row["revoked"] for row in rows},
                             {issued["id"]: True, new["id"]: False})

    def test_overlay_defaults_apply_only_to_omitted_fields(self):
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            tokens = "overlays/reveal/tokens"
            for invalid in ({"scene": None}, {"scene": "bad scene"}, {"unknown": True}):
                call(None, "POST", tokens, 422, invalid)
            call(None, "POST", tokens, 400, b"{")
            self.assertEqual(call(None, "GET", tokens, 200), [])
            issued = call(None, "POST", tokens, 200, {})
            self.assertEqual(issued["scene"], "")
            events = "overlays/reveal/events"
            for invalid in ({}, {"kind": "future"}, {"kind": "alert", "text": None},
                            {"kind": "alert", "text": "\0"}, {"kind": "test", "text": "a" * 513}):
                call(None, "POST", events, 422, invalid)
            call(None, "POST", events, 204, {"kind": "alert"})
            call(None, "POST", events, 204, {"kind": "test"})
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[1], "hello")
                self.assertEqual(next_event(stream)[2]["text"], "")
                self.assertEqual(next_event(stream)[2]["text"], "Test")

    def test_overlay_relay_token_reconnect_and_revocation(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            issued = call(
                None,
                "POST",
                "overlays/reveal/tokens",
                200,
                dict(scene="live"),
                extra=browser(),
            )
            token = issued["token"]
            document = call(None, "GET", f"/v1/overlay-access/{token}", 200)
            self.assertEqual(document["document"]["schema"], "overlay/v1")
            player = call(None, "GET", f"/overlay/{token}", 200, raw=True)
            self.assertIn(b"EventSource", player[2])
            self.assertIn(token.encode(), player[2])
            call(None, "GET", "/v1/overlay-access/" + "0" * 64, 401)
            call(None, "GET", "/overlay/" + "0" * 64, 401)

            bucket = {}
            stop = threading.Event()
            worker = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, issued["events_path"], bucket, stop),
            )
            worker.start()
            wait_for(bucket, lambda item: item.get("status") == 200)
            call(
                None,
                "POST",
                "overlays/reveal/events",
                204,
                dict(kind="test", text="Test"),
                extra=browser(),
            )
            wait_for(
                bucket,
                lambda item: any("event: alert" in frame and "Test" in frame for frame in item.get("frames", [])),
            )
            stop.set()
            worker.join(timeout=3)

            replay = {}
            stop_replay = threading.Event()
            reconnect = threading.Thread(
                target=sse_collect,
                args=(
                    call.host,
                    call.port,
                    issued["events_path"],
                    replay,
                    stop_replay,
                    0,
                ),
            )
            reconnect.start()
            wait_for(replay, lambda item: item.get("status") == 200)
            call(
                None,
                "POST",
                "overlays/reveal/events",
                204,
                dict(kind="test", text="Again"),
                extra=browser(),
            )
            wait_for(
                replay,
                lambda item: any("Again" in frame for frame in item.get("frames", [])),
            )
            stop_replay.set()
            reconnect.join(timeout=3)

            rotated = call(
                None,
                "POST",
                f"overlays/reveal/tokens/{issued['id']}/rotate",
                200,
                extra=browser(),
            )
            call(None, "GET", f"/v1/overlay-access/{token}", 401)
            call(None, "GET", f"/v1/overlay-access/{rotated['token']}", 200)
            call(
                None,
                "DELETE",
                f"overlays/reveal/tokens/{rotated['id']}",
                204,
                extra=browser(),
            )
            call(None, "GET", f"/v1/overlay-access/{rotated['token']}", 401)
            denied = {}
            stop_denied = threading.Event()
            sse_collect(
                call.host,
                call.port,
                f"/v1/overlay-access/{rotated['token']}/events",
                denied,
                stop_denied,
            )
            self.assertEqual(denied["status"], 401)

    def test_live_stream_skips_retained_history_and_resumes_after_hello(self):
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(None, "POST", "overlays/reveal/tokens", 200, {})
            issued["events_path"] += "?live=1"
            publish = "overlays/reveal/events"
            call(None, "POST", publish, 204, dict(kind="alert", text="Before"))
            with event_stream(call, issued) as stream:
                cursor, kind, _ = next_event(stream)
                self.assertEqual(kind, "hello")
                self.assertGreater(cursor, 0)
                call(None, "POST", publish, 204, dict(kind="alert", text="After", signal="follow"))
                current, _, payload = next_event(stream)
                self.assertEqual((payload["text"], payload["signal"]), ("After", "follow"))
            with event_stream(call, issued, cursor) as stream:
                self.assertEqual(next_event(stream)[0], current)

    def test_live_resume_from_empty_stream_keeps_first_event(self):
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(None, "POST", "overlays/reveal/tokens", 200, {})
            issued["events_path"] += "?live=1"
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[0], 0)
            publish = "overlays/reveal/events"
            for invalid in ["", "bad signal", "a" * 65]:
                call(None, "POST", publish, 422, dict(kind="alert", text="Bad", signal=invalid))
            call(None, "POST", publish, 204, dict(kind="test", text="First"))
            with event_stream(call, issued, 0) as stream:
                _, kind, payload = next_event(stream)
                self.assertEqual((kind, payload["text"]), ("alert", "First"))
                self.assertNotIn("signal", payload)

    def test_shared_relay_prunes_to_free_history_limit(self):
        seed_history(self.root, "local", FREE_HISTORY)
        with running(self.cfg, self.root) as first, running(self.cfg, self.root) as second:
            first(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = first(None, "POST", "overlays/reveal/tokens", 200, {})
            for index in range(FREE_HISTORY, FREE_HISTORY + 2):
                call = first if index % 2 == 0 else second
                call(None, "POST", "overlays/reveal/events", 204, dict(kind="alert", text=str(index)))
        with running(self.cfg, self.root) as restarted, event_stream(restarted, issued) as stream:
            self.assertEqual(next_event(stream)[1], "hello")
            self.assertEqual([next_event(stream)[2]["text"] for _ in range(FREE_HISTORY)], [
                str(index) for index in range(2, FREE_HISTORY + 2)
            ])

    def test_relay_keeps_valid_text_after_json_encoding(self):
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(None, "POST", "overlays/reveal/tokens", 200, {})
            text = chr(1) * 512
            call(None, "POST", "overlays/reveal/events", 204, {"kind": "alert", "text": text})
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[1], "hello")
                self.assertEqual(next_event(stream)[2]["text"], text)

    def test_schema_five_upgrade_keeps_issued_tokens(self):
        with running(self.cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(None, "POST", "overlays/reveal/tokens", 200, {"scene": "live"})
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.executescript("DROP TABLE overlay_events; PRAGMA user_version=5;")
        self.assertTrue(json.loads(cli("status", self.root))["pending"])
        cli("migrate", self.root, data=self.cfg)
        with running(self.cfg, self.root) as call:
            call(None, "GET", issued["document_path"], 200)
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[1], "hello")

    def test_open_sse_stops_after_revoke_or_rotate(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            issued = call(
                None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser()
            )
            bucket = {}
            stop = threading.Event()
            worker = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, issued["events_path"], bucket, stop),
            )
            worker.start()
            wait_for(bucket, lambda item: item.get("status") == 200)
            call(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="Live"), extra=browser())
            wait_for(bucket, lambda item: any("Live" in frame for frame in item.get("frames", [])))
            call(None, "DELETE", f"overlays/reveal/tokens/{issued['id']}", 204, extra=browser())
            worker.join(timeout=3)
            self.assertFalse(worker.is_alive())
            frames = list(bucket.get("frames", []))
            call(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="After"), extra=browser())
            time.sleep(0.4)
            self.assertEqual(bucket.get("frames", []), frames)
            self.assertFalse(any("After" in frame for frame in bucket.get("frames", [])))

            rotated_src = call(
                None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser()
            )
            live = {}
            stop_live = threading.Event()
            watcher = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, rotated_src["events_path"], live, stop_live),
            )
            watcher.start()
            wait_for(live, lambda item: item.get("status") == 200)
            call(
                None,
                "POST",
                f"overlays/reveal/tokens/{rotated_src['id']}/rotate",
                200,
                extra=browser(),
            )
            watcher.join(timeout=3)
            self.assertFalse(watcher.is_alive())
            call(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="Rotated"), extra=browser())
            time.sleep(0.4)
            self.assertFalse(any("Rotated" in frame for frame in live.get("frames", [])))

    def test_unknown_tokens_do_not_grow_connect_limiter(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            issued = call(None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser())
            for _ in range(61):
                call(None, "GET", "/v1/overlay-access/" + "0" * 64, 401)
            for index in range(80):
                fake = f"{index:064x}"
                call(None, "GET", f"/v1/overlay-access/{fake}", 401)
                call(None, "GET", f"/v1/overlay-access/{fake}/events", 401)
            self.assertEqual(
                call(None, "GET", issued["document_path"], 200)["document"]["schema"],
                "overlay/v1",
            )
            bucket = {}
            stop = threading.Event()
            worker = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, issued["events_path"], bucket, stop),
            )
            worker.start()
            wait_for(bucket, lambda item: item.get("status") == 200)
            stop.set()
            worker.join(timeout=3)

    def test_scene_token_renders_selected_scene(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        document = overlay()
        document["stage"]["scenes"].append(
            dict(id="credits", layers=[dict(id="bye", component="label", text="Credits")])
        )
        with running(cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(document), extra=browser())
            first = call(None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser())
            second = call(
                None, "POST", "overlays/reveal/tokens", 200, dict(scene="credits"), extra=browser()
            )
            default = call(None, "POST", "overlays/reveal/tokens", 200, dict(scene=""), extra=browser())
            live_page = call(None, "GET", first["player_path"], 200, raw=True)[2].decode()
            credits_page = call(None, "GET", second["player_path"], 200, raw=True)[2].decode()
            default_page = call(None, "GET", default["player_path"], 200, raw=True)[2].decode()
            self.assertIn('const scene = "live";', live_page)
            self.assertIn('const scene = "credits";', credits_page)
            self.assertIn('const scene = "";', default_page)
            self.assertIn("scene ? scenes.find((item) => item.id === scene) : scenes[0]", credits_page)
            call(None, "POST", "overlays/reveal/tokens", 422, dict(scene="missing"), extra=browser())

    def test_last_event_id_skips_replayed_alerts(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            call(None, "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            issued = call(None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser())
            player = call(None, "GET", issued["player_path"], 200, raw=True)[2].decode()
            self.assertNotIn("source.close()", player)
            self.assertIn("new EventSource", player)
            first = {}
            stop = threading.Event()
            worker = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, issued["events_path"], first, stop),
            )
            worker.start()
            wait_for(first, lambda item: item.get("status") == 200)
            call(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="First"), extra=browser())
            wait_for(first, lambda item: any("First" in frame for frame in item.get("frames", [])))
            alert = next(frame for frame in first["frames"] if "First" in frame)
            event_id = next(
                line.split(":", 1)[1].strip()
                for line in alert.splitlines()
                if line.startswith("id:")
            )
            stop.set()
            worker.join(timeout=3)
            replay = {}
            stop_replay = threading.Event()
            reconnect = threading.Thread(
                target=sse_collect,
                args=(call.host, call.port, issued["events_path"], replay, stop_replay, event_id),
            )
            reconnect.start()
            wait_for(replay, lambda item: item.get("status") == 200)
            time.sleep(0.4)
            self.assertFalse(any("First" in frame for frame in replay.get("frames", [])))
            call(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="Second"), extra=browser())
            wait_for(replay, lambda item: any("Second" in frame for frame in replay.get("frames", [])))
            stop_replay.set()
            reconnect.join(timeout=3)

    def test_two_servers_share_overlay_events_and_revocation(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as first, running(cfg, self.root) as second:
            first(None, "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            issued = first(None, "POST", "overlays/reveal/tokens", 200, dict(scene="live"), extra=browser())
            bucket = {}
            stop = threading.Event()
            worker = threading.Thread(
                target=sse_collect,
                args=(second.host, second.port, issued["events_path"], bucket, stop),
            )
            worker.start()
            wait_for(bucket, lambda item: item.get("status") == 200)
            first(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="Cross"), extra=browser())
            wait_for(bucket, lambda item: any("Cross" in frame for frame in item.get("frames", [])))
            first(None, "DELETE", f"overlays/reveal/tokens/{issued['id']}", 204, extra=browser())
            worker.join(timeout=3)
            self.assertFalse(worker.is_alive())
            first(None, "POST", "overlays/reveal/events", 204, dict(kind="test", text="Gone"), extra=browser())
            time.sleep(0.4)
            self.assertFalse(any("Gone" in frame for frame in bucket.get("frames", [])))
            second(None, "GET", issued["document_path"], 401)

    def test_catalog_targets_live_metadata_and_portable_selection(self):
        key = Ed25519PrivateKey.generate()
        cfg = dict(
            self.cfg,
            web_origins=[WEB],
            publishers={"fixture": key.public_key().public_bytes_raw().hex()},
        )

        def signed(plugin, targets=None):
            release = dict(
                publisher="fixture",
                plugin=plugin,
                version=[1, 0, 0],
                commit="a" * 40,
                sha256=hashlib.sha256(plugin.encode()).hexdigest(),
            )
            review = dict(
                release=release,
                signature=key.sign(
                    b"minimal-cloud/release/v1\0"
                    + json.dumps(release, separators=(",", ":")).encode()
                ).hex(),
                approved=True,
            )
            if targets is not None:
                review["targets"] = targets
            return review

        pin = cli(
            "review",
            self.root,
            data=dict(publishers=cfg["publishers"], reviews=[signed("stage", ["web"]), signed("hotkeys")]),
        ).decode().strip()
        cfg["catalog_sha256"] = pin
        with running(cfg, self.root) as call:
            native = call(None, "GET", "catalog", 200)
            web = call(None, "GET", "catalog?target=web", 200, extra=browser())
            desktop = call(None, "GET", "catalog?target=desktop", 200)
            self.assertEqual({item["review"]["release"]["plugin"] for item in native}, {"stage", "hotkeys"})
            self.assertEqual([item["review"]["release"]["plugin"] for item in web], ["stage"])
            self.assertTrue(all(item["web"] is (item["review"]["release"]["plugin"] == "stage") for item in native))
            self.assertTrue(web[0]["artifact"].startswith("https://github.com/fixture/stage/"))
            hotkeys = next(item for item in call(None, "GET", "catalog", 200, extra=browser()) if item["review"]["release"]["plugin"] == "hotkeys")
            self.assertEqual(hotkeys["artifact"], "")
            self.assertEqual(hotkeys["targets"], ["desktop"])
            self.assertEqual({item["review"]["release"]["plugin"] for item in desktop}, {"hotkeys"})
            caps = call(None, "GET", "capabilities", 200, extra=browser())
            self.assertEqual(caps["client"], "web")
            self.assertFalse(caps["plugin_execution"])
            self.assertFalse(caps["plugin_distribution"])
            self.assertEqual(caps["plugin_selection"], "intent")
            live = call(None, "GET", "live", 200, extra=browser())
            self.assertEqual(live["origin"], "https://live.remakelive.stream")
            self.assertEqual(live["transport"], "external")
            selection = dict(
                schema="plugin-selection/v1",
                plugin_id="acme.hotkeys",
                version="1.0.0",
                enabled=True,
            )
            saved = call(None, "PUT", "documents/hotkeys", 200, write(selection), extra=browser())
            self.assertEqual(saved["document"], selection)
            call(None, "GET", "providers", 404, extra=browser())


class HostedWeb(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name) / "store"
        self.cfg = json.loads(cli("config", "hosted"))
        cli("init", self.root, "hosted", data=self.cfg)
        self.user = dict(email="web@example.invalid", password=secrets.token_hex(24))
        cli("user-add", self.root, data=dict(config=self.cfg, credentials=self.user))

    def test_password_change_requires_current_password_and_revokes_every_session(self):
        change = "account/password"
        proof = dict(current_password=self.user["password"], new_password=secrets.token_hex(24))
        cfg = dict(self.cfg, web_origins=[WEB])
        with running(cfg, self.root) as call:
            session = call(None, "POST", "session", 200, self.user)
            token = session["token"]
            second = call(None, "POST", "session", 200, self.user)["token"]
            call(token, "PUT", "documents/reveal", 200, write(overlay()))
            call(None, "POST", change, 401, proof)
            call(token, "POST", change, 403, proof, extra=browser(EVIL))
            call(token, "POST", change, 422, dict(proof, owner=session["owner"]))
            call(token, "POST", change, 422, dict(proof, new_password="a"*7))
            call(token, "POST", change, 422, dict(proof, new_password="a"*129))
            call(token, "POST", change, 422, dict(proof, new_password=self.user["password"]))
            call(token, "POST", change, 403, dict(proof, current_password="wrong"))
            call(second, "GET", "session", 200)
            call(token, "POST", change, 204, proof, extra=browser())
            call(token, "GET", "session", 401)
            call(second, "GET", "session", 401)
            call(None, "POST", "session", 401, self.user)
            current = call(None, "POST", "session", 200, dict(self.user, password=proof["new_password"]))
            self.assertEqual(current["owner"], session["owner"])
            call(current["token"], "GET", "documents/reveal", 200)

    def test_password_change_rolls_back_when_revocation_fails(self):
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("CREATE TRIGGER abort_revoke BEFORE DELETE ON session "
                       "BEGIN SELECT RAISE(ABORT,'fixture'); END")
        with running(self.cfg, self.root) as call:
            token = call(None, "POST", "session", 200, self.user)["token"]
            call(token, "POST", "account/password", 503,
                 dict(current_password=self.user["password"], new_password=secrets.token_hex(24)))
            call(token, "GET", "session", 200)
            call(None, "POST", "session", 200, self.user)

    def test_password_reset_is_opt_in_and_never_discloses_eligibility(self):
        request = "password/reset/request"
        confirm = "password/reset/confirm"
        address = dict(email=self.user["email"])
        proof = dict(address, new_password=secrets.token_hex(24), code="0"*32)
        with running(self.cfg, self.root) as call:
            call(None, "POST", request, 404, address)
            call(None, "POST", confirm, 404, proof)
        # No verified addresses, so these calls must never contact Cloudflare.
        email = dict(account_id="0"*32, token="a"*40, **{"from": "sender@example.invalid"})
        with running(dict(self.cfg, email=email, web_origins=[WEB]), self.root) as call:
            self.assertTrue(call(None, "GET", "auth/providers", 200)["password_reset"])
            call("unexpected", "POST", request, 401, address)
            call("unexpected", "POST", confirm, 401, proof)
            call(None, "POST", request, 403, address, extra=browser(EVIL))
            for account in (address, dict(email="missing@example.invalid")):
                _, _, body = call(None, "POST", request, 202, account, extra=browser(), raw=True)
                self.assertEqual(body, b"")
                call(None, "POST", confirm, 400, dict(proof, **account))
            call(None, "POST", confirm, 422, dict(proof, new_password="short"))

    def test_delete_requires_password_and_erases_only_the_authenticated_workspace(self):
        cfg = dict(self.cfg, web_origins=[WEB], allow_registration=True)
        delete = "account/delete"
        proof = dict(confirm="DELETE", password=self.user["password"])
        with running(cfg, self.root) as call:
            session = call(None, "POST", "session", 200, self.user)
            token = session["token"]
            second = call(None, "POST", "session", 200, self.user)["token"]
            friend = call(None, "POST", "register", 200,
                          dict(self.user, email="friend@example.invalid"))
            call(friend["token"], "PUT", "documents/reveal", 200, write(overlay()))
            call(token, "PUT", "documents/temporary", 200, write(overlay()))
            call(token, "DELETE", "documents/temporary?expected_revision=1", 204)
            call(token, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(token, "POST", "overlays/reveal/tokens", 200, {})
            call(token, "POST", "overlays/reveal/events", 204, {"kind": "test", "text": "Private"})
            call(None, "GET", issued["document_path"], 200)
            call(None, "POST", delete, 401, proof)
            call(token, "POST", delete, 403, proof, extra=browser(EVIL))
            call(token, "POST", delete, 422, dict(proof, owner=friend["owner"]))
            call(token, "POST", delete, 422, dict(proof, credential="unused", nonce="unused"))
            call(token, "POST", delete, 400, dict(proof, confirm="cancel"))
            call(token, "POST", delete, 403, dict(proof, password="wrong-password"))
            call(token, "GET", "documents/reveal", 200)
            call(token, "POST", delete, 204, proof, extra=browser())
            call(token, "GET", "session", 401)
            call(second, "GET", "session", 401)
            call(None, "GET", issued["document_path"], 401)
            call(None, "POST", "session", 401, self.user)
            call(friend["token"], "GET", "documents/reveal", 200)
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            uid = session["owner"].removeprefix("u-")
            for table in ["snapshots", "deleted_revision", "overlay_tokens", "overlay_events"]:
                self.assertIsNone(db.execute(f"SELECT 1 FROM {table} WHERE owner=?",
                                             (session["owner"],)).fetchone())
            for table in ["account", "session"]:
                self.assertIsNone(db.execute(f"SELECT 1 FROM {table} WHERE user_id=?", (uid,)).fetchone())
            self.assertIsNone(db.execute("SELECT 1 FROM user WHERE id=?", (uid,)).fetchone())
            suffix = hashlib.sha256(uid.encode()).hexdigest()
            self.assertIsNone(db.execute("SELECT 1 FROM _better_auth_kv WHERE storage_key LIKE ?",
                                         ("%:" + suffix,)).fetchone())

    def test_delete_failure_rolls_back_identity_sessions_and_workspace(self):
        with running(self.cfg, self.root) as call:
            token = call(None, "POST", "session", 200, self.user)["token"]
            call(token, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(token, "POST", "overlays/reveal/tokens", 200, {})
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("CREATE TRIGGER abort_delete BEFORE DELETE ON snapshots "
                       "BEGIN SELECT RAISE(ABORT,'fixture'); END")
        with running(self.cfg, self.root) as call:
            call(token, "POST", "account/delete", 503,
                 dict(confirm="DELETE", password=self.user["password"]))
            call(token, "GET", "documents/reveal", 200)
            call(None, "GET", issued["document_path"], 200)
            call(None, "POST", "session", 200, self.user)

    def test_google_delete_challenges_are_scoped_to_session_origin_and_purpose(self):
        cfg = dict(self.cfg, web_origins=[WEB], google_client_id="123-demo.apps.googleusercontent.com")
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("INSERT INTO account (id,user_id,account_id,provider_id) "
                       "SELECT 'oauth:google:123',id,'123','google' FROM user")
        with running(cfg, self.root) as call:
            first = call(None, "POST", "session", 200, self.user)["token"]
            second = call(None, "POST", "session", 200, self.user)["token"]
            plan = call(first, "GET", "plan", 200)
            self.assertTrue(plan["google_linked"] and plan["has_password"])
            delete = "account/delete"
            challenge = call(first, "POST", delete + "/challenge", 200, {}, extra=browser())
            proof = dict(confirm="DELETE", credential="unused", nonce=challenge["nonce"])
            # Each case fails before any network request to Google.
            call(second, "POST", delete, 403, proof, extra=browser())
            call(first, "POST", delete, 403, proof, extra=browser())
            login = call(None, "POST", "google/challenge", 200, {}, extra=browser())
            call(first, "POST", delete, 403, dict(proof, nonce=login["nonce"]), extra=browser())
            call(first, "POST", delete + "/challenge", 200, {}, extra=browser())
            call(first, "POST", delete + "/challenge", 429, {}, extra=browser())
            call(first, "GET", "session", 200)

    def test_email_verification_is_session_only_and_never_accepts_a_recipient(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        request = "email/verification/request"
        confirm = "email/verification/confirm"
        with running(cfg, self.root) as call:
            token = call(None, "POST", "session", 200, self.user)["token"]
            call(None, "POST", request, 401, {})
            call(None, "POST", confirm, 401, {"code": "12345678"})
            call(token, "POST", request, 404, {})
            call(token, "POST", confirm, 404, {"code": "12345678"})

        # These invalid requests must short-circuit before any delivery.
        email = dict(account_id="0" * 32, token="a" * 40, **{"from": "sender@example.invalid"})
        with running(dict(cfg, email=email), self.root) as call:
            plan = call(token, "GET", "plan", 200)
            self.assertTrue(plan["email_verification_enabled"])
            self.assertFalse(plan["email_verified"])
            call(token, "POST", request, 403, {}, extra=browser(EVIL))
            call(token, "POST", request, 422, {"email": "other@example.invalid"})
            call(token, "POST", confirm, 422, {"owner": "other", "code": "12345678"})
            call(token, "POST", confirm, 400, {"code": "12345678"})

    def test_google_opt_in_and_origin_bound_challenge(self):
        cfg = dict(self.cfg, web_origins=[WEB, "https://remakelive.stream"])
        with running(cfg, self.root) as call:
            self.assertEqual(call(None, "GET", "auth/providers", 200, extra=browser()), {"google": False, "password_reset": False})
            call(None, "POST", "google/challenge", 404, {}, extra=browser())
            call(None, "POST", "google/session", 404, {}, extra=browser())
            call(None, "POST", "google/link", 404, {}, extra=browser())
            call(None, "POST", "google/desktop/exchange", 404, {})

        client = "123-test.apps.googleusercontent.com"
        with running(dict(cfg, google_client_id=client), self.root) as call:
            self.assertEqual(call(None, "GET", "auth/providers", 200, extra=browser()), {"google": True, "password_reset": False})
            call(None, "POST", "google/challenge", 403, {}, extra=browser(EVIL))
            call("unexpected", "POST", "google/challenge", 401, {}, extra=browser())
            call(None, "POST", "google/challenge", 422, {"owner": "other"}, extra=browser())
            challenge = call(None, "POST", "google/challenge", 200, {}, extra=browser())
            self.assertEqual(challenge["client_id"], client)
            self.assertRegex(challenge["nonce"], r"^[a-f0-9]{64}$")
            # Reject malformed challenges before consuming the nonce or fetching external keys.
            data = dict(credential="invalid", nonce=challenge["nonce"])
            for malformed in (None, "", "f" * 63, "f" * 65, "A" * 64, "g" * 64):
                call(None, "POST", "google/session", 422, dict(data, desktop_challenge=malformed), extra=browser())
            desktop = dict(data, desktop_challenge="a" * 64, nonce="0" * 64)
            call(None, "POST", "google/session", 401, desktop, extra=browser())
            call(None, "POST", "google/session", 401, data, extra=browser("https://remakelive.stream"))
            call(None, "POST", "google/session", 401, data, extra=browser())
            link = dict(link_token="0" * 64, password="dummy")
            call(None, "POST", "google/link", 403, link, extra=browser(EVIL))
            call("unexpected", "POST", "google/link", 401, link, extra=browser())
            call(None, "POST", "google/link", 422, dict(link, email=self.user["email"]), extra=browser())
            call(None, "POST", "google/link", 422, dict(link, desktop_challenge="a" * 64), extra=browser())
            call(None, "POST", "google/link", 401, link, extra=browser())
            path = "google/desktop/exchange"
            proof = dict(code="a" * 32, verifier="b" * 64)
            call(None, "POST", path, 403, proof, extra=browser())
            call("unexpected", "POST", path, 401, proof)
            call(None, "POST", path, 422, dict(proof, owner="other"))
            call(None, "POST", path, 422, dict(code=proof["code"]))
            call(None, "POST", path, 401, dict(proof, verifier="x" * 64))
            call(None, "POST", path, 401, dict(proof, code="a" * 31))
            call(None, "POST", path, 401, proof)

    def test_beta_requires_verified_email_and_cannot_be_claimed_by_password_login(self):
        now = int(time.time())
        cfg = dict(self.cfg, web_origins=[WEB], allow_registration=True,
                   membership=dict(beta=dict(start=now - 10, end=now + 600)))
        user = dict(email="beta@example.invalid", password=secrets.token_hex(16))
        limits = dict(free=FREE_HISTORY, pro=PRO_HISTORY)
        free = dict(plan="free", source="free", expires_at=None, overlay_history_limits=limits,
                    has_password=True, google_linked=False,
                    email_verified=False, beta_available=True, email_verification_enabled=False)
        with running(cfg, self.root) as call:
            call(None, "GET", "plan", 401, extra=browser())
            existing = call(None, "POST", "session", 200, self.user)
            self.assertEqual(call(existing["token"], "GET", "plan", 200),
                             dict(free, owner=existing["owner"], email=self.user["email"]))
            call(None, "POST", "register", 422, dict(user, additional_fields={"plan": "max"}))
            call(None, "POST", "register", 422, dict(user, email_verified=True))
            signup = call(None, "POST", "register", 200, user)
            expected = dict(free, owner=signup["owner"], email=user["email"])
            self.assertEqual(call(signup["token"], "GET", "plan", 200, extra=browser()), expected)
            call(signup["token"], "DELETE", "session", 204)
            call(signup["token"], "GET", "plan", 401)
            token = call(None, "POST", "session", 200, user)["token"]
            self.assertEqual(call(token, "GET", "plan", 200), expected)

        # Simulate an enrollment already written atomically on first verification.
        expiry = now + 30 * 86400
        with sqlite3.connect(self.root / "minimal-v4.sqlite3") as db:
            db.execute("UPDATE user SET email_verified=1, additional_fields=? WHERE email=?",
                       (json.dumps(dict(studio_beta_until=expiry)), user["email"]))
        with running(self.cfg, self.root) as call:
            plan = call(token, "GET", "plan", 200)
            self.assertEqual(plan, dict(expected, plan="pro", source="beta", expires_at=expiry,
                                        email_verified=True, beta_available=False))

    def test_supporter_grant_changes_retention_without_invalidating_the_overlay(self):
        with running(self.cfg, self.root) as call:
            session = call(None, "POST", "session", 200, self.user)
            owner = session["owner"]
            token = session["token"]
            call(token, "PUT", "documents/reveal", 200, write(overlay()))
            issued = call(token, "POST", "overlays/reveal/tokens", 200, {})

        seed_history(self.root, owner, PRO_HISTORY)
        expiry = int(time.time()) + 86400
        supported = dict(self.cfg, membership=dict(supporters={owner: expiry}))
        with running(supported, self.root) as call:
            plan = call(token, "GET", "plan", 200)
            self.assertEqual((plan["plan"], plan["source"], plan["expires_at"]),
                             ("pro", "supporter", expiry))
            call(token, "POST", "overlays/reveal/events", 204, dict(kind="alert", text=str(PRO_HISTORY)))
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[1], "hello")
                self.assertEqual(
                    [next_event(stream)[2]["text"] for _ in range(PRO_HISTORY)],
                    [str(i) for i in range(1, PRO_HISTORY + 1)],
                )

        expired = dict(self.cfg, membership=dict(supporters={owner: 1}))
        with running(expired, self.root) as call:
            self.assertEqual(call(token, "GET", "plan", 200)["plan"], "free")
            call(token, "POST", "overlays/reveal/events", 204, dict(kind="alert", text=str(PRO_HISTORY + 1)))
            self.assertEqual(call(None, "GET", issued["document_path"], 200)["document"], overlay())
            with event_stream(call, issued) as stream:
                self.assertEqual(next_event(stream)[1], "hello")
                self.assertEqual(
                    [next_event(stream)[2]["text"] for _ in range(FREE_HISTORY)],
                    [str(i) for i in range(PRO_HISTORY + 2 - FREE_HISTORY, PRO_HISTORY + 2)],
                )

    def test_invalid_operator_grants_cannot_enable_a_plan(self):
        for membership in (dict(beta=dict(start=100, end=100)),
                           dict(supporters={"someone@example.invalid": 1234}),
                           dict(plan="max")):
            cli("check", self.root, data=dict(self.cfg, membership=membership), ok=False)

    def test_kick_routes_remain_disabled_without_operator_configuration(self):
        path = "live/kick"
        with running(dict(self.cfg, web_origins=[WEB]), self.root) as call:
            call(None, "OPTIONS", path, 204, extra=browser())
            call(None, "POST", path, 403, {"uniqueId": "host"}, extra=browser(EVIL))
            call(None, "POST", path, 503, {"uniqueId": "host"}, extra=browser())
            call(None, "GET", path + "/feed", 503)
            call(None, "POST", path + "/webhook", 503, {})
            call(None, "POST", path + "/authorize", 503, {}, extra=browser())
            navigation = {"Sec-Fetch-Mode": "navigate", "Referer": "https://id.kick.com/"}
            call(None, "GET", path + "/callback", 503, extra=navigation)
            call(None, "GET", path + "/authorize", 403, extra=navigation)
            call(None, "POST", path + "/finish", 403, {}, extra=navigation)

    def test_tiktok_requires_hosted_session_and_explicit_provider(self):
        path = "live/tiktok"
        data = dict(uniqueId="creator")
        with running(dict(self.cfg, web_origins=[WEB]), self.root) as call:
            call(None, "OPTIONS", path, 204, extra=browser())
            call(None, "POST", path, 401, b"{", extra=browser())
            token = call(None, "POST", "session", 200, self.user)["token"]
            call(token, "POST", path, 403, data, extra=browser(EVIL))
            call(token, "POST", path, 400, data, extra=browser(Cookie="fixture"))
            call(token, "POST", path + "?extra=1", 400, data)
            for field in ("origin", "roomId", "sessionCookie", "url"):
                call(token, "POST", path, 422, dict(data, **{field: "ignored"}))
            call(token, "POST", path, 400, dict(uniqueId="local-test"))
            call(token, "POST", path, 400, dict(uniqueId="https://example.invalid"))
            call(token, "POST", path, 503, data, extra=browser())
            call(token, "POST", path + "/search", 503, dict(keyword=""), extra=browser())

    def test_search_is_public_only_but_requires_a_hosted_session(self):
        path = "live/tiktok/search"
        cfg = dict(self.cfg, web_origins=[WEB], web_dev=True)
        with running(cfg, self.root) as call:
            call(None, "OPTIONS", path, 204, extra=browser())
            call(None, "POST", path, 401, b"{", extra=browser())
            token = call(None, "POST", "session", 200, self.user)["token"]
            data = dict(keyword="local")
            call(token, "POST", path, 403, data, extra=browser(EVIL))
            call(token, "POST", path, 400, data, extra=browser(Cookie="fixture"))
            call(token, "POST", path + "?keyword=local", 400, data)
            call(token, "POST", path, 422, dict(data, sessionCookie="fixture"))
            call(token, "POST", path, 400, dict(data, offset=61))
            call(token, "POST", path, 400, dict(keyword="a" * 65))
            call(token, "POST", path, 400, dict(keyword="line\nbreak"))
            _, headers, body = call(token, "POST", path, 200, data, extra=browser(), raw=True)
            self.assertEqual(headers["cache-control"], "no-store")
            self.assertEqual(headers["access-control-allow-origin"], WEB)
            page = json.loads(body)
            self.assertEqual([room["uniqueId"] for room in page["rooms"]], ["local-test"])
            self.assertIsNone(page["nextOffset"])
            for keyword in ["", " @local-test "]:
                self.assertEqual(call(token, "POST", path, 200, dict(keyword=keyword)), page)
            for query in [dict(keyword="nothing"), dict(data, offset=20)]:
                self.assertEqual(call(token, "POST", path, 200, query), dict(rooms=[], nextOffset=None))
            call(token, "DELETE", "session", 204)
            call(token, "POST", path, 401, data)

    def test_tiktok_local_stream_is_exclusive_and_ends_on_revocation(self):
        path = "live/tiktok"
        data = dict(uniqueId="local-test")
        cfg = dict(self.cfg, web_origins=[WEB], web_dev=True)
        with running(cfg, self.root) as call:
            token = call(None, "POST", "session", 200, self.user)["token"]
            with closing(http.client.HTTPConnection(call.host, call.port, timeout=15)) as client:
                headers = browser(Authorization="Bearer " + token)
                headers["Content-Type"] = "application/json"
                client.request("POST", "/v1/" + path, json.dumps(data), headers)
                with client.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.getheader("Content-Type"), "application/x-ndjson")
                    self.assertEqual(response.getheader("Access-Control-Allow-Origin"), WEB)
                    self.assertEqual(response.getheader("Cache-Control"), "no-store, no-transform")
                    self.assertEqual(response.getheader("X-Accel-Buffering"), "no")
                    def read():
                        return json.loads(response.readline(8192))
                    self.assertEqual(read(), dict(type="connected", roomId="123"))
                    call(token, "POST", path, 409, data)
                    page = call(token, "POST", path + "/search", 200, dict(keyword=""))
                    self.assertEqual(page["rooms"][0]["roomId"], "123")
                    for kind in ["chat", "gift", "social"]:
                        line = read()
                        self.assertEqual(line["type"], "event")
                        self.assertEqual(line["event"]["type"], kind)
                        self.assertFalse(line["event"]["isHistory"])
                    call(token, "DELETE", "session", 204)
                    for _ in range(8):
                        line = read()
                        if line["type"] == "closed":
                            break
                    self.assertEqual(line, dict(type="closed", reason="session-ended"))
                    self.assertEqual(response.read(), b"")
            call(token, "POST", path, 401, data)

    def test_self_registration_is_opt_in_and_issues_a_revocable_session(self):
        cfg = dict(self.cfg, web_origins=[WEB])
        user = dict(email="signup@example.invalid", password=secrets.token_hex(4))
        with running(cfg, self.root) as call:
            call(None, "POST", "register", 404, user, extra=browser())
        with running(dict(cfg, allow_registration=True), self.root) as call:
            call(None, "POST", "register", 403, user, extra=browser(EVIL))
            call("unauthorized", "POST", "register", 401, user, extra=browser())
            call(None, "POST", "register", 422, dict(user, owner="other"), extra=browser())
            call(None, "POST", "register", 400, dict(user, password="é" * 7), extra=browser())
            call(None, "POST", "register", 400, dict(user, password="a" * 129), extra=browser())
            session = call(None, "POST", "register", 200, user, extra=browser())
            self.assertEqual(set(session), {"token", "owner", "expires_at"})
            self.assertEqual(call(session["token"], "GET", "documents", 200, extra=browser()), [])
            call(session["token"], "DELETE", "session", 204, extra=browser())
            call(session["token"], "GET", "session", 401, extra=browser())
            for _ in range(2):
                call(None, "POST", "register", 400, user, extra=browser())
            call(None, "POST", "register", 429, user, extra=browser())
            restored = call(None, "POST", "session", 200, user, extra=browser())
            self.assertEqual(restored["owner"], session["owner"])

    def test_registration_accepts_longer_passwords_through_128_unicode_scalars(self):
        cfg = dict(self.cfg, web_origins=[WEB], allow_registration=True)
        with running(cfg, self.root) as call:
            for length in (9, 128):
                user = dict(email=f"length-{length}@example.invalid", password="𐐀" * length)
                session = call(None, "POST", "register", 200, user, extra=browser())
                restored = call(None, "POST", "session", 200, user, extra=browser())
                self.assertEqual(restored["owner"], session["owner"])

    def test_web_login_documents_and_live_sync(self):
        cfg = dict(self.cfg, web_origins=[WEB], live_relay_origin="https://live.remakelive.stream")
        with running(cfg, self.root) as call:
            call(None, "POST", "session", 403, self.user, extra=browser(EVIL))
            session = call(None, "POST", "session", 200, self.user, extra=browser())
            self.assertEqual(call(session["token"], "GET", "session", 200, extra=browser())["owner"], session["owner"])
            self.assertEqual(call(session["token"], "GET", "documents", 200, extra=browser()), [])
            call(None, "GET", "documents", 401, extra=browser())
            call(session["token"], "PUT", "documents/desktop", 200, write(DOC), extra=browser())
            live = call(session["token"], "GET", "live", 200, extra=browser())
            self.assertEqual(live["origin"], "https://live.remakelive.stream")
            selection = dict(
                schema="plugin-selection/v1",
                plugin_id="acme.stage",
                version="1.0.0",
                enabled=True,
            )
            call(session["token"], "PUT", "documents/stage", 200, write(selection), extra=browser())
            call(session["token"], "PUT", "documents/reveal", 200, write(overlay()), extra=browser())
            call(None, "PUT", "documents/reveal", 401, write(overlay()), extra=browser())
            issued = call(
                session["token"],
                "POST",
                "overlays/reveal/tokens",
                200,
                dict(scene="live"),
                extra=browser(),
            )
            self.assertEqual(
                call(None, "GET", issued["document_path"], 200)["document"]["schema"],
                "overlay/v1",
            )


if __name__ == "__main__":
    if sys.argv[1:] == ["sqlite"]:
        unittest.main(argv=sys.argv[:1], defaultTest="LocalWeb", verbosity=2)
    else:
        assert sys.argv[1:] == ["hosted"]
        unittest.main(argv=sys.argv[:1], verbosity=2)
