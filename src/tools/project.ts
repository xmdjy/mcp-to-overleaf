import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { workspacePath } from "../backends/local/workspace.js";
import { WebBackend } from "../backends/web/client.js";
import { selectOrigin } from "../overleaf/discovery.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { createIgnoreMatcher, isHardExcludedComponent } from "../overleaf/policy.js";
import { projectKey, resolveProject } from "../overleaf/project-resolver.js";
import { reconcile } from "../overleaf/reconcile.js";
import { scanWorkspace, sha256 } from "../overleaf/snapshot.js";
import type { ProjectBinding, ProjectIdentity } from "../overleaf/types.js";
import { isPathWithin, validateAllowedPath } from "../utils/path-guard.js";
import type { ToolRuntimeDeps } from "./shared.js";

export type Project = ProjectIdentity & { binding?: ProjectBinding };

export async function projectFor(deps: ToolRuntimeDeps, input: string, profile?: string): Promise<Project> {
  const bindings = deps.state.listBindings();
  let config = deps.config;
  if (/^[a-f\d]{24}$/i.test(input) && !bindings.some(b => b.projectId === input.toLowerCase())) {
    const baseUrl = selectOrigin(config, await deps.credentials.list(), profile ?? config.defaultProfile);
    config = { ...config, baseUrl };
  }
  return resolveProject(input, config, bindings);
}

export async function webFor(deps: ToolRuntimeDeps, project: Project, profile?: string) {
  const credential = await deps.credentials.get({
    mode: "web", origin: project.origin, profile: profile ?? project.binding?.profile ?? deps.config.defaultProfile,
  });
  if (!credential) {
    throw new OverleafMcpError("AUTH_REQUIRED", "No Web session for this profile.", {
      nextAction: "Run mcp-to-overleaf auth --mode web in a terminal.",
    });
  }
  return new WebBackend(deps.webTransport, credential, deps.config);
}

function externalPath(deps: ToolRuntimeDeps, path: string) {
  const root = validateAllowedPath(path, deps.config.allowedRoots);
  const home = realpathSync(deps.config.homeDir);
  // A caller may have allowlisted an entire repository or home directory.
  // Never let a new project root bypass policy by starting inside .git or private state.
  if (isPathWithin(root, home) || isPathWithin(home, root) || root.split(sep).some(isHardExcludedComponent)) {
    throw new OverleafMcpError("POLICY_DENIED", "Choose a dedicated source directory outside private state.");
  }
  return root;
}

export function localPath(deps: ToolRuntimeDeps, binding: ProjectBinding): string {
  if (!binding.localRoot) return workspacePath(deps.config.homeDir, binding.workspaceId);
  const path = externalPath(deps, binding.localRoot);
  if (path !== binding.localRoot) {
    throw new OverleafMcpError("INVALID_PATH", "The bound source directory has moved.");
  }
  return path;
}

export function bindingFor(deps: ToolRuntimeDeps, project: Project, profile?: string, targetDir?: string): ProjectBinding {
  const { binding, origin, projectId } = project;
  if (binding && (binding.syncBackend !== "web" || (profile && profile !== binding.profile))) {
    throw new OverleafMcpError("POLICY_DENIED", "Use the bound sync backend and profile.");
  }
  const target = targetDir ? externalPath(deps, targetDir) : undefined;
  if (binding) {
    if (!target || target === binding.localRoot) return binding;
    // A CLI alias can exist before the user chooses its first local directory.
    const info = workspaceInfo(deps, binding);
    if (binding.localRoot || info.associated || info.exists) {
      throw new OverleafMcpError("POLICY_DENIED", "This project is already bound to another workspace.");
    }
    return { ...binding, localRoot: target };
  }

  // Stable before a binding is saved, so preview does not need to create a directory or binding.
  const workspaceId = sha256(projectKey(project));
  const alias = "web-" + projectId + "-" + workspaceId.slice(0, 8);
  if (deps.state.getBinding(alias)) throw new OverleafMcpError("AMBIGUOUS_PROJECT", "Generated alias is already bound.");
  return {
    origin, projectId, alias, workspaceId, localRoot: target,
    profile: profile ?? deps.config.defaultProfile, syncBackend: "web", reviewPolicy: "warn",
    roots: [], include: [], exclude: [],
  };
}

export function workspaceInfo(deps: ToolRuntimeDeps, binding: ProjectBinding, remoteRoot?: string) {
  deps.state.assertWorkspaceAvailable(binding);
  const key = projectKey(binding);
  const sync = deps.state.getWorkspaceSync(key);
  if (sync && sync.workspaceId !== binding.workspaceId) {
    throw new OverleafMcpError("WORKSPACE_BUSY", "Another workspace holds the sync baseline for this project.");
  }
  const localRoot = localPath(deps, binding);
  const exists = statSync(localRoot, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const root = remoteRoot ?? sync?.remoteRoot;
  const policy = { ...binding, roots: root ? [...binding.roots, root] : binding.roots };
  const ignore = createIgnoreMatcher(policy);
  const base = deps.state.listBaselines(key).filter(entry => !ignore(entry.path));
  return { key, localRoot, exists, policy, base, associated: !!sync || base.length > 0 };
}

export function scanLocal(deps: ToolRuntimeDeps, info: ReturnType<typeof workspaceInfo>) {
  return scanWorkspace(deps.config.homeDir, info.localRoot, info.key, info.policy, { storeBlobs: false });
}

/** Only local edits (including deletions) should block a remote build. Incoming changes are allowed. */
export async function compareSources(
  deps: ToolRuntimeDeps, binding: ProjectBinding, web: WebBackend, signal: AbortSignal,
) {
  const remote = await web.snapshot(binding.projectId, { policy: binding, verifyRoot: true, signal });
  const info = workspaceInfo(deps, binding, remote.root);
  const local = await scanLocal(deps, info);
  const changes = reconcile(info.base, local, remote, { associated: info.associated });
  const localDiverged = changes.some(c => c.status !== "converged" && c.status !== "incoming");
  return { info, local, remote, changes, localDiverged };
}
