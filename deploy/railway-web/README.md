# Dedicated RemakeLive Studio web service

Use a separate production service with one replica, a private persistent volume
mounted at `/data`, and a Railway-generated HTTPS hostname pointing to port
8080. Deploy this directory's Railway configuration with the repository root
as build context. Keep the existing native service, database and gateway
independent. The hosted account store does not import native credentials.

Set `REMAKE_WEB_SECRET` and `REMAKE_WEB_RECOVERY_KEY` to different high-entropy
secrets (32 random bytes each, encoded as hex) using protected variables.
Provision them through stdin. Keep these and the hostname stable because
the store binds to them. Preserve a private backup before migrations. On
an existing volume the process checks the schema and fails closed on drift.
It never runs an automatic migration or replaces an existing store.

The browser allowlist contains exactly `https://remakelive.stream` and the original
`https://remakelive.github.io` host. Subdomains are excluded. The backend
enforces the origin check, including on preflights. Caddy forwards the host
and HTTPS scheme to the loopback server. Native clients can call the same
hosted API without browser headers. See [client profiles](../../minimal/modes.md)
for operator provisioning and the bearer session flow.

## Public registration

Registration is off by default. To open account creation to anyone, set
`REMAKE_WEB_ALLOW_REGISTRATION=true` on this service and redeploy after
commissioning. Only the exact lowercase value `true` enables it. Remove the
variable and redeploy to close registration. Existing accounts and sessions
remain available. The setting does not change the store binding.

When enabled, `POST /v1/register` accepts an email and a password of 8 to 128
Unicode scalar values. A successful request starts a revocable session. When
disabled, the route returns 404. Each instance permits five registration
attempts and ten sign-in attempts per minute, counted separately. Back off on
429. These limits apply across web and native clients.

Plan for abuse and account recovery before opening registration. This service
does not verify email ownership or offer multi-factor authentication. Use the
assigned owner ID for authorization. The browser origin allowlist cannot
restrict which native clients can register.

Run `bash deploy/railway-web/test-config.sh` from the repository root with
Bash and jq to check the deployment settings without contacting Railway.

## Staging a Turso database

The service still opens its own volume. The [standalone Turso check](../../docs/remote.md#railway-staging-check)
is for an operator with a separate staging profile. It never runs during
deployment. Run `bash deploy/railway-web/test-turso.sh` to exercise the check
locally against a fake CLI without any cloud access.

## TikTok LIVE

The image targets Linux amd64. Its build downloads the official [TikTok provider v1.0.8](https://github.com/RemakeLive/remakelive-studio-provider-tiktok/releases/tag/v1.0.8) and checks the pinned manifest digest, Ed25519 signature and executable digest. Refresh the release URL and the pins in `minimal/src/live/provider.rs` together when upgrading. Keep `providers/org.remakelive.tiktok` next to `minimal-cloud`, root-owned, outside the account volume and read-only for the service user. Treat the native provider as trusted code running under the service user.

1. Deploy the image with the current volume, domain and account secrets. No schema migration is required.
2. After commissioning, set `REMAKE_WEB_TIKTOK_LIVE=true` on the dedicated service and redeploy. Other values leave it off. This switch is independent of registration. The service rechecks the signed release at startup when enabled.
3. Sign in to RemakeLive Studio web and connect a public creator using the [hosted stream endpoint](../../minimal/modes.md#authenticated-tiktok-live). The provider uses TikTok guest mode. A hosted session is mandatory. Browser and account credentials stay out of provider arguments, environment and protocol. Guest access depends on upstream availability from the deployment region.
4. To stop future streams, unset the switch and redeploy. Existing streams end when the instance stops. No keys or account data need to change.

Only public streams accessible to a guest are supported. Each stream holds one child process. The service permits one stream per account and four per instance, with 12 starts per account and 60 total per rolling minute. Startup is bounded to 35 seconds plus session verification.

The same switch enables `POST /v1/live/tiktok/search`. Searches have separate limits of one concurrent search per account, four per instance, 30 searches per account and 180 total per rolling minute. Provider work expires after 12 seconds. An empty search browses `live` with the same guest provider as desktop. Directory availability varies by region. A direct public lookup by handle remains available when TikTok declines guest browsing. The relay never substitutes a TikTok user's session.

Each stream allows 256 KiB/s of NDJSON output with a 512 KiB burst. This counts UTF-8 bytes including control lines and newlines. Exceeding this budget ends the response before the next line. The stream checks for revocation every ten seconds and ends after two hours, on a provider gap, disconnect, sustained backpressure or more than 256 incoming events per second. No replay or automatic renewal occurs. Keep gateway buffering off for the streaming response and propagate client cancellation.

## Commissioning before first use

1. Optionally set a random one-time `REMAKE_WEB_CHECK_PASSWORD` as a secret
   before the first deployment. The server will create a disposable store
   outside the volume and provision `web-check@example.test` only in this
   container. A pre-existing persistent store blocks commissioning mode.
   A nonempty check password keeps registration disabled for the lifetime
   of this container, even if the registration variable is set to `true`.
2. Verify `/healthz`, allowed and denied preflights, same-tab login, preference
   persistence across reload and logout from Pages. Avoid request logging.
3. Remove the temporary password and keep registration unset when redeploying.
   Verify the persistent service is healthy and the former test account cannot
   sign in. Never enroll real users or upload personal content in commissioning
   mode.
