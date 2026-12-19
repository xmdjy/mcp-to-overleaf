import { MAX_OT_DOC_BYTES } from "../../../config.js";
import { OverleafMcpError } from "../../../overleaf/errors.js";
import { normalizeWebText } from "../../../overleaf/snapshot.js";
export { normalizeWebText };

type ShareJsEdit = { p: number; d: string } | { p: number; i: string };
type HistoryEdit = { textOperation: (number | string)[] };
export type OtOperation = ShareJsEdit[] | [HistoryEdit];

function invalid(): never {
  throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT", "Expected a supported text OT operation on valid Unicode.");
}

function checkText(text: string) {
  if (typeof text !== "string") invalid();
  if (Buffer.byteLength(text) > MAX_OT_DOC_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Document exceeds the OT byte limit.");
  }
  // The Unicode regex matches lone surrogates, never a well-formed pair.
  if (/[\0\ud800-\udfff]/u.test(text)) invalid();
}

function splitsPair(text: string, offset: number) {
  const code = text.charCodeAt(offset);
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Smallest single replacement, measured in UTF-16 units on both wire protocols. */
export function replacement(before: string, after: string) {
  let start = 0, oldEnd = before.length, newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  if (splitsPair(before, start)) start--;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (splitsPair(before, oldEnd)) {
    oldEnd++;
    newEnd++;
  }
  return { start, oldEnd, newEnd };
}

function scan(before: string, operation: HistoryEdit): string {
  let output = "", cursor = 0;
  for (const component of operation.textOperation) {
    if (typeof component === "string") {
      checkText(component);
      output += component;
    } else {
      if (!Number.isSafeInteger(component) || component === 0) invalid();
      const next = cursor + Math.abs(component);
      if (next > before.length || splitsPair(before, next)) invalid();
      if (component > 0) output += before.slice(cursor, next);
      cursor = next;
    }
  }
  if (cursor !== before.length) invalid();
  return output;
}

export function applyOtLocally(before: string, operation: OtOperation): string {
  checkText(before);
  if (!Array.isArray(operation)) invalid();
  // Emitted ShareJS offsets are monotone in the evolving string. Accumulate
  // its verified prefix once instead of copying the whole chapter per edit.
  let source = normalizeWebText(before), cursor = 0, prefix = "";
  for (const edit of operation) {
    if (!edit || typeof edit !== "object") invalid();
    if ("textOperation" in edit) {
      if (operation.length !== 1 || !Array.isArray(edit.textOperation) || Object.keys(edit).length !== 1) invalid();
      source = scan(source, edit);
      break;
    }
    const { p } = edit;
    if (Object.keys(edit).length !== 2 || !Number.isSafeInteger(p) || p < 0) invalid();
    if (p < prefix.length) {
      // Support a caller-supplied edit that revisits already edited text.
      source = prefix + source.slice(cursor);
      prefix = "";
      cursor = 0;
    }
    const position = cursor + p - prefix.length;
    if (position > source.length || splitsPair(source, position)) invalid();
    prefix += source.slice(cursor, position);
    cursor = position;
    if ("d" in edit) {
      checkText(edit.d);
      if (!edit.d || !source.startsWith(edit.d, cursor)) invalid();
      cursor += edit.d.length;
    } else {
      checkText(edit.i);
      if (!edit.i) invalid();
      prefix += edit.i;
    }
  }
  const result = prefix + source.slice(cursor);
  checkText(result);
  return result;
}

interface Match {
  x: number;
  y: number;
  length: number;
  previous?: Match;
}

// Bounded Myers search. A frontier entry keeps only the matching runs on
// its path. Count comparisons across both passes, including repeated lines.
function matchingRuns(a: string[], b: string[], budget: { remaining: number }) {
  const frontier = new Map<number, { x: number; last?: Match }>();
  frontier.set(1, { x: 0 });
  for (let distance = 0; distance <= 1024; distance++) {
    for (let k = -distance; k <= distance; k += 2) {
      if (--budget.remaining < 0) return;
      const left = frontier.get(k - 1), down = frontier.get(k + 1);
      const insert = !left || (down && left.x < down.x);
      const path = insert ? down! : left;
      const x = path.x + (insert ? 0 : 1), y = x - k;
      let length = 0;
      while (x + length < a.length && y + length < b.length && a[x + length] === b[y + length]) {
        if (--budget.remaining < 0) return;
        length++;
      }
      const last = length ? { x, y, length, previous: path.last } : path.last;
      if (x + length === a.length && y + length === b.length) {
        const runs: Match[] = [];
        for (let run = last; run; run = run.previous) runs.push(run);
        return runs.reverse();
      }
      frontier.set(k, { x: x + length, last });
    }
  }
}

function tooComplex(): never {
  throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Too many changes for a safe OT diff. Publish smaller edits.");
}

function diff(before: string, after: string) {
  const edits: { start: number; removed: string; inserted: string }[] = [];
  const budget = { remaining: 4 * MAX_OT_DOC_BYTES };
  function compare(oldText: string, newText: string, offset: number, lines: boolean) {
    const { start, oldEnd, newEnd } = replacement(oldText, newText);
    const removed = oldText.slice(start, oldEnd), inserted = newText.slice(start, newEnd);
    offset += start;
    if (removed && inserted) {
      // Preserve complete lines first, then refine changed blocks in Unicode
      // code points. Convert back to UTF-16 offsets only when emitting edits.
      const tokenize = (text: string) => lines ? text.match(/[^\n]*\n|[^\n]+$/g)! : Array.from(text);
      const a = tokenize(removed), b = tokenize(inserted);
      const runs = matchingRuns(a, b, budget);
      // Never turn budget exhaustion into a broad delete + reinsert.
      if (!runs) tooComplex();
      if (runs.length) {
        let prevX = 0, prevY = 0;
        for (const { x, y, length } of [...runs, { x: a.length, y: b.length, length: 0 }]) {
          if (x !== prevX || y !== prevY) {
            const oldPart = a.slice(prevX, x).join(""), newPart = b.slice(prevY, y).join("");
            if (lines) compare(oldPart, newPart, offset, false);
            else edits.push({ start: offset, removed: oldPart, inserted: newPart });
            offset += oldPart.length;
          }
          for (let i = x; i < x + length; i++) offset += a[i].length;
          prevX = x + length;
          prevY = y + length;
        }
        return;
      }
      if (lines) return compare(removed, inserted, offset, false);
    }
    edits.push({ start: offset, removed, inserted });
  }
  compare(before, after, 0, true);
  if (edits.length > 1024) tooComplex();
  return edits;
}

export function buildOtOperation(before: string, after: string, type = "sharejs-text-ot"): OtOperation {
  if (type !== "sharejs-text-ot" && type !== "history-ot") invalid();
  checkText(before);
  checkText(after);
  before = normalizeWebText(before);
  after = normalizeWebText(after);
  if (before === after) return [];

  const supplementary = /[\u{10000}-\u{10FFFF}]/u;
  function unsupportedInsertion(): never {
    throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT",
      "Overleaf ShareJS sanitizes non-BMP Unicode insertions. Use a LaTeX equivalent or a History OT document.");
  }
  // Classify definite insertions even if the edit would exceed the diff budget.
  if (type === "sharejs-text-ot" && supplementary.test(after) && !supplementary.test(before)) unsupportedInsertion();
  const edits = diff(before, after);
  let operation: OtOperation;
  if (type === "history-ot") {
    const textOperation: (number | string)[] = [];
    let cursor = 0;
    for (const { start, removed, inserted } of edits) {
      if (start > cursor) textOperation.push(start - cursor);
      if (inserted) textOperation.push(inserted);
      if (removed) textOperation.push(-removed.length);
      cursor = start + removed.length;
    }
    if (cursor < before.length) textOperation.push(before.length - cursor);
    operation = [{ textOperation }];
  } else {
    operation = [];
    let shift = 0;
    for (const { start, removed, inserted } of edits) {
      if (supplementary.test(inserted)) unsupportedInsertion();
      const p = start + shift;
      if (removed) operation.push({ p, d: removed });
      if (inserted) operation.push({ p, i: inserted });
      shift += inserted.length - removed.length;
    }
  }
  if (applyOtLocally(before, operation) !== after) invalid();
  return operation;
}
