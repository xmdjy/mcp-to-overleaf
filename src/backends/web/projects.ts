import { MAX_HTTP_JSON_BYTES } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import type { OverleafProjectSummary, StoredCredential } from "../../overleaf/types.js";
import { sessionHeaders, verifyWebSession, type WebSession } from "./session.js";
import type { WebTransport } from "./transport.js";

const projectIdPattern = /^[a-f\d]{24}$/i;

function unsupported(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Overleaf returned an unrecognized or incomplete project list.");
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownerName(owner: unknown): string | undefined {
  if (typeof owner === "string") return owner;
  if (!object(owner)) return undefined;
  const fullName = [owner.firstName, owner.lastName]
    .filter(v => typeof v === "string")
    .join(" ")
    .trim();
  return fullName || [owner.name, owner.email, owner.id, owner._id].find(v => typeof v === "string");
}

function summary(raw: unknown): OverleafProjectSummary {
  if (!object(raw)) unsupported();
  const id = raw.projectId ?? raw.id ?? raw._id;
  if (typeof id !== "string" || !projectIdPattern.test(id) || typeof raw.name !== "string") unsupported();
  // Neither the project nor its nested owner is safe to forward verbatim.
  const result: OverleafProjectSummary = { projectId: id.toLowerCase(), name: raw.name };
  const owner = ownerName(raw.owner);
  if (owner) result.owner = owner;
  if (typeof raw.accessLevel === "string") result.accessLevel = raw.accessLevel;
  if (typeof raw.lastUpdated === "string") result.lastUpdated = raw.lastUpdated;
  if (typeof raw.archived === "boolean") result.archived = raw.archived;
  if (typeof raw.trashed === "boolean") result.trashed = raw.trashed;
  return result;
}

function parsePage(raw: string, allowArray: boolean) {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (object(data) && data.prefetchedProjectsBlob) data = data.prefetchedProjectsBlob;
  if (allowArray && Array.isArray(data)) data = { projects: data };
  if (!object(data) || !Array.isArray(data.projects)) return undefined;
  const total = data.totalSize ?? data.total;
  if (total !== undefined && (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)) unsupported();
  return { projects: data.projects.map(summary), total, hasMore: data.hasMore === true };
}

function fallbackPage(projectBlobs: WebSession["projectBlobs"]) {
  for (const { json, named } of projectBlobs) {
    // An unrelated empty JSON script must not look like an empty dashboard.
    const page = parsePage(json, named);
    if (page) return page;
  }
  return unsupported();
}

export async function listProjects(
  transport: WebTransport,
  credential: StoredCredential,
  options: { query?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<OverleafProjectSummary[]> {
  const { csrfToken, projectBlobs } = await verifyWebSession(transport, credential, options.signal);
  const headers = {
    ...sessionHeaders(credential),
    "Content-Type": "application/json",
    "X-CSRF-Token": csrfToken,
    Origin: credential.origin,
  };
  const projects: OverleafProjectSummary[] = [];
  const query = options.query?.trim().toLowerCase();
  const byId = query && projectIdPattern.test(query);
  const seen = new Set<string>();
  let lastId: string | undefined;
  let remaining = MAX_HTTP_JSON_BYTES;
  for (let index = 0; index < 1000 && remaining > 0; index++) {
    const response = await transport.request({
      origin: credential.origin,
      path: "/api/project",
      method: "POST",
      headers,
      body: JSON.stringify({ page: { size: 100, lastId } }),
      signal: options.signal,
      maxBytes: remaining,
    });
    remaining -= response.body.byteLength;
    const api = response.status === 200 ? parsePage(response.body.toString(), true) : undefined;
    if (!api && (index !== 0 || ![200, 404, 405].includes(response.status))) unsupported();
    const page = api ?? fallbackPage(projectBlobs);
    for (const project of page.projects) {
      if (seen.has(project.projectId)) unsupported();
      seen.add(project.projectId);
      lastId = project.projectId;
      if (byId && project.projectId !== query) continue;
      if (query && !byId && !project.name.toLowerCase().includes(query) && !project.projectId.includes(query)) continue;
      projects.push(project);
      if (projects.length === options.limit) return projects;
    }
    if (!page.hasMore && (page.total === undefined || seen.size >= page.total)) return projects;
    if (!api || !page.projects.length) unsupported();
  }
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Project listing exceeded the pagination limit.");
}
