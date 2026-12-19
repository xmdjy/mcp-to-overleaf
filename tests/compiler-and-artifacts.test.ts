import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { CompileRunner } from "../src/latex/compiler.js";
import { createBuildDirectory, readArtifact } from "../src/latex/artifacts.js";
import { parseSyncTeX } from "../src/latex/synctex.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import { createSnapshot, storeBlob } from "../src/overleaf/snapshot.js";
import { StateStore } from "../src/overleaf/state-store.js";
import type { BuildRecord, SourceSnapshot } from "../src/overleaf/types.js";
import { runProcess } from "../src/utils/process-runner.js";

const ok = { code: 0, stdout: "", stderr: "" };
const failed = { ...ok, code: 1 };
const hasUnixIds = !!(process.getuid && process.getgid);

describe("local compilation", () => {
  let config: Config;
  let state: StateStore;
  let input: { snapshot: SourceSnapshot; root: string; engine: string; localDiverged: boolean };
  const image = "texlive/texlive:2025";
  const unsafe = join("tests", "fixtures", "papers", "unsafe-project");
  const source = readFileSync(join(unsafe, "main.tex"), "utf8");

  beforeEach(async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "mcp builds "));
    config = loadConfig({ OVERLEAF_MCP_HOME: homeDir, OVERLEAF_MCP_DOCKER_IMAGE: image });
    state = new StateStore(config);
    const snapshot = createSnapshot("project", "local", [
      { path: "paper/main.tex", kind: "doc", sha256: await storeBlob(homeDir, Buffer.from(source)) },
      { path: "latexmkrc", kind: "doc", sha256: await storeBlob(homeDir, readFileSync(join(unsafe, "latexmkrc"))) },
    ]);
    input = { root: "paper/main.tex", engine: "pdflatex", localDiverged: true, snapshot };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    state.close();
    rmSync(config.homeDir, { force: true, recursive: true });
  });

  it("does not report a requested remote engine as an observation without compiler metadata or a banner", async () => {
    const runner = new CompileRunner(config, state);
    const summary = await runner.run({
      ...input, target: "remote", localDiverged: false, remote: async () => ({ status: "error" }),
    });
    expect(summary).toMatchObject({
      requestedEngine: "pdflatex", observedEngine: "unknown", engineSource: "unknown", engine: "unknown",
    });
  });

  it.each(["latexmk", "docker", "tectonic"] as const)("refuses %s before starting any process when policy disables local builds", async target => {
    const run = vi.fn();
    const runner = new CompileRunner({ ...config, allowLocalCompile: false }, state, run);
    await expect(runner.run({ ...input, target })).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["pdflatex", "-pdf", "pdfTeX"],
    ["xelatex", "-xelatex", "XeTeX"],
    ["lualatex", "-lualatex", "LuaHBTeX"],
  ])("isolates %s, ignores latexmkrc, and normalizes and persists diagnostics", async (engine, flag, banner) => {
    const progress = vi.fn();
    let src = "", out = "";
    const runner = new CompileRunner(config, state, async (command, args, options) => {
      expect(command).toBe("latexmk");
      expect(args).toEqual(expect.arrayContaining([
        "-norc", flag, "-no-shell-escape", "-synctex=1", "-recorder", "-interaction=nonstopmode", "-file-line-error",
      ]));
      expect(args).not.toContain("-shell-escape");
      expect(args.at(-1)).toBe("./paper/main.tex");
      out = args.find(a => a.startsWith("-outdir="))!.slice("-outdir=".length);
      src = options!.cwd!;
      expect(out).not.toBe(src);
      expect(readFileSync(join(src, input.root), "utf8")).toBe(source);
      expect(existsSync(join(src, "latexmkrc"))).toBe(true);
      writeFileSync(join(out, "main.pdf"), "%PDF-1.6");
      writeFileSync(join(out, "main.log"), [
        "This is " + banner + ", Version 1.2",
        join(src, input.root) + ":2: Undefined control sequence.",
        "Output written on main.pdf (4 pages, 12 bytes).",
      ].join("\n"));
      writeFileSync(join(out, "main.blg"), "Repeated entry---line 5 of file refs.bib");
      writeFileSync(join(out, "main.aux"), "\\newlabel{x}{}\n\\newlabel{x}{}");
      return { ...failed, stdout: "Latexmk: Missing input file 'main.aux'\nLatexmk: Fatal error: cannot complete build" };
    });
    const result = await runner.run({ ...input, engine, target: "latexmk", progress, pageLimit: 3 });
    expect(progress).toHaveBeenCalled();
    expect(result).toMatchObject({
      engine, target: "latexmk", status: "error", compilerVersion: "1.2",
      pageCount: 4, pageLimitExceeded: true, errors: 3, warnings: 1,
    });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ file: input.root, line: 2, code: "LATEX_ERROR" }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "LATEX_ERROR", severity: "error", message: "Latexmk: Fatal error: cannot complete build",
    }));
    expect(result.diagnostics.some(d => d.code === "MISSING_FILE")).toBe(false);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(result.pdfPath!, "utf8")).toBe("%PDF-1.6");
    const build = state.getBuild(result.buildId)!;
    const saved = await readArtifact({ homeDir: config.homeDir, kind: "summary", build, workspace: input.snapshot });
    expect(saved.data).toMatchObject({ stale: false, engine, backend: "local", target: "latexmk", status: "error" });
  });

  it("uses only final-pass diagnostics and a wrapped page footer, while retaining the native SyncTeX root", async () => {
    const runner = new CompileRunner(config, state, async (_, args, options) => {
      const out = args.find(arg => arg.startsWith("-outdir="))!.slice(8);
      writeFileSync(join(out, "main.pdf"), "%PDF-1.7");
      writeFileSync(join(out, "main.log"), "Output written on manuscript.pdf\r\n(12 pages, 123456 bytes).");
      const file = join(options!.cwd!, input.root);
      writeFileSync(join(out, "main.synctex"), "SyncTeX Version:1\nInput:1:" + file + "\n{4\nx1,9:1,1\n}4");
      return {
        ...ok, stdout: "LaTeX Warning: Citation 'resolved' undefined on input line 5.\nOutput written on main.pdf (1 page, 11 bytes).",
        stderr: "LaTeX Warning: Reference 'fixed' undefined on input line 7.\nLatexmk: Missing input file 'main.aux'",
      };
    });
    const result = await runner.run({ ...input, target: "latexmk", pageLimit: 11 });
    expect(result).toMatchObject({ diagnostics: [], pageCount: 12, pageLimitExceeded: true, status: "success" });
    const build = state.getBuild(result.buildId)!;
    expect(JSON.parse(build.summaryJson).syncTeXPrefix).toBe(join(build.buildDir, "src") + sep);
    const options = { homeDir: config.homeDir, kind: "pages" as const, build };
    expect((await readArtifact({ ...options, locate: { file: input.root, line: 9 } })).data.pages).toEqual([4]);
    expect((await readArtifact({ ...options, locate: { file: "main.tex", line: 9 } })).data.pages).toEqual([]);
  });

  it("never searches the source tree for executables, even when PATH contains only relative entries", async () => {
    vi.stubEnv("PATH", ["", ".", "tools"].join(delimiter));
    const runner = new CompileRunner(config, state, async (_cmd, _args, options) => {
      expect(options?.env?.PATH).toBeTruthy();
      expect(options?.env?.PATH?.split(delimiter)).not.toContain(".");
      throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "missing");
    });
    await expect(runner.run({ ...input, target: "latexmk" })).rejects.toMatchObject({ code: "COMPILER_NOT_FOUND" });
    expect(readdirSync(join(config.homeDir, "builds"))).toEqual([]);
  });

  it("does not let a root filename supply options or shell syntax to latexmk", async () => {
    const run = vi.fn();
    const root = "draft$(example).tex";
    const snapshot = createSnapshot("project", "local", [{ ...input.snapshot.entries[0], path: root }]);
    const runner = new CompileRunner(config, state, run);
    await expect(runner.run({ ...input, snapshot, root, target: "latexmk" })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([".ltx", ".latex"])("accepts a detector-selected %s root in the local compiler", async suffix => {
    const root = "draft" + suffix;
    const snapshot = createSnapshot("project", "local", [{ ...input.snapshot.entries[0], path: root }]);
    const runner = new CompileRunner(config, state, async (_, args) => {
      expect(args.at(-1)).toBe("./" + root);
      const out = args.find(a => a.startsWith("-outdir="))!.slice(8);
      writeFileSync(join(out, "draft.pdf"), "%PDF-1.7");
      return ok;
    });
    expect(await runner.run({ ...input, snapshot, root, target: "latexmk" })).toMatchObject({ root, status: "success" });
  });

  it("enforces restrictive kpathsea file access in the native compiler process", async () => {
    vi.stubEnv("openin_any", "a");
    const runner = new CompileRunner(config, state, async (_, __, options) => {
      const child = await runProcess(process.execPath, ["-e", "console.log(process.env.openin_any,process.env.openout_any)"], options);
      expect(child.stdout.trim()).toBe("p p");
      return failed;
    });
    await runner.run({ ...input, target: "latexmk" });
  });

  it("permits shell escape only by explicit configuration and keeps rc files disabled", async () => {
    const runner = new CompileRunner({ ...config, allowShellEscape: true }, state, async (_, args) => {
      expect(args).toContain("-shell-escape");
      expect(args).not.toContain("-no-shell-escape");
      expect(args).toContain("-norc");
      return failed;
    });
    expect((await runner.run({ ...input, target: "latexmk" })).status).toBe("error");
  });

  it("rejects a missing Docker image before run and never pulls it", async () => {
    const run = vi.fn(async () => failed);
    const runner = new CompileRunner(config, state, run);
    await expect(runner.run({ ...input, target: "docker" })).rejects.toMatchObject({
      code: "COMPILER_NOT_FOUND", nextAction: expect.stringContaining("docker pull " + image),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("docker", expect.arrayContaining(["image", "inspect", image]), expect.anything());
  });

  it("mounts the exact source read-only without host secrets or network, normalizes /src and keeps SyncTeX", async () => {
    vi.stubEnv("OVERLEAF_TOKEN", "SECRET");
    vi.stubEnv("OVERLEAF_COOKIE", "SECRET");
    vi.stubEnv("MCP_GIT_TOKEN", "SECRET");
    vi.stubEnv("DOCKER_HOST", "SECRET");
    vi.stubEnv("PATH", ["relative-bin", "", process.env.PATH].join(delimiter));
    const invoked: string[] = [];
    const runner = new CompileRunner(config, state, async (command, args, options) => {
      invoked.push(command + " " + args[0]);
      expect(JSON.stringify([args, options?.env])).not.toContain("SECRET");
      // Exercise the real process boundary with the actual compiler options.
      const probe = await runProcess(process.execPath, ["-e", "console.log(JSON.stringify(process.env))"], options);
      expect(probe.stdout).not.toContain("SECRET");
      expect(probe.stdout).not.toContain("relative-bin");
      if (args[0] === "image" || args[0] === "info") return ok;
      expect(args).toEqual(expect.arrayContaining([
        "--rm", "--network=none", "--pull=never", "/src", image, "latexmk", "-no-shell-escape", "-norc", "-outdir=/out",
      ]));
      expect(args.join(" ")).not.toContain("docker.sock");
      const src = args.find(a => a.endsWith(":/src:ro"))!.slice(0, -8);
      const out = args.find(a => a.endsWith(":/out:rw"))!.slice(0, -8);
      expect(src).not.toBe(out);
      expect(readFileSync(join(src, input.root), "utf8")).toBe(source);
      writeFileSync(join(out, "main.log"), "/src/paper/main.tex:15: Error!\n/src/chapters/src/body.tex:2: Missing $ inserted.");
      writeFileSync(join(out, "main.synctex.gz"), gzipSync("SyncTeX Version:1\nInput:1:/src/paper/main.tex\n{5\nx1,15:10,20\n}5"));
      writeFileSync(join(out, "main.pdf"), "%PDF-1.5");
      return { ...failed, stderr: "/src/paper/main.tex:16: Another error!\n/src/chapters/src/body.tex:2: Missing $ inserted." };
    });
    const result = await runner.run({ ...input, target: "docker" });
    expect(invoked).toEqual(["docker image", ...(hasUnixIds ? ["docker info"] : []), "docker run"]);
    expect(result.diagnostics.map(d => [d.file, d.line])).toEqual([[input.root, 15], ["chapters/src/body.tex", 2]]);
    const build = state.getBuild(result.buildId)!;
    expect(JSON.parse(build.summaryJson)).toMatchObject({ dockerImage: image });
    const artifact = await readArtifact({
      homeDir: config.homeDir, build, kind: "pages", tools: {}, locate: { file: input.root, line: 15 },
    });
    expect(artifact.data).toMatchObject({ pages: [5], renderFallback: "pdf_path" });
  });

  it.skipIf(!hasUnixIds).each(["rootless", "userns", "seccomp"])("honors cached Docker %s mapping without opening staging permissions", async option => {
    let probes = 0, runs = 0;
    const runner = new CompileRunner(config, state, async (_, args) => {
      if (args[0] === "image") return ok;
      if (args[0] === "info") {
        ++probes;
        expect(args).toEqual(["info", "--format", "{{json .SecurityOptions}}"]);
        return { ...ok, stdout: JSON.stringify(["name=" + option]) };
      }
      ++runs;
      if (option === "seccomp") {
        expect(args).toContain("--user");
        expect(args[args.indexOf("--user") + 1]).toBe(process.getuid!() + ":" + process.getgid!());
      } else expect(args).not.toContain("--user");
      expect(args).toContain("--network=none");
      const src = args.find(arg => arg.endsWith(":/src:ro"))!.slice(0, -8);
      const out = args.find(arg => arg.endsWith(":/out:rw"))!.slice(0, -8);
      for (const path of [src, out, join(src, input.root)]) expect(statSync(path).mode & 0o077).toBe(0);
      return failed;
    });
    await runner.run({ ...input, target: "docker" });
    await runner.run({ ...input, target: "docker" });
    expect({ probes, runs }).toEqual({ probes: 1, runs: 2 });
  });

  it.each(["pdflatex", "lualatex", "auto", "xelatex"])("discloses a Tectonic preview for %s", async engine => {
    const runner = new CompileRunner(config, state, async (command, args) => {
      expect(command).toBe("tectonic");
      expect(args).toEqual(expect.arrayContaining(["--synctex", "--outdir", "--untrusted", "./paper/main.tex"]));
      writeFileSync(join(args[args.indexOf("--outdir") + 1], "main.pdf"), "%PDF-1.5");
      return ok;
    });
    const result = await runner.run({ ...input, engine, target: "tectonic" });
    expect(result).toMatchObject({
      status: "success", purpose: "preview", compatibility: "unverified", compatibilityWarning: expect.stringContaining(engine),
    });
    const build = state.getBuild(result.buildId)!;
    expect((await readArtifact({ homeDir: config.homeDir, kind: "summary", build })).data)
      .toMatchObject({ purpose: "preview", compatibility: "unverified" });
  });

  it("parses Tectonic console diagnostics with logical filenames when no log is kept", async () => {
    const runner = new CompileRunner(config, state, async () => ({
      ...failed, stderr: "warning: paper/main.tex:3: Underfull \\hbox (badness 4200)\nerror: paper/main.tex:4: Undefined control sequence",
    }));
    const summary = await runner.run({ ...input, target: "tectonic" });
    expect(summary.diagnostics).toMatchObject([
      { file: "paper/main.tex", code: "UNDERFULL_HBOX", severity: "warning", line: 3 },
      { file: "paper/main.tex", code: "LATEX_ERROR", severity: "error", line: 4 },
    ]);
  });

  it("prefers the project target and skips incompatible toolchains in auto mode", async () => {
    const run = vi.fn(async (name: string) => name === "biber" ? failed : ok);
    const runner = new CompileRunner(config, state, run);
    const options = { target: "auto" as const, engine: "xelatex", remoteAvailable: true, localOnly: true };
    expect(await runner.resolveTarget({ ...options, defaultTarget: "remote" })).toBe("remote");
    expect(run).not.toHaveBeenCalled();
    expect(await runner.resolveTarget({ ...options, bibliography: "biber" })).toBe("docker");
    const tools = { latexmk: false, docker: false, tectonic: true };
    expect(await runner.resolveTarget({ ...options, tools })).toBe("tectonic");
    expect(await runner.resolveTarget({ ...options, tools, engine: "lualatex" })).toBe("remote");
    await expect(runner.resolveTarget({ ...options, tools, engine: "pdflatex", remoteAvailable: false }))
      .rejects.toMatchObject({ code: "NO_COMPATIBLE_COMPILER", nextAction: expect.any(String) });
  });

  it.each(["web", "git", "local"] as const)("never falls back to native compilers for an untrusted %s snapshot", async backend => {
    const run = vi.fn(async () => ok);
    const runner = new CompileRunner(config, state, run);
    const snapshot = { ...input.snapshot, backend };
    const request = { ...input, snapshot, target: "auto" as const, engine: "xelatex",
      tools: { latexmk: true, tectonic: true, docker: false }, localDiverged: false };
    await expect(runner.run(request)).rejects.toMatchObject({ code: "NO_COMPATIBLE_COMPILER" });
    const remote = vi.fn(async () => ({ status: "success" as const }));
    expect((await runner.run({ ...request, remote })).target).toBe("remote");
    expect(remote).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(await runner.resolveTarget({ ...request, tools: { docker: true }, remoteAvailable: true })).toBe("docker");
    expect(run).toHaveBeenCalledWith("docker", expect.arrayContaining(["image", "inspect"]), expect.anything());
  });

  it("binds native trust to an exact project URL and respects an explicit preference without trusting other native tools", async () => {
    const id = "a".repeat(24);
    const projectKey = "https://ce.example/project/" + id;
    const trusted = loadConfig({ OVERLEAF_MCP_HOME: config.homeDir, OVERLEAF_MCP_TRUSTED_PROJECTS: projectKey.toUpperCase() + "/" });
    expect(trusted.trustedProjects).toEqual([projectKey]);
    expect(() => loadConfig({ OVERLEAF_MCP_TRUSTED_PROJECTS: id })).toThrow(OverleafMcpError);
    const runner = new CompileRunner(trusted, state, async () => ok);
    const options = { engine: "xelatex", tools: { latexmk: true, tectonic: true, docker: false }, remoteAvailable: true };
    expect(await runner.resolveTarget({ ...options, projectKey })).toBe("latexmk");
    expect(await runner.resolveTarget({ ...options, projectKey: "https://other.example/project/" + id })).toBe("remote");
    expect(await runner.resolveTarget({ ...options, defaultTarget: "latexmk" })).toBe("latexmk");
    expect(await runner.resolveTarget({ ...options, tools: { ...options.tools, latexmk: false }, defaultTarget: "latexmk" })).toBe("remote");
  });

  it("never retries a genuine manuscript error on a different target", async () => {
    const remote = vi.fn();
    const invocations: string[] = [];
    const runner = new CompileRunner(config, state, async (name, args) => {
      invocations.push(name);
      if (args.includes("-v") || args.includes("--version")) return ok;
      return { ...failed, stderr: "! Undefined control sequence." };
    });
    const result = await runner.run({ ...input, target: "auto", localOnly: true, remote });
    expect(invocations).toEqual(["latexmk", "pdflatex", "latexmk"]);
    expect(result).toMatchObject({ target: "latexmk", status: "error", errors: 1 });
    expect(remote).not.toHaveBeenCalled();
  });

  it("cleans up the daemon container on cancellation even when docker run is killed", async () => {
    const controller = new AbortController();
    let container: string | undefined;
    const runner = new CompileRunner(config, state, async (_, args, options) => {
      if (args[0] === "image" || args[0] === "info") return ok;
      if (args[0] === "run") {
        container = args[args.indexOf("--name") + 1];
        controller.abort();
        throw new OverleafMcpError("CANCELLED", "cancelled");
      }
      expect(options?.signal?.aborted).not.toBe(true);
      expect(args).toContain(container);
      expect(args[0]).toBe("rm");
      container = undefined;
      return ok;
    });
    await expect(runner.run({ ...input, target: "docker", signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
    expect(container).toBeUndefined();
    expect(readdirSync(join(config.homeDir, "builds"))).toEqual([]);
  });

  it.each(["abort", "timeout"])("terminates compiler descendants and removes private staging after %s", async mode => {
    const controller = new AbortController();
    const started = join(config.homeDir, "started");
    const late = join(config.homeDir, "late");
    const descendant = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(started)}, "ready");
      setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, "orphan"), 1800);
    `;
    const program = `
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {stdio:"ignore"});
      setInterval(() => {}, 5000);
    `;
    const runner = new CompileRunner(config, state, (_cmd, _args, options) =>
      runProcess(process.execPath, ["-e", program], options));
    const pending = runner.run({ ...input, target: "latexmk", timeoutSec: 1, signal: controller.signal });
    const outcome = pending.catch(error => error);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true));
    if (mode === "abort") controller.abort();
    expect(await outcome).toMatchObject({ code: mode === "abort" ? "CANCELLED" : "COMPILE_TIMEOUT" });
    expect(readdirSync(join(config.homeDir, "builds"))).toEqual([]);
    await delay(1900);
    expect(existsSync(late)).toBe(false);
  }, 10000);
});

describe("local page inspection", () => {
  const dockerImage = "texlive/texlive:2025";
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const index = "SyncTeX Version:1\nInput:1:/src/./chapters/method.tex\n{3\nx1,15:100,200\n}3";
  const locate = { file: "chapters/method.tex", line: 15 };
  let homeDir: string;
  let build: BuildRecord;
  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), "local artifacts "));
    const dir = await createBuildDirectory(homeDir);
    build = {
      ...dir, projectKey: "paper", root: "paper.tex", engine: "pdflatex", target: "docker", status: "success",
      snapshotId: "snapshot", buildIdentityHash: "identity", summaryJson: JSON.stringify({ dockerImage }),
      expiresAt: Date.now() + 60000,
    };
    writeFileSync(join(dir.buildDir, "output.pdf"), "%PDF-1.6");
    writeFileSync(join(dir.buildDir, "output.synctex.gz"), gzipSync(index));
  });
  afterEach(() => rmSync(homeDir, { recursive: true, force: true }));

  it.each(["pdftoppm", "mutool"])("queries the logical Docker path with host synctex and renders the located page via %s", async tool => {
    const runProcess = vi.fn(async (name: string, args: string[]) => {
      if (name === "synctex") {
        const text = readFileSync(join(dirname(args.at(-1)!), "output.synctex"), "utf8");
        if (args[2] !== "15:0:chapters/method.tex" || !text.includes("Input:1:chapters/method.tex\n")) return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "Page:2\n", stderr: "" };
      }
      expect(name).toBe(tool);
      const poppler = tool === "pdftoppm";
      expect(poppler ? args[1] : args.at(-1)).toBe("2");
      const output = poppler ? args.at(-1) + ".png" : args[args.indexOf("-o") + 1];
      writeFileSync(output, png);
      return { code: 0, stdout: "", stderr: "" };
    });
    const result = await readArtifact({
      build, homeDir, kind: "pages", locate, tools: { synctex: true, [tool]: true }, runProcess,
    });
    expect(result.data).toMatchObject({ pages: [2], pageSource: "synctex" });
    expect(result.images).toEqual([{ type: "image", mimeType: "image/png", data: png.toString("base64") }]);
  });

  it("does not confuse a project root filename with a chapter of the same name", async () => {
    const runProcess = vi.fn(async () => ({ ...ok, stdout: "Page:3\n" }));
    const result = await readArtifact({
      build, homeDir, kind: "pages", locate: { ...locate, file: "method.tex" }, pages: [1], runProcess, tools: { synctex: true },
    });
    expect(result.data).toMatchObject({ pages: [1], pageSource: "explicit", renderFallback: "pdf_path" });
    expect(runProcess).not.toHaveBeenCalled();
  });

  it("normalizes only known SyncTeX staging roots and never matches absolute path suffixes", () => {
    const gzip = (path: string) => gzipSync("Input:1:" + path + "\n{2\nx1,5:1,2\n}2");
    const root = { file: "main.tex", line: 5 };
    for (const prefix of ["./", "/compile/", "/src/./"]) expect(parseSyncTeX(gzip(prefix + root.file), root)).toEqual([2]);
    const nested = gzip("/work/src/appendix/main.tex");
    expect(parseSyncTeX(nested, root)).toEqual([]);
    expect(parseSyncTeX(nested, root, "/work/src")).toEqual([]);
    expect(parseSyncTeX(nested, { ...root, file: "appendix/main.tex" }, "/work/src")).toEqual([2]);
    expect(parseSyncTeX(gzip("C:\\work\\src\\main.tex"), root, "C:\\work\\src\\")).toEqual([2]);
    expect(parseSyncTeX(gzip("main.tex\nInput:1:appendix/main.tex"), root)).toEqual([]);
  });

  it("keeps the PDF fallback when base64 encoding would overflow the stdio response", async () => {
    const runProcess = async (_name: string, args: string[]) => {
      writeFileSync(args.at(-1) + ".png", Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024 - 16)]));
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await readArtifact({
      build, homeDir, kind: "pages", pages: [1], runProcess, tools: { pdftoppm: true },
    });
    expect(result.data.renderFallback).toBe("pdf_path");
    expect(result.images).toHaveLength(0);
  });

  it("uses only the build's still-configured local image, mounting just the PDF and a temporary output directory", async () => {
    const options = { build, homeDir, kind: "pages" as const, locate, tools: { docker: true } };
    const runProcess = vi.fn(async (name: string, args: string[]) => {
      expect(name).toBe("docker");
      if (args[0] === "image" || args[0] === "info") return { code: 0, stdout: "local", stderr: "" };
      expect(args).toEqual(expect.arrayContaining([
        "--rm", "--network=none", "--pull=never", dockerImage, "pdftoppm", "-f", "3",
        join(build.buildDir, "output.pdf") + ":/input.pdf:ro",
      ]));
      const dir = args.find(arg => arg.endsWith(":/out:rw"))!.slice(0, -8);
      expect(dirname(dir)).toBe(build.buildDir);
      writeFileSync(join(dir, "page-3.png"), png);
      return { code: 0, stdout: "", stderr: "" };
    });
    for (const image of [undefined, "unrelated/image"]) {
      const result = await readArtifact({ ...options, runProcess, dockerImage: image });
      expect(result.data).toMatchObject({ renderFallback: "pdf_path", pages: [3] });
    }
    expect(runProcess).not.toHaveBeenCalled();
    const result = await readArtifact({ ...options, runProcess, dockerImage });
    expect(result.images).toHaveLength(1);
    expect(runProcess).toHaveBeenCalledTimes(hasUnixIds ? 3 : 2);
    const missing = vi.fn(async () => ({ code: 1, stdout: "", stderr: "" }));
    const fallback = await readArtifact({ ...options, dockerImage, runProcess: missing });
    expect(missing).toHaveBeenCalledTimes(1);
    expect(fallback.data).toMatchObject({ renderFallback: "pdf_path", pages: [3], pdfPath: join(build.buildDir, "output.pdf") });
  });
});
