import { MAX_FILE_READ_BYTES } from "../config.js";
import { detectEngine, selectRoot } from "../latex/detector.js";
import { analyzeOutline } from "../latex/outline.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { readBlob, readRegularFile, sha256, workspaceFile } from "../overleaf/snapshot.js";
import type { SourceSnapshot } from "../overleaf/types.js";

type ManuscriptSnapshot = SourceSnapshot & { root?: string; rootDoc_id?: string; compiler?: string };

interface Options {
  root?: string;
  defaultRoot?: string;
  engine?: string;
  workspace?: { localRoot?: string; rootDoc?: string; compiler?: string };
  references?: boolean;
  signal: AbortSignal;
}

// Keep the path visible for dependency resolution. Enforce the byte cap
// when the parser needs this file, including indirect inputs and .bib files.
class ManuscriptFiles extends Map<string, string> {
  readonly oversized = new Set<string>();
  override get(path: string) {
    if (this.oversized.has(path)) {
      throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Source exceeds the analysis limit.", { details: { path } });
    }
    return super.get(path);
  }
}

// Work only from managed paths in this manifest. Status and inspect do not save
// local edits as blobs, so verify each read against the just-scanned hash.
export async function analyzeManuscript(home: string, snapshot: ManuscriptSnapshot, options: Options) {
  const { workspace, signal } = options;
  const files = new ManuscriptFiles();
  for (const { path, sha256: hash, size } of snapshot.entries) {
    if (signal.aborted) throw new OverleafMcpError("CANCELLED", "Analysis cancelled.");
    if (!/\.(?:tex|ltx|latex|inc|tikz)$/i.test(path) && !(options.references && /\.bib$/i.test(path))) {
      files.set(path, "");
      continue;
    }
    if (size !== undefined && size > MAX_FILE_READ_BYTES) {
      files.set(path, "");
      files.oversized.add(path);
      continue;
    }
    const bytes = workspace?.localRoot
      ? await readRegularFile(workspaceFile(workspace.localRoot, path), MAX_FILE_READ_BYTES)
      : await readBlob(home, hash);
    if (bytes.length > MAX_FILE_READ_BYTES) {
      throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Source exceeds the analysis limit.", { details: { path } });
    }
    if (workspace?.localRoot && sha256(bytes) !== hash) {
      throw new OverleafMcpError("STALE_BASE", "Workspace changed during analysis. Retry on a fresh snapshot.");
    }
    files.set(path, bytes.toString("utf8"));
  }
  const rootDoc = snapshot.rootDoc_id && snapshot.entries.find(e => e.docId === snapshot.rootDoc_id)?.path;
  const selection = selectRoot(files, {
    root: options.root, defaultRoot: options.defaultRoot, rootDoc: workspace?.rootDoc ?? rootDoc,
  });
  const outline = analyzeOutline(files, selection.root);
  const detection = detectEngine(outline, { engine: options.engine, compiler: workspace?.compiler ?? snapshot.compiler });
  return { files, outline, manuscript: { ...selection, detection } };
}
