import { redact } from "../utils/redact.js";

export interface Diagnostic {
  code:
    | "LATEX_ERROR"
    | "UNDEFINED_CITATION"
    | "UNDEFINED_REFERENCE"
    | "MULTIPLY_DEFINED_LABEL"
    | "MISSING_FILE"
    | "OVERFULL_HBOX"
    | "UNDERFULL_HBOX"
    | "PACKAGE_WARNING"
    | "BIBTEX_ERROR";
  severity: "warning" | "error";
  message: string;
  file?: string;
  line?: number;
  endLine?: number;
  key?: string;
  amountPt?: number;
}

export interface DiagnosticInput {
  log?: string;
  blg?: string;
  aux?: string;
  compilerOutput?: string;
  pageLimit?: number;
}

const warningKey = /\b(Citation|Reference|Label)\s+[`'"]([^'"]+)['"]/i;
const missingFile = /(?:File\s+|can't find file\s+)[`'"]([^'"]+)['"](?:\s+not found|\.)/i;
const driverError = /^Latexmk:\s*(?:Fatal\b|Errors?\b|Failure\b|Maximum runs\b|.*\bfailed\b)/i;
const blgError =
  /(?:^Repeated entry|^I (?:couldn't|found no|was expecting)|^Illegal,|---line \d+ of file |(?:^|\s)(?:ERROR|FATAL) - |^BibTeX error)/i;

// Bound both the amount of work on a single malformed line and the size of
// the report handed to the client. The original log remains available by slice.
const maxDiagnostics = 500;
const maxLine = 2048;

export function parseDiagnostics({ log, blg, aux, compilerOutput, pageLimit }: DiagnosticInput) {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const reportedKeys = new Set<string>();
  let pageCount: number | undefined;
  let truncated = false;

  function add(item: Diagnostic) {
    const { code, key, file, line, message } = item;
    const keyId = JSON.stringify([code, key]);
    // A .blg or .aux observation without a location corroborates the more
    // precise source warning. Keep distinct references with source locations.
    if (key && (line === undefined || code === "MULTIPLY_DEFINED_LABEL") && reportedKeys.has(keyId)) return;
    const id = JSON.stringify([code, key ?? message, file, line]);
    if (seen.has(id)) return;
    if (diagnostics.length >= maxDiagnostics) {
      truncated = true;
      return;
    }
    if (key) reportedKeys.add(keyId);
    seen.add(id);
    if (file) seen.add(JSON.stringify([code, key ?? message, undefined, line]));
    diagnostics.push({ ...item, message: redact(message) });
  }

  // latexmk's console contains every pass. Once a TeX log is present,
  // keep only explicit errors from the driver itself alongside that log.
  for (const input of [log || compilerOutput, blg]) {
    if (!input) continue;
    const lines = input
      .replace(/on input[ \t]*\r?\n\s*(?:\([^)\r\n]+\)\s*)?line /gi, "on input line ")
      .replace(/^(Output written on [^\r\n]{1,2048})\r?\n[ \t]*(?=\(\d+ pages?\b)/gmi, "$1 ");
    const files: string[] = [];
    for (const match of lines.matchAll(/[^\r\n]+/g)) {
      const text = match[0].slice(0, maxLine).trim();
      if (!text) continue;
      const pages = text.match(/^Output written on .+?\((\d+) pages?\b/i);
      if (pages) pageCount = Number(pages[1]);
      const opened = text.match(/^\((?:\.\/)?([^()]+?\.(?:tex|latex|ltx))(?:\s|$)/i);
      if (opened) files.push(opened[1]);
      if (/^\)+$/.test(text)) files.splice(Math.max(0, files.length - text.length));
      // Tectonic prefixes file-line messages with the diagnostic severity.
      const location = text.replace(/^(?:warning|error):\s+/i, "")
        .match(/^(?:\.\/)?(.+?\.(?:tex|latex|ltx|sty|cls|bbl)):(\d+):\s*(.+)$/i);
      const message = location?.[3] ?? text.replace(/^!\s*/, "");
      const file = location?.[1] ?? files.at(-1);
      const sourceLine = location?.[2] ?? message.match(/\b(?:input )?line (\d+)/i)?.[1];
      const line = sourceLine ? Number(sourceLine) : undefined;
      const warning = { message, file, line, severity: "warning" } as const;
      const missing = message.match(missingFile) ?? message.match(/^Latexmk: Missing input file ['"]([^'"]+)['"]/i);
      const reference = message.match(warningKey);
      const box = message.match(/^(Over|Under)full \\hbox/i);
      const citation = message.match(/didn't find a database entry for(?: key)?\s+["']([^"']+)["']/i);
      if (missing) {
        add({ code: "MISSING_FILE", severity: "error", message, file, line, key: missing[1] });
      } else if (reference && /undefined|multiply defined/i.test(message)) {
        const kind = reference[1].toLowerCase();
        const code = kind === "citation" ? "UNDEFINED_CITATION"
          : kind === "reference" ? "UNDEFINED_REFERENCE" : "MULTIPLY_DEFINED_LABEL";
        add({ ...warning, code, key: reference[2] });
      } else if (citation) {
        add({ ...warning, code: "UNDEFINED_CITATION", key: citation[1] });
      } else if (box) {
        const range = message.match(/at lines? (\d+)(?:--(\d+))?/);
        const amount = message.match(/\((\d+(?:\.\d+)?)pt too wide/);
        add({
          ...warning,
          code: box[1].toLowerCase() === "over" ? "OVERFULL_HBOX" : "UNDERFULL_HBOX",
          line: range ? Number(range[1]) : line,
          endLine: range?.[2] ? Number(range[2]) : undefined,
          amountPt: amount ? Number(amount[1]) : undefined,
        });
      } else if (/^Package \S+ Warning:/i.test(message) || (location && /^warning:/i.test(text))) {
        add({ ...warning, code: "PACKAGE_WARNING" });
      } else if (blgError.test(message)) {
        add({ code: "BIBTEX_ERROR", severity: "error", message, file: message.match(/of file (.+)/i)?.[1], line });
      } else if (location || driverError.test(text) || /^!|^(?:LaTeX|Package \S+) Error:/.test(text)) {
        const start = match.index + match[0].length;
        const next = lines.slice(start, start + maxLine).match(/^(?:\r?\n[^!\r\n]*){0,4}\r?\nl\.(\d+)/);
        add({
          code: "LATEX_ERROR", severity: "error", message, file,
          line: line ?? (next ? Number(next[1]) : undefined),
        });
      }
    }
  }

  if (log && compilerOutput && log !== compilerOutput) {
    for (const [line] of compilerOutput.matchAll(/^Latexmk:[^\r\n]*/gmi)) {
      const message = line.slice(0, maxLine).trim();
      if (driverError.test(message)) add({ code: "LATEX_ERROR", severity: "error", message });
    }
  }

  if (aux) {
    const labels = new Set<string>();
    const cited = new Set<string>();
    const defined = new Set<string>();
    for (const [, command, arg] of aux.matchAll(/^\\(newlabel|citation|bibcite)\{([^{}\r\n]+)\}/gm)) {
      if (arg.length > maxLine) {
        truncated = true;
        continue;
      }
      if (command === "citation") {
        for (const key of arg.split(",")) cited.add(key.trim());
      } else if (command === "bibcite") defined.add(arg);
      else if (labels.has(arg)) {
        add({ code: "MULTIPLY_DEFINED_LABEL", key: arg, severity: "warning", message: "Duplicate label in auxiliary file." });
      } else labels.add(arg);
    }
    // An incomplete first pass without any bibcite records cannot establish
    // whether a citation actually failed to resolve.
    if (defined.size) {
      for (const key of cited) {
        if (key && key !== "*" && !defined.has(key)) {
          add({ code: "UNDEFINED_CITATION", key, severity: "warning", message: "Citation missing from bibliography." });
        }
      }
    }
  }

  const errors = diagnostics.filter(item => item.severity === "error").length;
  return {
    diagnostics,
    errors,
    warnings: diagnostics.length - errors,
    truncated,
    pageCount,
    pageLimit,
    pageLimitExceeded: pageLimit !== undefined && pageCount !== undefined ? pageCount > pageLimit : undefined,
  };
}
