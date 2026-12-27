"""Run an unmodified hosted executable over TLS against a disposable sqld."""

import http.client, http.server, ipaddress, json, os, pathlib, secrets, ssl, threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from modes import cli
from entry import server, write, DOC, config
from web import cross_process_relay


@contextmanager
def tls_gateway(temp, port):
    # Test-only trust anchor. Only subprocesses under this fixture see it.
    def issue(name, issuer=None):
        key = ec.generate_private_key(ec.SECP256R1())
        subject = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, name)])
        now = datetime.now(timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer[0].subject if issuer else subject)
            .serial_number(x509.random_serial_number())
            .public_key(key.public_key())
            .not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(hours=1))
            .add_extension(
                x509.BasicConstraints(ca=issuer is None, path_length=None),
                critical=True,
            )
        )
        if issuer:
            cert = cert.add_extension(
                x509.SubjectAlternativeName(
                    [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
                ),
                critical=False,
            )
        return cert.sign(issuer[1] if issuer else key, hashes.SHA256()), key

    ca = issue("Temporary test CA")
    leaf, key = issue("sqld", ca)
    root = pathlib.Path(temp) / (secrets.token_hex(6) + "-ca.pem")
    bundle = pathlib.Path(temp) / "server.pem"
    pem = serialization.Encoding.PEM
    root.write_bytes(ca[0].public_bytes(pem))
    bundle.write_bytes(
        leaf.public_bytes(pem)
        + key.private_bytes(
            pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(bundle)

    fail_once = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert self.path in ("/v3/pipeline", "/v3/cursor")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                data = self.rfile.read(int(self.headers["Content-Length"]))
                if fail_once and fail_once[0] in data:
                    fail_once.clear()
                    self.send_error(503, "synthetic storage interruption")
                    return
                conn.request(
                    "POST",
                    self.path,
                    data,
                    {
                        "Authorization": self.headers["Authorization"],
                        "Content-Type": "application/json",
                    },
                )
                reply = conn.getresponse()
                body = reply.read()
                self.send_response(reply.status)
                self.send_header("Content-Length", str(len(body)))
                self.send_header(
                    "Content-Type", reply.getheader("Content-Type", "application/json")
                )
                self.end_headers()
                self.wfile.write(body)
            finally:
                conn.close()

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as gateway:
        gateway.socket = ctx.wrap_socket(gateway.socket, server_side=True)
        worker = threading.Thread(target=gateway.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"https://127.0.0.1:{gateway.server_port}", str(root), fail_once
        finally:
            gateway.shutdown()
            worker.join()


def runtime(temp, port, token, rotated):
    target = "--remote"
    with tls_gateway(temp, port) as (url, ca, fail_once):
        cfg = dict(
            json.loads(cli("config", "hosted")), remote=dict(url=url, token=token)
        )
        cli("init", target, "hosted", data=cfg, ok=False)
        with patch.dict(os.environ, {"SSL_CERT_FILE": ca}):
            for invalid in (
                dict(cfg, remote=dict(url=url, token=secrets.token_hex(40))),
                dict(cfg, remote=dict(url=url.replace("https:", "http:"), token=token)),
                dict(cfg, remote=None),
                json.loads(cli("config", "local")),
                config()[0],
            ):
                cli("init", target, "hosted", data=invalid, ok=False)
            print(
                "Untrusted certificate, plaintext, invalid credential and wrong mode refused",
                flush=True,
            )
            local_dir = pathlib.Path(temp) / "should-not-exist"
            cli("init", local_dir, "hosted", data=cfg, ok=False)
            assert not local_dir.exists()
            assert json.loads(cli("init", target, "hosted", data=cfg))["pending"]
            cli("init", target, "hosted", data=cfg, ok=False)
            cli("check", target, data=cfg, ok=False)
            cli(
                "migrate",
                target,
                data=dict(cfg, secret=secrets.token_hex(32)),
                ok=False,
            )
            assert json.loads(cli("status", target, data=cfg))["version"] == 3
            fail_once.append(b"UPDATE instance SET engine")
            cli("migrate", target, data=cfg, ok=False)
            assert not fail_once
            assert json.loads(cli("status", target, data=cfg))["pending"]
            print("Interrupted migration kept the pending marker", flush=True)
            for _ in range(2):
                cli("migrate", target, data=cfg)
            assert json.loads(cli("status", target, data=cfg))["version"] == 6
            cli("check", target, data=cfg)
            with (
                tls_gateway(temp, port) as (other, other_ca, _),
                patch.dict(os.environ, {"SSL_CERT_FILE": other_ca}),
            ):
                cli(
                    "check",
                    target,
                    data=dict(cfg, remote=dict(url=other, token=token)),
                    ok=False,
                )
            cli(
                "check",
                target,
                data=dict(cfg, public_origin="https://cloud.example.org", port=5001),
                ok=False,
            )
            cli(
                "check",
                target,
                data=dict(cfg, recovery_key=secrets.token_hex(32)),
                ok=False,
            )
            print(
                "Bound remote schema 3 to 4, repeat migration and profile checks passed",
                flush=True,
            )
            creds = [
                dict(email=f"{u}@example.invalid", password=secrets.token_hex(20))
                for u in ("alice", "bob")
            ]
            owners = [
                cli("user-add", target, data=dict(config=cfg, credentials=c))
                .decode()
                .strip()
                for c in creds
            ]
            pin = (
                cli("review", target, data=dict(config=cfg, reviews=[]))
                .decode()
                .strip()
            )
            cfg["catalog_sha256"] = pin
            with server(cfg, target) as first, server(cfg, target) as second:
                fail_once.append(b"SELECT binding,engine FROM instance")
                first(None, "GET", "documents", 503)
                assert not fail_once
                first(None, "GET", "documents", 401)
                a, b = [first(None, "POST", "session", 200, c)["token"] for c in creds]
                assert second(a, "GET", "session", 200)["owner"] == owners[0]
                assert first(a, "GET", "catalog", 200) == []
                path = "documents/ui"
                first(a, "PUT", path, 200, write(DOC))
                second(b, "GET", path, 404)

                def edit(call):
                    return call(a, "PUT", path, (200, 409), write(DOC, 1))

                with ThreadPoolExecutor(2) as pool:
                    winners = [r for r in pool.map(edit, [first, second]) if r]
                assert len(winners) == 1 and winners[0]["revision"] == 2
                backup = second(a, "GET", "backup", 200)
                assert backup["snapshot"]["owner"] == owners[0]
                second(b, "POST", "backup", 422, backup)
                fail_once.append(b"INSERT INTO")
                first(a, "PUT", path, 500, write(DOC, 2))
                assert not fail_once
                assert second(a, "GET", "backup", 200) == backup
                print("Interrupted write retained the previous authenticated snapshot")
                cross_process_relay(first, second, a, b)
                for token in (a, b):
                    first(token, "DELETE", "documents/relay?expected_revision=1", 204)
                print("Shared relay delivery, replay, rotation and revocation passed across servers")
                first.process.kill()
                first.process.wait(timeout=5)
            cfg["remote"]["token"] = rotated
            assert (
                json.loads(cli("backup-export", target, data=dict(config=cfg, token=a)))
                == backup
            )
            cli(
                "backup-import",
                target,
                data=dict(config=cfg, token=b, backup=backup),
                ok=False,
            )
            with server(cfg, target) as call:
                assert call(a, "GET", "backup", 200) == backup
                call(a, "DELETE", path + "?expected_revision=2", 204)
                assert call(a, "PUT", path, 200, write(DOC))["revision"] == 3
                call(a, "DELETE", "session", 204)
                call(a, "GET", "documents", 401)
                assert call(b, "GET", "documents", 200) == []
            print(
                "CLI and HTTP remote auth, two-server revision race, restart, backup, catalog and revocation passed"
            )
