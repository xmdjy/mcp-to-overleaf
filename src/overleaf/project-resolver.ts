import type { Config } from "../config.js";
import { OverleafMcpError } from "./errors.js";
import { normalizeOrigin } from "./identity.js";
import type { ProjectBinding, ProjectIdentity } from "./types.js";

const idPattern = /^[a-f0-9]{24}$/i;

export function validateAlias(value: string): string {
  if (!value || value !== value.trim() || idPattern.test(value) || /[\\/\x00-\x1f\x7f]/.test(value)) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected a project alias distinct from an ID or URL.");
  }
  return value;
}

export function canonicalIdentity({ origin, projectId }: ProjectIdentity): ProjectIdentity {
  if (!idPattern.test(projectId)) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected a 24-digit hexadecimal project ID.");
  }
  return { origin: normalizeOrigin(origin), projectId: projectId.toLowerCase() };
}

export function projectKey(identity: ProjectIdentity): string {
  const { origin, projectId } = canonicalIdentity(identity);
  return origin + "/project/" + projectId;
}

export function resolveProject(
  input: string,
  config: Pick<Config, "baseUrl" | "allowedOrigins">,
  bindings: readonly ProjectBinding[] = [],
): ProjectIdentity & { binding?: ProjectBinding } {
  let matches: ProjectBinding[];
  let explicit: ProjectIdentity | undefined;
  if (idPattern.test(input)) {
    matches = bindings.filter(binding => binding.projectId.toLowerCase() === input.toLowerCase());
    explicit = { origin: config.baseUrl, projectId: input };
  } else if (input.includes("/")) {
    const parts = /^(https?:\/\/[^/?#@\\\s]+)\/project\/([a-f0-9]{24})\/?(?:[?#].*)?$/i.exec(input);
    const url = parts && URL.parse(parts[1]);
    if (!parts || !url) {
      throw new OverleafMcpError("INVALID_ARGS", "Expected an Overleaf /project/<id> URL.");
    }
    explicit = { origin: url.origin, projectId: parts[2] };
    matches = bindings.filter(
      binding => binding.origin === url.origin && binding.projectId.toLowerCase() === parts[2].toLowerCase(),
    );
  } else {
    const alias = validateAlias(input);
    matches = bindings.filter(binding => binding.alias === alias);
  }
  if (matches.length > 1) {
    throw new OverleafMcpError("AMBIGUOUS_PROJECT", "Multiple bindings match. Specify the project alias.");
  }
  const binding = matches[0];
  const identity = binding ?? explicit;
  if (!identity) throw new OverleafMcpError("PROJECT_NOT_FOUND", "Unknown project alias.");
  // Recheck persisted bindings too, since the allowlist can shrink between runs.
  if (!config.allowedOrigins.includes(identity.origin)) {
    throw new OverleafMcpError("POLICY_DENIED", "The project origin is not allowed.");
  }
  return { ...canonicalIdentity(identity), ...(binding && { binding }) };
}
