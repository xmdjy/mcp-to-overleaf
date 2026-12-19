import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeWebTransport } from "../src/backends/web/transport.js";
import { verifyWebSession, webAuthState } from "../src/backends/web/session.js";
import { listProjects } from "../src/backends/web/projects.js";
import { RealtimeConnection } from "../src/backends/web/realtime/connection.js";
import { MockWebTransport } from "./fixtures/web.js";

// Exercise NativeWebTransport's actual upgrade arguments without a listener.
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return { default: class extends EventEmitter {
    constructor(readonly url: URL, readonly options: object) { super(); }
    terminate() { this.emit("close"); }
  } };
});

const origin = "https://ce.example.org";
const credential = {
  origin,
  mode: "web" as const,
  profile: "research",
  cookie: "overleaf.sid=fake; GCLB=lb",
  userAgent: "Test browser",
};
const dashboard = `
  <meta content='proof&#x2b;abc' name="ol-csrfToken">
  <meta name="ol-user" data-type="json" content="{&quot;_id&quot;:&quot;abc&quot;,&quot;email&quot;:&quot;user@example.org&quot;}">
`;

function wire(...responses: Response[]) {
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    calls.push(new Request(input, init));
    const response = responses.shift();
    if (!response) throw new Error("Unexpected extra request");
    return response;
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe("session cookies", () => {
  it("forwards the native handshake's sticky cookie only on the matching WebSocket path", async () => {
    const transport = new NativeWebTransport();
    const headers = new Headers();
    headers.append("Set-Cookie", "GCLB=new; Path=/; Secure; HttpOnly");
    headers.append("Set-Cookie", "affinity=a; Path=/socket.io/1; Secure");
    headers.append("Set-Cookie", "secret=other; Path=/private");
    wire(new Response("sid:30:30:websocket", { headers }));
    const req = { origin, headers: { Cookie: credential.cookie } };
    await transport.request({ ...req, path: "/socket.io/1/" });
    expect(transport.connect({ ...req, path: "/socket.io/1/websocket/sid" })).toMatchObject({
      options: { followRedirects: false, origin, headers: { Cookie: "overleaf.sid=fake; GCLB=new; affinity=a" } },
    });
    expect(transport.connect({ ...req, path: "/socket.io/10" })).toMatchObject({
      options: { headers: { Cookie: "overleaf.sid=fake; GCLB=new" } },
    });
    expect(() => transport.connect({ ...req, path: "//ce.example.org:8443/socket.io/1" }))
      .toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
    transport.close();
  });

  it("updates sticky cookies from the dashboard and handshake before opening each socket", async () => {
    const transport = new MockWebTransport();
    const request = transport.request.bind(transport);
    let index = 0;
    transport.request = async input => {
      const response = await request(input);
      if (input.path === "/project") {
        response.headers.append("Set-Cookie", "GCLB=dashboard; Path=/; Secure; HttpOnly");
        response.headers.append("Set-Cookie", "dashboardOnly=private; Path=/project");
      } else {
        response.headers.append("Set-Cookie", "GCLB=socket" + ++index + "; Secure; Path=/");
        response.headers.append("Set-Cookie", "route=id==; Path=/socket.io");
        response.headers.append("Set-Cookie", "other=secret; Domain=foreign.invalid; Path=/");
      }
      return response;
    };
    await verifyWebSession(transport, credential);
    for (let i = 1; i <= 2; i++) {
      const conn = await RealtimeConnection.connect(transport, credential, transport.projectId, AbortSignal.timeout(1000));
      await conn.joinProject();
      conn.close();
      expect(transport.sockets.at(-1)?.headers?.Cookie).toBe("overleaf.sid=fake; GCLB=socket" + i + "; route=id==");
    }
    expect(transport.requests[1].headers?.Cookie).toBe("overleaf.sid=fake; GCLB=dashboard");
    expect(transport.requests[2].headers?.Cookie).toBe("overleaf.sid=fake; GCLB=socket1; route=id==");
    expect(credential.cookie).toBe("overleaf.sid=fake; GCLB=lb");
  });

  it("keeps redirect cookies within the original origin, port and session, honoring deletion and expiry", async () => {
    const transport = new NativeWebTransport();
    const response = (values: string[]) => new Response("", { headers: values.map(v => ["Set-Cookie", v]) });
    const calls = wire(
      new Response(null, { status: 307, headers: { location: "/next", "Set-Cookie": "GCLB=fresh; Path=/" } }),
      response(["route=one; Path=/", "bad=secret; Domain=evil.test; Path=/"]),
      new Response(""), new Response(""),
      response(["route=; Max-Age=0; Path=/", "GCLB=expired; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/"]),
      new Response(""),
    );
    const req = { origin, path: "/project", headers: { Cookie: credential.cookie } };
    await transport.request(req);
    await transport.request({ ...req, origin: origin + ":8443" });
    await transport.request({ ...req, headers: { Cookie: "overleaf.sid=other" } });
    await transport.request(req);
    await transport.request(req);
    expect(calls.map(c => c.headers.get("cookie"))).toEqual([
      credential.cookie, "overleaf.sid=fake; GCLB=fresh", credential.cookie, "overleaf.sid=other",
      "overleaf.sid=fake; GCLB=fresh; route=one", "overleaf.sid=fake",
    ]);
  });

  it("bounds cookie accumulation and rejects oversized cookie values", async () => {
    const transport = new NativeWebTransport();
    const headers = new Headers();
    headers.append("Set-Cookie", "oversized=" + "x".repeat(4200));
    for (let i = 0; i < 128; i++) headers.append("Set-Cookie", "sticky" + i + "=" + "x".repeat(512));
    const calls = wire(new Response("", { headers }), new Response(""));
    const req = { origin, path: "/project", headers: { Cookie: credential.cookie } };
    await transport.request(req);
    await transport.request(req);
    const cookie = calls[1].headers.get("Cookie")!;
    expect(cookie).toContain("overleaf.sid=fake");
    expect(cookie).toContain("sticky");
    expect(cookie).not.toContain("oversized");
    expect(cookie.length).toBeLessThanOrEqual(16384);
  });
});

describe("origin-locked web transport", () => {
  const transport = new NativeWebTransport();
  it("withholds cookies from a cross-origin redirect, even on a different port", async () => {
    const calls = wire(Response.redirect("https://ce.example.org:8443/pickup", 307));
    await expect(verifyWebSession(transport, credential)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(calls).toHaveLength(1);
    expect(calls[0].redirect).toBe("manual");
    expect(calls[0].headers.get("Cookie")).toBe(credential.cookie);
  });

  it("rejects foreign initial HTTP and WS targets before connection", async () => {
    const calls = wire();
    const request = { origin, path: "//foreign.invalid/socket.io", headers: { Cookie: credential.cookie } };
    await expect(transport.request(request)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(() => transport.connect(request)).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
    expect(calls).toHaveLength(0);
  });

  it("follows same-origin reads but does not replay a redirected POST", async () => {
    const redirect = () => new Response(null, { status: 307, headers: { location: "/next" } });
    const calls = wire(redirect(), new Response("ok"), redirect());
    const request = { origin, path: "/project" };
    const result = await transport.request(request);
    expect(result.body.toString()).toBe("ok");
    expect(calls[1].url).toBe(origin + "/next");
    await expect(transport.request({ ...request, method: "POST" })).rejects.toMatchObject({
      code: "PROTOCOL_UNSUPPORTED",
    });
    expect(calls).toHaveLength(3);
  });

  it.each([
    [302, { location: "/login?next=/project" }, "", "AUTH_EXPIRED", "expired"],
    [401, {}, "", "AUTH_EXPIRED", "expired"],
    [403, {}, "", "ACCESS_DENIED", "denied"],
    [403, {}, '{"error":"TooManyRequests"}', "RATE_LIMITED", "unavailable"],
    [429, {}, "", "RATE_LIMITED", "unavailable"],
    [403, { "cf-mitigated": "challenge" }, "", "CHALLENGE_REQUIRED", "challenge"],
    [200, {}, "<html><title>Just a moment...</title></html>", "CHALLENGE_REQUIRED", "challenge"],
    [403, {}, "<script>window._cf_chl_opt = {};</script>", "CHALLENGE_REQUIRED", "challenge"],
    [
      403,
      {},
      '<form id="challenge-form" action="/cdn-cgi/challenge-platform/"></form>',
      "CHALLENGE_REQUIRED",
      "challenge",
    ],
    [503, {}, "<title>Attention Required! | Cloudflare</title>", "CHALLENGE_REQUIRED", "challenge"],
  ] as const)("classifies %s %j %s", async (status, headers, body, code, state) => {
    const calls = wire(new Response(body, { status, headers }));
    const err = await verifyWebSession(transport, credential).catch(error => error);
    expect(err).toMatchObject({ code });
    expect(webAuthState(err)).toBe(state);
    expect(calls).toHaveLength(1);
  });

  it("cancels an open chunked response as soon as its decoded byte limit is exceeded", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("abc"));
        controller.enqueue(Buffer.from("哈"));
      },
      cancel() {
        cancelled = true;
      },
    });
    wire(new Response(stream));
    await expect(transport.request({ origin, path: "/log", maxBytes: 5 })).rejects.toMatchObject({
      code: "OUTPUT_LIMIT_EXCEEDED",
    });
    expect(cancelled).toBe(true);
  });

  it("rejects excessive declared size and allows the exact limit", async () => {
    wire(new Response("", { headers: { "content-length": "1000" } }), new Response("abc"));
    const request = { origin, path: "/log", maxBytes: 3 };
    await expect(transport.request(request)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
    expect((await transport.request(request)).body.toString()).toBe("abc");
  });

  it("distinguishes cancellation, timeout and transport failure without reflecting errors", async () => {
    vi.stubGlobal(
      "fetch",
      (_url: URL, { signal }: RequestInit) =>
        new Promise((_, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason));
        }),
    );
    const request = { origin, path: "/project" };
    await expect(new NativeWebTransport(5).request(request)).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(transport.request({ ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: "CANCELLED",
    });
    vi.stubGlobal("fetch", async () => {
      throw new Error(credential.cookie);
    });
    const err = await transport.request(request).catch(error => error);
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.message).not.toContain("fake");
  });
});

describe("session bootstrap", () => {
  const transport = new NativeWebTransport();
  it("extracts identity from ol-user, decodes entities and reuses the browser agent", async () => {
    const calls = wire(new Response(dashboard));
    await expect(verifyWebSession(transport, credential)).resolves.toMatchObject({
      csrfToken: "proof+abc",
      email: "user@example.org",
      userId: "abc",
    });
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe(origin + "/project");
    expect(calls[0].headers.get("User-Agent")).toBe("Test browser");
  });

  it("supports hidden inputs and separate user ID and email tags", async () => {
    wire(
      new Response(`<input value='CE_token' type='hidden' name='_csrf'>
      <meta name='ol-user_id' content='abc'><meta name='ol-userEmail' content='ce@example.org'>`),
    );
    await expect(verifyWebSession(transport, credential)).resolves.toMatchObject({
      csrfToken: "CE_token",
      userId: "abc",
      email: "ce@example.org",
    });
  });

  it("reads ol-usersEmail and ignores tags inside JS strings and comments", async () => {
    wire(
      new Response(`<meta name="ol-csrfToken" content="csrf"><meta name="ol-usersEmail" content="user@example.org">
      <!-- <meta name="ol-userEmail" content="old@example.org"> -->
      <script>const template = '<form action="/login"></form>';</script>`),
    );
    await expect(verifyWebSession(transport, credential)).resolves.toMatchObject({ email: "user@example.org" });
  });

  it("accepts a signed-in dashboard that includes a passive Cloudflare JS detection script", async () => {
    wire(new Response(dashboard + '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'));
    await expect(verifyWebSession(transport, credential)).resolves.toMatchObject({ email: "user@example.org" });
  });

  it("rejects explicitly anonymous pages even when they contain a CSRF token", async () => {
    wire(new Response('<meta name="ol-user_id" content="null"><meta name="ol-csrfToken" content="csrf">'));
    await expect(verifyWebSession(transport, credential)).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
  });

  it("distinguishes missing credentials, login forms with CSRF and unknown dashboards", async () => {
    const calls = wire(
      new Response(`<form action="/login"><input name="_csrf" value="x"></form>`),
      new Response("<html>unknown</html>"),
    );
    await expect(verifyWebSession(transport, { ...credential, cookie: undefined })).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(verifyWebSession(transport, credential)).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
    await expect(verifyWebSession(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
    expect(calls).toHaveLength(2);
  });
});

describe("project discovery", () => {
  const transport = new NativeWebTransport();
  const first = {
    id: "123456789012345678901234",
    name: "Draft",
    owner: { firstName: "Ada", lastName: "Lovelace", tokens: ["secret"] },
    lastUpdated: "2026-01-01",
    accessLevel: "owner",
    archived: false,
    trashed: false,
    tokens: { read: "secret" },
    source: "owner",
  };
  const second = { _id: "567890123456789012345678", name: "Final" };
  const page = (project: object) => Response.json({ totalSize: 2, projects: [project] });
  it("uses the last ID cursor and passes only allowlisted metadata, including nested owner data", async () => {
    const calls = wire(new Response(dashboard), page(first), page(second));
    expect(await listProjects(transport, credential)).toEqual([
      {
        projectId: first.id,
        name: "Draft",
        owner: "Ada Lovelace",
        accessLevel: "owner",
        lastUpdated: "2026-01-01",
        archived: false,
        trashed: false,
      },
      { projectId: second._id, name: "Final" },
    ]);
    for (const call of calls.slice(1)) {
      expect(call.method).toBe("POST");
      expect(call.url).toBe(origin + "/api/project");
      expect(call.headers.get("Cookie")).toBe(credential.cookie);
      expect(call.headers.get("X-CSRF-Token")).toBe("proof+abc");
      expect(call.headers.get("Content-Type")).toMatch(/application\/json/);
    }
    expect(await calls[1].json()).toEqual({ page: { size: expect.any(Number) } });
    expect(await calls[2].json()).toMatchObject({ page: { lastId: first.id } });
  });

  it("applies limits after filtering across pages", async () => {
    wire(new Response(dashboard), page(first), page(second));
    await expect(listProjects(transport, credential, { limit: 1, query: "FINAL" })).resolves.toEqual([
      { projectId: second._id, name: "Final" },
    ]);
  });

  it("keeps ID-based capability checks distinct from project title searches", async () => {
    wire(new Response(dashboard), page({ ...first, name: "Copy of " + second._id }), page(second));
    await expect(listProjects(transport, credential, { limit: 1, query: second._id })).resolves.toEqual([
      { projectId: second._id, name: "Final" },
    ]);
  });

  it("rejects stalled pagination instead of looping or reporting partial success", async () => {
    const calls = wire(new Response(dashboard), page(first), page(first));
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
    expect(calls).toHaveLength(3);
  });

  const blob = JSON.stringify({ projects: [second], totalSize: 1 });
  it.each([
    `<meta data-type="json" name="ol-prefetchedProjectsBlob" content="${blob.replaceAll('"', "&quot;")}">`,
    `<script type="application/json" id="projects">${blob}</script>`,
  ])("falls back to dashboard metadata on a missing API", async html => {
    wire(new Response(dashboard + html), new Response(null, { status: 404 }));
    await expect(listProjects(transport, credential)).resolves.toEqual([{ projectId: second._id, name: "Final" }]);
  });

  it("distinguishes a valid empty list from unknown HTML and malformed records", async () => {
    wire(
      new Response(dashboard),
      Response.json({ projects: [] }),
      new Response(dashboard + '<script type="application/json">[]</script>'),
      new Response("<html>unknown</html>"),
      new Response(dashboard),
      Response.json({ projects: [{ name: "missing ID" }] }),
    );
    await expect(listProjects(transport, credential)).resolves.toEqual([]);
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
  });

  it("never masks failed authorization with prefetched data", async () => {
    wire(
      new Response(dashboard + `<meta name="ol-prefetchedProjectsBlob" content='${blob}'>`),
      new Response(null, { status: 403 }),
    );
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("ignores commented-out dashboard JSON and refuses incomplete dashboard pages", async () => {
    wire(
      new Response(dashboard + `<!-- <script type="application/json">${blob}</script> -->`),
      new Response("not JSON"),
      new Response(
        dashboard + `<script type="application/json">${JSON.stringify({ projects: [second], totalSize: 2 })}</script>`,
      ),
      new Response("not JSON"),
    );
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
    await expect(listProjects(transport, credential)).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
  });
});
