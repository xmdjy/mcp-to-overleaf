import { posix } from "node:path";
import { validateProjectRelativePath } from "../utils/path-guard.js";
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
  return (relativePath: string): boolean => {
    const path = validateProjectRelativePath(relativePath.replace(/[\\/]$/, ""));
    const lower = path.toLowerCase();
    if (lower.split("/").some(part => hardExclusions.has(part) || part.startsWith(".env"))) return true;
    if (generated.test(path) || compiled.has(lower)) return true;
    const matches = (glob: string) => posix.matchesGlob(path, glob);
    return (include.length > 0 && !include.some(matches)) || exclude.some(matches);
  };
}
