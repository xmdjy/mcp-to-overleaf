import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { GitBackend } from "../backends/git/sync.js";
import { workspacePath } from "../backends/local/workspace.js";
import { WebBackend } from "../backends/web/client.js";
import { selectOrigin } from "../overleaf/discovery.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { createIgnoreMatcher, isHardExcludedComponent } from "../overleaf/policy.js";
import { projectKey, resolveProject } from "../overleaf/project-resolver.js";
import { reconcile, recoverPull } from "../overleaf/reconcile.js";
import { createSnapshot, scanWorkspace, sha256 } from "../overleaf/snapshot.js";
import type { ProjectBinding, ProjectIdentity, SourceSnapshot, SyncBackend } from "../overleaf/types.js";
import { isPathWithin, validateAllowedPath } from "../utils/path-guard.js";
import type { ToolRuntimeDeps } from "./shared.js";

export type Project = ProjectIdentity & {
  binding?: ProjectBinding;
  pullRecovery?: Awaited<ReturnType<typeof recoverPull>>;
};

export async function projectFor(
  deps: ToolRuntimeDeps, input: string, profile?: string, backend?: SyncBackend,
): Promise<Project> {
  const bindings = deps.state.listBindings();
  let config = deps.config;
  if (/^[a-f\d]{24}$/i.test(input) && !bindings.some(b => b.projectId === input.toLowerCase())) {
    const profiles = await deps.credentials.list();
    const baseUrl = selectOrigin(config, backend ? profiles.filter(p => p.mode === backend) : profiles,
      profile ?? config.defaultProfile);
    config = { ...config, baseUrl };
  }
  return recoverProject(deps, resolveProject(input, config, bindings));
}

export async function recoverProject(deps: ToolRuntimeDeps, project: Project): Promise<Project> {
  const binding = project.binding;
  if (binding && deps.state.pendingPull(binding).length) {
    // Recover before any scan can mistake a missing target for a local deletion
    // or reject the still-linked staging file. A live writer keeps its lock.
    const release = deps.state.acquireProjectLock(project);
    try {
      const pullRecovery = await recoverPull(localPath(deps, binding), { state: deps.state, binding });
      return { ...project, pullRecovery };
    } finally {
      release();
    }
  }
  return project;
}

export async function gitFor(deps: ToolRuntimeDeps, binding: ProjectBinding) {
  const credential = await deps.credentials.get({ mode: "git", origin: binding.origin, profile: binding.profile });
  if (!credential?.token) {
    throw new OverleafMcpError("AUTH_REQUIRED", "No Git token for the bound profile.", {
      nextAction: "Run mcp-to-overleaf auth --mode git in a terminal.",
    });
  }
  return new GitBackend(deps.config, credential, deps.gitRemote);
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

export function bindingFor(
  deps: ToolRuntimeDeps, project: Project, profile?: string, targetDir?: string,
  syncBackend = project.binding?.syncBackend ?? "web",
): ProjectBinding {
  const { binding, origin, projectId } = project;
  if (syncBackend === "local") {
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Local-only bindings have no remote sync backend.");
  }
  if (binding && profile && profile !== binding.profile) {
    throw new OverleafMcpError("POLICY_DENIED", "Use the bound profile.");
  }
  const target = targetDir ? externalPath(deps, targetDir) : undefined;
  if (binding) {
    if (!target || target === binding.localRoot) return { ...binding, syncBackend };
    // A CLI alias can exist before the user chooses its first local directory.
    const info = workspaceInfo(deps, binding);
    if (binding.localRoot || info.associated || info.exists) {
      throw new OverleafMcpError("POLICY_DENIED", "This project is already bound to another workspace.");
    }
    return { ...binding, syncBackend, localRoot: target };
  }

  // Stable before a binding is saved, so preview does not need to create a directory or binding.
  const workspaceId = sha256(projectKey(project));
  const alias = syncBackend + "-" + projectId + "-" + workspaceId.slice(0, 8);
  if (deps.state.getBinding(alias)) throw new OverleafMcpError("AMBIGUOUS_PROJECT", "Generated alias is already bound.");
  return {
    origin, projectId, alias, workspaceId, localRoot: target,
    profile: profile ?? deps.config.defaultProfile, syncBackend, reviewPolicy: "warn",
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
  const current = deps.state.getBinding(binding.alias);
  const switching = !!current && current.syncBackend !== binding.syncBackend;
  const root = remoteRoot ?? (switching ? undefined : sync?.remoteRoot);
  const policy = { ...binding, roots: root ? [...binding.roots, root] : binding.roots };
  const ignore = createIgnoreMatcher(policy);
  const base = switching ? [] : deps.state.listBaselines(key).filter(entry => !ignore(entry.path));
  const web = !switching && binding.syncBackend === "web";
  const rootDoc = web && base.some(e => e.path === root && e.docId) ? root : undefined;
  const compiler = web ? sync?.remoteCompiler : undefined;
  const associated = !switching && (!!sync || base.length > 0);
  const useWorkspace = exists && (associated || binding.syncBackend !== "git");
  return { key, localRoot, exists, policy, base, rootDoc, compiler, associated, useWorkspace };
}

export function scanLocal(deps: ToolRuntimeDeps, info: ReturnType<typeof workspaceInfo>, storeBlobs = false) {
  return scanWorkspace(deps.config.homeDir, info.localRoot, info.key, info.policy, { storeBlobs });
}

/** Compare remote build identities using Web document bytes. Local builds,
 * Git workspaces and non-document assets retain their exact byte identity. */
export function buildComparison(
  local: SourceSnapshot | undefined, info: ReturnType<typeof workspaceInfo>, target: string | undefined,
) {
  if (target !== "remote" || info.policy.syncBackend !== "web" || !local?.entries.some(e => e.webTextSha256)) return local;
  const docs = new Set(info.base.filter(e => e.kind === "doc").map(e => e.path));
  return createSnapshot(local.projectKey, "web", local.entries.map(e =>
    e.webTextSha256 && docs.has(e.path) ? { ...e, sha256: e.webTextSha256 } : e));
}

async function compareSnapshot<T extends SourceSnapshot & { root?: string }>(
  deps: ToolRuntimeDeps, binding: ProjectBinding, remote: T, storeBlobs: boolean,
) {
  const info = workspaceInfo(deps, binding, remote.root);
  const local = await scanWorkspace(deps.config.homeDir, info.localRoot, info.key, info.policy, { storeBlobs });
  const changes = reconcile(info.base, local, remote, { associated: info.associated });
  const localDiverged = changes.some(c => c.status !== "converged" && c.status !== "incoming");
  return { info, local, remote, changes, localDiverged };
}

/** Remote builds always observe the Web project, independent of the source backend. */
export async function compareSources(
  deps: ToolRuntimeDeps, binding: ProjectBinding, web: WebBackend, signal: AbortSignal,
  options: { publish?: boolean; review?: boolean; storeBlobs?: boolean; verifyIfPresent?: string[] } = {},
) {
  // Resolve versions selectively for outgoing documents, including non-root edits.
  const local = options.publish || options.review ? await scanLocal(deps, workspaceInfo(deps, binding)) : undefined;
  const remote = await web.snapshot(binding.projectId, {
    policy: binding, verifyRoot: true, signal, local, reviewOnly: !options.publish, verifyIfPresent: options.verifyIfPresent,
  });
  return compareSnapshot(deps, binding, remote, !!options.storeBlobs);
}

/** Git fetches and all mutation paths are serialized by the caller's canonical project lock. */
export async function compareSync(
  deps: ToolRuntimeDeps, binding: ProjectBinding, signal: AbortSignal,
  mode: "pull" | "preview" | "publish" | "status", review = false,
) {
  const recovery = deps.state.recoveryOperations(projectKey(binding));
  if (mode === "pull" && recovery.some(op => (op.kind === "git_push") !== (binding.syncBackend === "git"))) {
    throw new OverleafMcpError("OUTCOME_UNKNOWN", "Reconcile the previous publication on its original backend.", {
      nextAction: "Use overleaf_pull on the original backend before switching.", details: { operations: recovery },
    });
  }
  if (binding.syncBackend === "git") {
    const backend = await gitFor(deps, binding);
    const remote = await backend.snapshot(binding, signal);
    return { transport: "git" as const, backend, recovery,
      ...await compareSnapshot(deps, binding, remote, mode === "publish") };
  }
  if (binding.syncBackend !== "web") {
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Select a remote sync backend.");
  }
  const backend = await webFor(deps, binding, binding.profile);
  const comparison = await compareSources(deps, binding, backend, signal, {
    review, publish: mode === "preview" || mode === "publish", storeBlobs: mode === "publish",
    verifyIfPresent: recovery.map(op => op.path),
  });
  return { transport: "web-ot" as const, backend, recovery, ...comparison };
}
