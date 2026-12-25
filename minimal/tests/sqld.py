"""Run cargo's opt-in adapter test against an isolated local sqld with an ephemeral JWT."""

import base64, hashlib, json, pathlib, secrets, socket, subprocess, sys, tempfile, time
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

exe = pathlib.Path(sys.argv[1]).resolve()
if (
    hashlib.sha256(exe.read_bytes()).hexdigest()
    != "0863c3fbe68ac9714bca2cec1330def7a0ba5e4a29f199bf60ef46fa0c95b895"
):
    sys.exit("expected reviewed Linux x86_64 sqld 0.24.32")


def encoded(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=")


with tempfile.TemporaryDirectory() as temp:
    key = Ed25519PrivateKey.generate()
    public = pathlib.Path(temp) / "public"
    public.write_bytes(encoded(key.public_key().public_bytes_raw()))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host, port = sock.getsockname()
    daemon = subprocess.Popen(
        [
            exe,
            "--no-welcome",
            "--disable-metrics",
            "--auth-jwt-key-file",
            public,
            "--http-listen-addr",
            f"{host}:{port}",
        ],
        cwd=temp,
        env={},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(150):
            if daemon.poll() is not None:
                raise RuntimeError("sqld startup failed")
            try:
                socket.create_connection((host, port), timeout=1).close()
                break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("sqld timeout")

        def mint(seconds):
            claims = json.dumps(dict(a="rw", exp=int(time.time()) + seconds)).encode()
            msg = encoded(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + encoded(claims)
            return (msg + b"." + encoded(key.sign(msg))).decode()

        token = mint(600)
        if sys.argv[2:] == ["runtime"]:
            from transport import runtime

            runtime(temp, port, token, mint(800))
            sys.exit(0)
        data = json.dumps(
            [
                port,
                token,
                secrets.token_hex(32),
                secrets.token_hex(32),
                secrets.token_hex(24),
            ]
        )
        subprocess.run(
            [
                "cargo",
                "test",
                "--offline",
                "--locked",
                "--no-default-features",
                "--features",
                "hosted",
                "--test",
                "sqld",
                "--",
                "--ignored",
                "--nocapture",
            ],
            input=data.encode(),
            check=True,
            timeout=500,
        )
    finally:
        daemon.terminate()
        daemon.wait(timeout=10)
