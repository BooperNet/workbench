import type { AgentRequest } from "../../shared/types";
import { Pill } from "./ui";
import { relTime } from "../format";

/** Requests and questions that have been decided. */
export function DecidedList({ decided }: { decided: AgentRequest[] }) {
  return (
    <ul className="list">
      {decided.map((r) => (
        <li key={r.id} className="list-row">
          <Pill tone={r.state === "approved" || r.state === "answered" ? "ok" : r.state === "expired" ? "warn" : "danger"}>{r.kind === "question" && r.state === "denied" ? "dismissed" : r.state}</Pill>
          <span className="mono grow ellipsis">
            {r.kind === "egress" ? (r.decision?.narrowed ?? r.domain) : r.kind === "repo" ? r.repo : r.kind === "question" ? r.decision?.answer ?? r.question
              : r.kind === "preview" ? `preview of port ${r.port}` : r.name}
          </span>
          <span className="muted small">{r.workbench} · {r.decidedAt && relTime(r.decidedAt)}</span>
        </li>
      ))}
    </ul>
  );
}
