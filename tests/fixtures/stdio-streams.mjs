// Preload only when the test runner cannot listen on loopback. Feed the same
// server raw HTTP and WebSocket bytes via paired streams in each child process.
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { Duplex, PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { deserialize, serialize } from "node:v8";
import { attachOverleaf } from "./overleaf-loopback.mjs";

const file = process.env.MOCK_STATE;
const state = deserialize(readFileSync(file));
const server = http.createServer();
attachOverleaf(server, state, () => writeFileSync(file, serialize(state)));
function createConnection() {
  // Duplex.from delivers replies asynchronously, including ws close frames.
  const input = new PassThrough(), output = new PassThrough();
  server.emit("connection", Duplex.from({ readable: input, writable: output }));
  return Duplex.from({ readable: output, writable: input });
}

// ws uses http.request for the Upgrade handshake.
const request = http.request;
http.request = (options, callback) => request({ ...options, createConnection }, callback);
globalThis.fetch = async (url, init) => {
  const input = new Request(url, init);
  const bytes = await input.arrayBuffer();
  const response = await new Promise((resolve, reject) => {
    const req = request(url, {
      method: input.method, headers: Object.fromEntries(input.headers), signal: input.signal, createConnection,
    }, resolve);
    req.on("error", reject);
    req.end(Buffer.from(bytes));
  });
  return new Response(await buffer(response), { status: response.statusCode, headers: response.headers });
};
