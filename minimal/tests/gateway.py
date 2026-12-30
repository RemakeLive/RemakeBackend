"""Real Caddy, disposable hosted SQLite, and the existing local LIVE fixture.

The production origin and localhost-only LIVE test fixture are mutually
exclusive. Exercise the unmodified public gateway first, then adapt ONLY
upstream transport headers/ports for the local fixture; never enable the
fixture for a public service.
"""
import http.client
import json
import os
import pathlib
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import closing, contextmanager

from entry import DOC, write
from modes import cli
from web import running

DOMAIN = "fixture.up.railway.app"
WEB = "https://remakelive.stream"
CADDYFILE = pathlib.Path(__file__).resolve().parents[2] / "deploy/railway-web/Caddyfile"


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextmanager
def gateway(backend, local=False):
    with tempfile.TemporaryDirectory() as directory:
        port = free_port()
        config = CADDYFILE.read_text().replace(":8080 {", f":{port} {{\n  bind 127.0.0.1")
        config = config.replace("127.0.0.1:3001", f"127.0.0.1:{backend}")
        if local:
            config = config.replace("header_up Host {$RAILWAY_PUBLIC_DOMAIN}",
                                    f"header_up Host 127.0.0.1:{backend}")
            config = config.replace("header_up X-Forwarded-Proto https",
                                    "header_up -X-Forwarded-Proto")
            # The private backend rejects any proxy headers. The real public
            # backend is tested separately, without these fixture adaptations.
            config = config.replace("header_up -Authorization",
                                    "header_up -Authorization\n      header_up -X-Forwarded-Host\n      header_up -X-Forwarded-For")
        path = pathlib.Path(directory) / "Caddyfile"
        path.write_text(config)
        env = dict(os.environ, RAILWAY_PUBLIC_DOMAIN=DOMAIN)
        with (path.parent / "caddy.log").open("w+") as log:
            process = subprocess.Popen(
                [os.environ.get("CADDY", "caddy"), "run", "--config", str(path),
                 "--adapter", "caddyfile"], env=env, stdout=log, stderr=log,
            )
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        log.seek(0)
                        raise AssertionError(log.read())
                    try:
                        with closing(socket.create_connection(("127.0.0.1", port), timeout=0.2)):
                            break
                    except OSError:
                        time.sleep(0.05)
                else:
                    raise AssertionError("Caddy did not start")
                yield port
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    raise


def connect(port, method, path, data=None, token=None, host=DOMAIN):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
    headers = {"Host": host, "Content-Type": "application/json"}
    if path != "/healthz":
        headers["Origin"] = WEB
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        conn.request(method, path, json.dumps(data) if data is not None else None, headers)
        return conn, conn.getresponse()
    except BaseException:
        conn.close()
        raise


def request(port, method, path, status, data=None, token=None, host=DOMAIN):
    conn, response = connect(port, method, path, data, token, host)
    with closing(conn), closing(response):
        payload = response.read()
        assert response.status == status, (path, response.status, status)
        return json.loads(payload) if payload and path != "/healthz" else payload


def stream(port, token):
    return connect(port, "POST", "/v1/live/tiktok", {"uniqueId": "local-test"}, token)


def test_public(root, cfg, user):
    port = free_port()
    cfg = dict(cfg, public_origin="https://" + DOMAIN, port=port, web_origins=[WEB])
    cli("init", root, "hosted", data=cfg)
    cli("user-add", root, data=dict(config=cfg, credentials=user))
    with gateway(port) as proxy:
        # Caddy must not report readiness before the Rust service starts.
        request(proxy, "GET", "/healthz", 502)
        with running(cfg, root):
            assert request(proxy, "GET", "/healthz", 200) == b"ok"
            request(proxy, "GET", "/v1/session", 404, host="wrong.example")
            request(proxy, "GET", "/v1/session", 401)
            token = request(proxy, "POST", "/v1/session", 200, user)["token"]
            request(proxy, "PUT", "/v1/documents/persist", 200, write(DOC), token)
        request(proxy, "GET", "/healthz", 502)
        with running(cfg, root):
            assert request(proxy, "GET", "/healthz", 200) == b"ok"
            document = request(proxy, "GET", "/v1/documents/persist", 200, token=token)
            assert document["document"] == DOC
    print("Public Caddy readiness, host routing and persistent SQLite restart: OK")


def test_live(root, cfg, user):
    cfg = dict(cfg, web_dev=True, web_origins=[WEB])
    cli("init", root, "hosted", data=cfg)
    cli("user-add", root, data=dict(config=cfg, credentials=user))
    with running(cfg, root) as backend, gateway(backend.port, local=True) as proxy:
        token = request(proxy, "POST", "/v1/session", 200, user)["token"]
        start = time.monotonic()
        conn, response = stream(proxy, token)
        with closing(conn), closing(response):
            assert response.status == 200
            assert response.getheader("Cache-Control") == "no-store, no-transform"
            assert response.getheader("X-Accel-Buffering") == "no"
            assert json.loads(response.readline(8192)) == {"type": "connected", "roomId": "123"}
            assert time.monotonic() - start < 3
            request(proxy, "POST", "/v1/live/tiktok", 409, {"uniqueId": "local-test"}, token)
            first = time.monotonic()
            event = json.loads(response.readline(8192))
            assert event["event"]["type"] == "chat"
            assert time.monotonic() - first < 4
            # Keep draining until the first heartbeat, bounded both in frames
            # and wall time. A buffered proxy must fail rather than hang.
            for _ in range(8):
                frame = json.loads(response.readline(8192))
                if frame["type"] == "ping":
                    break
            assert frame["type"] == "ping"
            assert 7 <= time.monotonic() - start < 14
            # Revoke while the stream is active; observe the clean end.
            request(proxy, "DELETE", "/v1/session", 204, token=token)
            for _ in range(8):
                frame = json.loads(response.readline(8192))
                if frame["type"] == "closed":
                    break
            assert frame == {"type": "closed", "reason": "session-ended"}
            assert response.read() == b""
        # A dropped client must release its reservation without a restart.
        token = request(proxy, "POST", "/v1/session", 200, user)["token"]
        conn, response = stream(proxy, token)
        with closing(conn), closing(response):
            assert response.status == 200
            assert json.loads(response.readline(8192))["type"] == "connected"
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            conn, response = stream(proxy, token)
            with closing(conn), closing(response):
                if response.status == 200:
                    assert json.loads(response.readline(8192))["type"] == "connected"
                    break
                assert response.status == 409
            time.sleep(0.15)
        else:
            raise AssertionError("Disconnected client kept its stream reservation")
    print("Caddy NDJSON first frame, event, heartbeat, revocation and reconnect: OK")


if __name__ == "__main__":
    config = json.loads(cli("config", "hosted"))
    user = {"email": "gateway@example.invalid", "password": secrets.token_hex(24)}
    with tempfile.TemporaryDirectory() as directory:
        test_public(pathlib.Path(directory) / "public", config, user)
        test_live(pathlib.Path(directory) / "local", config, user)
