import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { OverleafMcpError } from "./errors.js";
import { normalizeOrigin, validateProfile } from "./identity.js";

// Never spread a stored credential into the index. Strip unknown fields on read as well.
const profileSchema = z.object({
  origin: z.string().transform(normalizeOrigin),
  mode: z.enum(["web", "git"]),
  profile: z.string().transform(validateProfile),
  accountEmail: z.string().optional(),
  storageBackend: z.enum(["memory", "file", "macos-keychain", "linux-secret-service", "windows-dpapi"]),
  updatedAt: z.number().int().nonnegative(),
});
export type ProfileMetadata = z.infer<typeof profileSchema>;

export function ensurePrivateHome(homeDir: string): void {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(homeDir);
  const real = realpathSync.native(homeDir);
  if (
    !stat.isDirectory() ||
    dirname(real) === real ||
    real === realpathSync.native(homedir()) ||
    real === realpathSync.native(tmpdir()) ||
    stat.mode & 0o1000 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new OverleafMcpError("POLICY_DENIED", "Use a dedicated private directory for OVERLEAF_MCP_HOME.");
  }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(homeDir, 0o700);
}

export function privateFileExists(path: string): boolean {
  if (lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new OverleafMcpError("POLICY_DENIED", "Refusing to read credentials through a linked private directory.");
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    throw new OverleafMcpError("POLICY_DENIED", "Credential files must be private regular files.");
  }
  return true;
}

// Use a separate, empty SQLite database as a process lock. The OS releases
// the transaction on crash. Asynchronous polling lets an in-process owner
// finish its native credential command while other requests wait.
export async function withCredentialLock(homeDir: string, mutate: () => Promise<void>): Promise<void> {
  ensurePrivateHome(homeDir);
  const path = join(homeDir, "credentials.lock");
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!privateFileExists(path)) throw new OverleafMcpError("POLICY_DENIED", "Missing credential lock.");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (![5, 6].includes((error as { errcode: number }).errcode)) {
          throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot lock the credential store.");
        }
        if (Date.now() >= deadline) {
          throw new OverleafMcpError("TIMEOUT", "The credential store is busy.", { retryable: true });
        }
        await delay(25);
      }
    }
    await mutate();
  } finally {
    db.close();
  }
}

export function readPrivateJson<T>(path: string, schema: z.ZodType<T>, empty: T): T {
  if (!privateFileExists(path)) return empty;
  try {
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // JSON parsers include part of the bad input in the exception.
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot read credential data. Check the private files.");
  }
}

export async function writePrivateJson(path: string, data: unknown, secure?: (temp: string) => Promise<void>) {
  const temp = path + "." + randomUUID();
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      // On Windows protect and verify the empty file before writing a secret.
      if (secure) await secure(temp);
      writeFileSync(fd, JSON.stringify(data));
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* No temporary file was created. */
    }
    if (error instanceof OverleafMcpError) throw error;
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Could not save the private credential files.");
  }
}

export function readProfiles(homeDir: string): ProfileMetadata[] {
  return readPrivateJson(join(homeDir, "profiles.json"), profileSchema.array(), []);
}
