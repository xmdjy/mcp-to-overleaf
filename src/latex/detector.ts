import { OverleafMcpError } from "../overleaf/errors.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { checkBudget, commandsIn, dependency, inputNames, type Outline, type PaperFiles } from "./outline.js";

interface RootOptions {
  root?: string;
  defaultRoot?: string;
  /** The caller must resolve Overleaf's rootDoc_id against the verified entity tree. */
  rootDoc?: string;
}

const texFile = /\.(?:tex|ltx|latex)$/i;
const rootSignals = new Set(["documentclass", "begin", ...inputNames]);

function inferCandidates(files: PaperFiles) {
  const paths = [...files.keys()].filter(file => texFile.test(file)).sort();
  const documents = new Set<string>();
  const included = new Set<string>();
  const auxiliary = new Set<string>();
  let count = 0;
  for (const file of paths) {
    for (const token of commandsIn(file, files.get(file)!, rootSignals)) {
      checkBudget(++count);
      const { command, argument } = token;
      if (command === "documentclass") {
        if (/^(?:subfiles|standalone)$/i.test(argument)) auxiliary.add(file);
        documents.add(file);
      } else if (command === "begin" && argument === "document") {
        documents.add(file);
      } else if (inputNames.has(command)) {
        const { path } = dependency(files, file, token);
        if (path) included.add(path);
      }
    }
  }
  const regular = paths.filter(path => !auxiliary.has(path));
  const possible = regular.length ? regular : paths;
  const papers = possible.filter(path => documents.has(path));
  const candidates = papers.length ? papers : possible;
  const roots = candidates.filter(path => !included.has(path));
  return roots.length ? roots : candidates;
}

export function selectRoot(files: PaperFiles, { root, defaultRoot, rootDoc }: RootOptions = {}) {
  const requested = root ?? defaultRoot;
  const selected = requested !== undefined ? validateProjectRelativePath(requested) : undefined;
  if (selected && (!files.has(selected) || !texFile.test(selected))) {
    throw new OverleafMcpError("INVALID_ARGS", "The selected TeX root is missing or excluded.", {
      nextAction: "Inspect the project tree and select an existing TeX document.",
    });
  }
  const verified = rootDoc && files.has(rootDoc) && texFile.test(rootDoc) ? rootDoc : undefined;
  const chosen = selected ?? verified;
  if (chosen) {
    const selection = { root: chosen, rootSource: root ? "explicit" : defaultRoot ? "defaultRoot" : "rootDoc" } as const;
    // The candidate list is advisory when a higher-priority selection is known.
    // The chosen root and its dependencies still undergo full bounded analysis.
    try {
      return { ...selection, candidates: inferCandidates(files) };
    } catch (error) {
      if (!(error instanceof OverleafMcpError) || error.code !== "OUTPUT_LIMIT_EXCEEDED") throw error;
      return { ...selection, candidates: [chosen], candidatesTruncated: true };
    }
  }
  const candidates = inferCandidates(files);
  if (candidates.length === 1) return { root: candidates[0], rootSource: "inferred", candidates } as const;
  throw new OverleafMcpError("AMBIGUOUS_ROOT", "The project has no unique main TeX document.", {
    details: { candidates }, nextAction: "Specify root or configure defaultRoot for this project.",
  });
}

type Engine = "pdflatex" | "xelatex" | "lualatex";
type Bibliography = "bibtex" | "biber" | "none";

function knownEngine(value?: string): Engine | undefined {
  const engine = value?.toLowerCase();
  if (engine === "pdflatex" || engine === "xelatex" || engine === "lualatex") return engine;
}

export function detectEngine(
  { root, commands }: Outline, { engine, compiler }: { engine?: string; compiler?: string } = {},
) {
  const explicit = knownEngine(engine);
  const overleaf = knownEngine(compiler);
  const evidence = new Map<string, string>();
  let magic: Engine | undefined;
  let unicode = false;
  let backend: Bibliography | undefined;
  let bibliography: Bibliography = "none";

  // Retain only the first location of each recognized signal, never arbitrary comments or options.
  for (const { file, line, command, argument, options } of commands) {
    function record(signal: string) {
      if (!evidence.has(signal)) evidence.set(signal, file + ":" + line + " " + signal);
    }
    if (command === "program" && file === root) {
      magic = knownEngine(argument);
      record("% !TeX program = " + magic);
    } else if (command === "documentclass" && /^ctex(?:art|book|rep|beamer)?$/.test(argument)) {
      unicode = true;
      record("\\documentclass{" + argument + "}");
    } else if (command === "usepackage" || command === "RequirePackage") {
      for (const pkg of argument.split(",").map(name => name.trim())) {
        if (["fontspec", "unicode-math", "ctex"].includes(pkg)) {
          unicode = true;
          record("\\" + command + "{" + pkg + "}");
        } else if (pkg === "biblatex") {
          const value = options.match(/(?:^|,)\s*backend\s*=\s*\{?(biber|bibtex8?)\}?\s*(?:,|$)/i)?.[1].toLowerCase();
          backend = value?.startsWith("bibtex") ? "bibtex" : "biber";
          record(value ? "biblatex backend=" + value : "biblatex (default biber)");
        }
      }
    } else if (command === "addbibresource") {
      bibliography = "biber";
      record("\\addbibresource");
    } else if (command === "bibliography" || command === "bibliographystyle") {
      if (bibliography === "none") bibliography = "bibtex";
      record("\\" + command);
    }
  }

  if (explicit) evidence.set("explicit", "Explicit engine " + explicit);
  if (overleaf) evidence.set("overleaf", "Overleaf compiler " + overleaf);
  // A project-wide pdfLaTeX default may be stale for an edited or alternate Unicode root.
  const compatible = unicode && overleaf === "pdflatex" ? undefined : overleaf;
  const source = explicit ? "explicit" : magic ? "magic" : compatible ? "overleaf" : unicode ? "packages" : "default";
  if (source === "default") evidence.set("default", "No engine-specific signal found. Defaulting to pdflatex.");
  return {
    engine: explicit ?? magic ?? compatible ?? (unicode ? "xelatex" : "pdflatex"),
    bibliography: backend ?? bibliography,
    source, confidence: source === "default" ? "low" : source === "packages" ? "medium" : "high",
    evidence: [...evidence.values()],
  } as const;
}
