# Dedicated RemakeLive Studio web service

Use a separate production service with one replica, a private persistent volume
mounted at `/data`, and a Railway-generated HTTPS hostname pointing to port
8080. Use the repository root as build context. Keep the existing native service, database and gateway
independent. The hosted account store does not import native credentials.

## Service settings and deployment readiness

Railway's [legacy config-as-code cutoff](https://docs.railway.com/config-as-code)
is January 1, 2027. The old TOML is a reference only; do not rely on it to
configure a new deployment. Save and verify these service settings before the
next approved deployment:

| Setting | Value |
| --- | --- |
| Build context | Repository root |
| Builder / Dockerfile path | Dockerfile / `deploy/railway-web/Dockerfile` |
| Healthcheck | `/healthz`, 120 seconds |
| Restart policy | On failure |
| Domain target port | 8080 |
| Volume | Existing private `/data` |
| Serverless | Keep enabled for the free-tier pilot |

Compare the effective deployment manifest with this table after every change;
a healthy HTTP response alone does not prove Railway applied the readiness
settings. Do not recreate the volume or change credential bindings to migrate
configuration. For a separately reviewed project-wide migration, use
[Railway infrastructure as code](https://docs.railway.com/config-as-code).
No periodic external keep-alive is needed.

Run `make gateway-test` after building the hosted lane with Caddy 2.10.2 on
PATH. The test uses a disposable SQLite store and the real Caddy configuration;
the local LIVE fixture adapts only the loopback transport, not production
authentication. It checks readiness, persistence, streamed event/heartbeat
timing, revocation and disconnect/reconnect. These are local integration
checks, not a live TikTok/Kick or Railway deployment test.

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

Plan for abuse and account recovery before opening registration. Use the
assigned owner ID for authorization. The browser origin allowlist cannot
restrict which native clients can register.

## Optional sign-in and verification

Configure the following protected variables independently on the web service.
Leave unused variables unset. Redeploy after changes. Commissioning with a
check password disables all three options for the lifetime of that container.

- `REMAKE_WEB_GOOGLE_CLIENT_ID` takes a Google web client ID ending in
  `.apps.googleusercontent.com`. Authorize each browser origin that should
  offer Google sign-in. Keep the Google client secret out of the service.
  New identities require public registration. Returning Google users can
  sign in with registration closed. For an existing password account, a
  verified Google credential can start a two-minute linking challenge.
  A correct password from the same origin completes the link and keeps the
  existing owner and workspace. Password attempts share the sign-in limit.
  Each account also has a limit of five linking attempts per minute.
- `REMAKE_WEB_EMAIL` takes a JSON object with exactly three strings. Use
  `account_id` for the 32-hex-character Cloudflare account ID, `from` for a
  single bare sender address on the sending domain and `token` for a
  dedicated Cloudflare email sending token. Keep this token independent of
  the database and application credentials. After signing in with a password,
  request a code and enter it in the same session within ten minutes.
  The same sender enables [password recovery](../../minimal/README.md#password-recovery)
  for verified password accounts with a separate single-use code. Confirm delivery
  to a mailbox outside the operator account before announcing recovery. A 202 only
  acknowledges the request. A restart discards outstanding codes.
- `REMAKE_WEB_MEMBERSHIP` holds the JSON object described below. Keep it
  private because it maps account IDs to entitlements.

Check `GET /v1/auth/providers` for `google` and `password_reset` availability and authenticated
`GET /v1/plan` for verification settings, account ID and grant status.
The [API reference](../../minimal/README.md) includes the corresponding requests.

## Beta and supporter grants

Free includes the last 128 alert events per overlay. Pro retains 512.
Max is reserved. Expiration leaves documents and overlay links intact.
The next event trims replay history to the active limit.

Both keys of `REMAKE_WEB_MEMBERSHIP` are optional. All times are integer
Unix seconds in UTC. This example uses an expired window and no grants.

```json
{"beta":{"start":1704067200,"end":1706745600},"supporters":{}}
```

Replace the window with the intended enrollment dates. During the window
(start inclusive, end exclusive), an account gets 30 days of Pro on email
verification or verified Google sign-in, including existing eligible users.
Password registration alone leaves the account on Free. Each account can
claim once. Remove `beta` to stop enrollment while preserving existing grants.

### Credit a confirmed payment

Payment is off by default. To offer 60 days of Pro for a single US$5 payment,
first configure a commercial PayPal payment link for that exact offer and
a private support channel for matching receipts. Set the Studio app repository
variable `VITE_STUDIO_PAYPAL_LINK` to the hosted `https://www.paypal.com/ncp/payment/…`
URL and republish the web client. Leave it unset to hide the offer. Never use
a personal transfer link. The operator tool does not contact PayPal, issue
charges or start a subscription.

For a one-time purchase, check the provider's dashboard for a completed payment
to the intended merchant. Compare the amount and currency with the offer and
confirm the recipient's Studio owner ID privately. A screenshot, an email
address or a pending order cannot establish eligibility. For PayPal, use the
completed capture's transaction ID consistently, including on a retry.

Use one POSIX operator account and process one receipt at a time. Keep inputs
and output outside Git, restrict access and avoid logging their contents.

1. Create a private request JSON file with these fields.
   - `membership` holds the complete latest deployed membership object, or
     `{}` on first use.
   - `owner` is the exact `u-` prefixed UUID from the recipient's plan.
   - `provider` is a stable lowercase slug, for example `paypal`. Changing it
     would create a separate receipt namespace.
   - `payment_id` is the stable transaction ID from the confirmed payment.
   - `beta_expires_at` is the account's beta expiry in Unix seconds or
     `null` when no trial remains. If the current plan source is `supporter`,
     its expiry already covers any shorter beta.
   - `days` is optional and defaults to 60.
2. From the repository root, redirect both streams to private paths.

   ```sh
   umask 077
   python3 deploy/railway-web/grant-supporter.py \
     < "$HOME/private/request.json" > "$HOME/private/next-membership.json"
   ```

3. After a successful exit, replace only `REMAKE_WEB_MEMBERSHIP` with the
   resulting object, redeploy, and check the recipient's plan. The tool
   adds the grant to the latest of now, the active supporter expiry and
   beta expiry. It preserves other entries.
4. If publication fails, retry the same request against the same private
   ledger. Back up `~/.local/state/remakelive-studio/supporters.sqlite3`
   securely. It records hashes of the provider receipt and owner plus grant
   dates and duration. Losing or splitting the ledger loses duplicate protection.

Run `bash deploy/railway-web/test-config.sh` and
`python3 deploy/railway-web/test-grant-supporter.py` from the repository root
to test with local fixtures. Both checks also run in hosted CI.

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

## Kick LIVE pilot

Use one replica. Leave `REMAKE_WEB_KICK_CLIENT_SECRET` unset to disable every Kick route (503).
Provision it via protected Railway variables on the dedicated web service. The
default public client ID identifies Studio's Kick app. Set `REMAKE_WEB_KICK_CLIENT_ID`
when using another app. Never copy the secret into Studio, public build variables,
shell arguments or a user's provider directory. Commissioning ignores Kick settings.

1. Register `https://<public-host>/v1/live/kick/callback` in Kick. The OAuth popup
   returns only to the production Studio opener at `https://remakelive.stream`.
   Allow channel read and event subscriptions. No chat writing, moderation or stream
   key access is requested.
2. After deploying, check `GET /v1/live/kick/feed`. It returns up to 25 public
   channels. It never subscribes to a listed channel. Enable webhooks in the
   developer app at `https://<public-host>/v1/live/kick/webhook`. Preserve the
   raw body and Kick headers. Keep request, response and query logging disabled.
3. In Studio web select Connections → Kick and authorize your own channel.
   After upgrading from the memory-only relay, authorize once. Webhook events for
   chat, follows, KICK gifts, channel reward redemptions and new, renewed or
   gifted subscriptions use the same stream. Reauthorize after upgrading to
   subscribe to the additional topics. No reward write permission is needed.
   A gift message stays on its gift. Redemptions carry a channel point cost
   and a distinct ID per status (pending, accepted, rejected). Never treat
   channel points as money or trigger actions on unapproved redemptions.
   Anonymous senders and gift recipient lists are excluded. Open Stage Alerts,
   choose an event, save, enable live forwarding and test the browser source off air. Keep
   Studio open while forwarding. One KICK gift produces one observation.
4. The server encrypts the Kick grant in Better Auth secondary storage under
   the account deletion namespace. The account and client are bound to the
   sealed record. Keep the Studio secret stable across restarts. Rotate it
   only with a plan to remove old links and ask users to reconnect. The
   encrypted record expires 30 days after the last save or token renewal.
   Idle workers retire after 15 minutes. Opening Kick restores the grant on
   demand and revalidates the broadcaster, scopes and webhook subscriptions.
5. Disconnect stops a stream. Signing out ends the Studio session. Neither
   unlinks the account. **Revoke Kick access** removes the stored grant and
   stops local delivery. Deleting the account also removes the link. Cleanup
   of owned subscriptions and tokens at Kick is best effort. Check developer
   settings after a crash. Interruptions do not replay missed chat, and replay
   suppression is process-local.

### Optional guest rooms

A private authorization never publishes the channel. Only enable a public guest
room after the broadcaster approves redistribution. Create or verify a dedicated
webhook subscription via the official Kick API with that broadcaster's ID.
Set `REMAKE_WEB_KICK_GUESTS` to a JSON array of exact grants, then redeploy.
Example with fictional identifiers:

```json
[{"channel":"creator","broadcaster":123,"subscriptions":{"chat-id":"chat.message.sent","follow-id":"channel.followed","gift-id":"kicks.gifted"}}]
```

Include only the approved subscriptions. All clients can read these rooms with
`POST /v1/live/kick` and `{"uniqueId":"creator"}`, including clients outside
Studio. A bad Studio bearer never downgrades to guest. Guest connections have
a separate process budget of four concurrent readers and 60 starts per minute.
Use upstream rate limits before opening to wider audiences. Remove the grant and
the upstream subscription when consent ends. For independent desktop fallback
use a separate Kick developer app pointing to the local receiver's HTTPS ingress.
An app has one webhook destination. Redirecting Studio's shared webhook to a
personal machine would interrupt other users.
