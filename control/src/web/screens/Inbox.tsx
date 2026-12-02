import { useState } from "react";
import type { Deployment, PlanIssue } from "../../shared/types";
import { Card, Empty, Icon, Pill, Section } from "../components/ui";
import { relTime, shortRef, shortRepo, showHidden } from "../format";
import { href } from "../router";
import { actions, changedIssues, finishedIssues, openProposals, queueById, useStore } from "../store";
import { BlockedCard } from "../components/BlockedCard";
import { FinishedCard } from "../components/FinishedCard";
import { PrCard } from "../components/PrCard";
import { QuestionCard } from "../components/QuestionCard";
import { RequestCard } from "../components/RequestCard";
import { ProposalCard } from "./Proposals";
import { actorLabel } from "./Issue";

function DeploymentCard({ d }: { d: Deployment }) {
  return (
    <Card className="deploy">
      <div className="row between">
        <div className="row gap-s small muted"><Icon name="rocket" size={15} /> {shortRepo(d.repo)}</div>
        <span className="muted small">{relTime(d.requested)}</span>
      </div>
      <p className="title">Deploy to <span className="mono">{d.environment}</span></p>
      <div className="row gap-s wrap small muted">
        <span>{d.workflow}</span><span className="mono">{d.ref} @ {d.sha}</span>
      </div>
      <div className="actions">
        <a className="btn" href={`https://github.com/${d.repo}/actions`} target="_blank" rel="noreferrer">
          Run <Icon name="external" size={13} />
        </a>
        <button className="btn danger" onClick={() => actions.decideDeployment(d.id, false)}>Reject</button>
        <button className="btn primary" onClick={() => actions.decideDeployment(d.id, true)}>Approve</button>
      </div>
    </Card>
  );
}

function ChangedIssueCard({ plan, issue }: { plan: string; issue: PlanIssue }) {
  const planTitle = useStore((s) => { const q = queueById(s, plan); return q ? (q.kind === "plan" ? q.title : "Standalone") : plan; });
  const a = issue.approved!.content;
  const changedParts = [
    a.title !== issue.title && "title", a.body !== issue.body && "description",
    JSON.stringify(a.blockedBy) !== JSON.stringify(issue.blockedBy) && "dependencies",
  ].filter(Boolean).join(", ");
  return (
    <Card className="changed-issue">
      <div className="row between gap-s">
        <span className="small muted"><Icon name="plan" size={14} /> {planTitle} · <span className="mono">{shortRef(issue.ref)}</span></span>
        {issue.lastEdit && <span className="muted small">{relTime(issue.lastEdit.at)}</span>}
      </div>
      <p className="title">{showHidden(issue.title)}</p>
      <p className="small">
        Changed since your approval{issue.lastEdit && <> by <strong>{actorLabel(issue.lastEdit.by)}</strong>{issue.lastEdit.runId && <> in run {issue.lastEdit.runId}</>}</>}: {changedParts}.
      </p>
      <div className="actions">
        <a className="btn primary" href={href({ name: "issue", plan, ref: issue.ref })}>Review changes</a>
      </div>
    </Card>
  );
}


export function Inbox() {
  const requests = useStore((s) => s.requests);
  const blocked = useStore((s) => s.runs.filter((r) => r.status === "blocked"));
  const pulls = useStore((s) => s.pulls.filter((p) => p.reviewState === "review-needed"));
  const deployments = useStore((s) => s.deployments.filter((d) => d.state === "waiting"));
  const changed = useStore(changedIssues);
  const finished = useStore(finishedIssues);
  const unplanned = useStore((s) => s.unplanned);
  const proposals = useStore(openProposals);
  const pending = requests.filter((r) => r.state === "pending");
  const decided = requests.filter((r) => r.state !== "pending");
  const total = pending.length + blocked.length + pulls.length + deployments.length + changed.length + finished.length + unplanned.length + proposals.length;
  const [showHistory, setShowHistory] = useState(false);
  const live = useStore((s) => s.live);

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>Inbox</h1>
        <p className="muted">{total === 0 ? "Nothing waiting on you." : `${total} waiting on you`}</p>
      </header>
      {live?.errors.map((e) => <p key={e} className="warn-line"><Icon name="alert" size={14} /> {e}</p>)}
      {live && !live.me.github && live.me.canConnect && (
        <Card className="callout">
          <p className="small">Connect GitHub so approvals and merges are made as you, not as the bot.</p>
          <a className="btn primary" href="/auth/github/start">Connect GitHub</a>
        </Card>
      )}

      {pending.length > 0 && (
        <Section title="Agent requests" count={pending.length}>
          {pending.map((r) => (r.kind === "question" ? <QuestionCard key={r.id} r={r} /> : <RequestCard key={r.id} r={r} />))}
        </Section>
      )}
      {proposals.length > 0 && (
        <Section title="Plan proposals" count={proposals.length}>
          {proposals.map((p) => <ProposalCard key={p.id} p={p} />)}
        </Section>
      )}
      {blocked.length > 0 && (
        <Section title="Blocked runs" count={blocked.length}>
          {blocked.map((r) => <BlockedCard key={r.id} run={r} />)}
        </Section>
      )}
      {finished.length > 0 && (
        <Section title="Finished without a PR" count={finished.length}>
          {finished.map((c) => <FinishedCard key={`${c.plan} ${c.issue.ref}`} plan={c.plan} issue={c.issue} />)}
        </Section>
      )}
      {changed.length > 0 && (
        <Section title="Issues changed since approval" count={changed.length}>
          {changed.map((c) => <ChangedIssueCard key={`${c.plan} ${c.issue.ref}`} plan={c.plan} issue={c.issue} />)}
        </Section>
      )}
      {unplanned.length > 0 && (
        <Section title="Unplanned issues" count={unplanned.length}>
          <Card href={href({ name: "unplanned" })}>
            <ul className="plain small">
              {unplanned.slice(0, 3).map((u) => (
                <li key={`${u.repo}#${u.number}`} className="ellipsis">
                  <span className="mono muted">{shortRepo(u.repo)}#{u.number}</span> {showHidden(u.title)} <span className="muted tiny">· {actorLabel(u.origin.by)}</span>
                </li>
              ))}
            </ul>
            <span className="small">Triage {unplanned.length} →</span>
          </Card>
        </Section>
      )}
      {deployments.length > 0 && (
        <Section title="Deployments" count={deployments.length}>
          {deployments.map((d) => <DeploymentCard key={d.id} d={d} />)}
        </Section>
      )}
      <Section title="Pull requests" count={pulls.length}>
        {pulls.length ? pulls.map((p) => <PrCard key={`${p.repo}#${p.number}`} pr={p} />)
          : <Empty>No PRs need review.</Empty>}
      </Section>

      <Section title="Decided" action={
        <button className="link" onClick={() => setShowHistory(!showHistory)}>{showHistory ? "Hide" : `Show ${decided.length}`}</button>
      }>
        {showHistory && (
          <ul className="list">
            {decided.map((r) => (
              <li key={r.id} className="list-row">
                <Pill tone={r.state === "approved" || r.state === "answered" ? "ok" : r.state === "expired" ? "warn" : "danger"}>{r.kind === "question" && r.state === "denied" ? "dismissed" : r.state}</Pill>
                <span className="mono grow ellipsis">
                  {r.kind === "egress" ? (r.decision?.narrowed ?? r.domain) : r.kind === "repo" ? r.repo : r.kind === "question" ? r.decision?.answer ?? r.question : r.name}
                </span>
                <span className="muted small">{r.workbench} · {r.decidedAt && relTime(r.decidedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
