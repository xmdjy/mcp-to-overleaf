import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { crc32, deflateRawSync } from "node:zlib";
import { validateAllowedPath, validateProjectRelativePath, assertNoCaseCollisions } from "../src/utils/path-guard.js";
import { extractZip } from "../src/utils/zip.js";

it("contains existing files, directories and future outputs by their actual ancestor", () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"));
  try {
    const root = join(dir, "paper"),
      outside = join(dir, "paper-other");
    mkdirSync(root);
    mkdirSync(outside);
    const source = join(root, "main.tex");
    writeFileSync(source, "");
    expect(validateAllowedPath(source, [root])).toBe(realpathSync(source));
    expect(validateAllowedPath(root, [root])).toBe(realpathSync(root));
    expect(validateAllowedPath(join(root, "new", "out.pdf"), [root])).toBe(join(realpathSync(root), "new", "out.pdf"));
    expect(() => validateAllowedPath(source, [])).toThrow();
    expect(() => validateAllowedPath(outside, [root])).toThrow();
    symlinkSync(outside, join(root, "link"), "junction");
    expect(() => validateAllowedPath(join(root, "link", "new", "out.pdf"), [root])).toThrow();
    if (process.platform !== "win32") {
      symlinkSync(join(outside, "missing"), join(root, "dangling"));
      expect(() => validateAllowedPath(join(root, "dangling", "out.pdf"), [root])).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it("normalizes Windows separators before checking case collisions", () => {
  expect(validateProjectRelativePath("figures\\fig.pdf")).toBe("figures/fig.pdf");
  expect(() => assertNoCaseCollisions(["FIGURES\\A.pdf", "figures/a.PDF"])).toThrow();
});

it.each(["", "..", "x/../y", "..\\paper", "/abs", "C:drive", "C:\\abs", "\\\\host\\paste", "a\0b", "x/.. /y"])(
  "refuses unsafe project path %j",
  path => {
    expect(() => validateProjectRelativePath(path)).toThrow(expect.objectContaining({ code: "INVALID_PATH" }));
  },
);

interface Entry {
  name: string;
  text?: string;
  method?: number;
  mode?: number;
  claimed?: number;
}
function zip(entries: Entry[]) {
  const local: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const { name, text = "data", method = 0, mode = 0o100644, claimed } of entries) {
    const path = Buffer.from(name),
      raw = Buffer.from(text);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(claimed ?? raw.length, 22);
    header.writeUInt16LE(path.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(mode * 65536, 38);
    record.writeUInt32LE(offset, 42);
    local.push(header, path, compressed);
    central.push(record, path);
    offset += header.length + path.length + compressed.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

describe("bounded ZIP extraction", () => {
  it("extracts stored and deflated sources without materializing directories", () => {
    const files = extractZip(
      zip([{ name: "a/", text: "", mode: 0o40755 }, { name: "a/图.tex", text: "例", method: 8 }, { name: "b" }]),
    );
    expect(files.size).toBe(2);
    expect(files.get("a/图.tex")?.toString()).toBe("例");
    expect(files.get("b")?.toString()).toBe("data");
  });
  it.each(["../outside", "x\\..\\y", "/escape", "C:/outside", "\\\\host\\folder"])("blocks Zip-Slip %s", name => {
    expect(() => extractZip(zip([{ name }]))).toThrow(expect.objectContaining({ code: "INVALID_PATH" }));
  });
  it("rejects symlinks, case aliases and conflicting file/directory paths", () => {
    expect(() => extractZip(zip([{ name: "link", mode: 0o120777 }]))).toThrow();
    expect(() => extractZip(zip([{ name: "A" }, { name: "a" }]))).toThrow();
    expect(() => extractZip(zip([{ name: "a/b" }, { name: "a" }]))).toThrow();
  });
  it("checks advertised count, cumulative sizes, and actual inflate output", () => {
    const limit = expect.objectContaining({ code: "OUTPUT_LIMIT_EXCEEDED" });
    expect(() => extractZip(zip(Array.from({ length: 2001 }, (_, i) => ({ name: String(i) }))))).toThrow(limit);
    expect(() =>
      extractZip(
        zip([
          { name: "a", claimed: 180 * 1024 ** 2, method: 8 },
          { name: "b", claimed: 50 * 1024 ** 2, method: 8 },
        ]),
      ),
    ).toThrow(limit);
    expect(() => extractZip(zip([{ name: "bomb", text: "a".repeat(512 * 1024), method: 8, claimed: 2 }]))).toThrow(
      limit,
    );
  });
  it("rejects truncated, corrupt and inconsistent local headers", () => {
    const archive = zip([{ name: "a" }]);
    expect(() => extractZip(archive.subarray(0, -1))).toThrow();
    archive[30] = 98;
    expect(() => extractZip(archive)).toThrow();
    archive[30] = 97;
    archive[31] ^= 1;
    expect(() => extractZip(archive)).toThrow();
  });
});

it("does not silently authorize a replacement symlink at a configured root", () => {
  const dir = mkdtempSync(join(tmpdir(), "replaced-root-"));
  try {
    const root = join(dir, "allowed"),
      outside = join(dir, "elsewhere");
    mkdirSync(root);
    mkdirSync(outside);
    const roots = [realpathSync(root)];
    rmSync(root, { recursive: true });
    symlinkSync(outside, root, "junction");
    expect(() => validateAllowedPath(join(root, "new"), roots)).toThrow();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it.each(["COM¹.tex", "LPT².tex", "CONIN$", "CONOUT$", "CON .tex"])("rejects Windows aliases %s", path => {
  expect(() => validateProjectRelativePath(path)).toThrow();
});
