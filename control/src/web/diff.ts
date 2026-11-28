// Diffs for "changed since approval": word-level, on the Markdown source.

export type Piece = { kind: "same" | "add" | "del"; text: string };

/** Word-level diff (LCS over whitespace-separated tokens, keeping spaces). */
export function diffWords(a: string, b: string): Piece[] {
  const ta = a.split(/(\s+)/).filter((t) => t !== "");
  const tb = b.split(/(\s+)/).filter((t) => t !== "");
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

export function sameContent(a: { title: string; body: string; blockedBy: number[]; estimate: number },
                            b: typeof a): boolean {
  return a.title === b.title && a.body === b.body && a.estimate === b.estimate
    && JSON.stringify([...a.blockedBy].sort()) === JSON.stringify([...b.blockedBy].sort());
}
