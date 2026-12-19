import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import type { StateStore } from "../overleaf/state-store.js";
import type { PublicationStore } from "../overleaf/publication.js";
import type { CredentialStore } from "../overleaf/credentials.js";
import type { WebTransport } from "../backends/web/transport.js";
import type { Capabilities } from "../overleaf/capabilities.js";
import { classifySystemError, OverleafMcpError } from "../overleaf/errors.js";
import { redact, redactMetadata } from "../utils/redact.js";

export interface ToolRuntimeDeps {
  config: Config;
  state: PublicationStore & Pick<StateStore,
    | "beginCacheUse" | "listBindings" | "close" | "getBinding" | "saveBinding" | "listBaselines" | "recordPull"
    | "beginPullFile" | "pendingPull" | "clearPullFile"
    | "getWorkspaceSync" | "assertWorkspaceAvailable" | "acquireProjectLock" | "createChangeSet" | "consumeChangeSet"
    | "getBuild" | "saveBuild" | "latestBuild" | "pruneBuilds"
  >;
  credentials: CredentialStore;
  readClipboard: () => Promise<string>;
  gitRemote?: string;
  webTransport: WebTransport;
  capabilities: Pick<Capabilities, "status" | "close"> & Partial<Pick<Capabilities, "localStatus" | "invalidateAuth">>;
}

export const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const actionAnnotations = { ...readOnlyAnnotations, readOnlyHint: false, idempotentHint: false };

// Only pass manuscript content or already sanitized log slices as verbatim.
// Keep headers, diagnostics, transport metadata and errors on the default path.
export function formatSuccessResult(
  markdown: string, data: object, verbatim: { fields?: object; markdown?: string } = {},
): CallToolResult {
  return {
    content: [{ type: "text", text: redact(markdown) + (verbatim.markdown ?? "") }],
    structuredContent: { ...redactMetadata(data) as Record<string, unknown>, ...verbatim.fields },
  };
}

export function formatErrorResult(cause: unknown): CallToolResult {
  const error =
    cause instanceof OverleafMcpError
      ? cause
      : classifySystemError(cause) ?? new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Could not complete the operation.");
  const { code, message, retryable, nextAction, suggestedArgs, details } = error;
  const hints: string[] = [];
  if (details && typeof details === "object") {
    if (typeof details.buildId === "string") hints.push("Build: `" + details.buildId + "`");
    if (Array.isArray(details.candidates) && details.candidates.length) {
      hints.push("Candidates: " + details.candidates.slice(0, 20).map(c => "`" + String(c) + "`").join(", "));
    }
    if (Array.isArray(details.paths) && details.paths.length) {
      hints.push("Paths: " + details.paths.slice(0, 20).map(p => "`" + String(p) + "`").join(", "));
    }
    if (Array.isArray(details.operations) && details.operations.length) {
      const ops = (details.operations as { status?: string; kind?: string; path?: string }[])
        .slice(0, 20)
        .map(op => `- [${op.status ?? "unknown"}] ${op.kind ?? "op"} \`${op.path ?? ""}\``);
      hints.push("Operations:\n" + ops.join("\n"));
    }
  }
  const text = [
    "**" + code + "** " + message,
    ...hints,
    nextAction,
  ].filter(Boolean).join("\n\n");
  return {
    isError: true,
    ...formatSuccessResult(text, {
      error: { code, message, retryable, nextAction, suggestedArgs, details },
    }),
  };
}

export function buildProgressHandler(extra: RequestHandlerExtra<ServerRequest, ServerNotification>) {
  const progressToken = extra._meta?.progressToken;
  return async (progress: number, total: number, message: string) => {
    if (progressToken === undefined || extra.signal.aborted) return;
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress, total, message: redact(message) },
    });
  };
}
