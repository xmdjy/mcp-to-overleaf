import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { constants, lstatSync, mkdirSync } from "node:fs";
import { open, opendir, rename, unlink, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { MAX_ASSET_BYTES, MAX_OT_DOC_BYTES, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES } from "../config.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../utils/path-guard.js";
import { OverleafMcpError } from "./errors.js";
import { createIgnoreMatcher } from "./policy.js";
import { ensurePrivateHome } from "./profiles.js";
import type { SourceBackend, SourceEntry, SourceSnapshot } from "./types.js";

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function normalizeWebText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function invalidPath(): never {
  throw new OverleafMcpError("INVALID_PATH", "Expected a regular file inside the workspace.");
}

function tooLarge(): never {
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "File exceeds the byte limit.");
}

/** The root is already authorized. Do not follow even an internal symlink through an ignored directory. */
export function workspaceTarget(root: string, path: string, createParents = false): string {
  const parts = validateProjectRelativePath(path).split("/");
  const name = parts.pop()!;
  let parent = root;
  if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) invalidPath();
  for (const part of parts) {
    parent = join(parent, part);
    if (createParents && !lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
    if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) invalidPath();
  }
  return join(parent, name);
}

export function workspaceFile(root: string, path: string, createParents = false): string {
  const target = workspaceTarget(root, path, createParents);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) invalidPath();
  return target;
}

/** Read at most the original size through a single descriptor, even if the file grows during the read. */
export async function readRegularFile(path: string, maxBytes: number): Promise<Buffer> {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1) invalidPath();
  if (info.size > maxBytes) tooLarge();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino) invalidPath();
    if (stat.size > maxBytes) tooLarge();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.nlink !== 1 || offset !== stat.size || after.size !== stat.size || stat.mtimeMs !== after.mtimeMs) {
      throw new OverleafMcpError("STALE_BASE", "File changed while being read.");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function readBlob(homeDir: string, hash: string): Promise<Buffer> {
  if (!/^[0-9a-f]{64}$/.test(hash)) invalidPath();
  const path = workspaceFile(homeDir, "blobs/" + hash);
  const bytes = await readRegularFile(path, MAX_ASSET_BYTES);
  if (sha256(bytes) !== hash) throw new OverleafMcpError("STALE_BASE", "Stored blob failed content verification.");
  return bytes;
}

export async function storeBlob(homeDir: string, bytes: Buffer): Promise<string> {
  if (bytes.length > MAX_ASSET_BYTES) tooLarge();
  const hash = sha256(bytes);
  const dir = join(homeDir, "blobs");
  ensurePrivateHome(homeDir);
  ensurePrivateHome(dir);
  const path = workspaceFile(homeDir, "blobs/" + hash);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!process.getuid || (existing.uid === process.getuid() && !(existing.mode & 0o077)))) {
    await readBlob(homeDir, hash);
    return hash;
  }
  // Concurrent writers of identical bytes may replace one another, but no reader sees partial data.
  const temp = join(dir, randomUUID());
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
    return hash;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function createSnapshot(projectKey: string, backend: SourceBackend, entries: SourceEntry[]): SourceSnapshot {
  const sorted = entries.map(entry => ({ ...entry, path: validateProjectRelativePath(entry.path) }));
  assertNoCaseCollisions(sorted.map(e => e.path));
  sorted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Entity IDs, inferred editor kinds, versions and fetch time can differ for identical manuscript bytes.
  const manifestHash = sha256(JSON.stringify(sorted.map(e => [e.path, e.sha256])));
  const snapshotId = sha256(JSON.stringify([projectKey, manifestHash]));
  return { projectKey, backend, snapshotId, manifestHash, entries: sorted, createdAt: Date.now() };
}

// For new files, include the editor's text_file_defaults as well as the
// existing workspace text formats. An existing Web entity declares its own kind.
const editableExtensions = new Set([
  "tex", "latex", "ltx", "rtex", "rnw", "bib", "bibtex", "cls", "sty", "bst", "bbx", "cbx", "lbx",
  "dtx", "ins", "def", "cfg", "tikz", "mtx", "asy", "lco", "ist", "clo", "ldf", "inc", "xmpdata",
  "txt", "md", "rmd", "qmd", "csv", "tsv", "xml", "json", "yaml", "yml", "py", "r", "lua", "m",
  "gv", "mf", "lhs", "lean", "lean4", "hs", "mk",
]);
const editableNames = new Set(["latexmkrc", ".latexmkrc", "makefile", "gnumakefile"]);

export function classifySource(path: string): SourceEntry["kind"] {
  const name = posix.basename(path).toLowerCase();
  return editableNames.has(name) || editableExtensions.has(posix.extname(name).slice(1)) ? "doc" : "file";
}

export async function scanWorkspace(
  homeDir: string,
  root: string,
  projectKey: string,
  policy: Parameters<typeof createIgnoreMatcher>[0] = {},
  { storeBlobs = true }: { storeBlobs?: boolean } = {},
): Promise<SourceSnapshot> {
  const ignore = createIgnoreMatcher(policy);
  const entries: SourceEntry[] = [];
  let remainingBytes = MAX_ZIP_UNCOMPRESSED_BYTES;
  async function visit(prefix: string) {
    const dir = join(root, prefix);
    if (!lstatSync(dir).isDirectory()) invalidPath();
    for await (const item of await opendir(dir)) {
      if (item.name.includes("\\")) invalidPath();
      const path = prefix + item.name;
      if (item.isDirectory()) {
        if (!ignore(path + "/")) await visit(path + "/");
      } else if (!ignore(path)) {
        if (entries.length >= MAX_ZIP_ENTRIES) {
          throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Workspace contains too many managed files.");
        }
        const bytes = await readRegularFile(workspaceFile(root, path), Math.min(MAX_ASSET_BYTES, remainingBytes));
        remainingBytes -= bytes.length;
        const kind = classifySource(path);
        const hash = storeBlobs ? await storeBlob(homeDir, bytes) : sha256(bytes);
        // The Web tree can classify a nonstandard extension as an editable document.
        // Compute an optional projection without rewriting assets, Git blobs or local bytes.
        const projected = bytes.length <= MAX_OT_DOC_BYTES && bytes.includes(13) && !bytes.includes(0) && isUtf8(bytes)
          ? { webTextSha256: sha256(normalizeWebText(bytes.toString())) } : {};
        entries.push({ path, kind, sha256: hash, size: bytes.length, ...projected });
      }
    }
  }
  if (lstatSync(root, { throwIfNoEntry: false })) await visit("");
  return createSnapshot(projectKey, "local", entries);
}
