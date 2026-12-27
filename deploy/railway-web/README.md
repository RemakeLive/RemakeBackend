# Dedicated TikTools web service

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

Only `https://remakelive.github.io` is a permitted browser origin. The backend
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
