import { diffWords } from "../diff";
import { showHidden } from "../format";

export function TextDiff({ before, after }: { before: string; after: string }) {
  return (
    <p className="diff-text">
      {diffWords(showHidden(before), showHidden(after)).map((p, i) =>
        p.kind === "same" ? <span key={i}>{p.text}</span>
          : p.kind === "add" ? <ins key={i}>{p.text}</ins>
          : <del key={i}>{p.text}</del>)}
    </p>
  );
}
