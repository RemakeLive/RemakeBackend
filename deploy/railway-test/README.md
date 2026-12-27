# Railway testing
This is a disposable native-client test deployment, not production. It uses the hosted profile and local embedded libSQL/SQLite in `/app/.data/store/minimal-v4.sqlite3`, with operator provisioned synthetic credentials. It does not mount a volume, so data can disappear on redeploy. Keep the existing production service unchanged.

Create an empty testing environment and service. Set PORT=8080 and the following private variables:
- REMAKE_TEST_SECRET and REMAKE_TEST_RECOVERY_KEY: distinct random 32-byte hex strings
- REMAKE_TEST_EMAIL and REMAKE_TEST_PASSWORD: dedicated test identity. Use a long, randomly generated password. Hosted accounts accept 8 to 128 Unicode scalar values.
- REMAKE_TEST_ORIGIN=https://api-test.remakelive.stream

Deploy this directory using the Dockerfile. The Caddy gateway exposes only the native API and readiness endpoint; the backend stays on loopback. The Cloudflare Worker routes the custom test hostname to Railway's generated TLS domain. There is no browser access to native document APIs; LIVE widgets use the separate signer.

Check `/healthz` (200), unauthenticated `/v1/documents` (401), and native POST /v1/session followed by document PUT/GET and DELETE /v1/session. Never put credentials into source, request URLs or logs.

Existing staging instance: https://api-test.remakelive.stream and https://live.remakelive.stream/healthz. Railway plans without custom domains can use the Cloudflare gateway without upgrading.
