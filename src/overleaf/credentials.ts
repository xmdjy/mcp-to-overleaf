import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { runProcess } from "../utils/process-runner.js";
import { OverleafMcpError } from "./errors.js";
import { normalizeOrigin, validateProfile } from "./identity.js";
import {
  ensurePrivateHome,
  readPrivateJson,
  readProfiles,
  writePrivateJson,
  type ProfileMetadata,
} from "./profiles.js";
import type { CredentialRef, StoredCredential } from "./types.js";

export { readProfiles, type ProfileMetadata };
export interface CredentialStore {
  get(ref: CredentialRef): Promise<StoredCredential | undefined>;
  set(credential: StoredCredential): Promise<void>;
  delete(ref: CredentialRef): Promise<void>;
  list(): Promise<ProfileMetadata[]>;
}

type Backend = ProfileMetadata["storageBackend"];

function invalid(): never {
  throw new OverleafMcpError("INVALID_ARGS", "Expected a valid session, cookie header, browser cURL or Git token.");
}

function identity(ref: CredentialRef): CredentialRef {
  if (ref.mode !== "web" && ref.mode !== "git") invalid();
  return { origin: normalizeOrigin(ref.origin), mode: ref.mode, profile: validateProfile(ref.profile) };
}

function key(ref: CredentialRef): string {
  return Buffer.from(JSON.stringify(identity(ref))).toString("base64url");
}

function metadata(credential: StoredCredential, storageBackend: Backend): ProfileMetadata {
  const { accountEmail } = credential;
  return { ...identity(credential), accountEmail, storageBackend, updatedAt: Date.now() };
}

export class MemoryCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, { credential: StoredCredential; profile: ProfileMetadata }>();

  async get(ref: CredentialRef) {
    const entry = this.entries.get(key(ref));
    return entry && { ...entry.credential };
  }
  async set(credential: StoredCredential) {
    this.entries.set(key(credential), {
      credential: { ...credential, ...identity(credential) },
      profile: metadata(credential, "memory"),
    });
  }
  async delete(ref: CredentialRef) {
    this.entries.delete(key(ref));
  }
  async list() {
    return [...this.entries.values()].map(entry => ({ ...entry.profile }));
  }
}

const payloadSchema = z.object({
  origin: z.string(),
  mode: z.enum(["web", "git"]),
  profile: z.string(),
  token: z.string().optional(),
  cookie: z.string().optional(),
  userAgent: z.string().optional(),
  accountEmail: z.string().optional(),
});

function unavailable() {
  return new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot access the native credential store.", {
    nextAction:
      "Unlock the keychain or enable the OS secret service. For a new profile, --file-store opts into local JSON.",
  });
}

function fileDenied(): never {
  throw new OverleafMcpError(
    "POLICY_DENIED",
    "File storage requires --file-store or OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS=true.",
  );
}

interface NativeOptions {
  platform?: NodeJS.Platform;
  run?: typeof runProcess;
  fileOnly?: boolean;
}

export class NativeCredentialStore implements CredentialStore {
  private readonly backend: Backend | undefined;
  private readonly run: typeof runProcess;

  constructor(
    private readonly config: Config,
    options: NativeOptions = {},
  ) {
    this.run = options.run ?? runProcess;
    if (options.fileOnly && !config.allowFileCredentials) fileDenied();
    const platform = options.platform ?? process.platform;
    this.backend = options.fileOnly
      ? "file"
      : platform === "darwin"
        ? "macos-keychain"
        : platform === "linux"
          ? "linux-secret-service"
          : platform === "win32"
            ? "windows-dpapi"
            : undefined;
  }

  async list() {
    return readProfiles(this.config.homeDir);
  }

  // Pin a profile to its original backend even if native storage becomes unavailable.
  private lookup(id: string): Backend | undefined {
    const backend = readProfiles(this.config.homeDir).find(p => key(p) === id)?.storageBackend;
    if (backend === "file") {
      if (!this.config.allowFileCredentials) fileDenied();
    } else if (backend && backend !== this.backend) {
      throw new OverleafMcpError("POLICY_DENIED", "Use the original credential store or choose a new profile.");
    }
    return backend;
  }

  private updateIndex(id: string, entry?: ProfileMetadata) {
    const profiles = readProfiles(this.config.homeDir).filter(p => key(p) !== id);
    if (entry) profiles.push(entry);
    writePrivateJson(join(this.config.homeDir, "profiles.json"), profiles);
  }

  async get(ref: CredentialRef): Promise<StoredCredential | undefined> {
    const id = key(ref),
      backend = this.lookup(id);
    if (!backend) return undefined;
    const payload = await this.access(backend, "get", id);
    if (!payload) return undefined;
    try {
      const credential = payloadSchema.parse(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
      if (key(credential) === id) return credential;
    } catch {
      /* Never include secret-bearing parser diagnostics. */
    }
    throw new OverleafMcpError("AUTH_REQUIRED", "Invalid saved credentials. Authenticate this profile again.");
  }

  async set(credential: StoredCredential): Promise<void> {
    const normalized = { ...credential, ...identity(credential) };
    const id = key(normalized);
    ensurePrivateHome(this.config.homeDir);
    const existing = this.lookup(id);
    let backend = existing ?? this.backend;
    // An ASCII payload avoids command injection into security's interactive language.
    const payload = Buffer.from(JSON.stringify(normalized)).toString("base64");
    try {
      if (!backend) throw unavailable();
      await this.access(backend, "set", id, payload);
    } catch (error) {
      if (
        existing ||
        !this.config.allowFileCredentials ||
        backend === "file" ||
        !(error instanceof OverleafMcpError && error.code === "CAPABILITY_UNAVAILABLE")
      )
        throw error;
      backend = "file";
      await this.access(backend, "set", id, payload);
    }
    this.updateIndex(id, metadata(normalized, backend));
  }

  async delete(ref: CredentialRef): Promise<void> {
    const id = key(ref),
      backend = this.lookup(id);
    if (!backend) return;
    ensurePrivateHome(this.config.homeDir);
    await this.access(backend, "delete", id);
    this.updateIndex(id);
  }

  private async command(command: string, args: string[], input?: string) {
    const env =
      command === "secret-tool"
        ? {
            DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          }
        : undefined;
    const result = await this.run(command, args, { input, env, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024 });
    if (result.code !== 0) throw unavailable();
    return result.stdout.trim();
  }

  private async dpapi(operation: "Protect" | "Unprotect", input: string) {
    const script = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName System.Security",
      "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
      "$value=[System.Security.Cryptography.ProtectedData]::" +
        operation +
        "($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Console]::Out.Write([Convert]::ToBase64String($value))",
    ].join("; ");
    const value = await this.command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], input);
    if (!value) throw unavailable();
    return value;
  }

  private async access(backend: Backend, action: "get" | "set" | "delete", id: string, payload?: string) {
    if (backend === "macos-keychain") {
      const tool = "/usr/bin/security";
      const attrs = ["-s", "mcp-to-overleaf", "-a", id];
      if (action === "delete") return this.command(tool, ["delete-generic-password", ...attrs]);
      const read = () => this.command(tool, ["find-generic-password", ...attrs, "-w"]);
      if (action === "get") return read();
      await this.command(tool, ["-i"], "add-generic-password -U " + attrs.join(" ") + " -w " + payload + "\n");
      // Interactive security can exit successfully even when its command failed.
      const value = await read().catch(() => undefined);
      if (value !== payload) {
        throw new OverleafMcpError("OUTCOME_UNKNOWN", "Could not confirm the Keychain write. Check the saved item.");
      }
      return;
    }
    if (backend === "linux-secret-service") {
      const args = action === "set" ? ["store", "--label=mcp-to-overleaf"] : [action === "get" ? "lookup" : "clear"];
      return this.command("secret-tool", [...args, "service", "mcp-to-overleaf", "account", id], payload);
    }
    if (backend !== "file" && backend !== "windows-dpapi") throw unavailable();
    const encrypted = backend === "windows-dpapi";
    const path = join(this.config.homeDir, encrypted ? "credentials.dpapi.json" : "credentials.json");
    const value = payload && encrypted ? await this.dpapi("Protect", payload) : payload;
    const entries = readPrivateJson(path, z.record(z.string()), {});
    if (action === "get") {
      return entries[id] && encrypted ? this.dpapi("Unprotect", entries[id]) : entries[id];
    }
    if (value) entries[id] = value;
    else delete entries[id];
    writePrivateJson(path, entries);
  }
}

export class FileCredentialStore extends NativeCredentialStore {
  constructor(config: Config) {
    super(config, { fileOnly: true });
  }
}

export function createCredentialStore(config: Config, fileStore = false): CredentialStore {
  return fileStore
    ? new FileCredentialStore({ ...config, allowFileCredentials: true })
    : new NativeCredentialStore(config);
}

export interface ParsedWebAuth {
  origin?: string;
  cookie: string;
  userAgent?: string;
}

// Tokenize browser copies as data. Never execute the paste, expand substitutions
// or read a path supplied to --cookie, --header or a shell redirection.
function curlWords(raw: string): string[] {
  const joined = raw.replace(/[\\^\x60]\r?\n/g, " ");
  const line = /\^"|\^\r?\n/.test(raw)
    ? joined.replace(/\^%\^?(?=[a-f\d]{2})/gi, "%").replace(/\^(["^&|<>()%])/g, "$1")
    : joined;
  const words: string[] = [];
  let word = "",
    quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && quote !== "'" && i + 1 < line.length) word += line[++i];
    else if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (!quote && ch === "$" && line[i + 1] === "'") quote = line[++i];
    else if (!quote && /\s/.test(ch)) {
      if (word) words.push(word);
      word = "";
    } else word += ch;
  }
  if (quote) invalid();
  if (word) words.push(word);
  return words;
}

const validName = /^[!#$%&'*+.^_\x60|~\w-]+$/;
function cookies(raw: string): string {
  if (/[\r\n\0]/.test(raw)) invalid();
  const pairs: string[] = [];
  for (const pair of raw.split(";")) {
    const at = pair.indexOf("=");
    if (at < 1) continue;
    const name = pair.slice(0, at).trim(),
      value = pair.slice(at + 1).trim();
    if (validName.test(name) && /^[\x21-\x7e]+$/.test(value)) pairs.push(name + "=" + value);
  }
  if (!pairs.length) invalid();
  return pairs.join("; ");
}

function parseCurl(raw: string): ParsedWebAuth {
  const words = curlWords(raw);
  const parts: string[] = [];
  let origin: string | undefined, userAgent: string | undefined;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    const option = /^(--(?:header|cookie|user-agent|url))(?:=(.*))?$|^(-[bHA])(.+)?$/.exec(word);
    const flag = option?.[1] ?? option?.[3];
    const value = option ? (option[2] ?? option[4] ?? words[++i]) : word;
    if (!value || /[\r\n\0]/.test(value)) invalid();
    if (flag === "-b" || flag === "--cookie") parts.push(value);
    else if (flag === "-A" || flag === "--user-agent") userAgent = value;
    else if (flag === "-H" || flag === "--header") {
      const header = /^(cookie|user-agent):\s*(.+)$/i.exec(value);
      if (header?.[1].toLowerCase() === "cookie") parts.push(header[2]);
      else if (header) userAgent = header[2];
    } else if (flag === "--url" || /^\w+:\/\//.test(value)) {
      const url = URL.parse(value);
      if (!url || url.username || url.password || !/^https?:$/.test(url.protocol)) invalid();
      const next = normalizeOrigin(url.origin);
      if (origin && next !== origin) invalid();
      origin = next;
    }
  }
  return { origin, cookie: cookies(parts.join("; ")), userAgent };
}

export function parseWebAuthInput(raw: string, options: { cookieName?: string } = {}): ParsedWebAuth {
  const text = raw.trim();
  const name = options.cookieName ?? "overleaf_session2";
  if (!validName.test(name)) invalid();
  if (/^curl(?:\.exe)?\s/i.test(text)) return parseCurl(text);
  if (
    /^cookie:/i.test(text) ||
    text.includes(";") ||
    /^(?:overleaf_session2|overleaf\.sid|sharelatex\.sid)=/.test(text) ||
    text.startsWith(name + "=")
  ) {
    return { cookie: cookies(text.replace(/^cookie:/i, "")) };
  }
  return { cookie: cookies(name + "=" + text) };
}
