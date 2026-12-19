import { describe, expect, it, vi } from "vitest";
import { MAX_OT_DOC_BYTES } from "../src/config.js";
import { RealtimeConnection } from "../src/backends/web/realtime/connection.js";
import { applyDocument, preflightDocument } from "../src/backends/web/realtime/documents.js";
import { applyOtLocally, buildOtOperation } from "../src/backends/web/realtime/ot.js";
import { decodePacket, encodePacket } from "../src/backends/web/realtime/packets.js";
import { sha256 } from "../src/overleaf/snapshot.js";
import { MockWebTransport } from "./fixtures/web.js";

describe("text OT wire operations", () => {
  it("counts UTF-16 units and never splits the common high or low surrogate of two different characters", () => {
    expect(buildOtOperation("📖😄abc", "📖😅abc")).toEqual([{ p: 2, d: "😄" }, { p: 2, i: "😅" }]);
    expect(buildOtOperation("😀", "𐈀")).toEqual([{ p: 0, d: "😀" }, { p: 0, i: "𐈀" }]);
    expect(buildOtOperation("📖😄abc", "📖😅abc", "history-ot")).toEqual([{ textOperation: [2, "😅", -2, 3] }]);
  });

  it("keeps exact BOM, CRLF and trailing newline bytes", () => {
    const before = "\ufeff你好\r\nabc\n";
    expect(buildOtOperation(before, "\ufeff你好\nabc\n")).toEqual([{ p: 3, d: "\r" }]);
    expect(buildOtOperation(before, before)).toEqual([]);
    expect(applyOtLocally(before, [{ textOperation: [5, "new", -3, 1] }])).toBe("\ufeff你好\r\nnew\n");
  });

  it("rejects invalid operation offsets, contents and incomplete scans", () => {
    for (const op of [
      [{ p: 1, i: "bad" }], [{ p: 0, d: "mismatch" }], [{ p: -1, d: "📖" }],
      [{ textOperation: [1] }], [{ textOperation: [1, "bad", 1] }], [{ textOperation: [-3] }],
      [{ p: 0 }], [{ p: 0, i: 5 }], [{ p: 0, d: {} }], [{ textOperation: "x" }], [null], null,
    ]) {
      expect(() => applyOtLocally("📖", op as never)).toThrow(expect.objectContaining({ code: "UNSUPPORTED_OT_FORMAT" }));
    }
  });

  it("bounds the inputs in bytes, rejects malformed Unicode and never coerces another format", () => {
    const huge = "字".repeat(Math.ceil(MAX_OT_DOC_BYTES / 3));
    for (const [before, after] of [[huge, ""], ["", huge]]) {
      expect(() => buildOtOperation(before, after)).toThrow(expect.objectContaining({ code: "OUTPUT_LIMIT_EXCEEDED" }));
    }
    expect(() => buildOtOperation("a", "\udc00")).toThrow(expect.objectContaining({ code: "UNSUPPORTED_OT_FORMAT" }));
    expect(() => buildOtOperation("a", "binary\0data")).toThrow(expect.objectContaining({ code: "UNSUPPORTED_OT_FORMAT" }));
    expect(() => buildOtOperation("a", "b", "unsupported")).toThrow(expect.objectContaining({ code: "UNSUPPORTED_OT_FORMAT" }));
  });
});

const credential = { origin: "https://test.example", profile: "default", mode: "web" as const, cookie: "overleaf.sid=test" };
const entry = { path: "main.tex", kind: "doc" as const, docId: "d1", sha256: sha256("hello"), docVersion: 12 };

type Response = {
  update: unknown;
  ack(): void;
  applied(update: unknown): void;
  drop(): void;
  rejected(): void;
};

/** Intercept only applyOtUpdate. Even the readback must use the real connection and packet codecs. */
function actOnUpdate(response: (frame: Response, web: MockWebTransport) => void) {
  const web = new MockWebTransport();
  const connect = web.connect.bind(web);
  web.connect = request => {
    const socket = connect(request);
    const send = socket.send.bind(socket);
    const frame = (data: string) => socket.emit("message", Buffer.from(data));
    socket.send = (data: string) => {
      const packet = decodePacket(data);
      if (packet.type !== "event" || packet.name !== "applyOtUpdate") return send(data);
      response({
        update: packet.args[1],
        ack: () => frame(encodePacket({ type: "ack", id: packet.id!, args: [] }, "legacy")),
        applied: update => frame(encodePacket({ type: "event", name: "otUpdateApplied", args: [update] }, "legacy")),
        drop: () => socket.emit("error", new Error("connection dropped")),
        rejected: () => frame('5:::{"name":"otUpdateError","args":["rejected",{"doc_id":"d1"}]}'),
      }, web);
    };
    return socket;
  };
  return web;
}

async function publish(web: MockWebTransport, target = "hello!", expected = entry) {
  return applyDocument(web, credential, web.projectId, expected, target, AbortSignal.timeout(150));
}

describe("realtime publication", () => {
  it("retains IDs for the root and nested folders", async () => {
    const web = new MockWebTransport();
    const connection = await RealtimeConnection.connect(web, credential, web.projectId, AbortSignal.timeout(100));
    try {
      expect((await connection.joinProject()).folderIds).toEqual(new Map([["", "root"], ["figures", "fig"]]));
    } finally {
      connection.close();
    }
  });

  it("requires a sender confirmation for the right document, separate from the ACK", async () => {
    const web = actOnUpdate(({ ack, applied, rejected }, remote) => {
      remote.main = "hello!";
      remote.versions.set("d1", 13);
      ack();
      applied({ doc: "d2", v: 12 });
      applied({ doc: "d1", v: 11 });
      applied({ doc: "d1", v: 12, op: [{ p: 5, i: "!" }] });
      setImmediate(rejected);
    });
    await expect(publish(web)).rejects.toMatchObject({ code: "SYNC_CONFLICT" });
    expect(web.joins).toEqual(["d1"]);
  });

  it("waits for an ACK even if confirmation arrives first", async () => {
    const web = actOnUpdate(({ applied }, remote) => {
      remote.main = "hello!";
      remote.versions.set("d1", 13);
      applied({ doc: "d1", v: 12 });
    });
    await expect(publish(web)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
    expect(web.joins).toEqual(["d1"]);
  });

  it("sends the ShareJS content check for non-BMP text using its JS length", async () => {
    const web = new MockWebTransport();
    await expect(publish(web, "😀中")).resolves.toMatchObject({ status: "verified" });
    const frame = web.sent.map(decodePacket).find(p => p.type === "event" && p.name === "applyOtUpdate");
    expect(frame).toMatchObject({ args: ["d1", {
      doc: "d1", v: 12, op: [{ p: 0, d: "hello" }, { p: 0, i: "😀中" }],
      hash: "602e345b612ec584aa03e83e8531d285a1458fdb",
    }] });
  });

  it("sends a history scan when no tracked ranges complicate the edit", async () => {
    let sent: unknown;
    const web = actOnUpdate(({ ack, applied, update }, remote) => {
      sent = update;
      remote.main = "he📖o";
      remote.versions.set("d1", 19);
      ack();
      applied({ doc: "d1", v: 18 });
    });
    web.historyOt = true;
    await expect(publish(web, "he📖o", { ...entry, docVersion: 18 })).resolves.toMatchObject({ status: "verified" });
    expect(sent).toEqual({ doc: "d1", v: 18, op: [{ textOperation: [2, "📖", -2, 1] }] });
  });

  it("refuses history-ot with tracked deletions hidden from the downloaded source", async () => {
    const web = new MockWebTransport();
    const connection = await RealtimeConnection.connect(web, credential, web.projectId, AbortSignal.timeout(100));
    try {
      const tree = await connection.joinProject();
      vi.spyOn(connection, "joinDoc").mockResolvedValueOnce({
        docId: "d1", version: 12, otType: "history-ot", text: "helXlo",
        ranges: { changes: [{ range: { pos: 3, length: 1 }, tracking: { type: "delete" } }] },
      });
      await expect(preflightDocument(connection, tree, entry, "hello!"))
        .rejects.toMatchObject({ code: "UNSUPPORTED_OT_FORMAT" });
    } finally {
      connection.close();
    }
  });

  it("interrupts stalled readback on late explicit rejection", async () => {
    const web = actOnUpdate(({ ack, applied, rejected }, remote) => {
      remote.omitDocAck = true;
      ack();
      applied({ doc: "d1", v: 12 });
      setImmediate(rejected);
    });
    await expect(publish(web)).rejects.toMatchObject({ code: "SYNC_CONFLICT" });
    expect(web.closed).toBe(2);
  });

  it("detects a socket error after ACK during independent readback", async () => {
    const web = actOnUpdate(({ ack, applied, drop }, remote) => {
      remote.main = "hello!";
      remote.versions.set("d1", 13);
      applied({ doc: "d1", v: 12 });
      ack();
      const connect = remote.connect;
      remote.connect = request => {
        drop();
        return connect(request);
      };
    });
    await expect(publish(web)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
  });

  it("verifies a transformed version if the collaborator's edit is disjoint", async () => {
    const web = actOnUpdate(({ ack, applied }, remote) => {
      remote.main = "prefix: hello!";
      remote.versions.set("d1", 14);
      applied({ doc: "d1", v: 13 });
      ack();
    });
    await expect(publish(web)).resolves.toMatchObject({ status: "verified_with_concurrent_changes" });
    expect(web.joins).toEqual(["d1", "d1"]);
    expect(web.closed).toBe(2);
  });

  it.each([
    ["hello!", "hello!", 12], // stale server version
    ["hello!", "!hello", 14], // the inserted character occurs in a different place
    ["hell", "hello again", 14], // the deleted character is still there
    ["heyy", "heyyllo", 14], // the insertion happened but not the deletion
    ["new", "new\nhello", 14], // the old content was retained alongside the replacement
  ] as const)("does not infer that %s landed from ambiguous readback %s at v%d", async (target, actual, version) => {
    const web = actOnUpdate(({ ack, applied }, remote) => {
      remote.main = actual;
      remote.versions.set("d1", version);
      applied({ doc: "d1", v: 12 });
      ack();
    });
    await expect(publish(web, target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
  });

  it("requires a matching live entity, text, and version before sending", async () => {
    for (const change of [{ docId: "other" }, { docVersion: 10 }, { docVersion: undefined }, { sha256: sha256("different") }]) {
      const web = new MockWebTransport();
      await expect(publish(web, "hello!", { ...entry, ...change })).rejects.toMatchObject({ code: "STALE_BASE" });
      expect(web.otRequests).toEqual([]);
    }
  });
});
