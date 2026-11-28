import type { EgressEntry } from "../../shared/types";
import { relTime } from "../format";
import { Empty, Pill, type Tone } from "./ui";

const TONE: Record<EgressEntry["action"], Tone> = {
  deny: "danger", inject: "accent", intercept: "neutral", passthrough: "neutral", allow: "neutral",
};

export function EgressList({ entries, showWorkbench = false }: { entries: EgressEntry[]; showWorkbench?: boolean }) {
  if (!entries.length) return <Empty>No egress recorded.</Empty>;
  return (
    <ul className="list egress">
      {entries.map((e, i) => (
        <li key={i} className={`list-row egress-row act-${e.action}`}>
          <Pill tone={TONE[e.action]}>{e.action}</Pill>
          <div className="grow egress-main">
            <div className="mono ellipsis">
              {e.method && <span className="muted">{e.method} </span>}{e.host}<span className="muted">{e.path ?? ""}</span>
            </div>
            {(e.why || e.secret || showWorkbench) && (
              <div className="tiny muted">
                {showWorkbench && <span>{e.workbench}</span>}
                {e.why && <span> {e.why}</span>}
                {e.secret && <span> credential: {e.secret}</span>}
              </div>
            )}
          </div>
          <span className="muted tiny nowrap">{relTime(e.ts)}</span>
        </li>
      ))}
    </ul>
  );
}
