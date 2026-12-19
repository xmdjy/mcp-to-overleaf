import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startOverleaf } from "./fixtures/overleaf-loopback.mjs";

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const secrets = /private-test-value|test-csrf|private-browser-header|private-expired-value/;

test("the built CLI is directly executable", () => {
  assert.ok(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n"));
  if (process.platform !== "win32") assert.equal(statSync(bin).mode & 0o777, 0o755);
});

function environment(t) {
  const home = mkdtempSync(join(tmpdir(), "mcp stdio-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return {
    // Use the absolute Node executable, with no Git, TeX or PDF renderer on PATH.
    PATH: home,
    ...(process.platform === "win32" && { SYSTEMROOT: process.env.SYSTEMROOT, USERPROFILE: home, TEMP: home, TMP: home }),
    HOME: home,
    OVERLEAF_MCP_HOME: join(home, "private"),
    OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS: "true",
  };
}

function start(t, env, args, entry = bin) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: "pipe" });
  let output = "", errors = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { errors += data; });
  const done = once(child, "close");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  return {
    child,
    async finish(code = 0) {
      assert.equal((await done)[0], code, errors);
      assert.doesNotMatch(output + errors, secrets);
      return output;
    },
  };
}

async function session(env, args, run) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, ...args], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr.on("data", data => { stderr += data; });
  try {
    return await runClient(transport, run);
  } finally {
    assert.doesNotMatch(stderr, secrets);
  }
}

async function runClient(transport, run) {
  const client = new Client({ name: "stdio-test", version: "1" });
  const protocolErrors = [];
  client.onerror = error => protocolErrors.push(error);
  try {
    await client.connect(transport);
    return await run(async (name, params = {}, expectedError) => {
      const response = await client.callTool({ name: "overleaf_" + name, arguments: params });
      assert.doesNotMatch(JSON.stringify(response), secrets);
      if (expectedError) {
        assert.equal(response.isError, true);
        assert.equal(response.structuredContent?.error.code, expectedError);
      } else {
        assert.ok(!response.isError, name + ": " + JSON.stringify(response.structuredContent));
      }
      assert.ok(response.structuredContent);
      return response.structuredContent;
    });
  } finally {
    await client.close();
    assert.deepEqual(protocolErrors, [], "Expected only JSON-RPC on stdout");
  }
}

test("built setup previews and installs the same runnable server entry in a temporary home", async t => {
  const env = environment(t);
  const path = join(env.HOME, ".gemini", "config", "mcp_config.json");
  const setup = async (...args) => {
    const { child, finish } = start(t, env, ["setup", "--json", ...args]);
    child.stdin.end();
    return JSON.parse(await finish());
  };
  const preview = await setup("--dry-run");
  assert.equal(preview.configPath, path);
  assert.equal(existsSync(path), false);
  const saved = await setup();
  assert.deepEqual(saved.entry, preview.entry);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).mcpServers.overleaf, {
    command: realpathSync.native(process.execPath), args: [bin],
  });
});

test("pure chat connects and binds a fresh Web profile, checks status, pulls and builds", { timeout: 60000 }, async t => {
  const runtime = environment(t);
  const manuscript = String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
Figure \includegraphics{plot.pdf}
\end{document}
`;
  const figure = Buffer.from("%PDF-1.4\n% test figure\n%%EOF\n");
  const web = await startOverleaf(t, runtime.HOME, manuscript, figure);
  const entry = fileURLToPath(new URL("./fixtures/stdio-chat.mjs", import.meta.url));
  const { child, finish } = start(t, { ...runtime, ...web.env }, [], entry);
  // Use the SDK stream transport on the child pipes so finish() can also
  // inspect every byte of stdout and stderr, including non-tool messages.
  const transport = new StdioServerTransport(child.stdout, child.stdin);
  try {
    await runClient(transport, async call => {
      assert.equal((await call("status")).auth.web, "unconfigured");
      const project = web.origin + "/project/" + web.state.project._id;
      const credential = [
        "curl '" + project + "'",
        "  -H 'User-Agent: Fixture Browser/1'",
        "  -H 'Authorization: Bearer private-browser-header'",
        "  -b 'overleaf_session2=private-test-value'",
      ].join(" \\\n");
      const connected = await call("connect", { credential, project, alias: "paper" });
      assert.equal(connected.connected, true);
      assert.equal(connected.mode, "web");
      assert.equal(connected.origin, web.origin);
      assert.equal(connected.storageBackend, "file");
      assert.equal(connected.binding.alias, "paper");

      const status = await call("status", { project: "paper" });
      assert.equal(status.auth.web, "verified");
      assert.equal(status.project.projectId, web.state.project._id);
      assert.equal(status.compile.remote, true);
      const pull = await call("pull", { project: "paper", action: "materialize" });
      assert.deepEqual(pull.conflicts, []);
      assert.equal(readFileSync(join(pull.localRoot, "main.tex"), "utf8"), manuscript);
      assert.deepEqual(readFileSync(join(pull.localRoot, "plot.pdf")), figure);
      const build = await call("build", { project: "paper", target: "remote" });
      assert.equal(build.status, "success");
      assert.equal(build.sourceVerification, "matched");
      assert.equal(build.pageCount, 2);

      // A failed renewal must not disclose the paste or displace a good session.
      await call("connect", { credential: "private-expired-value", project }, "AUTH_EXPIRED");
      assert.equal((await call("status", { refresh: true })).auth.web, "verified");
    });
  } finally {
    child.stdin.end();
    await finish();
  }
  assert.ok(web.state.connections > 0, "Expected an authenticated WebSocket");
  assert.equal(web.state.compile.rootResourcePath, "main.tex");
  assert.deepEqual(web.state.writes, []);
  assert.deepEqual(web.state.errors, []);
});

test("free Web account publishes an edit and figure, builds, locates a page and reconnects", { timeout: 60000 }, async t => {
  const manuscript = [
    "\\documentclass{article}",
    "\\usepackage{graphicx}",
    "\\begin{document}",
    "\\section{Introduction}\\label{sec:intro}",
    "See Figure~\\ref{fig:result}.",
    "\\end{document}",
    "",
  ].join("\n");
  const runtime = environment(t);
  const web = await startOverleaf(t, runtime.HOME, manuscript);
  const env = { ...runtime, ...web.env, OVERLEAF_MCP_BASE_URL: web.origin };
  async function cli(args, input = "", code = 0) {
    const { child, finish } = start(t, env, args);
    child.stdin.end(input);
    return finish(code);
  }

  assert.match(await cli(["--version"]), /^\d+\.\d+\.\d+/);
  assert.match(await cli(["--help"]), /projects/);
  await cli(["auth", "--cookie=private-test-value"], "", 1);
  const paste = [
    "curl '" + web.origin + "/project'",
    "  -H 'User-Agent: Fixture Browser/1'",
    "  -b 'overleaf_session2=private-test-value'",
  ].join(" \\\n");
  await cli(["auth", "--mode", "web", "--stdin", "--file-store"], paste + "\n");
  assert.match(await cli(["auth", "status"]), /file/);
  assert.match(await cli(["projects"]), /Local fixture/);
  assert.equal(JSON.parse(await cli(["doctor", "--json"])).auth.web, "verified");

  async function locateFigure(call, buildId) {
    const pages = await call("artifact", { buildId, kind: "pages", locate: { file: "main.tex", line: 8 } });
    assert.equal(pages.pageSource, "remote");
    assert.deepEqual(pages.pages, [2]);
    assert.equal(pages.renderFallback, "pdf_path");
    assert.equal(readFileSync(pages.pdfPath, "utf8"), "%PDF-1.4\n% compiled manuscript\n%%EOF\n");
  }

  const { project, receipt, build } = await session(env, [], async call => {
    const status = await call("status");
    assert.equal(status.auth.web, "verified");
    assert.equal(status.compile.remote, true);
    assert.ok(Object.values(status.local).every(installed => !installed));
    const { projects } = await call("inspect", { view: "projects" });
    const project = projects[0].projectId;
    assert.equal(project, "abc123abc123abc123abc123");
    const { localRoot, conflicts } = await call("pull", { project, action: "materialize" });
    assert.deepEqual(conflicts, []);
    const path = join(localRoot, "main.tex");
    assert.equal(readFileSync(path, "utf8"), manuscript);

    const inspect = (view, options) => call("inspect", { project, view, ...options });
    assert.deepEqual((await inspect("tree")).entries.map(e => e.path), ["main.tex"]);
    const snippet = await inspect("source", { path: "main.tex", startLine: 5, endLine: 5 });
    assert.equal(snippet.text, "See Figure~\\ref{fig:result}.");
    const { sections } = await inspect("outline");
    assert.equal(sections[0].title, "Introduction");
    assert.equal(sections[0].line, 4);
    const { labels, references } = await inspect("references");
    assert.equal(labels[0].key, "sec:intro");
    assert.equal(references[0].key, "fig:result");
    const { checks } = await inspect("checks");
    assert.ok(checks.some(c => c.code === "UNDEFINED_REFERENCE" && c.severity === "warning" && c.line === 5));
    const { threads, coverage } = await inspect("comments", { includeContext: true });
    assert.equal(coverage, "complete");
    assert.equal(threads[0].line, 5);
    assert.equal(threads[0].context, "Figure");
    assert.equal(threads[0].messages[0].content, "Please add the figure.");

    const edited = manuscript.replace("\\end{document}", [
      "\\newpage",
      "\\begin{figure}",
      "\\includegraphics{plot.pdf}",
      "\\caption{Résultats}\\label{fig:result}",
      "\\end{figure}",
      "\\end{document}",
    ].join("\n"));
    const figure = Buffer.from("%PDF-1.4\n%\x80\xff\n%%EOF\n", "latin1");
    writeFileSync(path, edited);
    writeFileSync(join(localRoot, "plot.pdf"), figure);
    const preview = await inspect("diff", { direction: "publish" });
    assert.equal(preview.transport, "web-ot");
    assert.deepEqual(preview.conflicts, []);
    assert.deepEqual(preview.changes.map(c => [c.path, c.status, c.action]), [
      ["main.tex", "outgoing", "modify"],
      ["plot.pdf", "outgoing", "add"],
    ]);
    assert.equal(preview.reviewMetadata.atRisk, true);
    assert.deepEqual(preview.warnings, ["REVIEW_METADATA_AT_RISK", "ASSET_UPLOAD_RISK"]);
    assert.deepEqual(preview.assetUploadRisk.paths, ["plot.pdf"]);
    assert.deepEqual(web.state.writes, []);
    const receipt = await call("publish", { project, changeSetId: preview.changeSetId });
    assert.equal(receipt.status, "verified");
    assert.deepEqual(receipt.warnings, preview.warnings);
    assert.deepEqual(receipt.assetUploadRisk, preview.assetUploadRisk);
    assert.equal(receipt.changeSetId, preview.changeSetId);
    assert.deepEqual(receipt.operations.map(op => op.kind), ["upload_asset", "update_doc"]);
    assert.deepEqual(web.state.writes, ["upload", "applyOtUpdate"]);
    assert.deepEqual(web.state.files["plot.pdf"], figure);
    assert.equal(web.state.files["main.tex"], edited);

    const build = await call("build", { project, target: "remote" });
    assert.equal(build.status, "success");
    assert.equal(build.target, "remote");
    assert.equal(build.sourceVerification, "matched");
    assert.equal(build.localDiverged, false);
    assert.equal(build.pageCount, 2);
    await locateFigure(call, build.buildId);
    return { project, receipt, build };
  });

  await session(env, ["serve"], async call => {
    const { latestBuild, sync } = await call("status", { project });
    assert.equal(sync.localDiverged, false);
    assert.equal(latestBuild.buildId, build.buildId);
    assert.equal(latestBuild.stale, false);
    const summary = await call("artifact", { buildId: build.buildId, kind: "summary" });
    assert.equal(summary.snapshotId, build.snapshotId);
    assert.equal(summary.pageCount, 2);
    // Resume the original editor/build session using only retained metadata.
    await locateFigure(call, build.buildId);
    const requests = web.state.requests;
    const replay = await call("publish", { project, changeSetId: receipt.changeSetId });
    assert.deepEqual(replay, receipt);
    assert.equal(web.state.requests, requests);
    assert.deepEqual(web.state.writes, ["upload", "applyOtUpdate"]);
  });

  await cli(["auth", "logout"]);
  assert.doesNotMatch(await cli(["auth", "status"]), /"storageBackend"/);
  assert.deepEqual(web.state.errors, []);
});

test("stdio exits cleanly on EOF and supported signals", { timeout: 30000 }, async t => {
  const env = environment(t);
  const endings = process.platform === "win32" ? ["EOF"] : ["EOF", "SIGINT", "SIGTERM", "EPIPE"];
  for (const reason of endings) {
    const { child, finish } = start(t, env, ["serve"]);
    const request = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }) + "\n";
    child.stdin.write(request);
    await once(child.stdout, "data");
    if (reason === "EOF") child.stdin.end();
    else if (reason === "EPIPE") {
      child.stdout.destroy();
      child.stdin.write(request);
    } else child.kill(reason);
    const response = await finish();
    assert.deepEqual(JSON.parse(response), { jsonrpc: "2.0", id: 1, result: {} });
  }
});

const pullFaults = ["rename", "link", "cleanup", "EOF", ...(process.platform === "win32" ? [] : ["SIGTERM"])];
for (const fault of pullFaults) {
  const crash = !["EOF", "SIGTERM"].includes(fault);
  const title = crash ? "recovers a pull interrupted after " + fault : "drains active pulls on " + fault;
  test(title, { timeout: 30000 }, async t => {
    const runtime = environment(t);
    const web = await startOverleaf(t, runtime.HOME, "new Figure");
    const env = { ...runtime, ...web.env, OVERLEAF_MCP_BASE_URL: web.origin };
    const auth = start(t, env, ["auth", "--mode", "web", "--stdin", "--file-store"]);
    auth.child.stdin.end("curl '" + web.origin + "/project' -H 'User-Agent: Fixture Browser/1' -b 'overleaf_session2=private-test-value'\n");
    await auth.finish();

    const { loadConfig } = await import("../dist/config.js");
    const { ensureWorkspace } = await import("../dist/backends/local/workspace.js");
    const { StateStore } = await import("../dist/overleaf/state-store.js");
    const { scanWorkspace, sha256 } = await import("../dist/overleaf/snapshot.js");
    const { projectKey } = await import("../dist/overleaf/project-resolver.js");
    const { existsSync, statSync, readdirSync } = await import("node:fs");
    const config = loadConfig(env);
    const state = new StateStore(config);
    t.after(() => state.close());
    const binding = {
      origin: web.origin, projectId: web.state.project._id, alias: "paper", workspaceId: "test",
      profile: "default", syncBackend: "web", reviewPolicy: "warn", roots: [], include: [], exclude: [],
    };
    const key = projectKey(binding);
    const root = await ensureWorkspace(config.homeDir, binding.workspaceId);
    const target = join(root, "main.tex");
    writeFileSync(target, "old Figure");
    writeFileSync(join(root, "second.tex"), "would be deleted");
    state.saveBinding(binding);
    state.recordPull(binding, "main.tex", (await scanWorkspace(config.homeDir, root, key)).entries, []);
    const { changeSetId } = await session(env, [], call => call("pull", { project: "paper", action: "preview" }));
    const preload = new URL("./fixtures/pull-fault.mjs", import.meta.url).href;
    const hooks = [env.NODE_OPTIONS, "--import=" + preload].filter(Boolean).join(" ");
    const { child, finish } = start(t, { ...env, PULL_FAULT: fault, NODE_OPTIONS: hooks }, ["serve"]);
    child.stderr.on("data", chunk => {
      if (!chunk.toString().includes("ready-to-drain")) return;
      if (fault === "EOF") child.stdin.end();
      else child.kill(fault);
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "overleaf_pull", arguments: { project: "paper", action: "apply", changeSetId } },
    }) + "\n");
    await finish(crash ? 77 : 0);
    if (crash) {
      assert.equal(state.pendingPull(binding).length, 1);
      assert.equal(state.getBaseline(key, "main.tex").sha256, sha256("old Figure"));
      if (fault === "rename") assert.equal(existsSync(target), false);
      else assert.equal(statSync(target).nlink, fault === "link" ? 2 : 1);
      // Reopen through a plain read. Recovery must precede the workspace scan.
      await session(env, [], call => call("inspect", { project: "paper", view: "tree" }));
    }
    const expected = fault === "rename" ? "old Figure" : "new Figure";
    assert.equal(readFileSync(target, "utf8"), expected);
    assert.equal(statSync(target).nlink, 1);
    assert.deepEqual(state.pendingPull(binding), []);
    assert.equal(state.getBaseline(key, "main.tex").sha256, sha256(expected));
    assert.equal(state.getBaseline(key, "second.tex").sha256, sha256("would be deleted"));
    assert.deepEqual(readdirSync(root).sort(), ["main.tex", "second.tex"]);
    state.acquireProjectLock(binding)();
  });
}
