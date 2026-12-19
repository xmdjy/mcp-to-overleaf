import { OverleafMcpError } from "../../../overleaf/errors.js";
import type { StoredCredential } from "../../../overleaf/types.js";
import type { WebTransport } from "../transport.js";
import { RealtimeConnection, type ProjectTree } from "./connection.js";

export interface JoinedProject {
  connection: RealtimeConnection;
  tree: ProjectTree;
}

/** Two independent project sessions per batch. Each document read still
 * requests a new joinDoc snapshot, including its live version and ranges. */
export class PublicationConnections {
  private writer?: JoinedProject;
  private reader?: JoinedProject;

  constructor(
    private readonly transport: WebTransport,
    private readonly credential: StoredCredential,
    private readonly projectId: string,
    private readonly signal: AbortSignal,
  ) {}

  private async open(signal: AbortSignal): Promise<JoinedProject> {
    const connection = await RealtimeConnection.connect(this.transport, this.credential, this.projectId, signal);
    try {
      const tree = await connection.joinProject();
      connection.assertHealthy();
      if (connection.treeChanged) {
        throw new OverleafMcpError("STALE_BASE", "Project structure changed during join.");
      }
      return { tree, connection };
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async writing() {
    this.writer?.connection.assertHealthy();
    if (this.writer?.connection.treeChanged) this.close();
    if (this.reader?.connection.failureSignal.aborted) this.closeReader();
    return this.writer ??= await this.open(this.signal);
  }

  async readback() {
    // Writer failure must interrupt a stalled read, including a late rejection.
    const writer = this.writer!.connection;
    writer.assertHealthy();
    if (this.reader?.connection.treeChanged) this.closeReader();
    return this.reader ??= await this.open(writer.failureSignal);
  }

  /** Only accept a single, matching structural notification on each socket.
   * Older servers may omit it, and other editors can invalidate either tree. */
  async afterPost(confirm: (project: JoinedProject) => boolean) {
    await Promise.all([this.writer?.connection.waitForTreeChange(), this.reader?.connection.waitForTreeChange()]);
    if (this.writer && !confirm(this.writer)) this.close();
    if (this.reader && !confirm(this.reader)) this.closeReader();
    return this.writing();
  }

  private closeReader() {
    this.reader?.connection.close();
    this.reader = undefined;
  }

  close() {
    this.closeReader();
    this.writer?.connection.close();
    this.writer = undefined;
  }
}
