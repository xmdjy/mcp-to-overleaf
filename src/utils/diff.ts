interface Match {
  x: number;
  y: number;
  length: number;
  previous?: Match;
}

// Bounded Myers search. A frontier entry keeps only the matching runs on
// its path. Count comparisons across both passes, including repeated lines.
export function matchingRuns(a: string[], b: string[], budget: { remaining: number }) {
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

// Show up to three unchanged lines either side of each edit. A very large
// edit distance can exhaust the search budget. In that case show the changed
// middle as a single replacement, still subject to the same display limit.
export function unifiedDiff(before: string, after: string, maxBytes: number, budget: { remaining: number }) {
  // A file within the byte limit can still have millions of one-byte lines.
  function lines(s: string) {
    const result: string[] = [];
    for (const [line] of s.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      if (result.length >= 100_000) return;
      result.push(line);
    }
    return result;
  }
  const a = lines(before), b = lines(after);
  if (!a || !b) return { body: "", truncated: true };
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const runs = start === endA || start === endB ? []
    : matchingRuns(a.slice(start, endA), b.slice(start, endB), budget) ?? [];
  const hunks: string[] = [];
  let remaining = maxBytes;
  let shortened = false;
  function emit(line: string) {
    remaining -= Buffer.byteLength(line);
    if (remaining >= 0) hunks.push(line);
  }
  function emitRange(prefix: string, data: string[], from: number, to: number) {
    for (let i = from; i < to && remaining > 0; i++) {
      const line = data[i];
      if (line.length > 2048) {
        emit(prefix + line.slice(0, 2048).replace(/[\ud800-\udbff]$/, "") + "…\n");
        shortened = true;
      } else {
        emit(prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"));
      }
    }
  }
  function range(from: number, to: number) {
    return (to === from ? from : from + 1) + "," + (to - from);
  }
  let x = Math.max(0, start - 3), y = x;
  let next = 0;
  while (remaining > 0) {
    // Short runs of equal lines are context inside the current hunk.
    let split = next;
    while (split < runs.length && runs[split].length <= 6) split++;
    const gap = runs[split];
    const lastX = gap ? start + gap.x + 3 : Math.min(a.length, endA + 3);
    const lastY = gap ? start + gap.y + 3 : Math.min(b.length, endB + 3);
    emit(`@@ -${range(x, lastX)} +${range(y, lastY)} @@\n`);
    const context = next ? 3 : start - x;
    emitRange(" ", a, x, x + context);
    x += context;
    y += context;
    for (; next <= split && remaining > 0; next++) {
      const run = runs[next];
      const old = run ? start + run.x : endA;
      const added = run ? start + run.y : endB;
      emitRange("-", a, x, old);
      emitRange("+", b, y, added);
      const length = next === split ? lastX - old : run.length;
      emitRange(" ", a, old, old + length);
      x = old + length;
      y = added + length;
    }
    if (!gap) break;
    x += gap.length - 6;
    y += gap.length - 6;
  }
  return { body: hunks.join(""), truncated: shortened || remaining <= 0 };
}
