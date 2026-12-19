import type { StoredCredential, WebAuthState } from "../../overleaf/types.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { cookieJar, expired, type WebTransport } from "./transport.js";

/** Internal bootstrap material. Never return the dashboard or CSRF token to a tool. */
export interface WebSession {
  csrfToken: string;
  userId?: string;
  email?: string;
  projectBlobs: { json: string; named: boolean }[];
}

export function webAuthState(error: unknown): WebAuthState {
  if (error instanceof OverleafMcpError) {
    switch (error.code) {
      case "AUTH_REQUIRED":
        return "unconfigured";
      case "AUTH_EXPIRED":
        return "expired";
      case "CHALLENGE_REQUIRED":
        return "challenge";
      case "ACCESS_DENIED":
        return "denied";
    }
  }
  return "unavailable";
}

export function sessionHeaders(credential: StoredCredential): Record<string, string> {
  if (credential.mode !== "web" || !credential.cookie?.trim()) {
    throw new OverleafMcpError("AUTH_REQUIRED", "A web session is required.", {
      nextAction: "Run mcp-to-overleaf auth --mode web.",
    });
  }
  const headers: Record<string, string> = { Cookie: credential.cookie };
  if (credential.userAgent) headers["User-Agent"] = credential.userAgent;
  return headers;
}

/** Native transport also sees redirects. Supply the same cookie handling
 * around dashboard and socket handshakes for injected transports. */
export function sessionHandshake(transport: WebTransport, credential: StoredCredential) {
  const headers = sessionHeaders(credential);
  const origin = new URL(credential.origin).origin;
  const cookies = transport.managesCookies ? undefined : cookieJar(transport, origin, headers);
  return {
    headers: (path: string) => cookies?.headers(new URL(path, origin), headers) ?? headers,
    capture: (path: string, fields: Headers) => cookies?.capture(new URL(path, origin), fields.getSetCookie()),
  };
}

const entities: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

function decodeAttribute(raw: string): string {
  return raw.replace(/&(amp|quot|apos|lt|gt|#\d{1,7}|#x[\da-f]{1,6});/gi, (match, entity: string) => {
    if (entity[0] !== "#") return entities[entity.toLowerCase()];
    const value = Number.parseInt(entity.slice(1).replace(/^x/i, "0x"));
    return value <= 0x10ffff ? String.fromCodePoint(value) : match;
  });
}

/** Parse only attributes of selected bootstrap elements, never evaluate script contents. */
function attributes(raw: string): Map<string, string> {
  const result = new Map<string, string>();
  const pairs = /\s(name|content|value|type|action|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/gi;
  for (const [, name, double, single, unquoted] of raw.matchAll(pairs)) {
    result.set(name.toLowerCase(), decodeAttribute(double ?? single ?? unquoted));
  }
  return result;
}

function parseDashboard(html: string) {
  const fields = new Map<string, string>();
  const projectBlobs: WebSession["projectBlobs"] = [];
  const tags = /<!--|<(meta|input|form|script)\b([^<>]*)>/gi;
  const scriptEnd = /<\/script\s*>/gi;
  let match;
  while ((match = tags.exec(html))) {
    if (match[0] === "<!--") {
      const end = html.indexOf("-->", tags.lastIndex);
      if (end === -1) break;
      tags.lastIndex = end + 3;
      continue;
    }
    const tag = match[1].toLowerCase();
    const attrs = attributes(match[2]);
    if (tag === "script") {
      // Skip the entire script even if its contents look like bootstrap HTML.
      scriptEnd.lastIndex = tags.lastIndex;
      const end = scriptEnd.exec(html);
      if (!end) break;
      const named = /^(?:ol-)?(?:prefetchedProjectsBlob|projects)$/i.test(attrs.get("id") ?? "");
      if (named || attrs.get("type") === "application/json") {
        projectBlobs.push({ json: html.slice(tags.lastIndex, end.index), named });
      }
      tags.lastIndex = scriptEnd.lastIndex;
      continue;
    }
    if (tag === "form" && /(?:^|\/)login(?:[/?#]|$)/i.test(attrs.get("action") ?? "")) expired();
    const name = attrs.get("name")?.toLowerCase();
    const value = attrs.get("content") ?? attrs.get("value");
    if (name && value) fields.set(name, value);
  }
  const blob = fields.get("ol-prefetchedprojectsblob");
  if (blob) projectBlobs.unshift({ json: blob, named: true });
  return { fields, projectBlobs };
}

export async function verifyWebSession(
  transport: WebTransport,
  credential: StoredCredential,
  signal?: AbortSignal,
): Promise<WebSession> {
  const handshake = sessionHandshake(transport, credential);
  const response = await transport.request({
    origin: credential.origin,
    path: "/project",
    method: "GET",
    headers: handshake.headers("/project"),
    signal,
  });
  handshake.capture("/project", response.headers);
  const { fields, projectBlobs } = parseDashboard(response.body.toString("utf8"));
  const csrfToken = fields.get("ol-csrftoken") ?? fields.get("_csrf") ?? fields.get("csrftoken");
  if (response.status !== 200 || !csrfToken?.trim() || /[\r\n\0]/.test(csrfToken)) {
    throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unrecognized Overleaf dashboard or missing CSRF token.");
  }
  let email =
    fields.get("ol-usersemail") ?? fields.get("ol-useremail") ?? fields.get("ol-user_email") ?? fields.get("ol-email");
  let userId = fields.get("ol-user_id") ?? fields.get("ol-userid");
  const blob = fields.get("ol-user");
  if (blob) {
    try {
      const user = JSON.parse(blob);
      if (typeof user?.email === "string") email ??= user.email;
      const id = user?._id ?? user?.id;
      if (typeof id === "string") userId ??= id;
    } catch {
      /* Older dashboard versions can omit JSON identity metadata. */
    }
  }
  if (userId && /^(?:null|false|undefined)$/i.test(userId)) expired();
  return { csrfToken, email, userId, projectBlobs };
}
