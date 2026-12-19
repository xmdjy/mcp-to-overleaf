import { describe, expect, it } from "vitest";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import { formatErrorResult } from "../src/tools/shared.js";
import {
  formatArtifactMarkdown,
  formatBuildDetailsMarkdown,
  formatChecksMarkdown,
  formatCommentsMarkdown,
  formatOutlineMarkdown,
  formatPublishOpsMarkdown,
  formatPullPathsMarkdown,
  formatReferencesMarkdown,
  formatSourceMarkdown,
  formatTreeMarkdown,
} from "../src/tools/format.js";

describe("rich text formatting for text-only MCP clients", () => {
  it("renders file tree, source lines without mangling LaTeX tokens, and safe backtick fences", () => {
    const tree = formatTreeMarkdown([
      { path: "main.tex", kind: "doc", size: 120 },
      { path: "figures/plot.pdf", kind: "file", size: 4096 },
    ]);
    expect(tree).toContain("main.tex (120 B)");
    expect(tree).toContain("figures/plot.pdf (4096 B)");

    const src = formatSourceMarkdown("See \\ref{fig:token:loss}\n```verbatim```", 10, "main.tex");
    expect(src).toContain("10 | See \\ref{fig:token:loss}");
    expect(src).toContain("11 | ```verbatim```");
    expect(src).toContain("````latex");
  });

  it("renders outline, references, checks, and comments", () => {
    const outline = formatOutlineMarkdown({
      sections: [{ level: "section", title: "Introduction", file: "main.tex", line: 12, starred: false }],
      inputs: [{ command: "input", argument: "sec/intro", path: "sec/intro.tex", status: "resolved", file: "main.tex", line: 10 }],
      graphics: [{ command: "includegraphics", argument: "fig1", path: "figures/fig1.pdf", status: "resolved", file: "sec/intro.tex", line: 5 }],
      checks: [],
    });
    expect(outline).toContain("**Introduction** (`main.tex:12`)");
    expect(outline).toContain("`sec/intro.tex`");
    expect(outline).toContain("`figures/fig1.pdf`");

    const refs = formatReferencesMarkdown({
      resources: [{ command: "bibliography", argument: "custom", path: "custom.bib", status: "resolved", file: "main.tex", line: 40 }],
      entries: [{ file: "custom.bib", line: 1, type: "article", key: "vaswani2017" }],
      citations: [{ file: "main.tex", line: 15, command: "citep", key: "vaswani2017" }],
      labels: [{ file: "main.tex", line: 12, command: "label", key: "sec:intro" }],
      references: [{ file: "main.tex", line: 20, command: "ref", key: "sec:intro" }],
    });
    expect(refs).toContain("`vaswani2017`");
    expect(refs).toContain("`\\citep{vaswani2017}`");
    expect(refs).toContain("`sec:intro`");

    const checks = formatChecksMarkdown([
      { file: "main.tex", line: 22, code: "UNDEFINED_REFERENCE", severity: "warning", key: "fig:missing", message: "Undefined label" },
    ]);
    expect(checks).toContain("[warning] **UNDEFINED_REFERENCE** `fig:missing` (`main.tex:22`): Undefined label");

    const comments = formatCommentsMarkdown([
      {
        threadId: "t1",
        resolved: false,
        path: "main.tex",
        line: 30,
        context: "ablation results",
        messages: [{ content: "Clarify dataset split", user: { name: "Advisor" } }],
      },
    ]);
    expect(comments).toContain("**t1** [open] (`main.tex:30`)");
    expect(comments).toContain("> ablation results");
    expect(comments).toContain("Advisor: Clarify dataset split");
  });

  it("renders build diagnostics, artifact log slices/pages, pull paths, publish ops, and error hints", () => {
    const build = formatBuildDetailsMarkdown({
      root: "acl_latex.tex",
      observedEngine: "pdflatex",
      pageCount: 9,
      pageLimit: 8,
      pageLimitExceeded: true,
      pdfPath: "/tmp/output.pdf",
      diagnostics: [{ code: "OVERFULL_HBOX", severity: "warning", file: "acl_latex.tex", line: 84, message: "12pt too wide" }],
    });
    expect(build).toContain("Pages: 9 / limit 8 (EXCEEDED)");
    expect(build).toContain("OVERFULL_HBOX");

    const logArtifact = formatArtifactMarkdown("log", { log: "LaTeX Warning: ...", logOffset: 0, nextOffset: 18, totalBytes: 100, truncated: true }, 0);
    expect(logArtifact.metadataSuffix).toContain("Bytes 0–18 of 100");
    expect(logArtifact.verbatimSuffix).toContain("LaTeX Warning: ...");

    const pagesArtifact = formatArtifactMarkdown("pages", { pages: [1, 2], pageSource: "remote", pageCount: 3 }, 0);
    expect(pagesArtifact.metadataSuffix).toContain("Pages: [1, 2] (remote)");
    expect(pagesArtifact.metadataSuffix).toContain("Total pages: 3");

    expect(formatPullPathsMarkdown(["main.tex"], [{ path: "refs.bib" }])).toContain("Conflicts preserved locally");
    expect(formatPublishOpsMarkdown([{ kind: "update_doc", path: "main.tex", status: "verified" }])).toContain("[verified] `update_doc` `main.tex`");

    const err = formatErrorResult(new OverleafMcpError("AMBIGUOUS_ROOT", "Multiple roots found.", {
      details: { candidates: ["main.tex", "supplementary.tex"] },
      nextAction: "Specify root.",
    }));
    const text = err.content[0].type === "text" ? err.content[0].text : "";
    expect(text).toContain("`main.tex`, `supplementary.tex`");
  });
});
