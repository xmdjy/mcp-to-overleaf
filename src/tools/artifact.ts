import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_RENDER_PAGES } from "../config.js";
import { pruneBuilds, readArtifact } from "../latex/artifacts.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { resolveProject } from "../overleaf/project-resolver.js";
import { buildComparison, recoverProject, scanLocal, webFor, workspaceInfo } from "./project.js";
import { formatErrorResult, formatSuccessResult, readOnlyAnnotations, type ToolRuntimeDeps } from "./shared.js";
import { formatArtifactMarkdown } from "./format.js";

const positive = z.number().int().positive().safe();
const artifactSchema = z.object({
  buildId: z.string().min(1),
  kind: z.enum(["summary", "log", "pdf", "pages"], { errorMap: () => ({ message: "Invalid artifact kind." }) }),
  pages: z.array(positive).optional(),
  locate: z.object({
    file: z.string().min(1), line: positive, column: z.number().int().nonnegative().safe().optional(),
  }).strict("Unrecognized source location arguments.").optional(),
  maxPages: positive.max(MAX_RENDER_PAGES).optional(),
  dpi: positive.max(600).optional(),
  logOffset: z.number().int().nonnegative().safe().optional(),
  logLimit: positive.optional(),
}).strict("Unrecognized artifact arguments.");

export function registerArtifact(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool("overleaf_artifact", {
    description: "Read retained build summaries, log slices, PDF paths or selected pages. Source locations use SyncTeX.",
    annotations: { ...readOnlyAnnotations, openWorldHint: false },
    inputSchema: artifactSchema,
  }, async (args, extra) => {
    try {
      const { homeDir } = deps.config;
      const build = deps.state.getBuild(args.buildId);
      if (!build) {
        await pruneBuilds(homeDir, deps.state.pruneBuilds());
        throw new OverleafMcpError("ARTIFACT_EXPIRED", "Build not found or expired.", { nextAction: "Run overleaf_build." });
      }
      const { profile, workspaceId } = JSON.parse(build.summaryJson);
      const bindings = deps.state.listBindings().filter(b => !workspaceId || b.workspaceId === workspaceId);
      const project = await recoverProject(deps, resolveProject(build.projectKey, deps.config, bindings));
      const info = project.binding && workspaceInfo(deps, project.binding);
      const workspace = info && (info.exists || info.associated)
        ? buildComparison(await scanLocal(deps, info), info, build.target) : undefined;
      const tools = args.kind === "pages" ? await deps.capabilities.localStatus?.() : undefined;
      const { data, images } = await readArtifact({
        ...args, build, workspace, homeDir, tools, signal: extra.signal,
        dockerImage: deps.config.allowLocalCompile ? deps.config.dockerImage : undefined,
        remote: async (context, locate, signal) => {
          if (context.projectId !== project.projectId) throw new OverleafMcpError("INVALID_ARGS", "Invalid build context.");
          const web = await webFor(deps, project, profile);
          return web.syncCode(context, locate, signal);
        },
      });
      const { metadataSuffix, verbatimSuffix } = formatArtifactMarkdown(args.kind, data, images.length);
      const message = [
        `**${args.kind}** for build \`${build.buildId}\`.`,
        data.stale && "This build could not be confirmed current.",
        data.pdfPath && `PDF at \`${data.pdfPath}\`.`,
        data.renderFallback && "No page image rendered.",
      ].filter(Boolean).join(" ") + metadataSuffix;
      const { log, ...metadata } = data;
      const result = formatSuccessResult(message, { ...metadata, untrusted: true }, {
        ...(args.kind === "log" ? { fields: { log } } : {}),
        ...(verbatimSuffix ? { markdown: verbatimSuffix } : {}),
      });
      result.content.push(...images);
      return result;
    } catch (error) {
      return formatErrorResult(error);
    }
  });
}
