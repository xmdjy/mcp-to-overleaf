#!/usr/bin/env node
import { OverleafMcpError } from "./overleaf/errors.js";
import { redact } from "./utils/redact.js";

const args = process.argv.slice(2);
try {
  if (!args.length || (args.length === 1 && args[0] === "serve")) {
    await (await import("./stdio.js")).serve();
  } else {
    await (await import("./cli/index.js")).runCli(args);
  }
} catch (error) {
  const message =
    error instanceof OverleafMcpError
      ? [error.code, error.message, error.nextAction].filter(Boolean).join(" ")
      : "Unable to start mcp-to-overleaf. Check the runtime and private state directory.";
  process.stderr.write(redact(message) + "\n");
  process.exitCode = 1;
}
