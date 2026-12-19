import { crc32, inflateRawSync } from "node:zlib";
import { MAX_ZIP_BYTES, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "./path-guard.js";

function invalid(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Invalid or unsupported ZIP archive.");
}

function limit(): never {
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "ZIP extraction limit exceeded.");
}

function findEnd(zip: Buffer): number {
  // The EOCD is followed only by its optional uint16-length comment.
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) return i;
  }
  invalid();
}

function directory(zip: Buffer) {
  if (zip.length > MAX_ZIP_BYTES) limit();
  const end = findEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  if (count > MAX_ZIP_ENTRIES) limit();
  const start = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) || zip.readUInt16LE(end + 8) !== count || start + zip.readUInt32LE(end + 12) !== end)
    invalid();

  const entries = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let cursor = start,
    total = 0;
  for (let i = 0; i < count; ++i) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) invalid();
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const packed = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    total += size;
    if (total > MAX_ZIP_UNCOMPRESSED_BYTES) limit();
    const length = zip.readUInt16LE(cursor + 28);
    const next = cursor + 46 + length + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    const kind = zip.readUInt16LE(cursor + 40) & 0o170000;
    if (next > end || zip.readUInt16LE(cursor + 34) || flags & 1 || (method !== 0 && method !== 8)) invalid();
    if (kind && kind !== 0o100000 && kind !== 0o040000) {
      throw new OverleafMcpError("INVALID_PATH", "ZIP symlinks and special files are forbidden.");
    }
    const name = zip.subarray(cursor + 46, cursor + 46 + length);
    const raw = decoder.decode(name).replaceAll("\\", "/");
    const dir = raw.endsWith("/") || kind === 0o040000;
    if (dir && size !== 0) invalid();
    const path = validateProjectRelativePath(raw.replace(/\/$/, ""));
    const local = zip.readUInt32LE(cursor + 42);
    if (
      local + 30 > start ||
      zip.readUInt32LE(local) !== 0x04034b50 ||
      zip.readUInt16LE(local + 6) !== flags ||
      zip.readUInt16LE(local + 8) !== method ||
      zip.readUInt16LE(local + 26) !== length ||
      !zip.subarray(local + 30, local + 30 + length).equals(name)
    )
      invalid();
    const data = local + 30 + length + zip.readUInt16LE(local + 28);
    if (data + packed > start) invalid();
    entries.push({ path, dir, method, crc, size, data: zip.subarray(data, data + packed) });
    cursor = next;
  }
  if (cursor !== end) invalid();
  assertNoCaseCollisions(entries.map(entry => entry.path));
  // In lexical order a file masquerading as a directory immediately precedes
  // its first child. Avoid scanning every possible prefix of deep paths.
  const paths = entries.map(e => ({ key: e.path.normalize("NFC").toLowerCase() + "/", dir: e.dir }));
  paths.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 1; i < paths.length; i++) {
    if (!paths[i - 1].dir && paths[i].key.startsWith(paths[i - 1].key)) invalid();
  }
  return entries;
}

/** Validate all names and sizes before inflating. No disk writes on partial extraction. */
export function extractZip(zip: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  try {
    for (const { path, dir, size, method, data, crc } of directory(zip)) {
      const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
      if (bytes.length > size) limit();
      if (bytes.length !== size || crc32(bytes) !== crc) invalid();
      if (!dir) files.set(path, bytes);
    }
    return files;
  } catch (error) {
    if (error instanceof OverleafMcpError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") limit();
    invalid();
  }
}
