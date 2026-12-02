import { useState } from "react";
import type { PlanIssue } from "../../shared/types";
import { Card, Icon, Sheet, Untrusted } from "./ui";
import { githubIssue, relTime, shortRef, showHidden } from "../format";
import { go, href } from "../router";
import { actions, queueById, useStore } from "../store";
import { CloseForm } from "../screens/Issue";

/** A run that ended without a PR: the user checks the result and closes the issue. Nothing closes it for them. */
export function FinishedCard({ plan, issue }: { plan: string; issue: PlanIssue }) {
  const queue = useStore((s) => queueById(s, plan));
  const run = useStore((s) => s.runs.find((r) => r.id === issue.runId));
  const [closing, setClosing] = useState(false);
  const [starting, setStarting] = useState(false);
  if (!queue) return null;
  return (
    <Card className="changed-issue">
      <div className="row between gap-s">
        <span className="small muted"><Icon name="plan" size={14} /> {queue.kind === "plan" ? queue.title : `standalone in ${queue.workbench}`} · <a className="mono" href={githubIssue(issue.repo, issue.number)} target="_blank" rel="noreferrer">{shortRef(issue.ref)}</a></span>
        {run?.finished && <span className="tiny muted">{relTime(run.finished)}</span>}
      </div>
      <a className="title issue-link" href={href({ name: "issue", plan, ref: issue.ref })}>{showHidden(issue.title)}</a>
      <p className="small">Its run finished without a pull request. Check what it did, then mark it as done.</p>
      {run?.detail && <Untrusted label="The agent's result">{run.detail}</Untrusted>}
      <div className="actions">
        {issue.runId && <a className="btn" href={href({ name: "run", id: issue.runId })}>Run {issue.runId}</a>}
        <button className="btn" disabled={starting} onClick={async () => {
          setStarting(true);
          const id = await actions.runIssue(plan, issue.ref);
          setStarting(false);
          if (id) go({ name: "run", id });
        }}>Run again</button>
        <button className="btn primary" onClick={() => setClosing(true)}><Icon name="check" size={15} /> Mark as done…</button>
      </div>
      <Sheet open={closing} title="Mark as done?" onClose={() => setClosing(false)}>
        {closing && <CloseForm queue={queue} issue={issue} reason="completed" onCancel={() => setClosing(false)} onClosed={() => setClosing(false)} />}
      </Sheet>
    </Card>
  );
}

