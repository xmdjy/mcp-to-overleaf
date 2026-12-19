import { MAX_HTTP_JSON_BYTES } from "../../../config.js";
import { OverleafMcpError } from "../../../overleaf/errors.js";

export type Framing = "legacy" | "standard";
export type Packet =
  | { type: "open" | "connect" | "disconnect" | "ping" | "pong" | "error"; data?: string }
  | { type: "event"; name: string; args: unknown[]; id?: number }
  | { type: "ack"; args: unknown[]; id: number };

function invalid(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Invalid realtime packet.");
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    invalid();
  }
}

function packetId(value: string): number {
  if (!Number.isSafeInteger(+value)) invalid();
  return +value;
}

/** Connections never accept a frame from the other protocol after negotiation. */
export function decodeWirePacket(frame: string, framing: Framing): Packet {
  const legacy = /^\d:/.test(frame);
  if (legacy !== (framing === "legacy")) invalid();
  return decodePacket(frame);
}

/** Socket.IO 0.9 (Overleaf fork) and Engine.IO text frames on the default namespace. */
export function decodePacket(frame: string): Packet {
  if (Buffer.byteLength(frame) > MAX_HTTP_JSON_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Realtime packet exceeded the byte limit.");
  }
  const event = /^(?:5:(?:(\d+)\+)?::|42(\d*))(.*)$/s.exec(frame);
  if (event) {
    const value = parse(event[3]);
    const id = event[1] ?? event[2];
    let name: unknown, args: unknown;
    if (event[2] !== undefined && Array.isArray(value)) [name, ...args] = value;
    else if (event[2] === undefined && value && typeof value === "object" && "name" in value) {
      name = value.name;
      args = "args" in value ? value.args : [];
    }
    if (typeof name !== "string" || !Array.isArray(args)) invalid();
    return { type: "event", name, args, id: id ? packetId(id) : undefined };
  }
  const ack = /^(?:6:::(\d+)(?:\+(.*))?|43(\d+)(.*))$/s.exec(frame);
  if (ack) {
    const args = parse(ack[2] ?? ack[4] ?? "[]");
    if (!Array.isArray(args)) invalid();
    return { type: "ack", id: packetId(ack[1] ?? ack[3]), args };
  }
  if (frame === "1::") return { type: "connect" };
  if (frame === "0::" || frame === "41" || frame === "1") return { type: "disconnect" };
  if (frame === "2::") return { type: "ping" };
  if (frame.startsWith("7:::")) return { type: "error", data: frame.slice(4) };
  if (frame === "40" || frame.startsWith("40{")) {
    if (frame.length > 2) parse(frame.slice(2));
    return { type: "connect", data: frame.slice(2) };
  }
  if (frame.startsWith("44")) return { type: "error", data: frame.slice(2) };
  if (frame.startsWith("2")) return { type: "ping", data: frame.slice(1) };
  if (frame.startsWith("3")) return { type: "pong", data: frame.slice(1) };
  if (frame.startsWith("0{")) {
    parse(frame.slice(1));
    return { type: "open", data: frame.slice(1) };
  }
  invalid();
}

export function encodePacket(packet: Packet, framing: Framing): string {
  const legacy = framing === "legacy";
  switch (packet.type) {
    case "event":
      return legacy
        ? `5:${packet.id === undefined ? "" : packet.id + "+"}::` + JSON.stringify({ name: packet.name, args: packet.args })
        : "42" + (packet.id ?? "") + JSON.stringify([packet.name, ...packet.args]);
    case "ack":
      return (legacy ? "6:::" + packet.id + "+" : "43" + packet.id) + JSON.stringify(packet.args);
    case "connect":
      return legacy ? "1::" : "40" + (packet.data ?? "");
    case "disconnect":
      return legacy ? "0::" : "41";
    case "ping":
    case "pong":
      return legacy ? "2::" : (packet.type === "ping" ? "2" : "3") + (packet.data ?? "");
    case "error":
      return (legacy ? "7:::" : "44") + (packet.data ?? "");
    case "open":
      return "0" + (packet.data ?? "");
  }
}
