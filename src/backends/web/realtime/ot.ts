import { MAX_OT_DOC_BYTES } from "../../../config.js";
import { OverleafMcpError } from "../../../overleaf/errors.js";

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
  let text = before;
  for (const edit of operation) {
    if (!edit || typeof edit !== "object") invalid();
    if ("textOperation" in edit) {
      if (operation.length !== 1 || !Array.isArray(edit.textOperation) || Object.keys(edit).length !== 1) invalid();
      text = scan(text, edit);
    } else {
      const { p } = edit;
      if (Object.keys(edit).length !== 2 || !Number.isSafeInteger(p) ||
          p < 0 || p > text.length || splitsPair(text, p)) invalid();
      if ("d" in edit) {
        if (typeof edit.d !== "string" || !edit.d || !text.startsWith(edit.d, p)) invalid();
        text = text.slice(0, p) + text.slice(p + edit.d.length);
      } else {
        if (typeof edit.i !== "string" || !edit.i) invalid();
        text = text.slice(0, p) + edit.i + text.slice(p);
      }
    }
    checkText(text);
  }
  return text;
}

export function buildOtOperation(before: string, after: string, type = "sharejs-text-ot"): OtOperation {
  if (type !== "sharejs-text-ot" && type !== "history-ot") invalid();
  checkText(before);
  checkText(after);
  if (before === after) return [];

  const { start, oldEnd, newEnd } = replacement(before, after);
  const inserted = after.slice(start, newEnd);
  let operation: OtOperation;
  if (type === "history-ot") {
    // Overleaf TextOperation serializes plain retains as positive counts, deletes
    // as negative counts and insertions before a delete at the same position.
    const textOperation = [start, inserted, start - oldEnd, before.length - oldEnd].filter(Boolean);
    operation = [{ textOperation }];
  } else {
    operation = [];
    if (oldEnd > start) operation.push({ p: start, d: before.slice(start, oldEnd) });
    if (inserted) operation.push({ p: start, i: inserted });
  }
  if (applyOtLocally(before, operation) !== after) invalid();
  return operation;
}
