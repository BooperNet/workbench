import { useState } from "react";
import type { Run } from "../../shared/types";
import { Card, Icon, Untrusted } from "./ui";
import { relTime, runRef } from "../format";
import { href } from "../router";
import { actions, useStore } from "../store";

export function BlockedCard({ run }: { run: Run }) {
  const [answer, setAnswer] = useState("");
  const waiting = useStore((s) => s.requests.filter((r) => r.state === "pending" && r.runId === run.id && r.workbench === run.workbench).length);
  return (
    <Card className="blocked">
      <div className="row between">
        <a className="row gap-s small" href={href({ name: "run", id: run.id })}>
          <Icon name="bench" size={14} /> {run.workbench} · {runRef(run)}
        </a>
        <span className="muted small">{run.finished && relTime(run.finished)}</span>
      </div>
      <p className="title">{run.issueTitle}</p>
      <Untrusted label="Agent's question">{run.detail ?? ""}</Untrusted>
      {waiting > 0 && <p className="small">Resumes by itself when you have responded to its {waiting === 1 ? "request" : `${waiting} requests`} above.</p>}
      <label className="field">
        <span>Your answer</span>
        <textarea rows={3} value={answer} placeholder="The run resumes in the same session with this message."
          onChange={(e) => setAnswer(e.target.value)} />
      </label>
      <div className="actions">
        <a className="btn" href={href({ name: "run", id: run.id })}>Open run</a>
        <button className="btn primary" disabled={!answer.trim()}
          onClick={() => actions.resume(run.id, answer.trim())}>
          <Icon name="play" size={15} /> Resume
        </button>
      </div>
    </Card>
  );
}

