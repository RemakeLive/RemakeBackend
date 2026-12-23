import { Hono } from "hono";
import { withTimeout } from "./timeout";

export interface AppDeps {
  ready: () => Promise<boolean>;
}

type ErrorKind =
  | { code: "notFound"; status: 404; messageKey: "api.notFound"; retryable: false }
  | { code: "temporaryFailure"; status: 503; messageKey: "api.temporaryFailure"; retryable: true };

const NOT_FOUND: ErrorKind = {
  code: "notFound",
  status: 404,
  messageKey: "api.notFound",
  retryable: false,
};

const TEMPORARY_FAILURE: ErrorKind = {
  code: "temporaryFailure",
  status: 503,
  messageKey: "api.temporaryFailure",
  retryable: true,
};

/**
 * Error envelope matches crates/cloud-api/src/api_error.rs: every failed v3
 * response carries {code, requestId, messageKey, retryable} and echoes the
 * generated id in x-request-id. Client-supplied ids are ignored.
 */
export function createApp(deps: AppDeps) {
  const app = new Hono<{ Variables: { requestId: string } }>();

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    await next();
  });

  app.get("/health/live", (c) => c.body(null, 200));

  app.get("/health/ready", async (c) => {
    const ok = (await withTimeout(deps.ready(), 3000)) === true;
    return c.body(null, ok ? 200 : 503);
  });

  app.notFound((c) =>
    c.json(
      {
        code: NOT_FOUND.code,
        requestId: c.get("requestId"),
        messageKey: NOT_FOUND.messageKey,
        retryable: NOT_FOUND.retryable,
      },
      NOT_FOUND.status,
    ),
  );

  app.onError((_err, c) =>
    c.json(
      {
        code: TEMPORARY_FAILURE.code,
        requestId: c.get("requestId"),
        messageKey: TEMPORARY_FAILURE.messageKey,
        retryable: TEMPORARY_FAILURE.retryable,
      },
      TEMPORARY_FAILURE.status,
    ),
  );

  return app;
}

export type App = ReturnType<typeof createApp>;
