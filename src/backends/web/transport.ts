import WebSocket from "ws";
import { createHash } from "node:crypto";
import { MAX_HTTP_JSON_BYTES, MAX_ZIP_BYTES, normalizeOrigin } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";

export interface WebRequest {
  origin: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | FormData;
  signal?: AbortSignal;
  maxBytes?: number;
  /** Build-scoped resources must never resolve to a different URL, even on this origin. */
  rejectRedirects?: boolean;
}

export interface WebResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

type SocketRequest = Pick<WebRequest, "origin" | "path" | "headers" | "signal">;

export interface WebTransport {
  /** Custom transports may delegate bootstrap/handshake cookies to the session layer. */
  readonly managesCookies?: boolean;
  /** Implementations classify authentication, challenge and rate-limit failures. */
  request(request: WebRequest): Promise<WebResponse>;
  connect?(request: SocketRequest): WebSocket;
  close?(): void;
}

type Cookie = { name: string; value: string; path: string; expires: number };

/** In-memory updates to the browser Cookie header. Never widen the origin
 * based on Domain, or persist a server-issued cookie in the credential store. */
class CookieJar {
  private readonly entries = new Map<string, Cookie>();

  constructor(private readonly origin: string) {}

  capture(url: URL, values: string[]) {
    if (url.origin !== this.origin) return;
    const defaultPath = url.pathname.slice(0, url.pathname.lastIndexOf("/")) || "/";
    for (const line of values) {
      if (line.length > 4096) continue;
      const [pair, ...attrs] = line.split(";");
      const match = /^([!#$%&'*+.^_`|~\w-]+)=([\x21-\x7e]*)$/.exec(pair.trim());
      if (!match) continue;
      const [, name, value] = match;
      const attributes = new Map(attrs.map(attr => {
        const [key, ...rest] = attr.trim().split("=");
        return [key.toLowerCase(), rest.join("=").trim()];
      }));
      const domain = attributes.get("domain")?.replace(/^\./, "").toLowerCase();
      if (domain && url.hostname !== domain && !url.hostname.endsWith("." + domain)) continue;
      if (attributes.has("secure") && url.protocol !== "https:") continue;
      const requestedPath = attributes.get("path");
      const path = requestedPath?.startsWith("/") ? requestedPath : defaultPath;
      if (path.length > 4096) continue;
      const age = attributes.get("max-age");
      const expires = age && /^-?\d+$/.test(age) ? Date.now() + Number(age) * 1000 : Date.parse(attributes.get("expires") ?? "");
      const key = name + "\0" + path;
      this.entries.delete(key);
      this.entries.set(key, { name, value, path, expires });
      if (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value!);
    }
  }

  headers(url: URL, headers: Record<string, string> = {}): Record<string, string> {
    if (url.origin !== this.origin) {
      throw new OverleafMcpError("POLICY_DENIED", "Refusing to send session cookies outside the project origin.");
    }
    if (!this.entries.size) return headers;
    const key = Object.keys(headers).find(k => k.toLowerCase() === "cookie") ?? "Cookie";
    const pairs = new Map<string, string>();
    for (const pair of (headers[key] ?? "").split(";")) {
      const index = pair.indexOf("=");
      if (index > 0) pairs.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
    let size = 0;
    for (const [name, value] of pairs) size += name.length + value.length + 3;
    for (const { name, value, path, expires } of [...this.entries.values()].sort((a, b) => a.path.length - b.path.length)) {
      if (url.pathname !== path && !url.pathname.startsWith(path.endsWith("/") ? path : path + "/")) continue;
      const previous = pairs.get(name);
      const removed = previous === undefined ? 0 : name.length + previous.length + 3;
      if (expires <= Date.now()) {
        // Keep the tombstone so the original browser value cannot reappear.
        pairs.delete(name);
        size -= removed;
      } else if (size - removed + name.length + value.length + 3 <= 16_384) {
        pairs.set(name, value);
        size += name.length + value.length + 3 - removed;
      }
    }
    return { ...headers, [key]: [...pairs].map(([k, v]) => k + "=" + v).join("; ") };
  }
}

const sessions = new WeakMap<WebTransport, Map<string, CookieJar>>();

/** A transport can be shared across profiles. Partition by original credentials
 * as well as the full origin (scheme, host and port). */
export function cookieJar(transport: WebTransport, origin: string, headers?: Record<string, string>) {
  const seed = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "cookie")?.[1] ?? "";
  const key = origin + "/" + createHash("sha256").update(seed).digest("hex");
  const jars = sessions.get(transport) ?? new Map<string, CookieJar>();
  sessions.set(transport, jars);
  const jar = jars.get(key) ?? new CookieJar(origin);
  jars.delete(key);
  jars.set(key, jar);
  if (jars.size > 32) jars.delete(jars.keys().next().value!);
  return jar;
}

function lockedUrl(base: URL, path: string): URL {
  const url = URL.parse(path, base);
  if (!url || url.origin !== base.origin || url.username || url.password || url.protocol !== base.protocol) {
    throw new OverleafMcpError("POLICY_DENIED", "Refusing to send credentials outside the project origin.");
  }
  return url;
}

function challenge(): never {
  throw new OverleafMcpError("CHALLENGE_REQUIRED", "Overleaf requires browser verification.", {
    nextAction: "Complete the challenge in your browser and refresh the session using the auth command.",
  });
}

export function expired(): never {
  throw new OverleafMcpError("AUTH_EXPIRED", "Overleaf requires you to sign in again.", {
    nextAction: "Sign in with your browser, then run mcp-to-overleaf auth.",
  });
}

function tooLarge(): never {
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Overleaf response exceeded the byte limit.");
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (Number(response.headers.get("content-length")) > maxBytes) tooLarge();
  if (!response.body) return Buffer.alloc(0);
  // Count actual bytes after HTTP decompression, even if Content-Length is present.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) tooLarge();
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function isRateLimitReason(reason: unknown) {
  return reason === 429 || (typeof reason === "string" && /too[ _-]*many[ _-]*requests|rate[ _-]*limit/i.test(reason));
}

function checkResponse(status: number, body: Buffer): void {
  const prefix = body.toString("utf8", 0, 64 * 1024);
  if (/^\s*</.test(prefix)) {
    // Passive bot detection can inject a challenge-platform script into a valid dashboard.
    const interstitial =
      /<title>\s*(?:Just a moment|Attention Required!\s*\|\s*Cloudflare)|_cf_chl_opt|cf-chl-|cf-browser-verification/i;
    const challengePath = /\/cdn-cgi\/challenge-platform\//i.test(prefix);
    if (interstitial.test(prefix) || (challengePath && !/ol-csrftoken/i.test(prefix))) challenge();
  }
  if (status === 401) expired();
  if (status === 429 || (status === 403 && isRateLimitReason(prefix))) {
    throw new OverleafMcpError("RATE_LIMITED", "Overleaf rate limit reached.", { retryable: true });
  }
  if (status === 403) throw new OverleafMcpError("ACCESS_DENIED", "Overleaf refused access.");
  if (status >= 500) {
    throw new OverleafMcpError("NETWORK_ERROR", "Overleaf service failed.", { details: { status } });
  }
}

export class NativeWebTransport implements WebTransport {
  readonly managesCookies = true;
  private readonly sockets = new Set<WebSocket>();

  constructor(private readonly timeoutMs = 180_000) {}

  close() {
    sessions.delete(this);
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
  }

  async request(request: WebRequest): Promise<WebResponse> {
    const { headers, body, maxBytes = MAX_HTTP_JSON_BYTES } = request;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_ZIP_BYTES) {
      throw new OverleafMcpError("INVALID_ARGS", "Invalid response byte limit.");
    }
    const method = request.method?.toUpperCase() ?? "GET";
    let url = lockedUrl(new URL(normalizeOrigin(request.origin)), request.path);
    const cookies = cookieJar(this, url.origin, headers);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    try {
      for (let hop = 0; ; hop++) {
        signal.throwIfAborted();
        const response = await fetch(url, {
          method,
          headers: cookies.headers(url, headers),
          signal,
          redirect: "manual",
          body: Buffer.isBuffer(body) ? new Uint8Array(body) : body,
        });
        const { status } = response;
        try {
          cookies.capture(url, response.headers.getSetCookie());
          if (response.headers.get("cf-mitigated")?.toLowerCase() === "challenge") challenge();
          if (status >= 300 && status < 400) {
            const location = response.headers.get("location");
            if (!location) throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Redirect has no location.");
            url = lockedUrl(url, location);
            if (/^\/login(?:\/|$)/i.test(url.pathname)) expired();
            if (request.rejectRedirects || hop >= 5 || (method !== "GET" && method !== "HEAD")) {
              throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected Overleaf redirect.");
            }
            continue;
          }
          const bytes = await readBody(response, maxBytes);
          checkResponse(status, bytes);
          return { status, headers: response.headers, body: bytes };
        } finally {
          // This also terminates a chunked response on an early failure or redirect.
          await response.body?.cancel().catch(() => {});
        }
      }
    } catch (error) {
      if (request.signal?.aborted) throw new OverleafMcpError("CANCELLED", "Overleaf request cancelled.");
      if (timeout.aborted) throw new OverleafMcpError("TIMEOUT", "Overleaf request timed out.");
      if (error instanceof OverleafMcpError) throw error;
      // Native errors can contain request URLs, headers, or response excerpts.
      throw new OverleafMcpError("NETWORK_ERROR", "Unable to reach Overleaf.");
    }
  }

  connect(request: SocketRequest): WebSocket {
    const origin = normalizeOrigin(request.origin);
    const url = lockedUrl(new URL(origin), request.path);
    const headers = cookieJar(this, origin, request.headers).headers(url, request.headers);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (request.signal?.aborted) throw new OverleafMcpError("CANCELLED", "WebSocket connection cancelled.");
    try {
      const socket = new WebSocket(url, {
        origin,
        headers,
        followRedirects: false,
        handshakeTimeout: this.timeoutMs,
        maxPayload: MAX_HTTP_JSON_BYTES,
        perMessageDeflate: false,
      });
      const abort = () => socket.terminate();
      request.signal?.addEventListener("abort", abort, { once: true });
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
        request.signal?.removeEventListener("abort", abort);
      });
      return socket;
    } catch {
      throw new OverleafMcpError("NETWORK_ERROR", "Unable to open Overleaf WebSocket.");
    }
  }
}
