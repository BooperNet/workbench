// Diffs for "changed since approval": word-level, on the Markdown source.

export type Piece = { kind: "same" | "add" | "del"; text: string };

/** Largest table to build. The texts can be long, and agents write them. */
const MAX_CELLS = 1_000_000;

/**
 * Word-level diff (LCS over whitespace-separated tokens, keeping spaces).
 * What the texts share at the start and end is skipped first. If the rest is
 * still too long, it's shown as one removal and one addition, so nothing is
 * left out.
 */
export function diffWords(a: string, b: string): Piece[] {
  const wa = a.split(/(\s+)/).filter((t) => t !== "");
  const wb = b.split(/(\s+)/).filter((t) => t !== "");
  let start = 0, end = 0;
  while (start < wa.length && start < wb.length && wa[start] === wb[start]) start++;
  while (end < wa.length - start && end < wb.length - start && wa[wa.length - 1 - end] === wb[wb.length - 1 - end]) end++;
  const ta = wa.slice(start, wa.length - end), tb = wb.slice(start, wb.length - end);
  const head: Piece[] = start ? [{ kind: "same", text: wa.slice(0, start).join("") }] : [];
  const tail: Piece[] = end ? [{ kind: "same", text: wa.slice(wa.length - end).join("") }] : [];
  const middle: Piece[] = ta.length * tb.length <= MAX_CELLS ? diffTokens(ta, tb)
    : [{ kind: "del", text: ta.join("") }, { kind: "add", text: tb.join("") }];
  const out: Piece[] = [];
  for (const p of [...head, ...middle, ...tail]) {
    const prev = out[out.length - 1];
    if (prev?.kind === p.kind) prev.text += p.text; else out.push({ ...p });
  }
  return out;
}

function diffTokens(ta: string[], tb: string[]): Piece[] {
  const n = ta.length, m = tb.length;
  // dp[i][j] = LCS length of ta[i:] and tb[j:]
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = ta[i] === tb[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: Piece[] = [];
  const push = (kind: Piece["kind"], text: string) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text; else out.push({ kind, text });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) { push("same", ta[i]!); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { push("del", ta[i]!); i++; }
    else { push("add", tb[j]!); j++; }
  }
  while (i < n) push("del", ta[i++]!);
  while (j < m) push("add", tb[j++]!);
  return out;
}

export function sameContent(a: { title: string; body: string; blockedBy: string[]; estimate: number },
                            b: typeof a): boolean {
  return a.title === b.title && a.body === b.body && a.estimate === b.estimate
    && JSON.stringify([...a.blockedBy].sort()) === JSON.stringify([...b.blockedBy].sort());
}
