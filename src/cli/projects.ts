import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import { normalizeOrigin, validateProfile, type Config } from "../config.js";
import { NativeWebTransport } from "../backends/web/transport.js";
import { createCredentialStore, readProfiles } from "../overleaf/credentials.js";
import { discoverProjects, selectOrigin } from "../overleaf/discovery.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { parseReviewPolicy, validateWorkspaceRoot } from "../overleaf/policy.js";
import { resolveProject, validateAlias } from "../overleaf/project-resolver.js";
import { StateStore } from "../overleaf/state-store.js";
import { redactMetadata } from "../utils/redact.js";

function usage(): never {
  throw new OverleafMcpError("INVALID_ARGS", "Invalid projects arguments. Run mcp-to-overleaf --help.");
}

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        profile: { type: "string" },
        "base-url": { type: "string" },
        "file-store": { type: "boolean" },
        query: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
        bindings: { type: "boolean" },
        alias: { type: "string" },
        "local-root": { type: "string" },
        "sync-backend": { type: "string" },
        "review-policy": { type: "string" },
        "default-root": { type: "string" },
        "compile-target": { type: "string" },
        root: { type: "string", multiple: true },
        include: { type: "string", multiple: true },
        exclude: { type: "string", multiple: true },
      },
    });
  } catch {
    return usage();
  }
}

function printRows(rows: object[], json?: boolean) {
  const safe = redactMetadata(rows) as Record<string, string>[];
  const text = json
    ? JSON.stringify(safe, null, 2)
    : safe
        .map(row =>
          [row.alias ?? row.name, row.projectId, row.syncBackend ?? row.accessLevel]
            .filter(Boolean)
            .map(value => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " "))
            .join("\t"),
        )
        .join("\n");
  process.stdout.write((text || "No matching projects.") + "\n");
}

export async function runProjects(args: string[], config: Config) {
  const { positionals, values } = options(args);
  const [action, ...params] = positionals;
  const profile = validateProfile(values.profile ?? config.defaultProfile);
  const origin = values["base-url"] === undefined ? undefined : normalizeOrigin(values["base-url"]);
  const write = (line: string) => process.stdout.write(line + "\n");
  const flags = Object.keys(values);
  if (!action && !values.bindings) {
    if (flags.some(key => !["profile", "base-url", "file-store", "query", "limit", "json"].includes(key))) usage();
    const limit = values.limit;
    if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(+limit))) usage();
    const { projects } = await discoverProjects(
      {
        config,
        credentials: createCredentialStore(config, values["file-store"]),
        webTransport: new NativeWebTransport(config.timeoutSec * 1000),
      },
      { profile, origin, query: values.query, limit: limit ? Number(limit) : undefined },
    );
    return printRows(projects, values.json);
  }

  const state = new StateStore(config);
  try {
    if (!action && values.bindings) {
      if (flags.some(key => !["bindings", "json", "profile", "base-url"].includes(key))) usage();
      const bindings = state
        .listBindings()
        .filter(b => (!values.profile || b.profile === profile) && (!origin || b.origin === origin));
      return printRows(bindings, values.json);
    }
    if (action === "remove") {
      if (params.length !== 1 || flags.length) usage();
      if (!state.removeBinding(validateAlias(params[0]))) {
        throw new OverleafMcpError("PROJECT_NOT_FOUND", "Unknown project alias.");
      }
      write("Removed local binding.");
      return;
    }
    if (action !== "add" || flags.some(key => ["bindings", "json", "file-store", "query", "limit"].includes(key)))
      usage();
    if (values.alias !== undefined) params.unshift(values.alias);
    if (params.length !== 2) usage();
    const alias = validateAlias(params[0]);
    const backend = values["sync-backend"] ?? "web";
    if (backend !== "local" && backend !== "git" && backend !== "web") usage();
    const baseUrl = params[1].includes("/")
      ? config.baseUrl
      : selectOrigin(config, readProfiles(config.homeDir), profile, origin, backend);
    const project = resolveProject(params[1], { ...config, baseUrl });
    if (origin && project.origin !== origin)
      throw new OverleafMcpError("POLICY_DENIED", "Project and base URL differ.");
    const compileTarget = values["compile-target"];
    if (compileTarget !== undefined && compileTarget !== "remote" && compileTarget !== "docker" &&
        compileTarget !== "latexmk" && compileTarget !== "tectonic") usage();
    const directory = values["local-root"];
    if (backend === "local" && !directory) {
      throw new OverleafMcpError("INVALID_PATH", "Local-only projects require an existing --local-root directory.");
    }
    const localRoot = directory === undefined ? undefined : validateWorkspaceRoot(config, directory);
    if (localRoot && !statSync(localRoot, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OverleafMcpError("INVALID_PATH", "The local root must be an existing directory.");
    }
    state.saveBinding(
      {
        ...project,
        alias,
        localRoot,
        profile,
        workspaceId: randomUUID(),
        syncBackend: backend,
        reviewPolicy: parseReviewPolicy(values["review-policy"] ?? "warn"),
        defaultRoot: values["default-root"],
        compileTarget,
        roots: values.root ?? [],
        include: values.include ?? [],
        exclude: values.exclude ?? [],
      },
      { createOnly: true },
    );
    write("Saved local binding for " + project.projectId + ".");
  } finally {
    state.close();
  }
}
