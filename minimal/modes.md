# Native client contract 1.1

All seven existing operations and five data variants retain their wire format. Use the exact loopback address printed by serve. Never retry anonymously after a failed login. Send JSON with Content-Type application/json. Do not send cookies, Origin or browser fetch headers. Keep credentials out of URLs, logs and argv.

| Profile | Initialize | JSON on stdin for serve, check and migrate | Client |
|---|---|---|---|
| Private single owner | `init DIR local` with config on stdin | `{"mode":"local","recovery_key":"<64 lower hex>"}` | Omit Authorization. Owner is local. Use only a trusted, single-user host. |
| Hosted | `init DIR hosted` with config on stdin | `{"mode":"hosted","secret":"<64 lower hex>","recovery_key":"<different 64 lower hex>"}` | Use the session flow below. Build with `--no-default-features --features hosted`. |
| Private automation | `init DIR` | Existing `{"accounts":[{"owner":"alice","token_sha256":"<64 lower hex>","recovery_key":"<64 lower hex>"}]}` | Existing 64 lowercase hex bearer. Isolated from both other profiles. |

Generate each secret from 32 independent random bytes. The optional port is an integer from 0 (ephemeral, default) through 65535. All listeners bind 127.0.0.1 only. Only hosted accepts an optional public_origin such as https://cloud.example.org with a fixed nonzero port, behind a trusted TLS proxy preserving the exact public Host and setting X-Forwarded-Proto to https. Never expose the private profiles through a proxy. All profiles accept the existing publishers and catalog_sha256 settings.

Provision via `user-add DIR` with stdin JSON containing config and credentials objects. No public signup. Hosted native clients use these [OpenAPI](openapi.json) operations.

1. POST /v1/session without Authorization with `{"email":"demo@example.invalid","password":"<password>"}`. Success returns 200 with token, owner and expires_at (Unix seconds). Treat token as opaque. Owner is u- followed by the Better Auth UUID.
2. Send Authorization using Bearer, a space and that exact token. GET /v1/session returns owner and expires_at. A 401 requires new credentials. A 429 requires backoff.
3. DELETE /v1/session revokes that session and returns 204. Discard local credentials. Never transfer session state between origins or identities.

The session path is absent outside hosted mode. The desktop SDK pinned to 1.0 can continue its automation tests. Updating the native client for local and hosted modes requires explicit credential selection.
