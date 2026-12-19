import { lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { OverleafMcpError } from "../overleaf/errors.js";

function invalid(): never {
  throw new OverleafMcpError("INVALID_PATH", "Unsafe or ambiguous path.");
}

function canonicalPath(input: string) {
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
    ancestor = realpathSync.native(ancestor);
    const identity = statSync(ancestor, { bigint: true });
    if (missing.length && !identity.isDirectory()) invalid();
    return { ancestor, identity, missing: missing.reverse() };
  } catch {
    invalid();
  }
}

type CanonicalPath = ReturnType<typeof canonicalPath>;

function sameIdentity(a: BigIntStats, b: BigIntStats | undefined) {
  return a.dev === b?.dev && a.ino === b.ino;
}

// Probe an existing name without writing to the volume. APFS can be either
// case-sensitive or case-insensitive, even on the same machine.
function ignoresCase({ ancestor, identity }: CanonicalPath) {
  for (let dir = ancestor; dirname(dir) !== dir; dir = dirname(dir)) {
    const name = basename(dir);
    const alternate = name.replace(/[a-zA-Z]/, c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    if (alternate === name) continue;
    const parent = dirname(dir);
    if (statSync(parent, { bigint: true }).dev !== identity.dev) break;
    return sameIdentity(statSync(dir, { bigint: true }),
      lstatSync(join(parent, alternate), { bigint: true, throwIfNoEntry: false }));
  }
  return process.platform === "win32" || process.platform === "darwin";
}

function contains(parent: CanonicalPath, child: CanonicalPath) {
  if (parent.missing.length) {
    // Only the not-yet-created tail has no filesystem identity to compare.
    if (!sameIdentity(parent.identity, child.identity) || child.missing.length < parent.missing.length) return false;
    const left = parent.missing.join(sep);
    const right = child.missing.slice(0, parent.missing.length).join(sep);
    return left === right || (left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase()
      && ignoresCase(parent));
  }
  // Check the actual directory chain. Different spellings of an existing
  // directory must agree even if native realpath preserved the caller's case.
  if (sameIdentity(parent.identity, child.identity)) return true;
  for (let dir = child.ancestor; dirname(dir) !== dir;) {
    dir = dirname(dir);
    if (sameIdentity(parent.identity, statSync(dir, { bigint: true }))) return true;
  }
  return false;
}

export function isPathWithin(parent: string, child: string): boolean {
  return contains(canonicalPath(parent), canonicalPath(child));
}

export function pathsOverlap(a: string, b: string): boolean {
  const left = canonicalPath(a), right = canonicalPath(b);
  return contains(left, right) || contains(right, left);
}

/** Use the returned canonical path for I/O, even when the final target does not exist. */
export function validateAllowedPath(input: string, allowedRoots: readonly string[]): string {
  const target = canonicalPath(input);
  try {
    for (const root of allowedRoots) {
      // Configuration already canonicalizes each root. Never grant a new
      // directory access if the root is subsequently replaced with a link.
      if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (contains(canonicalPath(root), target)) return join(target.ancestor, ...target.missing);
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
