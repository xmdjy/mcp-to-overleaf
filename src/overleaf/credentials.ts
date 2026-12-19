import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { runProcess, windowsSystemExecutable } from "../utils/process-runner.js";
import { OverleafMcpError } from "./errors.js";
import { normalizeOrigin, validateProfile } from "./identity.js";
import {
  privateFileExists,
  readPrivateJson,
  readProfiles,
  withCredentialLock,
  writePrivateJson,
  type ProfileMetadata,
} from "./profiles.js";
import type { CredentialRef, StoredCredential } from "./types.js";

export { readProfiles, type ProfileMetadata };
export interface CredentialStore {
  get(ref: CredentialRef): Promise<StoredCredential | undefined>;
  set(credential: StoredCredential, options?: { cookieName?: string }): Promise<void>;
  delete(ref: CredentialRef): Promise<void>;
  list(): Promise<ProfileMetadata[]>;
}

type Backend = ProfileMetadata["storageBackend"];

const keychainLimit = 3800;
const keychainAttributes = (id: string) => ["-s", "mcp-to-overleaf", "-a", id];
const keychainWrite = (id: string, payload: string) =>
  "add-generic-password -U " + keychainAttributes(id).join(" ") + " -w " + payload + "\n";

function encodeCredential(credential: StoredCredential, backend: Backend | undefined, id: string, cookieName?: string) {
  // ASCII avoids command injection into security's interactive language. Its
  // 4096-byte input buffer must fit the *whole* line including the account.
  const encode = (value: StoredCredential) => Buffer.from(JSON.stringify(value)).toString("base64");
  const payload = encode(credential);
  if (backend !== "macos-keychain" || Buffer.byteLength(keychainWrite(id, payload)) <= keychainLimit) return payload;
  if (credential.mode === "web" && credential.cookie) {
    const session = (pair: string) => /^(?:overleaf_session2|overleaf\.sid|sharelatex\.sid)=/.test(pair)
      || (cookieName && pair.startsWith(cookieName + "="));
    const essential = credential.cookie
      .split(";")
      .map(pair => pair.trim())
      .filter(pair => session(pair) || /^(?:GCLB|cf_clearance)=/.test(pair) || /^csrf/i.test(pair));
    const reduced = encode({ ...credential, cookie: essential.join("; ") });
    if (essential.some(session) && Buffer.byteLength(keychainWrite(id, reduced)) <= keychainLimit) return reduced;
  }
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Credential exceeds the macOS Keychain input limit.", {
    nextAction: "Use a shorter profile and paste only the session cookie (with --cookie-name if needed) or Git token.",
  });
}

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
  private readonly windows: boolean;
  private readonly run: typeof runProcess;

  constructor(
    private readonly config: Config,
    options: NativeOptions = {},
  ) {
    this.run = options.run ?? runProcess;
    if (options.fileOnly && !config.allowFileCredentials) fileDenied();
    const platform = options.platform ?? process.platform;
    this.windows = platform === "win32";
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
    return writePrivateJson(join(this.config.homeDir, "profiles.json"), profiles);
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

  async set(credential: StoredCredential, options: { cookieName?: string } = {}): Promise<void> {
    const normalized = { ...credential, ...identity(credential) };
    await withCredentialLock(this.config.homeDir, () => this.save(normalized, options.cookieName));
  }

  private async save(normalized: StoredCredential, cookieName?: string) {
    const id = key(normalized);
    const existing = this.lookup(id);
    let backend = existing ?? this.backend;
    const payload = encodeCredential(normalized, backend, id, cookieName);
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
    await this.updateIndex(id, metadata(normalized, backend));
  }

  async delete(ref: CredentialRef): Promise<void> {
    const id = key(ref);
    await withCredentialLock(this.config.homeDir, async () => {
      const backend = this.lookup(id);
      if (!backend) return;
      await this.access(backend, "delete", id);
      await this.updateIndex(id);
    });
  }

  private async command(command: string, args: string[], input?: string) {
    const env =
      command === "secret-tool"
        ? {
            DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          }
        : undefined;
    const result = await this.run(command, args, {
      cwd: this.config.homeDir, input, env, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024,
    });
    if (result.code !== 0) throw unavailable();
    return result.stdout.trim();
  }

  private powershell(script: string, input?: string) {
    return this.command(windowsSystemExecutable("powershell"), ["-NoProfile", "-NonInteractive", "-Command", script], input);
  }

  private async checkFileAcl(path: string, create: boolean) {
    try {
      if (create) {
        const account = await this.command(windowsSystemExecutable("whoami"), ["/user", "/fo", "csv", "/nh"]);
        const sid = account.match(/"(S-1-(?:\d+-)+\d+)"$/)?.[1];
        if (!sid) throw unavailable();
        const icacls = windowsSystemExecutable("icacls");
        // Elevated processes can create files owned by the Administrators group.
        await this.command(icacls, [path, "/setowner", "*" + sid]);
        await this.command(icacls, [path, "/inheritance:r", "/grant:r", "*" + sid + ":F"]);
      }
      // Verify the effective descriptor independently of icacls exit status.
      // Pass the path as data, never as part of the PowerShell program.
      const script = [
        "$ErrorActionPreference='Stop'",
        "$path=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))",
        "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
        "$acl=[IO.File]::GetAccessControl($path)",
        "$type=[Security.Principal.SecurityIdentifier]",
        "$rules=$acl.GetAccessRules($true,$true,$type)",
        "if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($type) -ne $sid -or $rules.Count -ne 1 " +
          "-or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }",
        "[Console]::Out.Write('PRIVATE')",
      ].join("; ");
      if (await this.powershell(script, Buffer.from(path, "utf16le").toString("base64")) !== "PRIVATE") throw unavailable();
    } catch {
      throw new OverleafMcpError("POLICY_DENIED", "Cannot confirm a current-user-only Windows ACL. Use DPAPI.", {
        nextAction: "Omit --file-store to use Windows DPAPI with a new profile.",
      });
    }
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
    const value = await this.powershell(script, input);
    if (!value) throw unavailable();
    return value;
  }

  private async access(backend: Backend, action: "get" | "set" | "delete", id: string, payload?: string) {
    if (backend === "macos-keychain") {
      const tool = "/usr/bin/security";
      const attrs = keychainAttributes(id);
      if (action === "delete") return this.command(tool, ["delete-generic-password", ...attrs]);
      const read = () => this.command(tool, ["find-generic-password", ...attrs, "-w"]);
      if (action === "get") return read();
      await this.command(tool, ["-i"], keychainWrite(id, payload!));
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
    const needsAcl = !encrypted && this.windows;
    if (needsAcl && privateFileExists(path)) await this.checkFileAcl(path, false);
    const value = payload && encrypted ? await this.dpapi("Protect", payload) : payload;
    const entries = readPrivateJson(path, z.record(z.string()), {});
    if (action === "get") {
      return entries[id] && encrypted ? this.dpapi("Unprotect", entries[id]) : entries[id];
    }
    if (value) entries[id] = value;
    else delete entries[id];
    await writePrivateJson(path, entries, needsAcl ? temp => this.checkFileAcl(temp, true) : undefined);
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

function ansiEscape(line: string, start: number) {
  const code = line[start];
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
  if (simple[code]) return { text: simple[code], end: start };
  const digits = code === "x" ? 2 : code === "u" ? 4 : code === "U" ? 8 : 0;
  const hex = line.slice(start + 1, start + 1 + digits);
  if (hex.length !== digits || !/^[a-f\d]+$/i.test(hex)) invalid();
  const point = parseInt(hex, 16);
  if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) invalid();
  return { text: String.fromCodePoint(point), end: start + digits };
}

const control = /[\x00-\x1f\x7f-\x9f]/;

// Tokenize browser copies as data. Never execute the paste, expand substitutions
// or read a path supplied to --cookie, --header or a shell redirection.
function curlWords(raw: string): string[] {
  // Chrome's cmd format escapes the quotes themselves and can encode %3A
  // as ^%^3A. Decode once so doubled carets stay literal. Never reinterpret
  // carets inside an ordinary POSIX quoted string.
  const cmd = /^[^'"]*\^"/.test(raw) || /\^\r?\n/.test(raw) ||
    /\s(?:-[bHA]|--(?:cookie|header|user-agent|url))(?:\s+|=)\^"/.test(raw);
  const line = cmd
    ? raw.replace(/\^\r?\n/g, " ").replace(/\^(?:%\^(?=[a-f\d]{2})|(.)|$)/gi, (match, ch) => {
        if (match === "^") invalid();
        return ch ?? "%";
      })
    : raw.replace(/[\\\x60]\r?\n/g, " ");
  const words: string[] = [];
  let word = "",
    quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "$'" && ch === "\\") {
      const escape = ansiEscape(line, i + 1);
      word += escape.text;
      i = escape.end;
    } else if (quote === "$'" && ch === "'") quote = "";
    else if (ch === "\\" && quote !== "'" && i + 1 < line.length && (!cmd || line[i + 1] === '"')) word += line[++i];
    else if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (!quote && !cmd && ch === "$" && line[i + 1] === "'") {
      quote = "$'";
      i++;
    } else if (!quote && /\s/.test(ch)) {
      if (word) words.push(word);
      word = "";
    } else word += ch;
  }
  if (quote) invalid();
  if (word) words.push(word);
  if (words.some(value => control.test(value))) invalid();
  return words;
}

const validName = /^[!#$%&'*+.^_\x60|~\w-]+$/;
function cookies(raw: string): string {
  if (control.test(raw)) invalid();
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
    if (!value) invalid();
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
