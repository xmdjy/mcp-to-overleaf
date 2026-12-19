import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  const real = realpathSync(homeDir);
  if (
    !stat.isDirectory() ||
    dirname(real) === real ||
    real === realpathSync(homedir()) ||
    real === realpathSync(tmpdir()) ||
    stat.mode & 0o1000 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new OverleafMcpError("POLICY_DENIED", "Use a dedicated private directory for OVERLEAF_MCP_HOME.");
  }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(homeDir, 0o700);
}

export function readPrivateJson<T>(path: string, schema: z.ZodType<T>, empty: T): T {
  if (lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new OverleafMcpError("POLICY_DENIED", "Refusing to read credentials through a linked private directory.");
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return empty;
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    throw new OverleafMcpError("POLICY_DENIED", "Credential files must be private regular files (0600).");
  }
  try {
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // JSON parsers include part of the bad input in the exception.
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot read credential data. Check the private files.");
  }
}

export function writePrivateJson(path: string, data: unknown): void {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      /* No temporary file was created. */
    }
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Could not save the private credential files.");
  }
}

export function readProfiles(homeDir: string): ProfileMetadata[] {
  return readPrivateJson(join(homeDir, "profiles.json"), profileSchema.array(), []);
}
