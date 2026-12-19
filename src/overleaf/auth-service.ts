import type { Config } from "../config.js";
import { verifyWebSession } from "../backends/web/session.js";
import type { WebTransport } from "../backends/web/transport.js";
import { parseWebAuthInput, type CredentialStore } from "./credentials.js";
import { OverleafMcpError } from "./errors.js";
import { normalizeOrigin, validateProfile } from "./identity.js";
import type { CredentialRef, StoredCredential } from "./types.js";

interface AuthInput {
  mode: CredentialRef["mode"];
  profile?: string;
  baseUrl?: string;
  projectOrigin?: string;
  cookieName?: string;
  readSecret: () => Promise<string>;
  publicFields?: (string | undefined)[];
}

// Resolve the account before any network or storage operation. This lets the
// caller check a proposed binding while keeping the secret out of the result.
export async function prepareAuth(config: Config, input: AuthInput) {
  const { mode, cookieName, projectOrigin } = input;
  const profile = validateProfile(input.profile ?? config.defaultProfile);
  const explicit = input.baseUrl === undefined ? undefined : normalizeOrigin(input.baseUrl);
  if (mode === "git" && cookieName !== undefined) {
    throw new OverleafMcpError("INVALID_ARGS", "A cookie name is only available in Web mode.");
  }
  const raw = (await input.readSecret()).trim();
  if (mode === "git" && (!raw || /[\s\x00-\x1f\x7f]/.test(raw))) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected a single Git token.");
  }
  const parsed = mode === "web" ? parseWebAuthInput(raw, { cookieName }) : undefined;
  const origin = explicit ?? projectOrigin ?? parsed?.origin ?? config.baseUrl;
  if ((parsed?.origin && parsed.origin !== origin) || (projectOrigin && projectOrigin !== origin)) {
    throw new OverleafMcpError("POLICY_DENIED", "The pasted URL, project and base URL must use the same origin.");
  }
  if (config.allowedOriginsExplicit && !config.allowedOrigins.includes(origin)) {
    throw new OverleafMcpError("POLICY_DENIED", "This origin is outside OVERLEAF_MCP_ALLOWED_ORIGINS.");
  }

  // A client may accidentally put the same secret in a public label too.
  // Short routing flags (e.g. "1") should only match a whole field.
  const secrets = [raw];
  if (parsed) {
    secrets.push(parsed.cookie);
    for (const pair of parsed.cookie.split("; ")) secrets.push(pair.slice(pair.indexOf("=") + 1));
    if (parsed.userAgent) secrets.push(parsed.userAgent);
  }
  function reflectsSecret(field: string) {
    return secrets.some(value => value === field || (value.length >= 8 && field.includes(value)));
  }
  if ([origin, profile, ...(input.publicFields ?? [])].some(field => field && reflectsSecret(field))) {
    throw new OverleafMcpError("INVALID_ARGS", "Keep sign-in data separate from public account and project fields.");
  }

  const ref = { mode, profile, origin };
  async function save(store: CredentialStore, transport: WebTransport, signal?: AbortSignal) {
    const credential: StoredCredential = { ...ref };
    if (parsed) {
      credential.cookie = parsed.cookie;
      credential.userAgent = parsed.userAgent;
      const { email, csrfToken } = await verifyWebSession(transport, credential, signal);
      // A dashboard is untrusted. Never persist a reflected session as public metadata.
      if (email && email.length <= 254 && /^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+$/.test(email) &&
          !email.includes(csrfToken) && !secrets.some(value => email.includes(value))) {
        credential.accountEmail = email;
      }
    } else {
      credential.token = raw;
    }
    signal?.throwIfAborted();
    await store.set(credential, { cookieName });
    // Mirror loadConfig's profile-derived origins in a running MCP server.
    if (!config.allowedOriginsExplicit && !config.allowedOrigins.includes(origin)) config.allowedOrigins.push(origin);
    const saved = (await store.list()).find(p => p.mode === mode && p.profile === profile && p.origin === origin);
    if (!saved) throw new OverleafMcpError("OUTCOME_UNKNOWN", "Could not confirm the saved profile.");
    return { ...ref, storageBackend: saved.storageBackend, accountEmail: credential.accountEmail };
  }
  return { ...ref, save };
}
