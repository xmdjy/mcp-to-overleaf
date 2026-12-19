import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prepareAuth } from "../overleaf/auth-service.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { validateWorkspaceRoot } from "../overleaf/policy.js";
import { parseProjectReference, validateAlias } from "../overleaf/project-resolver.js";
import type { CredentialRef, ProjectBinding } from "../overleaf/types.js";
import { formatErrorResult, formatSuccessResult, readOnlyAnnotations, type ToolRuntimeDeps } from "./shared.js";

const text = z.string().min(1).optional();
// SDK validation errors are returned directly to the caller. Don't quote bad inputs.
const enumError = { errorMap: () => ({ message: "Invalid connection option." }) };
export const connectSchema = z.object({
  mode: z.enum(["web", "git"], enumError).default("web"),
  credential: text,
  fromClipboard: z.boolean().optional(),
  baseUrl: text,
  profile: text,
  cookieName: text,
  project: text,
  alias: text,
  localRoot: text,
  reviewPolicy: z.enum(["warn", "protect"], enumError).optional(),
  compileTarget: z.enum(["remote", "latexmk", "docker", "tectonic"], enumError).optional(),
}).strict("Unrecognized connection arguments.");

type ConnectArgs = z.infer<typeof connectSchema>;

function validateOptions(args: ConnectArgs, deps: ToolRuntimeDeps) {
  if ((args.credential !== undefined) === (args.fromClipboard === true)) {
    throw new OverleafMcpError("INVALID_ARGS", "Provide exactly one of credential or fromClipboard: true.");
  }
  if (args.credential !== undefined && !deps.config.allowChatAuth) {
    throw new OverleafMcpError("POLICY_DENIED", "Direct chat authentication is disabled.", {
      nextAction: "Use fromClipboard: true or run mcp-to-overleaf auth in a terminal.",
    });
  }
  if (args.alias && !args.project) throw new OverleafMcpError("INVALID_ARGS", "An alias requires a project.");
  if (!args.alias && (args.localRoot || args.reviewPolicy || args.compileTarget)) {
    throw new OverleafMcpError("INVALID_ARGS", "Binding options require both project and alias.");
  }
  if (args.alias) validateAlias(args.alias);
  const project = args.project ? parseProjectReference(args.project) : undefined;
  const localRoot = args.localRoot ? validateWorkspaceRoot(deps.config, args.localRoot) : undefined;
  const stat = localRoot && statSync(localRoot, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new OverleafMcpError("INVALID_PATH", "Expected a workspace directory.");
  return { project, localRoot };
}

function planBinding(
  deps: ToolRuntimeDeps, args: ConnectArgs, { origin, profile, mode }: CredentialRef,
  projectId: string, alias: string, localRoot?: string,
) {
  function current() {
    const previous = deps.state.getBinding(alias);
    if (!previous) return;
    // A retry must not replace an existing workspace, relax review policy
    // or invalidate the sync baseline. Omitted options keep their old values.
    if (previous.origin !== origin || previous.projectId !== projectId || previous.profile !== profile ||
        previous.syncBackend !== mode || (localRoot && previous.localRoot !== localRoot) ||
        (args.reviewPolicy && previous.reviewPolicy !== args.reviewPolicy) ||
        (args.compileTarget && previous.compileTarget !== args.compileTarget)) {
      throw new OverleafMcpError("INVALID_ARGS", "This alias has a different binding. Choose a new alias.");
    }
    return previous;
  }
  const binding: ProjectBinding = {
    projectId, origin, profile, alias, localRoot, workspaceId: randomUUID(), syncBackend: mode,
    reviewPolicy: args.reviewPolicy ?? "warn", compileTarget: args.compileTarget,
    roots: [], include: [], exclude: [],
  };
  if (!current()) deps.state.assertWorkspaceAvailable(binding);
  return () => {
    // Another client could have claimed the alias while Web sign-in was pending.
    const existing = current();
    if (existing) return existing;
    deps.state.saveBinding(binding, { createOnly: true });
    return binding;
  };
}

// Error messages and details from the clipboard, remote server and credential
// store can contain arbitrary input. Retain only the classification.
function connectionError(error: unknown, message: string, nextAction: string) {
  const cause = error instanceof OverleafMcpError ? error : undefined;
  return new OverleafMcpError(cause?.code ?? "CAPABILITY_UNAVAILABLE", message, {
    retryable: cause?.retryable, nextAction,
  });
}

async function connect(args: ConnectArgs, deps: ToolRuntimeDeps, signal: AbortSignal) {
  const { project, localRoot } = validateOptions(args, deps);
  const auth = await prepareAuth(deps.config, {
    mode: args.mode, profile: args.profile, baseUrl: args.baseUrl, cookieName: args.cookieName,
    projectOrigin: project?.origin, publicFields: [args.alias, project?.projectId, localRoot],
    async readSecret() {
      if (args.credential !== undefined) return args.credential;
      try {
        return await deps.readClipboard();
      } catch (error) {
        throw connectionError(error, "Could not read clipboard text.", "Check the clipboard or use mcp-to-overleaf auth.");
      }
    },
  });
  const bind = project && args.alias
    ? planBinding(deps, args, auth, project.projectId, args.alias, localRoot)
    : undefined;
  let saved;
  try {
    saved = await auth.save(deps.credentials, deps.webTransport, signal);
  } catch (error) {
    throw connectionError(error, "Could not connect the profile.", "Check the sign-in and local credential store.");
  }
  deps.capabilities.invalidateAuth?.();
  let binding;
  try {
    binding = bind?.();
  } catch (error) {
    throw connectionError(error, "The profile was saved, but the project could not be bound.",
      "Check the alias and workspace, then retry the binding.");
  }
  const nextAction = binding
    ? "Call overleaf_status with the project alias, then overleaf_pull to materialize the workspace."
    : saved.profile === deps.config.defaultProfile
      ? "Call overleaf_status to check the connection."
      : "Use this profile with overleaf_pull to materialize a project.";
  return formatSuccessResult(
    (saved.mode === "web" ? "Web session verified." : "Git token saved.") + " " + nextAction,
    {
      connected: true, ...saved, nextAction,
      binding: binding && {
        alias: binding.alias, origin: binding.origin, projectId: binding.projectId,
        profile: binding.profile, syncBackend: binding.syncBackend, localRoot: binding.localRoot,
        reviewPolicy: binding.reviewPolicy, compileTarget: binding.compileTarget,
      },
    },
  );
}

export function registerConnect(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool(
    "overleaf_connect",
    {
      description:
        "Verify and save a Web session or save a Git token. Use credential (session value, Cookie header, " +
        "browser cURL or Git token) or fromClipboard: true for the server's clipboard. Only use credentials " +
        "and origins authorized by the user. Never repeat secrets. Supply project URL or ID plus alias to bind it.",
      annotations: { ...readOnlyAnnotations, readOnlyHint: false },
      inputSchema: connectSchema,
    },
    async (args, extra) => {
      try {
        return await connect(args, deps, extra.signal);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
