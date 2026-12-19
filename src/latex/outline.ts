import { posix } from "node:path";
import { MAX_FILE_READ_BYTES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";

// Paths are the snapshot's logical names. Assets only need a map entry, never their bytes.
export type PaperFiles = ReadonlyMap<string, string>;
export interface Location { file: string; line: number }
export interface Command extends Location {
  command: string;
  argument: string;
  options: string;
  starred: boolean;
}
export interface Check extends Location {
  code: string;
  severity: "warning" | "info";
  message: string;
  key?: string;
}
export interface Section extends Location { level: string; title: string; starred: boolean }
export interface Dependency extends Location {
  command: string;
  argument: string;
  path?: string;
  status: "resolved" | "missing" | "unresolved" | "cycle" | "depth-limit";
}

const maxDepth = 32;
const maxArgument = 4096;

// Bound the work even when a small source expands into very many keys or commands.
export function checkBudget(items: number, source?: string) {
  if (items > 25_000 || (source && Buffer.byteLength(source) > MAX_FILE_READ_BYTES)) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Static analysis limit exceeded.");
  }
}

const sectionNames = new Set(["chapter", "section", "subsection", "subsubsection"]);
export const inputNames = new Set(["input", "include", "subfile"]);
export const referenceNames = new Set(["ref", "eqref", "cref", "Cref", "autoref", "pageref"]);
export const citationNames = new Set(["cite", "citep", "citet", "parencite", "textcite", "autocite", "nocite"]);
const names = new Set([
  ...sectionNames, ...inputNames, "graphicspath", "includegraphics", "documentclass", "begin",
  "usepackage", "RequirePackage", "bibliography", "bibliographystyle", "addbibresource", "bibitem",
  "label", ...referenceNames, ...citationNames,
]);

// Braces shield ']' in optional arguments. Failure is local to the current command.
function readGroup(text: string, start: number, end: number) {
  const close = text[start] === "[" ? "]" : "}";
  let depth = 0;
  for (let i = start + 1; i < end; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "{") depth++;
    else if (!depth && ch === close) {
      return { value: text.slice(start + 1, i).replace(/\r\n[ \t]*/g, "").trim(), next: i + 1 };
    } else if (ch === "}" && depth) depth--;
  }
}

function readArgument(text: string, start: number, command: string) {
  const end = Math.min(text.length, start + maxArgument);
  let i = start;
  function spaces() {
    while (i < end && /\s/.test(text[i])) i++;
  }
  spaces();
  const starred = text[i] === "*";
  if (starred) i++;
  spaces();
  const options: string[] = [];
  while (i < end && text[i] === "[") {
    const group = readGroup(text, i, end);
    if (!group) return;
    options.push(group.value);
    i = group.next;
    spaces();
  }
  const argument = text[i] === "{" ? readGroup(text, i, end)?.value
    : command === "input" ? text.slice(i, end).match(/^[^\s{}]+/)?.[0] : undefined;
  if (argument !== undefined) return { argument, options: options.join(","), starred };
}

function readGraphicPaths(argument: string) {
  const paths: string[] = [];
  for (let i = 0; i < argument.length;) {
    if (/\s/.test(argument[i])) {
      i++;
      continue;
    }
    const group = argument[i] === "{" && readGroup(argument, i, argument.length);
    if (!group) return [...paths, argument.slice(i)];
    paths.push(group.value);
    i = group.next;
  }
  return paths;
}

// Match control symbols in pairs so \% remains text but \\% starts a comment.
const literals = /\\begin\s*\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?(?:\\end\s*\{\1\}|$)|\\verb\*?(?![a-zA-Z*])(\S)[^\n]*?(?:\2|(?=\n)|$)|\\.|%[^\n]*/g;

export function* commandsIn(file: string, source: string, wanted = names): Generator<Command> {
  checkBudget(0, source);
  const raw = source.replace(/\r\n?/g, "\n");
  let program: Command | undefined;
  const text = raw.replace(literals, (token, env, delimiter, offset) => {
    if (!env && !delimiter && token.startsWith("\\")) return token;
    if (!program && token.startsWith("%")) {
      const magic = token.match(/^%\s*!\s*tex\s+(?:ts-)?program\s*=\s*(pdflatex|xelatex|lualatex)\b/i);
      if (magic && !raw.slice(raw.lastIndexOf("\n", offset) + 1, offset).trim()) {
        program = {
          file, line: raw.slice(0, offset).split("\n").length, command: "program",
          argument: magic[1].toLowerCase(), starred: false, options: "",
        };
      }
    }
    // Real CRs were normalized above. Mark comments with CR so the lexer still
    // counts the LF, while argument text elides the commented-out line ending.
    return token.startsWith("%") ? "\r" : token.replace(/[^\n]+/g, " ");
  });
  if (program) yield program;

  let line = 1;
  let cursor = 0;
  let attempts = 0;
  for (const match of text.matchAll(/\\([a-zA-Z@]+|.)/g)) {
    const command = match[1];
    if (!wanted.has(command)) continue;
    checkBudget(++attempts);
    const args = readArgument(text, match.index + match[0].length, command);
    if (!args) continue;
    while (cursor < match.index) if (text[cursor++] === "\n") line++;
    yield { file, line, command, ...args };
  }
}

const dynamic = /[\\{}#$~]/;
const imageExtensions = [".pdf", ".png", ".jpg", ".jpeg", ".eps", ".mps", ".PDF", ".PNG", ".JPG", ".JPEG", ".EPS"];

// Only look up names inside the manifest; never follow a manuscript path on disk.
export function dependency(
  files: PaperFiles, root: string, { file, line, command, argument }: Command,
  graphicPaths: string[] = [],
): Dependency {
  const item = { file, line, command, argument };
  if (!argument || dynamic.test(argument) || posix.isAbsolute(argument)) return { ...item, status: "unresolved" };
  const extensions = command === "includegraphics" ? imageExtensions
    : command === "bibliography" || command === "addbibresource" ? [".bib"] : [".tex"];
  const bases = new Set([".", posix.dirname(root), posix.dirname(file)]);
  for (const dir of ["", ...graphicPaths]) {
    if (dynamic.test(dir) || posix.isAbsolute(dir)) continue;
    for (const base of bases) {
      const name = posix.join(base, dir, argument);
      if (files.has(name)) return { ...item, path: name, status: "resolved" };
      for (const ext of extensions) {
        if (files.has(name + ext)) return { ...item, path: name + ext, status: "resolved" };
      }
    }
  }
  return { ...item, status: graphicPaths.some(p => dynamic.test(p)) ? "unresolved" : "missing" };
}

export function checkDependency(checks: Check[], { file, line, argument, status }: Dependency) {
  if (status === "resolved") return;
  const [code, message] = {
    missing: ["MISSING_FILE", "File not found in this snapshot."],
    unresolved: ["UNRESOLVED_PATH", "A dynamic or external path cannot be resolved statically."],
    cycle: ["INPUT_CYCLE", "Circular input skipped."],
    "depth-limit": ["DEPTH_LIMIT", "Maximum input depth reached."],
  }[status];
  checks.push({ file, line, key: argument, severity: "warning", code, message });
}

export function analyzeOutline(files: PaperFiles, root: string) {
  const commands: Command[] = [];
  const sections: Section[] = [];
  const inputs: Dependency[] = [];
  const graphics: Dependency[] = [];
  const checks: Check[] = [];
  const active = new Set<string>();
  const visited = new Set<string>();
  let graphicPaths: string[] = [];
  let directorySearches = 0;

  function visit(file: string) {
    const source = files.get(file);
    if (source === undefined) throw new OverleafMcpError("INVALID_ARGS", "Missing TeX source.");
    active.add(file);
    visited.add(file);
    for (const token of commandsIn(file, source)) {
      checkBudget(commands.push(token));
      const { command, argument, line, starred } = token;
      if (sectionNames.has(command)) {
        sections.push({ file, line, level: command, title: argument, starred });
      } else if (command === "graphicspath") {
        graphicPaths = readGraphicPaths(argument);
      } else if (command === "includegraphics") {
        directorySearches += 1 + graphicPaths.length;
        checkBudget(directorySearches);
        const image = dependency(files, root, token, graphicPaths);
        graphics.push(image);
        checkDependency(checks, image);
      } else if (inputNames.has(command)) {
        const input = dependency(files, root, token);
        inputs.push(input);
        if (input.path) {
          if (active.has(input.path)) input.status = "cycle";
          else if (active.size >= maxDepth) input.status = "depth-limit";
          else if (!visited.has(input.path)) visit(input.path);
        }
        checkDependency(checks, input);
      }
    }
    active.delete(file);
  }
  visit(root);
  return { root, sections, inputs, graphics, graphicPaths, checks, commands };
}

export type Outline = ReturnType<typeof analyzeOutline>;
