import { useState } from "react";
import type { PullRequest } from "../../shared/types";
import { ChecksPill } from "./status";
import { Card, Icon } from "./ui";
import { relTime, shortRepo } from "../format";
import { href } from "../router";
import { diffUrl, reviewGate } from "../review";
import { actions, useStore } from "../store";

export function PrCard({ pr }: { pr: PullRequest }) {
  const live = useStore((s) => s.live);
  const needsGithub = !!live && !live.me.github;
  const own = !!live?.me.github && live.me.github.toLowerCase() === pr.author.toLowerCase();
  const [sendBack, setSendBack] = useState(false);
  const [comment, setComment] = useState("");
  // The commit whose diff was opened. It stays the same when the page refreshes.
  const [seen, setSeen] = useState<string>();
  const [manual, setManual] = useState(false);
  const gate = reviewGate(pr, seen);
  const opened = () => setSeen(pr.head);
  const diff = (
    <a className={gate.ok ? "btn" : "btn primary"} href={diffUrl(pr)} target="_blank" rel="noreferrer" onClick={opened} onAuxClick={opened}>
      {gate.changed ? "New diff" : "Diff"} <Icon name="external" size={13} />
    </a>
  );
  // With the merge bot, approving is enough. Merging by hand is an extra step.
  const bot = !!pr.automerge && !own;
  return (
    <Card className="pr">
      <div className="row between">
        <div className="row gap-s small muted"><Icon name="pr" size={15} /> {shortRepo(pr.repo)}#{pr.number}</div>
        <span className="muted small">{relTime(pr.created)}</span>
      </div>
      <p className="title">{pr.title}</p>
      <div className="row gap-s wrap small">
        <ChecksPill state={pr.checks} summary={pr.checkSummary} />
        <span className="diffstat"><span className="add">+{pr.additions}</span> <span className="del">−{pr.deletions}</span> · {pr.files} files</span>
        {pr.closesIssue && <span className="muted">closes #{pr.closesIssue}</span>}
      </div>
      <div className="row gap-s wrap small muted">
        <span className="mono">{pr.branch}</span>
        <a className="mono" href={`https://github.com/${pr.repo}/pull/${pr.number}`} target="_blank" rel="noreferrer">{pr.head.slice(0, 7)}</a>
        <span>by {pr.author}</span>
        {pr.workbench && <a className="chip" href={href({ name: "workbench", wb: pr.workbench, tab: "overview" })}>{pr.workbench}</a>}
        {pr.runId && <a className="chip" href={href({ name: "run", id: pr.runId })}>run {pr.runId}</a>}
      </div>
      {pr.automerge && (
        <p className={pr.automerge.needsUser ? "warn-line" : "fine"}>
          {pr.automerge.needsUser && <Icon name="alert" size={14} />} {pr.automerge.why ?? "The merge bot will merge this when its checks pass."}
        </p>
      )}
      {!needsGithub && gate.why && (
        <p className={seen || pr.base !== "main" ? "warn-line" : "fine"}>
          {(seen || pr.base !== "main") && <Icon name="alert" size={14} />} {gate.why}
        </p>
      )}
      {sendBack && (
        <label className="field">
          <span>What should change?</span>
          <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)}
            placeholder="Posted as a review comment, then the agent resumes its session." />
        </label>
      )}
      {needsGithub ? (
        <div className="actions">
          {diff}
          {live.me.canConnect
            ? <a className="btn primary" href="/auth/github/start">Connect GitHub to review</a>
            : <span className="small muted">GitHub sign-in isn't configured on the server.</span>}
        </div>
      ) : (
      <div className="actions">
        {diff}
        {pr.workbench && (sendBack
          ? <button className="btn" disabled={!comment.trim()}
              onClick={() => actions.reviewPr(pr.repo, pr.number, "send-back", undefined, comment.trim())}>Send back</button>
          : <button className="btn" onClick={() => setSendBack(true)}>Changes…</button>)}
        {!sendBack && !own && (
          <button className={bot && gate.ok ? "btn primary" : "btn"} disabled={!gate.ok}
            onClick={() => { if (seen) actions.reviewPr(pr.repo, pr.number, "approve", seen); }}>Approve</button>
        )}
        {bot && !manual ? (
          <button className="btn" onClick={() => setManual(true)}>Merge it myself…</button>
        ) : (
          <button className={gate.ok && !bot ? "btn primary" : "btn"} disabled={!gate.ok || pr.checks === "failure" || pr.checks === "pending"}
            title={pr.checks === "failure" ? "Checks must pass before merging" : undefined}
            onClick={() => { if (seen) actions.reviewPr(pr.repo, pr.number, "merge", seen); }}>
            {own ? "Merge" : "Approve & merge"}
          </button>
        )}
      </div>
      )}
      <p className="fine">{bot && !manual ? "Approves as you, for the commit whose diff you opened. The merge bot merges it."
        : bot ? "This merges it as you, instead of the merge bot. Issues that depend on it wait until its issue is closed as completed by you." : own ? "Your own PR: GitHub doesn't allow approving it, so this merges it as you." : "Approves and merges as you through GitHub, never as the bot."}</p>
    </Card>
  );
}

