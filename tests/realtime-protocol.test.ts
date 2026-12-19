import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { RealtimeConnection, visibleText } from "../src/backends/web/realtime/connection.js";
import { encodePacket, type Framing } from "../src/backends/web/realtime/packets.js";
import type { WebTransport } from "../src/backends/web/transport.js";

const credential = { origin: "https://ce.example", profile: "test", mode: "web" as const, cookie: "overleaf.sid=abc" };
const projectId = "a".repeat(24);
const project = { _id: projectId, rootFolder: [{ docs: [{ _id: "d1", name: "paper.tex" }] }] };

async function setup(framing: Framing = "legacy") {
  const sent: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: (message: string) => sent.push(message),
    close: () => socket.emit("close"),
  });
  const transport: WebTransport = {
    request: async () => ({
      status: framing === "legacy" ? 200 : 404, headers: new Headers(), body: Buffer.from("sid:30:30:websocket"),
    }),
    connect: () => socket as unknown as WebSocket,
  };
  const connection = await RealtimeConnection.connect(transport, credential, projectId, AbortSignal.timeout(3000));
  const receive = (message: string) => socket.emit("message", Buffer.from(message));
  const ack = (id: number, ...args: unknown[]) => receive(encodePacket({ type: "ack", id, args }, framing));
  const event = (name: string, ...args: unknown[]) => receive(encodePacket({ type: "event", name, args }, framing));
  const joined = () => {
    receive("1::");
    event("joinProjectResponse", { project });
    return connection.joinProject();
  };
  return { connection, sent, receive, ack, event, joined };
}

afterEach(() => { vi.useRealTimers(); });

describe("protocol-specific project readiness", () => {
  it("gates joinProject on Engine.IO open and default namespace ACK even on a slow server", async () => {
    vi.useFakeTimers();
    const { connection, sent, receive, ack } = await setup("standard");
    const tree = connection.joinProject();
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual([]);
    receive('0{"sid":"engine"}');
    receive("2probe");
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual(["40", "3probe"]);
    receive('40{"sid":"namespace"}');
    await vi.advanceTimersByTimeAsync(300);
    expect(sent[2]).toEqual('421["joinProject",{"project_id":"' + projectId + '"}]');
    ack(1, null, project);
    await expect(tree).resolves.toHaveProperty("entities.0.docId", "d1");
    connection.close();
  });

  it("waits for 1:: on legacy sockets and does not send a second join after autojoin", async () => {
    vi.useFakeTimers();
    const { connection, sent, receive, event } = await setup();
    const tree = connection.joinProject();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([]);
    receive("1::");
    receive("2::");
    event("joinProjectResponse", { project });
    await tree;
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual(["2::"]);
    connection.close();
  });

  it.each([["legacy", "40"], ["standard", "1::"], ["standard", "40"], ["standard", "40/other,{}"]] as const)(
    "rejects mixed or out-of-order %s readiness frame %s", async (framing, frame) => {
      const { connection, receive } = await setup(framing);
      const tree = connection.joinProject();
      receive(frame);
      await expect(tree).rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
      connection.close();
    });

  it.each(["TooManyRequests", "rate-limit", { code: "TooManyRequests", message: "denied" }])(
    "classifies connectionRejected %j without reflecting private details", async reason => {
      const { connection, event, receive } = await setup();
      receive("1::");
      const tree = connection.joinProject();
      event("connectionRejected", reason);
      await expect(tree).rejects.toMatchObject({ code: "RATE_LIMITED" });
      connection.close();
    });

  it("recognizes Engine.IO connect errors and legacy negative ACKs as rate limits", async () => {
    const modern = await setup("standard");
    modern.receive('0{"sid":"engine"}');
    const project = modern.connection.joinProject();
    modern.receive('44{"message":"TooManyRequests"}');
    await expect(project).rejects.toMatchObject({ code: "RATE_LIMITED" });
    modern.connection.close();
    const legacy = await setup();
    await legacy.joined();
    const doc = legacy.connection.joinDoc("d1");
    legacy.ack(1, { name: "RateLimitError" });
    await expect(doc).rejects.toMatchObject({ code: "RATE_LIMITED" });
    legacy.connection.close();
  });

  it.each(["reciveNewDoc", "reciveNewFile", "reciveNewFolder", "reciveEntityRename", "reciveEntityMove",
    "newDoc", "newFile", "newFolder", "removeEntity", "renameEntity", "moveEntity"])(
    "marks a cached tree stale on %s but not a coauthor OT broadcast before transmission", async name => {
      const { connection, joined, event } = await setup();
      await joined();
      event("otUpdateError", "rejected", { doc_id: "d1" });
      connection.assertHealthy();
      expect(connection.treeChanged).toBe(false);
      event(name);
      expect(connection.treeChanged).toBe(true);
      expect(connection.onlyTreeChange).toMatchObject({ name });
      event("newFolder");
      expect(connection.onlyTreeChange).toBeUndefined();
      expect(connection.treeChanged).toBe(true);
      connection.resetTreeChange();
      expect(connection.treeChanged).toBe(false);
      connection.close();
    });
});

describe("wire document formats", () => {
  it("identifies a complete legacy untagged ShareJS ACK and canonicalizes newlines", async () => {
    const { connection, joined, ack } = await setup();
    await joined();
    const doc = connection.joinDoc("d1");
    ack(1, null, ["a\r", "b\rc"], 8, [], { comments: [], changes: [] });
    await expect(doc).resolves.toMatchObject({ text: "a\nb\nc", otType: "sharejs-text-ot" });
    connection.close();
  });

  it.each([
    [["a"], 1], [["a"], 1, null, {}], [["a"], 1, [], null], [["a"], 1, [], {}, "unknown"],
    [["a"], 1, [42], {}], [["a"], 1, [], { comments: {} }], [["a"], 1, [], { futureFormat: true }],
  ] as const)(
    "does not infer ShareJS from incomplete or explicitly unknown formats (#%#)", async (...args) => {
      const { connection, joined, ack } = await setup();
      await joined();
      const doc = connection.joinDoc("d1");
      ack(1, null, ...args);
      expect((await doc).otType).not.toBe("sharejs-text-ot");
      connection.close();
    });

  it("projects multiple tracked deletions before LF normalization while preserving raw offsets and insertions", async () => {
    const { connection, joined, ack } = await setup();
    await joined();
    const result = connection.joinDoc("d1");
    const content = "aX\r\nbYc";
    const trackedChanges = [
      { range: { pos: 5, length: 1 }, tracking: { type: "delete" } },
      { range: { pos: 4, length: 1 }, tracking: { type: "insert" } },
      { range: { pos: 1, length: 1 }, tracking: { type: "delete" } },
    ];
    ack(1, null, { content, trackedChanges }, 8, [], null, "history-ot");
    const doc = await result;
    expect(visibleText(doc)).toBe("a\nbc");
    expect(doc.text).toBe(content);
    expect(doc.ranges).toMatchObject({ changes: trackedChanges });
    connection.close();
  });

  it("rejects malformed deletion coordinates instead of hiding unrelated content", () => {
    const doc = { docId: "d1", version: 7, text: "a", otType: "history-ot",
      ranges: { changes: [{ range: { pos: 0, length: 8 }, tracking: { type: "delete" } }] } };
    expect(() => visibleText(doc)).toThrow(expect.objectContaining({ code: "PROTOCOL_UNSUPPORTED" }));
  });
});
