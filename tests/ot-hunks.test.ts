import { describe, expect, it } from "vitest";
import { applyOtLocally, buildOtOperation } from "../src/backends/web/realtime/ot.js";

describe.each(["history-ot", "sharejs-text-ot"])("%s preserves review anchors", type => {
  it.each([
    "\n" + "unchanged paragraph\n".repeat(20_000),
    " " + "unchanged ".repeat(400),
    "\n😀 attached comment\n",
  ])("retains the full run between distant edits", middle => {
    const before = "A" + middle + "old";
    const after = "B2" + middle + "new";
    const op = buildOtOperation(before, after, type);
    expect(applyOtLocally(before, op)).toBe(after);
    expect(JSON.stringify(op)).not.toContain("unchanged");
    expect(JSON.stringify(op)).not.toContain("😀");
    expect(op).toEqual(type === "history-ot"
      ? [{ textOperation: ["B2", -1, middle.length, "new", -3] }]
      : [{ p: 0, d: "A" }, { p: 0, i: "B2" }, { p: middle.length + 2, d: "old" }, { p: middle.length + 2, i: "new" }]);
  });

  it("normalizes bare CR and CRLF without touching a BOM or a retained supplementary character", () => {
    const before = "\uFEFFabc\r\n😀\rxyz";
    const after = "\uFEFFaBbc\n😀\r\nxyz\r";
    const op = buildOtOperation(before, after, type);
    expect(applyOtLocally(before, op)).toBe("\uFEFFaBbc\n😀\nxyz\n");
    expect(JSON.stringify(op)).not.toContain("\\r");
  });

  it("does not coalesce distant large replacements inside a single paragraph", () => {
    const middle = "c".repeat(3000);
    const before = "a".repeat(160) + middle + "a".repeat(160);
    const after = "b".repeat(160) + middle + "b".repeat(160);
    const op = buildOtOperation(before, after, type);
    expect(JSON.stringify(op)).not.toContain(middle);
    expect(applyOtLocally(before, op)).toBe(after);
  });

  it("fails closed when many disjoint edits exceed the bounded search", () => {
    expect(() => buildOtOperation("old\nkeep\n".repeat(1000), "new\nkeep\n".repeat(1000), type))
      .toThrow(expect.objectContaining({ code: "OUTPUT_LIMIT_EXCEEDED" }));
  });

  it("round-trips insertions, deletions and unequal-length substitutions", () => {
    let seed = 42;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    const text = () => Array.from({ length: random(90) }, () => "aab\n漢 "[random(6)]).join("");
    for (let i = 0; i < 200; i++) {
      const before = text(), after = text();
      expect(applyOtLocally(before, buildOtOperation(before, after, type))).toBe(after);
    }
  });
});
