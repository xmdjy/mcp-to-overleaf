import type { Config } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import type { SourceLocation } from "../../latex/synctex.js";
import type { RemoteBuildContext, StoredCredential } from "../../overleaf/types.js";
import { listComments, type CommentOptions } from "./comments.js";
import { compileRemote, syncCode, type RemoteCompileOptions } from "./compile.js";
import { listProjects } from "./projects.js";
import { verifyWebSession } from "./session.js";
import { fetchWebSnapshot, type SnapshotOptions } from "./snapshot.js";
import type { WebTransport } from "./transport.js";

/** One authenticated origin/profile. Socket lifetimes are scoped to each read. */
export class WebBackend {
  constructor(
    private readonly transport: WebTransport,
    private readonly credential: StoredCredential,
    private readonly config: Pick<Config, "homeDir" | "timeoutSec">,
  ) {}

  session(signal?: AbortSignal) {
    return verifyWebSession(this.transport, this.credential, signal);
  }

  projects(options: Parameters<typeof listProjects>[2] = {}) {
    return listProjects(this.transport, this.credential, options);
  }

  private async bounded<T>(caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(this.config.timeoutSec * 1000);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const result = await work(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (caller?.aborted) throw new OverleafMcpError("CANCELLED", "Overleaf read cancelled.");
      if (timeout.aborted) throw new OverleafMcpError("TIMEOUT", "Overleaf read timed out.");
      throw error;
    }
  }

  snapshot(projectId: string, options: SnapshotOptions = {}) {
    return this.bounded(options.signal, signal =>
      fetchWebSnapshot(this.transport, this.credential, this.config.homeDir, projectId, { ...options, signal }));
  }

  comments(projectId: string, options: CommentOptions = {}) {
    return this.bounded(options.signal, signal => listComments(this.transport, this.credential, projectId, { ...options, signal }));
  }

  compile(projectId: string, options: RemoteCompileOptions) {
    return compileRemote(this.transport, this.credential, projectId, options);
  }

  syncCode(context: RemoteBuildContext, locate: SourceLocation, signal?: AbortSignal) {
    return syncCode(this.transport, this.credential, context, locate, signal);
  }
}
