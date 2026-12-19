import { posix, sep } from "node:path";
import type { Config } from "../config.js";
import { pathsOverlap, validateAllowedPath, validateProjectRelativePath } from "../utils/path-guard.js";
import { OverleafMcpError } from "./errors.js";
import type { ProjectBinding, ReviewPolicy } from "./types.js";

export function parseReviewPolicy(value: string): ReviewPolicy {
  if (value === "warn" || value === "protect") return value;
  throw new OverleafMcpError("INVALID_ARGS", "Expected review policy warn or protect.");
}

export function checkReviewPolicy(policy: ReviewPolicy, atRisk: boolean) {
  if (!atRisk) return;
  if (policy === "warn") return "REVIEW_METADATA_AT_RISK";
  throw new OverleafMcpError("REVIEW_METADATA_AT_RISK", "This operation could discard review metadata.");
}

export function assertRemoteOperationAllowed(operation: string): void {
  if (operation === "delete" || operation === "rename") {
    throw new OverleafMcpError("POLICY_DENIED", "Remote deletes and renames are disabled.");
  }
}

const hardExclusions = new Set([
  ".git",
  ".ssh",
  "node_modules",
  ".venv",
  "__pycache__",
  "checkpoints",
  ".ds_store",
  "thumbs.db",
]);
const generated = /\.(?:aux|log|blg|bcf|toc|out|fls|fdb_latexmk|synctex\.gz|run\.xml|nav|snm|vrb)$/i;
export const PULL_STAGING_PREFIX = ".mcp-to-overleaf-pull-";

export function isHardExcludedComponent(part: string): boolean {
  const lower = part.toLowerCase();
  // A displaced version left for manual recovery must never become a publish candidate.
  return hardExclusions.has(lower) || lower.startsWith(".env") || lower.startsWith(PULL_STAGING_PREFIX);
}

export function validateWorkspaceRoot(config: Pick<Config, "allowedRoots" | "homeDir">, input: string) {
  const root = validateAllowedPath(input, config.allowedRoots);
  // A broad allowlist must never expose private state or bypass exclusions
  // by starting a project inside a hidden directory.
  if (pathsOverlap(root, config.homeDir) || root.split(sep).some(isHardExcludedComponent)) {
    throw new OverleafMcpError("POLICY_DENIED", "Choose a dedicated source directory outside private state.");
  }
  return root;
}

type IgnoreOptions = Partial<Pick<ProjectBinding, "roots" | "defaultRoot" | "include" | "exclude">>;

export function createIgnoreMatcher({ roots = [], defaultRoot, include = [], exclude = [] }: IgnoreOptions = {}) {
  const compiled = new Set(["main.pdf"]);
  for (const root of defaultRoot ? [...roots, defaultRoot] : roots) {
    compiled.add(
      validateProjectRelativePath(root)
        .toLowerCase()
        .replace(/\.tex$/, "") + ".pdf",
    );
  }
  const includedDirectories = include.filter(glob => glob.endsWith("/"));
  return (relativePath: string): boolean => {
    const directory = /[\\/]$/.test(relativePath);
    const path = validateProjectRelativePath(relativePath.replace(/[\\/]$/, ""));
    if (path.split("/").some(isHardExcludedComponent)) return true;
    if (!directory && (generated.test(path) || compiled.has(path.toLowerCase()))) return true;
    // Direct source reads and remote entity filters must honor the same excluded
    // ancestors that a recursive scanner prunes. File includes never prune a directory.
    const candidate = directory ? path + "/" : path;
    let included = directory || !include.length || include.some(glob => posix.matchesGlob(path, glob));
    if (exclude.length || includedDirectories.length) {
      for (let i = candidate.indexOf("/"); i !== -1; i = candidate.indexOf("/", i + 1)) {
        const parent = candidate.slice(0, i + 1);
        if (exclude.some(glob => posix.matchesGlob(parent, glob))) return true;
        if (includedDirectories.some(glob => posix.matchesGlob(parent, glob))) included = true;
      }
    }
    return !included || (!directory && exclude.some(glob => posix.matchesGlob(path, glob)));
  };
}
