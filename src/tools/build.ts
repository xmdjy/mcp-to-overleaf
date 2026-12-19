import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CompileRunner } from "../latex/compiler.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { bindingFor, compareSources, projectFor, webFor } from "./project.js";
import { actionAnnotations, buildProgressHandler, formatErrorResult, formatSuccessResult, type ToolRuntimeDeps } from "./shared.js";

const buildSchema = z.object({
  project: z.string().min(1),
  target: z.enum(["auto", "remote", "latexmk", "docker", "tectonic"], {
    errorMap: () => ({ message: "Invalid compile target." }),
  }).optional(),
  engine: z.enum(["auto", "pdflatex", "xelatex", "lualatex"], {
    errorMap: () => ({ message: "Invalid engine." }),
  }).optional(),
  root: z.string().min(1).optional(),
  allowDivergedRemote: z.boolean().optional(),
  timeoutSec: z.number().int().positive().max(1800).optional(),
  pageLimit: z.number().int().positive().optional(),
}).strict("Unrecognized build arguments.");

export function registerBuild(server: McpServer, deps: ToolRuntimeDeps) {
  const runner = new CompileRunner(deps.config, deps.state);
  server.registerTool("overleaf_build", {
    description: "Compile on Overleaf and retain diagnostics and artifacts. Local edits are never uploaded.",
    annotations: actionAnnotations,
    inputSchema: buildSchema,
  }, async (args, extra) => {
    try {
      if (args.target && args.target !== "remote" && args.target !== "auto") {
        throw new OverleafMcpError("NO_COMPATIBLE_COMPILER", "Only remote compilation is available.");
      }
      const project = await projectFor(deps, args.project);
      const release = deps.state.acquireProjectLock(project);
      try {
        const progress = buildProgressHandler(extra);
        await progress(0, 2, "Checking the remote source and unpublished edits");
        // Compiling via the Web does not change the binding's sync backend.
        const binding = project.binding ?? bindingFor(deps, project);
        const web = await webFor(deps, project);
        const { remote, localDiverged } = await compareSources(deps, binding, web, extra.signal);
        const candidates = remote.entries.filter(e => e.kind === "doc" && /\.tex$/i.test(e.path));
        const requested = args.root ?? binding.defaultRoot ?? remote.root;
        const root = requested ? validateProjectRelativePath(requested) : candidates.length === 1 ? candidates[0].path : undefined;
        if (!root) throw new OverleafMcpError("AMBIGUOUS_ROOT", "Specify the main document with root.");
        const rootDocId = remote.entries.find(e => e.path === root)?.docId;
        if (!rootDocId) throw new OverleafMcpError("INVALID_ARGS", "The requested root is not a remote source document.");
        const engine = args.engine && args.engine !== "auto" ? args.engine : remote.compiler ?? "pdflatex";

        const summary = await runner.run({
          snapshot: remote, root, engine, profile: binding.profile, workspaceId: binding.workspaceId, localDiverged,
          target: args.target, allowDivergedRemote: args.allowDivergedRemote, pageLimit: args.pageLimit,
          signal: extra.signal, timeoutSec: args.timeoutSec,
          remote: async options => {
            await progress(1, 2, "Compiling on Overleaf");
            const raw = await web.compile(project.projectId, { ...options, rootDocId });
            // Web compile has no source-revision pin. Keep the exact outputs, but
            // do not claim that the preflight snapshot is current after a race.
            try {
              const after = await web.snapshot(project.projectId, {
                policy: binding, verifyPaths: [root], signal: options.signal,
              });
              const matched = after.snapshotId === remote.snapshotId &&
                after.historyVersion === remote.historyVersion && after.compiler === remote.compiler &&
                after.entries.find(e => e.path === root)?.docId === rootDocId;
              raw.sourceVerification = matched ? "matched" : "changed";
            } catch (error) {
              if (options.signal?.aborted) throw error;
              raw.sourceVerification = error instanceof OverleafMcpError && error.code === "STALE_BASE"
                ? "changed" : "unverified";
            }
            return raw;
          },
        });
        await progress(2, 2, "Build diagnostics and artifacts saved");
        const notice = (localDiverged ? " Unpublished local edits were omitted." : "") +
          (summary.sourceVerification === "matched" ? "" : " The remote source could not be confirmed unchanged.");
        return formatSuccessResult(
          `**Remote build ${summary.status}** · ${summary.errors} errors, ${summary.warnings} warnings. Build \`${summary.buildId}\`.${notice}`,
          { ...summary, projectId: project.projectId, untrusted: true },
        );
      } finally {
        release();
      }
    } catch (error) {
      return formatErrorResult(error);
    }
  });
}
