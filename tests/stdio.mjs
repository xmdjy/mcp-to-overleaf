import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startOverleaf } from "./fixtures/overleaf-loopback.mjs";

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const secrets = /private-test-value|test-csrf/;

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

function start(t, env, args) {
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: "pipe" });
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
  const client = new Client({ name: "stdio-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, ...args], env, stderr: "pipe" });
  const protocolErrors = [];
  let stderr = "";
  transport.stderr.on("data", data => { stderr += data; });
  client.onerror = error => protocolErrors.push(error);
  try {
    await client.connect(transport);
    return await run(async (name, params = {}) => {
      const response = await client.callTool({ name: "overleaf_" + name, arguments: params });
      assert.doesNotMatch(JSON.stringify(response), secrets);
      assert.ok(!response.isError, name + ": " + JSON.stringify(response.structuredContent));
      assert.ok(response.structuredContent);
      return response.structuredContent;
    });
  } finally {
    await client.close();
    assert.doesNotMatch(stderr, secrets);
    assert.deepEqual(protocolErrors, [], "Expected only JSON-RPC on stdout");
  }
}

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
    assert.deepEqual(web.state.writes, []);
    const receipt = await call("publish", { project, changeSetId: preview.changeSetId });
    assert.equal(receipt.status, "verified");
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
