import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { normalizeOrigin, validateProfile, type Config } from "../config.js";
import { NativeWebTransport, type WebTransport } from "../backends/web/transport.js";
import { verifyWebSession } from "../backends/web/session.js";
import { createCredentialStore, parseWebAuthInput, type CredentialStore } from "../overleaf/credentials.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import type { StoredCredential } from "../overleaf/types.js";

interface AuthOptions {
  store?: CredentialStore;
  transport?: WebTransport;
  write?: (line: string) => void;
  readSecret?: () => Promise<string>;
}

function usage(): never {
  // parseArgs errors can include unrecognized secret arguments.
  throw new OverleafMcpError("INVALID_ARGS", "Invalid auth arguments. Paste credentials at the prompt or use --stdin.");
}

function parseOptions(args: string[]) {
  try {
    return parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        mode: { type: "string" },
        profile: { type: "string" },
        "base-url": { type: "string" },
        "cookie-name": { type: "string" },
        "file-store": { type: "boolean" },
        stdin: { type: "boolean" },
      },
    });
  } catch {
    return usage();
  }
}

async function prompt(mode: "web" | "git", stdin: boolean): Promise<string> {
  const input = process.stdin;
  const append = (text: string, part: string) => {
    if (text.length + part.length > 256 * 1024) {
      throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Credential input exceeded its limit.");
    }
    return text + part;
  };
  let text = "";
  if (!input.isTTY) {
    if (!stdin) usage();
    input.setEncoding("utf8");
    for await (const chunk of input) text = append(text, chunk);
    return text;
  }

  // readline switches the terminal into raw mode. Discard all rendered input,
  // including the intermediate edits while pasting a multi-line cURL command.
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const rl = createInterface({ input, output, terminal: true, historySize: 0 });
  rl.on("SIGINT", () => rl.close());
  try {
    process.stderr.write(mode === "git" ? "Git token (hidden): " : "cURL, Cookie header or session (hidden): ");
    for await (const line of rl) {
      text = append(text, line + "\n");
      if (!/[\\^\x60]$/.test(line)) return text;
    }
    throw new OverleafMcpError("CANCELLED", "Authentication cancelled.");
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function runAuth(args: string[], config: Config, overrides: AuthOptions = {}): Promise<void> {
  const { values, positionals } = parseOptions(args);
  const action = positionals[0],
    mode = values.mode ?? "web";
  if (
    positionals.length > 1 ||
    (action !== undefined && action !== "status" && action !== "logout") ||
    (mode !== "web" && mode !== "git") ||
    (action && values.stdin) ||
    ((action || mode === "git") && values["cookie-name"] !== undefined)
  )
    usage();
  const profile = validateProfile(values.profile ?? config.defaultProfile);
  const explicit = values["base-url"] === undefined ? undefined : normalizeOrigin(values["base-url"]);
  const store = overrides.store ?? createCredentialStore(config, values["file-store"]);
  const write = overrides.write ?? (line => process.stdout.write(line + "\n"));
  if (action === "status") {
    const profiles = (await store.list()).filter(
      p =>
        (!values.mode || p.mode === mode) &&
        (!values.profile || p.profile === profile) &&
        (!explicit || p.origin === explicit),
    );
    write(JSON.stringify({ profiles }, null, 2));
    return;
  }

  let origin = explicit ?? config.baseUrl;
  if (action === "logout") {
    const matches = (await store.list()).filter(
      p => p.mode === mode && p.profile === profile && (!explicit || explicit === p.origin),
    );
    if (!matches.length) throw new OverleafMcpError("AUTH_REQUIRED", "No saved credential matches this profile.");
    if (matches.length > 1) {
      throw new OverleafMcpError("AMBIGUOUS_PROJECT", "Specify --base-url to select the account to log out.");
    }
    origin = matches[0].origin;
    await store.delete({ origin, mode, profile });
    write("Removed " + mode + " credentials for " + profile + " at " + origin + ".");
    return;
  }

  const raw = (await (overrides.readSecret?.() ?? prompt(mode, values.stdin ?? false))).trim();
  const parsed = mode === "web" ? parseWebAuthInput(raw, { cookieName: values["cookie-name"] }) : undefined;
  if (parsed?.origin) {
    if (explicit && explicit !== parsed.origin) {
      throw new OverleafMcpError("POLICY_DENIED", "The pasted URL does not match --base-url.");
    }
    origin = parsed.origin;
  }
  if (config.allowedOriginsExplicit && !config.allowedOrigins.includes(origin)) {
    throw new OverleafMcpError("POLICY_DENIED", "This origin is outside OVERLEAF_MCP_ALLOWED_ORIGINS.");
  }
  const credential: StoredCredential = { origin, mode, profile };
  if (parsed) {
    credential.cookie = parsed.cookie;
    credential.userAgent = parsed.userAgent;
    const transport = overrides.transport ?? new NativeWebTransport(config.timeoutSec * 1000);
    const session = await verifyWebSession(transport, credential);
    credential.accountEmail = session.email;
  } else {
    if (!raw || /[\s\0]/.test(raw)) usage();
    credential.token = raw;
  }
  await store.set(credential, { cookieName: values["cookie-name"] });
  const saved = (await store.list()).find(p => p.mode === mode && p.profile === profile && p.origin === origin);
  const file = process.platform === "win32" ? "unencrypted local file (private Windows ACL)" : "unencrypted local file (0600)";
  const backend = saved?.storageBackend === "file" ? file : saved?.storageBackend;
  write("Saved " + mode + " credentials for " + profile + " at " + origin + " in " + backend + ".");
}
