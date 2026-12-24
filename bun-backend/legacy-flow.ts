import { expect } from "bun:test";
export async function legacyFlow(
  origin: string,
  owner: string,
  other: string,
  send: (request: Request) => Response | Promise<Response>,
) {
  const base = origin + "/api/v1/sync";
  const path = "/collections/plugin-selections/acme.plugin";
  const value = {
    schemaVersion: 1,
    pluginId: "acme.plugin",
    version: "1.0.0",
    enabled: true,
  };
  const request = (
    route: string,
    cookie = owner,
    method = "GET",
    tag?: string,
    v?: unknown,
  ) =>
    send(
      new Request(base + route, {
        method,
        headers: {
          origin,
          cookie,
          "content-type": "application/json",
          ...(tag ? { [tag === "*" ? "if-none-match" : "if-match"]: tag } : {}),
        },
        body: JSON.stringify(v),
      }),
    );
  expect((await request(path, owner, "PUT", undefined, value)).status).toBe(
    428,
  );
  expect(
    (
      await request(path, owner, "PUT", "*", {
        ...value,
        token: "must-not-sync",
      })
    ).status,
  ).toBe(400);
  const r = await request(path, owner, "PUT", "*", value);
  expect(r.status).toBe(201);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const update = () =>
    request(path, owner, "PUT", r.headers.get("etag")!, {
      ...value,
      version: "1.1.0",
    });
  expect(
    (await Promise.all([update(), update()])).map((x) => x.status).sort(),
  ).toEqual([200, 409]);
  expect((await request(path, owner, "PUT", "*", value)).status).toBe(409);
  expect((await request(path, owner, "DELETE", '"1"')).status).toBe(409);
  expect((await request(path, owner, "DELETE", '"2"')).status).toBe(200);
  expect((await request(path, owner, "PUT", "*", value)).status).toBe(409);
  expect((await request("/export", "")).status).toBe(401);
  const response = await request("/export");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    schemaVersion: 1,
    cursor: 3,
    records: [{ deleted: true, value: null }],
  });
  expect(await (await request("/export", other)).json()).toEqual({
    schemaVersion: 1,
    cursor: 0,
    records: [],
  });
  expect(await (await request("/head")).json()).toEqual({ cursor: 3 });
  expect(
    await (await request("/collections/plugin-selections")).json(),
  ).toMatchObject({ records: [{ deleted: true }], nextAfter: null });
  expect(await (await request("/changes?cursor=1")).json()).toMatchObject({
    changes: [{ revision: 2 }, { revision: 3 }],
    cursor: 3,
    has_more: false,
  });
}
