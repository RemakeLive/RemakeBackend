const UPSTREAM = "https://remakebackend-test-testing.up.railway.app";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname !== "api-test.remakelive.stream") return new Response("Not found", { status: 404 });
    if (url.pathname !== "/healthz" && !url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404 });
    if (!["GET", "POST", "PUT", "DELETE"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
    if (["origin", "cookie", "referer"].some(k => request.headers.has(k)) ||
        [...request.headers.keys()].some(k => k.startsWith("sec-fetch-"))) return new Response("Forbidden", { status: 403 });
    const headers = new Headers();
    for (const k of ["authorization", "content-type", "accept"]) {
      if (request.headers.has(k)) headers.set(k, request.headers.get(k));
    }
    const target = new URL(url.pathname + url.search, UPSTREAM);
    try {
      const res = await fetch(target, { method: request.method, headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body, redirect: "manual" });
      if (res.status >= 300 && res.status < 400) return new Response("Unexpected upstream redirect", { status: 502 });
      const out = new Headers(res.headers);
      out.set("cache-control", "no-store");
      out.delete("set-cookie");
      return new Response(res.body, { status: res.status, headers: out });
    } catch {
      return new Response("Upstream unavailable", { status: 502, headers: { "cache-control": "no-store" } });
    }
  }
};
