import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { loadConfig, MAX_ASSET_BYTES, MAX_LOG_SLICE_BYTES, MAX_RENDER_BYTES, MAX_RETAINED_BUILDS } from "../src/config.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import { createSnapshot } from "../src/overleaf/snapshot.js";
import { CompileRunner } from "../src/latex/compiler.js";
import { readArtifact, pruneBuilds } from "../src/latex/artifacts.js";
import { parseDiagnostics } from "../src/latex/diagnostics.js";
import { parseSyncTeX, resolvePages } from "../src/latex/synctex.js";

describe("structured LaTeX diagnostics", () => {
  it("deduplicates log and terminal diagnostics, preserving keys, lines, layout and page limits", () => {
    const log = [
      "(./main.tex",
      "! Undefined control sequence.",
      "l.14 \\broken",
      "Package natbib Warning: Citation `missing' on page 1 undefined on input line 15.",
      "LaTeX Warning: Reference `fig:unknown' on page 1 undefined on input line 19.",
      "Overfull \\hbox (12.5pt too wide) in paragraph at lines 20--23",
      "Underfull \\hbox (badness 5000) in paragraph at lines 26--27",
      "Package hyperref Warning: Token not allowed in a PDF string on input line 33.",
      "! LaTeX Error: File `missing.sty' not found.",
      "Output written on output.pdf (11 pages, 10658 bytes).",
    ].join("\n");
    const report = parseDiagnostics({
      log,
      compilerOutput: log,
      blg: 'Warning--I didn\'t find a database entry for "missing"\nRepeated entry---line 9 of file refs.bib',
      aux: "\\newlabel{fig:a}{{1}{1}}\n\\newlabel{fig:a}{{2}{8}}",
      pageLimit: 10,
    });
    expect(report).toMatchObject({ errors: 3, warnings: 6, pageCount: 11, pageLimit: 10, pageLimitExceeded: true });
    expect(report.diagnostics).toMatchObject([
      { code: "LATEX_ERROR", severity: "error", file: "main.tex", line: 14 },
      { code: "UNDEFINED_CITATION", key: "missing", line: 15 },
      { code: "UNDEFINED_REFERENCE", key: "fig:unknown", line: 19 },
      { code: "OVERFULL_HBOX", line: 20, endLine: 23, amountPt: 12.5 },
      { code: "UNDERFULL_HBOX", line: 26 },
      { code: "PACKAGE_WARNING", line: 33 },
      { code: "MISSING_FILE", key: "missing.sty" },
      { code: "BIBTEX_ERROR", line: 9, file: "refs.bib" },
      { code: "MULTIPLY_DEFINED_LABEL", key: "fig:a" },
    ]);
  });

  it("handles file-line errors, wrapped warnings, Biber, aux labels and a one-page output", () => {
    const result = parseDiagnostics({
      log: "LaTeX Warning: Label `a' multiply defined.\nLaTeX Warning: Citation 'missing' on page 1 undefined on input\n line 20.",
      compilerOutput: "./parts/chapter.tex:7: Missing $ inserted.\nOutput written on a.pdf (1 page, 123 bytes).",
      blg: "[50] Utils.pm:410> ERROR - Cannot find 'no.bib'!",
      aux: "\\newlabel{a}{}\n\\newlabel{a}{}\n\\citation{ok,missing,*}\n\\bibcite{ok}{1}",
      pageLimit: 1,
    });
    expect(result).toMatchObject({ pageCount: 1, pageLimitExceeded: false });
    expect(result.diagnostics).toMatchObject([
      { code: "MULTIPLY_DEFINED_LABEL", key: "a" },
      { code: "UNDEFINED_CITATION", key: "missing", line: 20 },
      { code: "LATEX_ERROR", file: "parts/chapter.tex", line: 7 },
      { code: "BIBTEX_ERROR" },
    ]);
    expect(parseDiagnostics({ log: "No pages of output.", pageLimit: 8 }).pageLimitExceeded).toBeUndefined();
  });

  it("coalesces repeated diagnostics from latexmk while retaining distinct occurrences", () => {
    const report = parseDiagnostics({
      log: [
        "(./main.tex",
        "LaTeX Warning: Reference 'foo' on page 1 undefined on input line 12.",
        "LaTeX Warning: Reference 'foo' on page 1 undefined on input line 22.",
        "Output written on output.pdf (4 pages,",
        "999 bytes).",
      ].join("\n"),
      compilerOutput: [
        "LaTeX Warning: Reference 'foo' on page 1 undefined on input line 12.",
        "Latexmk: Missing input file 'missing.tex' (or dependence on it) from following:",
      ].join("\n"),
    });
    expect(report.diagnostics).toMatchObject([
      { code: "UNDEFINED_REFERENCE", key: "foo", file: "main.tex", line: 12 },
      { code: "UNDEFINED_REFERENCE", key: "foo", file: "main.tex", line: 22 },
      { code: "MISSING_FILE", key: "missing.tex" },
    ]);
  });
});

const context = {
  projectId: "0123456789abcdef01234567",
  editorId: "ed",
  remoteBuildId: "remote-id",
  clsiServerId: "server",
  outputManifest: [{ path: "output.pdf" }],
};
const locate = { file: "sections/body.tex", line: 12, column: 3 };
const gz = gzipSync([
  "SyncTeX Version:1",
  "Input:1:/compile/./sections/body.tex",
  "Input:2:/compile/appendix/body.tex",
  "Content:",
  "{1",
  "[2,12:300,451:401,20,3",
  "}1",
  "{2",
  "(1,12:300,450:401,20,3",
  "x1,12:1,1",
  ")",
  "}2",
  "{3",
  "h1,12,3:300,451:401,20,3",
  "}3",
].join("\n"));

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function privateDir() {
  const dir = mkdtempSync(join(tmpdir(), "latex-m2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("bounded page lookup", () => {
  it("resolves exact lines and unambiguous project-relative paths, ignoring repeated coordinates", () => {
    expect(parseSyncTeX(gz, locate)).toEqual([2, 3]);
    expect(parseSyncTeX(gz, { ...locate, file: "body.tex" })).toEqual([]);
    expect(parseSyncTeX(gz, { ...locate, line: 13 })).toEqual([]);
  });

  it("prefers remote hits to the CLI, the gzip index and explicit pages in order", async () => {
    const dir = privateDir();
    writeFileSync(join(dir, "output.synctex.gz"), gz);
    const pdfPath = join(dir, "output.pdf");
    writeFileSync(pdfPath, "%PDF-1.5\n");
    const input = { locate, pdfPath, remoteContext: context, pages: [1], tools: { synctex: true } };
    const runProcess = async (cmd: string, args: string[]) => {
      if (cmd !== "synctex" || args.slice(0, -1).join(" ") !== "view -i 12:3:sections/body.tex -o") throw new Error();
      const cliDir = dirname(args.at(-1)!);
      if (!readFileSync(join(cliDir, "output.synctex")).equals(gunzipSync(gz))) throw new Error("unsafe CLI index");
      if (existsSync(join(cliDir, "output.synctex.gz"))) throw new Error("CLI could choose the gzip index");
      return { code: 0, stdout: "SyncTeX result begin\nPage:5\nPage:5\nPage:6\n", stderr: "" };
    };
    const remote = async () => [4];
    expect(await resolvePages({ ...input, remote, runProcess })).toEqual({ pages: [4], pageSource: "remote" });
    expect(await resolvePages({ ...input, runProcess, maxPages: 1 })).toEqual({ pages: [5], pageSource: "synctex" });
    const offline = async () => { throw new OverleafMcpError("NETWORK_ERROR", "offline"); };
    expect(await resolvePages({ ...input, remote: offline, tools: {} })).toEqual({ pages: [2, 3], pageSource: "synctex.gz" });
    writeFileSync(join(dir, "output.synctex.gz"), "invalid input");
    expect(await resolvePages({ ...input, tools: {} })).toEqual({ pages: [1], pageSource: "explicit" });
    expect(await resolvePages({ locate, pdfPath })).toEqual({ pages: [], pageSource: "pdf_path" });
  });

  it("refuses unsafe locators and propagates cancellation during remote lookup", async () => {
    const input = { locate, pdfPath: join(privateDir(), "output.pdf"), remoteContext: context, pages: [1] };
    await expect(resolvePages({ ...input, locate: { file: "../x", line: 5 } })).rejects.toMatchObject({ code: "INVALID_PATH" });
    const remote = async () => { throw new OverleafMcpError("CANCELLED", "cancelled"); };
    await expect(resolvePages({ ...input, remote })).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("can use the CLI with an uncompressed index", async () => {
    const dir = privateDir();
    writeFileSync(join(dir, "output.pdf"), "%PDF-1.5\n");
    writeFileSync(join(dir, "output.synctex"), "SyncTeX Version:1\n");
    const result = await resolvePages({
      locate, pdfPath: join(dir, "output.pdf"), tools: { synctex: true },
      runProcess: async () => ({ code: 0, stdout: "Page:4", stderr: "" }),
    });
    expect(result).toEqual({ pageSource: "synctex", pages: [4] });
  });

  it("never invokes a native parser on an over-limit compressed index", async () => {
    const dir = privateDir();
    writeFileSync(join(dir, "output.pdf"), "%PDF-1.5\n");
    writeFileSync(join(dir, "output.synctex.gz"), gzipSync(Buffer.alloc(MAX_ASSET_BYTES + 1)));
    const result = await resolvePages({
      locate, pdfPath: join(dir, "output.pdf"), pages: [1], tools: { synctex: true },
      runProcess: async () => ({ code: 0, stdout: "Page:4", stderr: "" }),
    });
    expect(result).toEqual({ pageSource: "explicit", pages: [1] });
  });
});


function setup() {
  const homeDir = privateDir();
  const config = loadConfig({ OVERLEAF_MCP_HOME: homeDir });
  const state = new StateStore(config);
  cleanups.push(() => state.close());
  const snapshot = createSnapshot("proj", "web", [{ path: "main.tex", kind: "doc", sha256: "a".repeat(64) }]);
  const runner = new CompileRunner(config, state);
  const input = {
    snapshot,
    profile: "profile",
    root: "main.tex",
    engine: "pdflatex",
    localDiverged: false,
    remote: async ({ buildDir }: { buildDir: string }) => {
      writeFileSync(join(buildDir, "output.pdf"), "%PDF-1.5\n");
      writeFileSync(join(buildDir, "output.log"), "! untrusted draft text\nOutput written on a.pdf (9 pages, 25 bytes).\n");
      writeFileSync(join(buildDir, "refs.blg"), "Repeated entry---line 9 of file refs.bib");
      writeFileSync(join(buildDir, "output.aux"), "\\newlabel{a}{}\n\\newlabel{a}{}");
      return { status: "error", remoteContext: context, compilerVersion: "2024" } as const;
    },
  };
  async function compile() {
    const summary = await runner.run(input);
    return { build: state.getBuild(summary.buildId)!, workspace: snapshot, homeDir };
  }
  return { homeDir, runner, input, state, compile };
}

describe("compile pipeline", () => {
  it("guards unpublished edits and discloses the override for a failed build with a PDF", async () => {
    const { input, runner, state, homeDir } = setup();
    const diverged = { ...input, localDiverged: true };
    await expect(runner.run(diverged)).rejects.toMatchObject({ code: "LOCAL_DIVERGED" });
    expect(existsSync(join(homeDir, "builds"))).toBe(false);
    const summary = await runner.run({ ...diverged, allowDivergedRemote: true, pageLimit: 8 });
    expect(summary).toMatchObject({
      localDiverged: true,
      pageCount: 9,
      pageLimitExceeded: true,
      errors: 2,
      warnings: 1,
      status: "error",
      snapshotId: input.snapshot.snapshotId,
    });
    const build = state.getBuild(summary.buildId)!;
    expect(summary.pdfPath).toBe(join(homeDir, "builds", build.buildId, "output.pdf"));
    expect(JSON.parse(build.remoteContextJson!)).toEqual(context);
    expect(JSON.parse(build.summaryJson)).toMatchObject({ profile: "profile", localDiverged: true });
    expect(readFileSync(join(homeDir, "state.sqlite")).includes("untrusted draft text")).toBe(false);
    const result = await readArtifact({ homeDir, build, kind: "summary", workspace: createSnapshot("proj", "local", []) });
    expect(result.data).toMatchObject({ stale: true, ...JSON.parse(JSON.stringify(summary)) });
  });

  it("keeps separate build directories and content identities without substituting old PDFs", async () => {
    const { homeDir, input, runner, state } = setup();
    const first = await runner.run(input);
    const repeat = await runner.run(input);
    expect(first.buildId).not.toBe(repeat.buildId);
    expect(first.buildIdentityHash).toBe(repeat.buildIdentityHash);
    const remote = async () => ({ status: "error", compilerVersion: "2025" } as const);
    const next = await runner.run({ ...input, remote });
    expect(first.buildIdentityHash).not.toBe(next.buildIdentityHash);
    expect(next.pdfPath).toBeUndefined();
    const build = state.getBuild(next.buildId)!;
    await expect(readArtifact({ homeDir, build, kind: "pdf" })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("uses the TeX banner for engine and version when the Web response omits them", async () => {
    const { runner, input } = setup();
    const remote = async ({ buildDir }: { buildDir: string }) => {
      writeFileSync(join(buildDir, "output.log"), "This is LuaHBTeX, Version 1.22.0 (TeX Live 2025)\n");
      return { status: "success" as const };
    };
    expect(await runner.run({ ...input, remote })).toMatchObject({ engine: "lualatex", compilerVersion: "1.22.0" });
  });

  it("prunes the oldest private build directory together with its database entry", async () => {
    const { runner, input, state } = setup();
    const first = await runner.run(input);
    const remote = async () => ({ status: "error" as const });
    for (let i = 0; i < MAX_RETAINED_BUILDS; ++i) await runner.run({ ...input, remote });
    expect(state.getBuild(first.buildId)).toBeUndefined();
    expect(existsSync(first.pdfPath!)).toBe(false);
  });

  it("propagates cancellation, maps transport timeouts and removes interrupted output", async () => {
    const { homeDir, input, runner } = setup();
    await expect(runner.run({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "CANCELLED" });
    let failedDir: string | undefined;
    const remote = async ({ buildDir }: { buildDir: string }) => {
      failedDir = buildDir;
      throw new OverleafMcpError("TIMEOUT", "timeout");
    };
    await expect(runner.run({ ...input, remote })).rejects.toMatchObject({ code: "COMPILE_TIMEOUT" });
    expect(failedDir).toContain(homeDir);
    expect(existsSync(failedDir!)).toBe(false);
  });
});

describe("private build artifacts", () => {
  it("keeps split UTF-8 characters intact across byte-based log slices", async () => {
    const args = await setup().compile();
    const source = "abc研究";
    writeFileSync(join(args.build.buildDir, "output.log"), source);
    const first = await readArtifact({ ...args, kind: "log", logLimit: 5 });
    const next = await readArtifact({ ...args, kind: "log", logOffset: Number(first.data.nextOffset) });
    expect(first.data.log).toBe("abc");
    expect(next.data.log).toBe("研究");
  });

  it("bounds byte slices, rejects expired or redirected artifacts and prunes only owned directories", async () => {
    const args = await setup().compile();
    const { build, homeDir } = args;
    const logPath = join(build.buildDir, "output.log");
    writeFileSync(logPath, "abc" + "x".repeat(MAX_LOG_SLICE_BYTES + 1));
    const result = await readArtifact({ ...args, kind: "log", logOffset: 3 });
    expect(result.data).toMatchObject({ stale: false, log: "x".repeat(MAX_LOG_SLICE_BYTES), nextOffset: MAX_LOG_SLICE_BYTES + 3 });
    const expired = { ...build, expiresAt: Date.now() - 1 };
    await expect(readArtifact({ ...args, build: expired, kind: "log" })).rejects.toMatchObject({ code: "ARTIFACT_EXPIRED" });
    const forged = { ...build, buildDir: homeDir };
    await expect(readArtifact({ ...args, build: forged, kind: "log" })).rejects.toMatchObject({ code: "INVALID_PATH" });
    await pruneBuilds(homeDir, [forged]);
    expect(existsSync(logPath)).toBe(true);
    await pruneBuilds(homeDir, [build]);
    expect(existsSync(logPath)).toBe(false);
  });

  it("returns the exact PDF and resolved pages without a renderer and avoids rendering on lookup failure", async () => {
    const args = await setup().compile();
    const remote = async () => [2, 3, 4, 5, 6, 7];
    const result = await readArtifact({ ...args, kind: "pages", locate, remote, tools: {} });
    expect(result.images).toEqual([]);
    expect(result.data).toMatchObject({
      renderFallback: "pdf_path",
      pdfPath: join(args.build.buildDir, "output.pdf"),
      pages: [2, 3, 4, 5, 6],
    });
    const fallback = await readArtifact({
      ...args, kind: "pages", locate, tools: { pdftoppm: true },
      runProcess: async () => { throw new Error("No pages were requested."); },
    });
    expect(fallback.data).toMatchObject({ pages: [], renderFallback: "pdf_path" });
  });

  it.each(["pdftoppm", "mutool"])("renders only requested pages via %s and enforces the aggregate PNG budget", async tool => {
    const args = await setup().compile();
    const options = { ...args, kind: "pages" as const, pages: [2, 4], tools: { [tool]: true } };
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    function renderer(bytes: Buffer) {
      return async (command: string, argv: string[]) => {
        if (command !== tool) throw new Error("wrong renderer");
        const poppler = tool === "pdftoppm";
        const flag = (key: string) => Number(argv[argv.indexOf(key) + 1]);
        if (poppler && !(flag("-scale-to") > 0 && flag("-scale-to") <= 4096)) throw new Error("unbounded page");
        if (!poppler && !(flag("-w") === 4096 && flag("-h") === 4096 && flag("-r") === 144)) {
          throw new Error("unbounded page");
        }
        const path = poppler ? argv.at(-1) + ".png" : argv[argv.indexOf("-o") + 1];
        const page = poppler ? argv[argv.indexOf("-f") + 1] : argv.at(-1)!;
        if (poppler && argv[argv.indexOf("-l") + 1] !== page) throw new Error("unbounded range");
        writeFileSync(path, Buffer.concat([png, bytes, Buffer.from(page)]));
        return { code: 0, stdout: "", stderr: "" };
      };
    }
    const result = await readArtifact({ ...options, runProcess: renderer(Buffer.alloc(0)) });
    expect(result.images).toEqual(["2", "4"].map(page => ({
      type: "image", mimeType: "image/png", data: Buffer.concat([png, Buffer.from(page)]).toString("base64"),
    })));
    const large = renderer(Buffer.alloc(MAX_RENDER_BYTES / 2));
    await expect(readArtifact({ ...options, runProcess: large })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });
});

