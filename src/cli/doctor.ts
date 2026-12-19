import { parseArgs } from "node:util";
import { normalizeOrigin, validateProfile, type Config } from "../config.js";
import { NativeWebTransport } from "../backends/web/transport.js";
import { Capabilities } from "../overleaf/capabilities.js";
import { createCredentialStore } from "../overleaf/credentials.js";
import { needsDefaultOrigin, selectOrigin } from "../overleaf/discovery.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { resolveProject } from "../overleaf/project-resolver.js";
import { StateStore } from "../overleaf/state-store.js";
import { redact, redactMetadata } from "../utils/redact.js";

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      strict: true,
      options: {
        profile: { type: "string" },
        "base-url": { type: "string" },
        "sync-backend": { type: "string" },
        "file-store": { type: "boolean" },
        json: { type: "boolean" },
        project: { type: "string" },
      },
    }).values;
  } catch {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid doctor arguments. Run mcp-to-overleaf --help.");
  }
}

export async function runDoctor(args: string[], config: Config) {
  const flags = options(args);
  const backend = flags["sync-backend"];
  if (backend !== undefined && backend !== "git" && backend !== "web") {
    throw new OverleafMcpError("INVALID_ARGS", "Expected --sync-backend web or git.");
  }
  const profile = flags.profile === undefined ? undefined : validateProfile(flags.profile);
  let origin = flags["base-url"] === undefined ? undefined : normalizeOrigin(flags["base-url"]);
  const credentials = createCredentialStore(config, flags["file-store"]);
  const capabilities = new Capabilities(config, credentials, new NativeWebTransport(config.timeoutSec * 1000));
  const state = new StateStore(config);
  try {
    const bindings = state.listBindings();
    if (!origin && (flags.project === undefined || needsDefaultOrigin(flags.project, bindings))) {
      origin = selectOrigin(config, await credentials.list(), profile ?? config.defaultProfile, undefined, backend);
    }
    const project =
      flags.project === undefined
        ? undefined
        : resolveProject(flags.project, { ...config, baseUrl: origin ?? config.baseUrl }, bindings);
    if (origin && project && project.origin !== origin) {
      throw new OverleafMcpError("POLICY_DENIED", "Project and base URL differ.");
    }
    const status = await capabilities.status({ project, origin, profile });
    const lines = [
      "Overleaf " + status.origin + " (" + status.profile + ")",
      "Web " + status.auth.web + " / Git " + status.auth.git,
      "SQLite ready, " + bindings.length + " bindings",
      ...Object.entries(status.local).map(([name, ok]) => name + (ok ? " available" : " not detected")),
      "Local compilation " + (config.allowLocalCompile ? "enabled" : "disabled"),
      "Docker image " + config.dockerImage + (status.compile.docker ? " available" : " unavailable or disabled"),
    ];
    if (project)
      lines.push("Project " + project.projectId + " " + (status.project?.accessLevel ?? "access unconfirmed"));
    if (status.auth.web !== "verified") lines.push("Run mcp-to-overleaf auth --mode web to verify a browser session.");
    const report = flags.json
      ? JSON.stringify(redactMetadata(status), null, 2)
      : lines.map(line => redact(line).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")).join("\n");
    process.stdout.write(report + "\n");
  } finally {
    capabilities.close();
    state.close();
  }
}
