import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const projectId = "abc123abc123abc123abc123";

test("terminal authentication and project discovery over the built stdio binary", { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "mcp-stdio-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Replace only the network boundary in each otherwise unmodified child process.
  const fixture = new URL("./fixtures/overleaf-fetch.mjs", import.meta.url).href;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    OVERLEAF_MCP_HOME: join(home, "private"),
    OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS: "true",
    OVERLEAF_MCP_BASE_URL: "https://overleaf.test",
  };
  function start(args) {
    const child = spawn(process.execPath, ["--import", fixture, bin, ...args], { env, stdio: "pipe" });
    let output = "",
      errors = "";
    child.stdout.on("data", data => {
      output += data;
    });
    child.stderr.on("data", data => {
      errors += data;
    });
    const done = once(child, "close");
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    return {
      child,
      async finish(code = 0) {
        assert.equal((await done)[0], code, errors);
        assert.doesNotMatch(output + errors, /private-test-value|test-csrf/);
        return output;
      },
    };
  }
  async function cli(args, input = "", code = 0) {
    const { child, finish } = start(args);
    child.stdin.end(input);
    return finish(code);
  }
  assert.match(await cli(["--help"]), /projects/);
  assert.match(await cli(["--version"]), /^\d+\.\d+\.\d+/);
  await cli(["auth", "--cookie=private-test-value"], "", 1);
  await cli(["auth", "--stdin", "--file-store"], "private-test-value\n");
  assert.match(await cli(["auth", "status"]), /file/);
  assert.match(await cli(["projects"]), /Local fixture/);
  assert.equal(JSON.parse(await cli(["doctor", "--json"])).auth.web, "verified");
  for (const args of [[], ["serve"]]) {
    const { child, finish } = start(args);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (method, params, id) =>
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    send(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      1,
    );
    assert.equal(JSON.parse((await lines.next()).value).id, 1);
    send("notifications/initialized", {});
    send("tools/call", { name: "overleaf_inspect", arguments: { view: "projects" } }, 2);
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.result.structuredContent.projects[0].projectId, projectId);
    child.stdin.end();
    const stdout = await finish();
    assert.equal(stdout.trim().split("\n").length, 2);
  }
  if (process.platform !== "win32") {
    for (const reason of ["SIGINT", "SIGTERM", "EPIPE"]) {
      const { child, finish } = start(["serve"]);
      const request = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }) + "\n";
      child.stdin.write(request);
      await once(child.stdout, "data");
      if (reason === "EPIPE") {
        child.stdout.destroy();
        child.stdin.write(request);
      } else child.kill(reason);
      await finish();
    }
  }
  await cli(["auth", "logout"]);
  assert.doesNotMatch(await cli(["auth", "status"]), /"storageBackend"/);
});
