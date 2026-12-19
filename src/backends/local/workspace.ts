import { lstatSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_FILE_READ_BYTES } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { createIgnoreMatcher } from "../../overleaf/policy.js";
import { ensurePrivateHome } from "../../overleaf/profiles.js";
import { readRegularFile, workspaceFile } from "../../overleaf/snapshot.js";
import type { SourceSnapshot } from "../../overleaf/types.js";
import { validateProjectRelativePath } from "../../utils/path-guard.js";
import { extractZip } from "../../utils/zip.js";

export function workspacePath(homeDir: string, workspaceId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId)) {
    throw new OverleafMcpError("INVALID_PATH", "Invalid workspace ID.");
  }
  let dir = homeDir;
  for (const component of ["", "workspaces", validateProjectRelativePath(workspaceId), "source"]) {
    dir = join(dir, component);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) {
      throw new OverleafMcpError("POLICY_DENIED", "Managed workspace paths must be private directories.");
    }
  }
  return dir;
}

export async function ensureWorkspace(homeDir: string, workspaceId: string): Promise<string> {
  const root = workspacePath(homeDir, workspaceId);
  const workspaces = join(homeDir, "workspaces");
  for (const dir of [homeDir, workspaces, join(workspaces, workspaceId), root]) ensurePrivateHome(dir);
  return root;
}

/** Extract into a fresh private directory only. A ZIP never writes directly to a manuscript workspace. */
export async function withStagedZip<T>(
  homeDir: string, zip: Buffer, run: (root: string, uncompressedBytes: number) => Promise<T>,
): Promise<T> {
  const files = extractZip(zip);
  ensurePrivateHome(homeDir);
  const staging = await mkdtemp(join(homeDir, "staging-"));
  try {
    let total = 0;
    for (const [path, bytes] of files) {
      total += bytes.length;
      await writeFile(workspaceFile(staging, path, true), bytes, { flag: "wx", mode: 0o600 });
    }
    return await run(staging, total);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function fileTree(snapshot: SourceSnapshot, options: { path?: string; depth?: number; limit?: number } = {}) {
  const path = options.path ? validateProjectRelativePath(options.path.replace(/[\\/]$/, "")) : "";
  const prefix = path ? path + "/" : "";
  return snapshot.entries
    .filter(entry => entry.path === path ||
      (entry.path.startsWith(prefix) &&
        (options.depth === undefined || entry.path.slice(prefix.length).split("/").length <= options.depth)))
    .slice(0, options.limit);
}

interface LineRange {
  startLine?: number;
  endLine?: number;
}

export function decodeSource(bytes: Buffer, path: string, options: LineRange = {}) {
  if (bytes.length > MAX_FILE_READ_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Source exceeds the file read limit.");
  }
  let text: string;
  try {
    if (bytes.includes(0)) throw new Error();
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new OverleafMcpError("INVALID_ARGS", "Expected UTF-8 source text.");
  }
  const lines = text.split(/\r\n?|\n/);
  const startLine = options.startLine ?? 1;
  const endLine = Math.min(options.endLine ?? lines.length, lines.length);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid source line range.");
  }
  if (startLine !== 1 || endLine !== lines.length) text = lines.slice(startLine - 1, endLine).join("\n");
  return { path, text, startLine, endLine, totalLines: lines.length };
}

export async function readSource(
  root: string,
  input: string,
  options: LineRange & Parameters<typeof createIgnoreMatcher>[0] = {},
) {
  const path = validateProjectRelativePath(input);
  if (createIgnoreMatcher(options)(path)) {
    throw new OverleafMcpError("POLICY_DENIED", "Cannot read excluded workspace files.");
  }
  const bytes = await readRegularFile(workspaceFile(root, path), MAX_FILE_READ_BYTES);
  return decodeSource(bytes, path, options);
}
