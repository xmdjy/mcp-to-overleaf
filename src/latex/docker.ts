import { randomUUID } from "node:crypto";
import { OverleafMcpError } from "../overleaf/errors.js";
import { compilerEnv, type ProcessOptions, type runProcess } from "../utils/process-runner.js";

export function inspectImageArgs(image: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(image)) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid OVERLEAF_MCP_DOCKER_IMAGE reference.");
  }
  return ["image", "inspect", "--format={{.Id}}", "--", image];
}

// Both operations expose exactly one input and a fresh, disposable output directory.
// --pull=never also protects against the image disappearing between inspect and run.
export async function runContainer(
  execute: typeof runProcess, image: string, input: { source: string } | { pdf: string },
  out: string, command: string[], options: ProcessOptions,
) {
  const container = "mcp-overleaf-" + randomUUID();
  const user = process.getuid && process.getgid ? ["--user", process.getuid() + ":" + process.getgid()] : [];
  const mount = "source" in input ? input.source + ":/src:ro" : input.pdf + ":/input.pdf:ro";
  const args = [
    "run", "--rm", "--pull=never", "--network=none", "--name", container, ...user, "--env", "HOME=/tmp",
    "-v", mount, "-v", out + ":/out:rw", "--workdir", "source" in input ? "/src" : "/out",
    image, ...command,
  ];
  try {
    return await execute("docker", args, { ...options, env: compilerEnv() });
  } catch (error) {
    // Terminating the client alone may leave the daemon job running.
    if (!(error instanceof OverleafMcpError && error.code === "CAPABILITY_UNAVAILABLE")) {
      await execute("docker", ["rm", "-f", container], { env: compilerEnv(), timeoutMs: 5000 }).catch(() => {});
    }
    throw error;
  }
}
