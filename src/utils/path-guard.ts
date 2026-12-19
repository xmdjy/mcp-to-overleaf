import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { OverleafMcpError } from "../overleaf/errors.js";

function invalid(): never {
  throw new OverleafMcpError("INVALID_PATH", "Unsafe or ambiguous path.");
}

/** Compare canonical filesystem paths, including directory boundaries. */
export function isPathWithin(parent: string, child: string): boolean {
  const delta = relative(parent, child);
  return !isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep);
}

/** Use the returned canonical path for I/O, even when the final target does not exist. */
export function validateAllowedPath(input: string, allowedRoots: readonly string[]): string {
  if (!input.trim() || input.includes("\0")) invalid();
  try {
    const missing: string[] = [];
    let ancestor = resolve(input);
    // lstat stops on dangling symlinks, which must fail realpath instead of
    // being treated as a missing component under an otherwise trusted root.
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      const parent = dirname(ancestor);
      if (parent === ancestor) invalid();
      missing.push(basename(ancestor));
      ancestor = parent;
    }
    if (missing.length && !statSync(ancestor).isDirectory()) invalid();
    const target = join(realpathSync(ancestor), ...missing.reverse());
    for (const root of allowedRoots) {
      // Configuration already canonicalizes each root. Never grant a new
      // directory access if the root is subsequently replaced with a link.
      if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (isPathWithin(realpathSync(root), target)) return target;
    }
  } catch {
    invalid();
  }
  throw new OverleafMcpError("POLICY_DENIED", "Path outside OVERLEAF_MCP_ALLOWED_ROOTS.");
}

export function validateProjectRelativePath(input: string): string {
  const path = input.replaceAll("\\", "/");
  // Also reject NTFS streams, device names, and Windows trailing-dot aliases.
  if (
    path
      .split("/")
      .some(
        part =>
          !part ||
          /[. ]$|[\x00-\x1f:<>|"?*]/.test(part) ||
          /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part),
      )
  )
    invalid();
  return path;
}

export function assertNoCaseCollisions(paths: Iterable<string>): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const key = validateProjectRelativePath(path).normalize("NFC").toLowerCase();
    if (seen.has(key)) invalid();
    seen.add(key);
  }
}
