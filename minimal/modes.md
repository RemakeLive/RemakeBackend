# Native client profiles

All profiles share the [native document and backup contract](README.md). For a private instance use the exact loopback address printed by serve. For a configured gateway use the approved HTTPS origin. Never retry anonymously after a failed login. Send JSON with Content-Type application/json. Native clients omit cookies, Origin and browser fetch headers. Allowlisted web origins may send those headers and use the same hosted bearer session. Keep account credentials out of URLs, logs and argv. Read-only overlay tokens are the only secrets intended for OBS Browser Source URLs.

| Profile | Initialize | JSON on stdin for serve, check and migrate | Client |
|---|---|---|---|
| Private single owner | `init DIR local` with config on stdin | `{"mode":"local","recovery_key":"<64 lower hex>"}` | Omit Authorization. Owner is local. Use only a trusted, single-user host. |
| Hosted | `init DIR hosted` with config on stdin | `{"mode":"hosted","secret":"<64 lower hex>","recovery_key":"<different 64 lower hex>"}` | Use the session flow below. Build with `--no-default-features --features hosted`. |
| Private automation | `init DIR` | Existing `{"accounts":[{"owner":"alice","token_sha256":"<64 lower hex>","recovery_key":"<64 lower hex>"}]}` | Existing 64 lowercase hex bearer. Isolated from both other profiles. |

Generate each secret from 32 independent random bytes. The optional port is an integer from 0 (ephemeral, default) through 65535. All listeners bind 127.0.0.1 only. Only hosted accepts an optional public_origin such as https://cloud.example.org with a fixed nonzero port, behind a trusted TLS proxy preserving the exact public Host and setting X-Forwarded-Proto to https. Never expose the private profiles through a proxy. All profiles accept the existing publishers and catalog_sha256 settings.

Provision via `user-add DIR` with stdin JSON containing config and credentials objects. Self-registration is disabled by default. An operator may enable it for a hosted service by setting `allow_registration` to true in the serve configuration. For the [dedicated Railway service](../deploy/railway-web/README.md#public-registration), set `REMAKE_WEB_ALLOW_REGISTRATION=true` after commissioning. POST /v1/register uses the same credentials and successful session response as POST /v1/session. It returns 404 when disabled, 400 for invalid or existing credentials and 429 after five attempts per instance per minute, independently of sign-in. Email ownership is not verified. Do not use the email as proof of identity or expose open enrollment without an abuse and recovery policy. A failed response may follow account creation. Try signing in before retrying. Hosted native clients use these [OpenAPI](openapi.json) operations.

1. POST /v1/session without Authorization with `{"email":"demo@example.invalid","password":"<password>"}`. Success returns 200 with token, owner and expires_at (Unix seconds). Treat token as opaque. Owner is u- followed by the Better Auth UUID.
2. Send Authorization using Bearer, a space and that exact token. GET /v1/session returns owner and expires_at. A 401 requires new credentials. A 429 requires backoff.
3. DELETE /v1/session revokes that session and returns 204. Discard local credentials. Never transfer session state between origins or identities.

The session path is absent outside hosted mode. The desktop SDK pinned to 1.0 can continue its automation tests. Updating the native client for local and hosted modes requires explicit credential selection.

## Select storage

Local setup publishes a private directory after the schema and profile binding commit together. After an interrupted setup, retry the original init command with the same config. It can recover an older unbound v3 store only if it has the exact empty bootstrap schema and no other files. For a bound store, use status and migrate with the original config. Local upgrades resume at the last committed step. Remote upgrades apply the same ordered steps in one transaction.

A directory selects the existing file-backed store. Only hosted accepts a remote object with url and token, together with the explicit --remote target in place of a directory. See the [remote guide](../docs/remote.md) for accepted endpoints, operator credentials, initialization and recovery. No client header or API parameter selects the database.

## Run hosted on loopback

Use an empty directory and a dedicated account on a trusted host. The pinned [Rust Better Auth implementation](https://github.com/RemakeLive/better-auth-rs/tree/a2bfb5d8a06e28cfb9bd09c40925a0470078586c) owns the password policy, hashing, user IDs, credential verification, session expiry and revocation. The operator approves membership by default. This service exposes no password change or reset endpoints, email delivery or browser cookie transport.

```sh
make build MODE=hosted
umask 077
mkdir .hosted
bin=minimal/target/debug/minimal-cloud
"$bin" config hosted > .hosted/config.json
"$bin" init .hosted/store hosted < .hosted/config.json
"$bin" check .hosted/store < .hosted/config.json
python3 - <<'PY' | "$bin" user-add .hosted/store
import getpass, json, sys
with open(".hosted/config.json") as source:
    config = json.load(source)
print("Approved email:",file=sys.stderr)
with open("/dev/tty") as tty:
    email = tty.readline().strip()
print(json.dumps(dict(config=config, credentials=dict(email=email,
    password=getpass.getpass("New password (8 to 128 characters): ")))))
PY
"$bin" serve .hosted/store < .hosted/config.json
```

When provisioning, enter the approved email, then a unique password at the hidden prompt. Both `user-add` and opt-in `POST /v1/register` accept 8 to 128 Unicode scalar values. Each accented letter written as a single code point counts once. Combining marks count separately.

On success, user-add confirms revocation of the signup session and prints the stable owner ID. **Exit code 2** means the account was created but session revocation could not be confirmed. The CLI reports the owner ID on stderr and leaves stdout empty. Do not repeat user-add. Keep enrollment offline, investigate the identity store and confirm revocation or expiry before opening access. A process interruption can leave the outcome unknown. Check the identity store before retrying. Signing in can identify the account but does not revoke earlier sessions.

The server checks the database on every bearer request. Ten sign-in attempts per instance per minute are allowed, including successes. A shared limit is deliberately conservative and can block other users. Plan additional gateway limits, monitoring and an enrollment and recovery policy before wider use.

## Web origins, overlay relay and LIVE metadata

Set `web_origins` to canonical HTTPS origins such as `https://remakelive.github.io`. `REMAKE_WEB_ORIGINS` appends a comma-separated list. `web_dev` or `REMAKE_WEB_DEV=1` also allows `localhost` and `127.0.0.1`. Unlisted browser origins stay `403`. Preflight `OPTIONS` is answered for allowlisted origins. Hosted web login remains `POST /v1/session` with the opaque bearer.

`GET /v1/live` returns the configured LIVE relay origin (`live_relay_origin` or `REMAKE_LIVE_RELAY_ORIGIN`, default `https://live.remakelive.stream`) and the overlay SSE paths. Overlay tokens are created at `POST /v1/overlays/{id}/tokens`, rotated, and revoked. The player is `GET /overlay/{token}`.

### Authenticated TikTok LIVE

Send `POST /v1/live/tiktok/search` with the hosted bearer and a JSON body such as `{"keyword":"music","offset":0}`. The keyword accepts up to 64 characters. Use an empty keyword to browse the public directory or `@creator` to check a public handle directly. Leave cookies, query parameters and provider credentials out of the request. Successful searches return up to 20 rooms and a nullable `nextOffset`. Pass that offset unchanged to request the next page, up to 60.

Each result has a `uniqueId`, a decimal string `roomId`, a `nickname`, a `title` and a numeric `viewers`. When TikTok withholds its directory from guests, a valid handle can still match through the SDK's public room lookup. Such matches have empty metadata strings and a zero placeholder for the unknown audience. A blank or unmatched search may return no rooms. Searches neither subscribe to streams nor interrupt the current connection. Select a result's `uniqueId` to connect separately.

Send `POST /v1/live/tiktok` to this hosted API using `Authorization: Bearer <session>`, `Content-Type: application/json` and `{"uniqueId":"creator"}`. The handle permits an optional leading @ and 1–24 ASCII letters, digits, underscores or dots. The last character cannot be a dot. Omit cookies, query parameters, room IDs and upstream credentials. Browser callers use `fetch` with `credentials: "omit"`, `redirect: "error"` and an AbortController. Abort when disconnecting or leaving the workspace. The endpoint is independent of the external relay metadata above.

Read UTF-8 `application/x-ndjson` one line at a time, buffering split chunks. Each line has at most 8192 bytes including its newline. A stream has one room. A ping arrives every ten seconds. The following example shows three lines.

```jsonl
{"type":"connected","roomId":"123"}
{"type":"event","event":{"type":"chat","msgId":"1","user":{"uniqueId":"ana","nickname":"Ana"},"isHistory":false,"comment":"hello"}}
{"type":"ping"}
```

Event types include `chat` (comment), `gift` (giftName, repeatCount, streakable, repeatEnd), `social` (action 1 follows and 3 shares), `like` (likeCount), `member` and `roomUser` (viewerCount, totalUser, no user). Treat room and message IDs as strings. Discard duplicate IDs in the same room. Trigger streakable gifts only on repeatEnd. The relay never stores history or publishes alerts automatically. A `closed` line with a reason or end of stream means disconnected. Require a fresh user action to reconnect.

The endpoint requires a hosted session even for local tests. With `web_dev: true`, a local database and no public origin, `local-test` cycles through a fictional chat, gift and follow every two seconds. This works with the ordinary hosted build. Other handles require the [signed provider and explicit operator consent](../deploy/railway-web/README.md#tiktok-live). Expect 401 for invalid sessions, 404 for unknown or offline creators, 409 for another stream on the same account, 424 when TikTok requires its own session or verification (suggest the desktop app), 429 for limits, 502 for upstream errors, 503 for disabled or unavailable providers and 504 for startup timeout.

## Public origin configuration

Only hosted supports a public origin. Before initialization set `public_origin` to the canonical HTTPS origin with no path, trailing slash or credentials, and `port` to a dedicated fixed loopback port. Use a DNS name. Keep the generated secret and recovery_key. Changing the origin or either key later fails the store binding check.

Terminate TLS on the same trusted host. Enforce the exact hostname and HTTPS at the edge, strip client-supplied forwarding headers, set Host to the public authority and X-Forwarded-Proto to https, and pass Authorization unchanged. Do not log bodies or credentials. Forward only the documented API. Restrict backend access with OS controls. The header checks cannot authenticate a proxy. Protected routes require a valid hosted session even on loopback. Browser requests to the account API must have an allowed origin. Cookies do not authenticate a session. There is no direct public bind, TLS listener or trusted client IP feature.

## Automation

The separate automation profile keeps [SDK #529](https://github.com/RemakeLive/remakelive-studio/pull/529) usable. Its only selector is the accounts array, without a mode field. Accounts require distinct owner IDs, recovery keys and token digests. Hash the ASCII bytes of the 64-character random token with SHA-256. Store only the lowercase hex digest in the operator file. To rotate access, replace the digest and restart all processes. Preserve the owner and recovery key. Never reassign an identity. No profile accepts another profile's credentials or shares its store.

## Live overlay playback

Publish display text to `POST /v1/overlays/{id}/events` with `kind` set to `test` or `alert`. A player may select a template using an optional `signal` name, for example `{"kind":"alert","signal":"follow","text":"Welcome, Ana!"}`. Send only the intended public text. The relay retains up to 128 events per owner and overlay, or 512 for hosted Pro.

Append `?live=1` to the issued events path to start at the current position. Wait for the initial `hello` before testing a new player. Its event ID marks the last retained event, or zero on an empty overlay. On transient failure keep the same EventSource so the browser resumes from Last-Event-ID. A fresh page skips old alerts. Leave the query off for clients that explicitly need retained playback.
