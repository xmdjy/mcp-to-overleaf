import { z } from "zod";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { canonicalIdentity } from "../../overleaf/project-resolver.js";
import type { StoredCredential } from "../../overleaf/types.js";
import { validateProjectRelativePath } from "../../utils/path-guard.js";
import { RealtimeConnection, type JoinedDoc } from "./realtime/connection.js";
import { sessionHeaders } from "./session.js";
import type { WebTransport } from "./transport.js";

export type CommentCoverage = "complete" | "partial" | "unsupported" | "forbidden";
export interface CommentOptions {
  path?: string;
  status?: "open" | "resolved" | "all";
  includeContext?: boolean;
  limit?: number;
  signal?: AbortSignal;
}

const MAX_DOC_JOINS = 8;
const message = z.object({
  content: z.string(),
  timestamp: z.union([z.number(), z.string()]).optional(),
  user: z.object({ name: z.string().optional(), first_name: z.string().optional(), last_name: z.string().optional() }).nullish(),
});
const thread = z.object({
  messages: z.array(message),
  resolved: z.boolean().optional(),
});
const anchor = z.object({
  op: z.object({ t: z.string(), p: z.number().int().nonnegative(), c: z.string() }),
});
const ranges = z.object({ comments: z.array(anchor) });
const historyRanges = z.object({
  comments: z.array(z.object({
    id: z.string(),
    ranges: z.array(z.object({ pos: z.number().int().nonnegative(), length: z.number().int().nonnegative() })),
  })),
});

interface ReviewThread {
  threadId: string;
  messages: z.infer<typeof message>[];
  resolved: boolean;
  path?: string;
  line?: number;
  column?: number;
  context?: string;
}
export interface CommentResult {
  threads: ReviewThread[];
  coverage: CommentCoverage;
  untrusted: true;
}

function parseThreads(body: Buffer): ReviewThread[] {
  try {
    const raw: unknown = JSON.parse(body.toString());
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return Object.entries(raw).map(([threadId, data]) => {
        const { resolved, messages } = thread.parse(data);
        return { threadId, resolved: resolved ?? false, messages };
      });
    }
  } catch {
    // Never echo JSON parser errors or validation failures containing comment text.
  }
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unrecognized project comment list.");
}

function anchors(doc: JoinedDoc) {
  if (doc.otType === "history-ot") {
    const result = historyRanges.safeParse(doc.ranges);
    if (!result.success) return;
    return result.data.comments.flatMap(({ id, ranges }) => ranges.map(({ pos, length }) => ({
      threadId: id, pos, length, valid: pos + length <= doc.text.length,
    })));
  }
  const result = ranges.safeParse(doc.ranges);
  return result.data?.comments.map(({ op: { t, p, c } }) => ({
    threadId: t, pos: p, length: c.length, valid: p <= doc.text.length && doc.text.startsWith(c, p),
  }));
}

function enrich(doc: JoinedDoc, path: string, unresolved: Map<string, ReviewThread>, includeContext?: boolean) {
  const found = anchors(doc);
  if (!found) return false;
  let complete = true;
  // Walk the source once, even if many comments are anchored near the end.
  let line = 1, start = 0, newline = doc.text.indexOf("\n");
  for (const { threadId, pos, length, valid } of found.sort((a, b) => a.pos - b.pos)) {
    const item = unresolved.get(threadId);
    if (!item) continue;
    if (!valid) {
      complete = false;
      continue;
    }
    while (newline !== -1 && newline < pos) {
      line++;
      start = newline + 1;
      newline = doc.text.indexOf("\n", start);
    }
    item.path = path;
    item.line = line;
    item.column = pos - start + 1;
    if (includeContext) item.context = doc.text.slice(pos, pos + Math.min(length, 500));
    unresolved.delete(threadId);
  }
  return complete;
}

export async function listComments(
  transport: WebTransport,
  credential: StoredCredential,
  projectId: string,
  options: CommentOptions & { signal: AbortSignal },
): Promise<CommentResult> {
  const { origin } = canonicalIdentity({ origin: credential.origin, projectId });
  const { signal, includeContext, status = "open" } = options;
  const path = options.path && validateProjectRelativePath(options.path);
  const response = await transport.request({
    origin, method: "GET", path: `/project/${projectId}/threads`, headers: sessionHeaders(credential), signal,
  }).catch(error => {
    if (error instanceof OverleafMcpError && error.code === "ACCESS_DENIED") return undefined;
    throw error;
  });
  if (!response || response.status === 403) return { coverage: "forbidden", threads: [], untrusted: true };
  if (response.status === 404 || response.status === 405) {
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "This deployment does not expose review comments.", {
      details: { coverage: "unsupported" },
    });
  }
  if (response.status !== 200) throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected comments response.");
  const threads = parseThreads(response.body).filter(t => status === "all" || t.resolved === (status === "resolved"));
  if (!threads.length) return { coverage: "complete", threads: [], untrusted: true };
  const unresolved = new Map(threads.map(t => [t.threadId, t]));
  let partial = false;
  let connection: RealtimeConnection | undefined;
  try {
    connection = await RealtimeConnection.connect(transport, credential, projectId, signal);
    const { entities } = await connection.joinProject();
    let joined = 0;
    for (const entity of entities) {
      if (!unresolved.size) break;
      if (entity.kind !== "doc" || (path && path !== entity.path)) continue;
      if (joined++ >= MAX_DOC_JOINS) {
        partial = true;
        break;
      }
      const doc = await connection.joinDoc(entity.docId);
      if (!enrich(doc, entity.path, unresolved, includeContext)) partial = true;
    }
  } catch (error) {
    if (!(error instanceof OverleafMcpError) ||
      !["CAPABILITY_UNAVAILABLE", "ACCESS_DENIED", "NETWORK_ERROR", "PROTOCOL_UNSUPPORTED", "OUTPUT_LIMIT_EXCEEDED"].includes(error.code)) {
      throw error;
    }
    partial = true;
  } finally {
    connection?.close();
  }
  const matches = path ? threads.filter(t => t.path === path) : threads;
  const selected = matches.slice(0, options.limit);
  if (selected.length < matches.length || (!path && unresolved.size)) partial = true;
  return { coverage: partial ? "partial" : "complete", threads: selected, untrusted: true };
}
