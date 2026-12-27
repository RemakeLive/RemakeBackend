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
and HTTPS scheme to the loopback server. The registration endpoint remains
disabled. Provision approved users through the hosted operator CLI described
in [modes](../../minimal/modes.md).

## Commissioning before first use

1. Optionally set a random one-time `REMAKE_WEB_CHECK_PASSWORD` as a secret
   before the first deployment. The server will create a disposable store
   outside the volume and provision `web-check@example.test` only in this
   container. A pre-existing persistent store blocks commissioning mode.
2. Verify `/healthz`, allowed and denied preflights, same-tab login, preference
   persistence across reload and logout from Pages. Avoid request logging.
3. Remove the temporary variable and redeploy. Verify the persistent service
   is healthy and the former test account cannot sign in. Never enroll real
   users or upload personal content in commissioning mode.
