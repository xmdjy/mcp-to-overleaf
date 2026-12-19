import type { Diagnostic } from "../latex/diagnostics.js";
import type { Check, Dependency, Section } from "../latex/outline.js";

const MAX_BLOCK_BYTES = 128 * 1024;
const MAX_TREE_ITEMS = 200;
const MAX_LIST_ITEMS = 100;
const MAX_DIAGNOSTIC_ITEMS = 50;
const MAX_COMMENT_THREADS = 50;

function truncateBytes(text: string, maxBytes = MAX_BLOCK_BYTES): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString("utf8", 0, end) + "\n... (output truncated; narrow line range or limit to inspect more)";
}

export function fencedBlock(content: string, lang = ""): string {
  const bounded = truncateBytes(content);
  const runs = bounded.match(/`+/g);
  const len = Math.max(3, ...(runs?.map(r => r.length + 1) ?? [3]));
  const fence = "`".repeat(len);
  return `${fence}${lang}\n${bounded}${bounded.endsWith("\n") ? "" : "\n"}${fence}`;
}

function boundedList<T>(items: T[], max: number, render: (item: T) => string): string {
  if (!items.length) return "";
  const shown = items.slice(0, max).map(render);
  if (items.length > max) shown.push(`... and ${items.length - max} more`);
  return shown.join("\n");
}

function loc(file?: string, line?: number): string {
  if (!file) return line !== undefined ? `line ${line}` : "";
  return line !== undefined ? `${file}:${line}` : file;
}

export function formatTreeMarkdown(entries: { path: string; kind: string; size?: number }[]): string {
  if (!entries.length) return "";
  const body = boundedList(entries, MAX_TREE_ITEMS, e => {
    const size = e.size !== undefined ? ` (${e.size} B)` : "";
    return `${e.kind.padEnd(4)}  ${e.path}${size}`;
  });
  return "\n\n" + fencedBlock(body);
}

export function formatSourceMarkdown(text: string, startLine: number, path?: string): string {
  if (!text) return "\n\n*(empty)*";
  const lines = text.split("\n");
  const width = String(startLine + lines.length - 1).length;
  const numbered = lines.map((line, i) => `${String(startLine + i).padStart(width)} | ${line}`).join("\n");
  const lang = path?.endsWith(".bib") ? "bibtex" : path?.endsWith(".tex") ? "latex" : "";
  return "\n\n" + fencedBlock(numbered, lang);
}

export function formatOutlineMarkdown(outline: {
  sections: Section[];
  inputs: Dependency[];
  graphics: Dependency[];
  checks: Check[];
  truncated?: boolean;
}): string {
  const parts: string[] = [];
  if (outline.sections.length) {
    const indent: Record<string, string> = { chapter: "", section: "", subsection: "  ", subsubsection: "    " };
    const body = boundedList(outline.sections, MAX_LIST_ITEMS, s =>
      `${indent[s.level] ?? ""}- **${s.title}** (\`${s.file}:${s.line}\`)`,
    );
    parts.push("### Sections\n" + body);
  }
  if (outline.inputs.length) {
    const body = boundedList(outline.inputs, MAX_LIST_ITEMS, d =>
      `- \`${d.path ?? d.argument}\` (${d.status}, from \`${d.file}:${d.line}\`)`,
    );
    parts.push("### Included Files\n" + body);
  }
  if (outline.graphics.length) {
    const body = boundedList(outline.graphics, MAX_LIST_ITEMS, g =>
      `- \`${g.path ?? g.argument}\` (${g.status}, from \`${g.file}:${g.line}\`)`,
    );
    parts.push("### Figures\n" + body);
  }
  if (outline.checks.length) {
    parts.push("### Outline Warnings\n" + formatChecksList(outline.checks));
  }
  if (outline.truncated) parts.push("*(output truncated; pass `limit` or narrower root)*");
  return parts.length ? "\n\n" + truncateBytes(parts.join("\n\n")) : "";
}

export function formatReferencesMarkdown(refs: {
  resources: Dependency[];
  entries: { file: string; line: number; type: string; key: string }[];
  citations: { file: string; line: number; command: string; key: string }[];
  labels: { file: string; line: number; command: string; key: string }[];
  references: { file: string; line: number; command: string; key: string }[];
  truncated?: boolean;
}): string {
  const parts: string[] = [];
  if (refs.resources.length) {
    parts.push(
      "### Bibliography Sources\n" +
        boundedList(refs.resources, MAX_LIST_ITEMS, r => `- \`${r.path ?? r.argument}\` (${r.status})`),
    );
  }
  if (refs.entries.length) {
    parts.push(
      `### Bib Entries (${refs.entries.length})\n` +
        boundedList(refs.entries, MAX_LIST_ITEMS, e => `- \`${e.key}\` (${e.type}, \`${e.file}:${e.line}\`)`),
    );
  }
  if (refs.citations.length) {
    parts.push(
      `### Citations (${refs.citations.length})\n` +
        boundedList(refs.citations, MAX_LIST_ITEMS, c => `- \`\\${c.command}{${c.key}}\` (\`${c.file}:${c.line}\`)`),
    );
  }
  if (refs.labels.length) {
    parts.push(
      `### Labels (${refs.labels.length})\n` +
        boundedList(refs.labels, MAX_LIST_ITEMS, l => `- \`${l.key}\` (\`${l.file}:${l.line}\`)`),
    );
  }
  if (refs.references.length) {
    parts.push(
      `### Cross-References (${refs.references.length})\n` +
        boundedList(refs.references, MAX_LIST_ITEMS, r => `- \`\\${r.command}{${r.key}}\` (\`${r.file}:${r.line}\`)`),
    );
  }
  if (refs.truncated) parts.push("*(output truncated)*");
  return parts.length ? "\n\n" + truncateBytes(parts.join("\n\n")) : "";
}

function formatChecksList(checks: Check[]): string {
  return boundedList(checks, MAX_LIST_ITEMS, c => {
    const key = c.key ? ` \`${c.key}\`` : "";
    return `- [${c.severity}] **${c.code}**${key} (\`${c.file}:${c.line}\`): ${c.message}`;
  });
}

export function formatChecksMarkdown(checks: Check[], truncated?: boolean): string {
  if (!checks.length) return "";
  const suffix = truncated ? "\n\n*(output truncated)*" : "";
  return "\n\n" + truncateBytes(formatChecksList(checks) + suffix);
}

interface CommentThreadView {
  threadId: string;
  resolved?: boolean;
  path?: string;
  line?: number;
  context?: string;
  messages: { content: string; user?: { name?: string; first_name?: string; last_name?: string } | null }[];
}

export function formatCommentsMarkdown(threads: CommentThreadView[]): string {
  if (!threads.length) return "";
  const body = boundedList(threads, MAX_COMMENT_THREADS, t => {
    const state = t.resolved ? "resolved" : "open";
    const where = loc(t.path, t.line);
    const header = `- **${t.threadId}** [${state}]${where ? ` (\`${where}\`)` : ""}`;
    const quoted = t.context ? `\n  > ${t.context.replace(/\r?\n/g, " ")}` : "";
    const msgs = t.messages
      .map(m => {
        const who = m.user?.name || [m.user?.first_name, m.user?.last_name].filter(Boolean).join(" ") || "Collaborator";
        return `\n  - ${who}: ${m.content.replace(/\r?\n/g, "\n    ")}`;
      })
      .join("");
    return header + quoted + msgs;
  });
  return "\n\n" + truncateBytes(body);
}

export function formatDiagnosticsMarkdown(diagnostics: Diagnostic[], truncated?: boolean): string {
  if (!diagnostics.length) return "";
  const body = boundedList(diagnostics, MAX_DIAGNOSTIC_ITEMS, d => {
    const where = loc(d.file, d.line);
    const key = d.key ? ` \`${d.key}\`` : "";
    return `- [${d.severity}] **${d.code}**${key}${where ? ` (\`${where}\`)` : ""}: ${d.message}`;
  });
  const suffix = truncated ? "\n*(diagnostics truncated; read `overleaf_artifact(kind: \"log\")` for full output)*" : "";
  return "\n\n" + truncateBytes(body + suffix);
}

export function formatBuildDetailsMarkdown(summary: {
  root?: string;
  engine?: string;
  observedEngine?: string;
  pageCount?: number;
  pageLimit?: number;
  pageLimitExceeded?: boolean;
  pdfPath?: string;
  diagnostics?: Diagnostic[];
  truncated?: boolean;
}): string {
  const meta = [
    summary.root && `Root \`${summary.root}\``,
    (summary.observedEngine ?? summary.engine) && `Engine \`${summary.observedEngine ?? summary.engine}\``,
    summary.pageCount !== undefined &&
      `Pages: ${summary.pageCount}${summary.pageLimit !== undefined ? ` / limit ${summary.pageLimit}` : ""}${summary.pageLimitExceeded ? " (EXCEEDED)" : ""}`,
    summary.pdfPath && `PDF: \`${summary.pdfPath}\``,
  ].filter(Boolean);
  const lines = meta.length ? "\n\n" + meta.join(" · ") : "";
  const diag = summary.diagnostics?.length ? formatDiagnosticsMarkdown(summary.diagnostics, summary.truncated) : "";
  return lines + diag;
}

export function formatArtifactMarkdown(kind: string, data: Record<string, unknown>, imagesCount: number): {
  metadataSuffix: string;
  verbatimSuffix: string;
} {
  if (kind === "log") {
    const offset = Number(data.logOffset ?? 0);
    const next = Number(data.nextOffset ?? 0);
    const total = Number(data.totalBytes ?? 0);
    const more = data.truncated ? ` (more available; pass \`logOffset: ${next}\`)` : "";
    const meta = `\n\nBytes ${offset}–${next} of ${total}${more}.`;
    const logText = typeof data.log === "string" ? data.log : "";
    return { metadataSuffix: meta, verbatimSuffix: "\n\n" + fencedBlock(logText) };
  }
  if (kind === "pages") {
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const source = typeof data.pageSource === "string" ? data.pageSource : undefined;
    const count = typeof data.pageCount === "number" ? data.pageCount : undefined;
    const details = [
      pages.length && `Pages: [${pages.join(", ")}]${source ? ` (${source})` : ""}`,
      count !== undefined && `Total pages: ${count}`,
      imagesCount > 0 && `Rendered ${imagesCount} PNG image(s).`,
    ].filter(Boolean);
    return { metadataSuffix: details.length ? "\n\n" + details.join(" · ") : "", verbatimSuffix: "" };
  }
  if (kind === "summary") {
    return {
      metadataSuffix: formatBuildDetailsMarkdown({
        root: typeof data.root === "string" ? data.root : undefined,
        engine: typeof data.engine === "string" ? data.engine : undefined,
        observedEngine: typeof data.observedEngine === "string" ? data.observedEngine : undefined,
        pageCount: typeof data.pageCount === "number" ? data.pageCount : undefined,
        pageLimit: typeof data.pageLimit === "number" ? data.pageLimit : undefined,
        pageLimitExceeded: typeof data.pageLimitExceeded === "boolean" ? data.pageLimitExceeded : undefined,
        diagnostics: Array.isArray(data.diagnostics) ? (data.diagnostics as Diagnostic[]) : undefined,
        truncated: typeof data.truncated === "boolean" ? data.truncated : undefined,
      }),
      verbatimSuffix: "",
    };
  }
  return { metadataSuffix: "", verbatimSuffix: "" };
}

export function formatPullPathsMarkdown(applied: string[], conflicts: { path: string }[]): string {
  const parts: string[] = [];
  if (applied.length) {
    parts.push("Applied:\n" + boundedList(applied, MAX_LIST_ITEMS, p => `- \`${p}\``));
  }
  if (conflicts.length) {
    parts.push("Conflicts preserved locally:\n" + boundedList(conflicts, MAX_LIST_ITEMS, c => `- \`${c.path}\``));
  }
  return parts.length ? "\n\n" + truncateBytes(parts.join("\n\n")) : "";
}

export function formatPublishOpsMarkdown(operations: { kind: string; path: string; status: string }[]): string {
  if (!operations.length) return "";
  return "\n\n" + boundedList(operations, MAX_LIST_ITEMS, op => `- [${op.status}] \`${op.kind}\` \`${op.path}\``);
}
