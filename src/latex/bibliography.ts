import {
  checkBudget, checkDependency, citationNames, dependency, referenceNames,
  type Dependency, type Location, type Outline, type PaperFiles,
} from "./outline.js";

interface Entry extends Location { type: string; key: string }
interface Mention extends Location { command: string; key: string }

/** Index only entry headers. Track quoted strings and nested values to ignore literal examples,
 * and accept a new header after a broken field list even if its outer delimiter is missing. */
export function parseBib(source: string, file: string) {
  checkBudget(0, source);
  const text = source.replace(/\r\n?/g, "\n");
  const entries: Entry[] = [];
  let line = 1;
  let depth = 0;
  let quoted = false;
  let ignored = false;
  let close = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") line++;
    else if (ch === "\\" && text[i + 1] !== "\n") i++;
    else if (depth) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
    } else if (ch === '"' && close) quoted = !quoted;
    else if (ch === "{" && close) depth++;
    else if (quoted) continue;
    else if (ch === close) {
      close = "";
      ignored = false;
    } else if (ch === "%") {
      const end = text.indexOf("\n", i);
      if (end < 0) break;
      i = end - 1;
    } else if (ch === "@" && !ignored) {
      const header = text.slice(i, i + 1024).match(/^@([a-z]+)\s*([({])/i);
      if (!header) continue;
      const type = header[1].toLowerCase();
      close = header[2] === "{" ? "}" : ")";
      ignored = ["comment", "string", "preamble"].includes(type);
      i += header[0].length - 1;
      const key = text.slice(i + 1, i + 1025).match(/^\s*([^,{}()\s]+)\s*[,})]/)?.[1];
      if (key && !ignored) checkBudget(entries.push({ file, line, type, key }));
      line += header[0].split("\n").length - 1;
    }
  }
  return entries;
}

export function analyzeReferences(files: PaperFiles, outline: Outline) {
  const checks = [...outline.checks];
  const resources: Dependency[] = [];
  const entries: Entry[] = [];
  const citations: Mention[] = [];
  const labels: Mention[] = [];
  const references: Mention[] = [];
  const loaded = new Set<string>();

  for (const token of outline.commands) {
    const { command, file, line, argument } = token;
    if (command === "bibliography" || command === "addbibresource") {
      for (const name of argument.split(",")) {
        const resource = dependency(files, outline.root, { ...token, argument: name.trim() });
        checkBudget(resources.push(resource));
        checkDependency(checks, resource);
        if (resource.path && !loaded.has(resource.path)) {
          loaded.add(resource.path);
          checkBudget(entries.push(...parseBib(files.get(resource.path)!, resource.path)));
        }
      }
    } else if (command === "bibitem") {
      checkBudget(entries.push({ file, line, type: "bibitem", key: argument }));
    } else {
      const mentions = command === "label" ? labels : referenceNames.has(command) ? references
        : citationNames.has(command) ? citations : undefined;
      if (!mentions) continue;
      for (const key of argument.split(",").map(part => part.trim())) {
        if (key && !/[\\{}#]/.test(key)) checkBudget(mentions.push({ file, line, command, key }));
      }
    }
  }

  function warn({ file, line, key }: Entry | Mention, code: string, message: string) {
    checks.push({ file, line, key, code, severity: "warning", message });
  }
  const defined = new Set<string>();
  const available = new Set<string>();
  const cited = new Set<string>();
  for (const label of labels) {
    if (defined.has(label.key)) warn(label, "MULTIPLY_DEFINED_LABEL", "Duplicate label.");
    defined.add(label.key);
  }
  for (const entry of entries) {
    if (available.has(entry.key)) warn(entry, "DUPLICATE_BIB_KEY", "Duplicate bibliography key.");
    available.add(entry.key);
  }
  for (const reference of references) {
    if (!defined.has(reference.key)) warn(reference, "UNDEFINED_REFERENCE", "No matching label found.");
  }
  let allCited = false;
  for (const citation of citations) {
    if (citation.command === "nocite" && citation.key === "*") {
      allCited = true;
      continue;
    }
    if (!available.has(citation.key)) warn(citation, "UNDEFINED_CITATION", "No matching bibliography entry found.");
    cited.add(citation.key);
  }
  if (!allCited) {
    for (const { file, line, key, type } of entries) {
      if (!cited.has(key) && type !== "bibitem") {
        checks.push({
          file, line, key, code: "UNUSED_BIB_ENTRY", severity: "info",
          message: "No citation found in this root. Other documents may use this entry.",
        });
      }
    }
  }
  return { entries, citations, labels, references, resources, checks };
}
