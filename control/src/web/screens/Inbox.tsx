import { useState } from "react";
import type { AgentRequest, Deployment, Expiry, PlanIssue, PullRequest, Run } from "../../shared/types";
import { ChecksPill } from "../components/status";
import { Card, Empty, Icon, Pill, Section, Segmented, Sheet, Untrusted } from "../components/ui";
import { envValue, variableError } from "../credentials";
import { githubIssue, relTime, runRef, shortRef, shortRepo, showHidden, validHost, withinPattern } from "../format";
import { go, href } from "../router";
import { diffUrl, reviewGate } from "../review";
import { actions, changedIssues, EXPIRY_LABEL, finishedIssues, openProposals, queueById, useStore } from "../store";
import { ProposalCard } from "./Proposals";
import { actorLabel, CloseForm } from "./Issue";

/** Requests that touch something the plan keeps out of scope get a warning. */
function warnings(r: AgentRequest): string[] {
  const w: string[] = [];
  if (r.kind === "repo" && r.repo === "BooperNet/infra") {
    w.push("infra's PR workflows get secrets. The plan keeps it out of workbenches until that's fixed.");
  }
  if (r.kind === "repo" && r.permission === "write") w.push("Write lets the agent push branches and open PRs there.");
  if (r.kind === "egress" && r.domain.startsWith("*.")) w.push("Wildcard: covers every subdomain. Narrow it if you can.");
  if (r.kind === "variable") w.push("Agents can read the value, and it can end up in logs. Never enter a secret.");
  if (r.kind === "secret") w.push("The agent can use everything the stored credential allows, whatever scope it asked for.");
  return w;
}

const KIND = {
  egress: { icon: "globe", title: "Network access" },
  secret: { icon: "key", title: "Credential" },
  repo: { icon: "repo", title: "Repository access" },
  variable: { icon: "terminal", title: "Variable" },
} as const;

type AccessRequest = Exclude<AgentRequest, { kind: "question" }>;

/**
 * The question and its options are the agent's text, so picking an option and
 * sending it are separate steps, and the buttons only hold our own words.
 */
function QuestionCard({ r }: { r: Extract<AgentRequest, { kind: "question" }> }) {
  const run = useStore((s) => s.runs.find((x) => x.id === r.runId && x.workbench === r.workbench));
  const [pick, setPick] = useState<number | "own">();
  const [text, setText] = useState("");
  const own = pick === "own";
  const words = text.trim();
  return (
    <Card className="request">
      <div className="row between">
        <div className="row gap-s muted small"><Icon name="alert" size={15} /> Question</div>
        <span className="muted small">{relTime(r.created)}</span>
      </div>
      <div className="row gap-s wrap small">
        <a className="chip" href={href({ name: "workbench", wb: r.workbench, tab: "overview" })}><Icon name="bench" size={13} /> {r.workbench}</a>
        {run && <a className="chip" href={href({ name: "run", id: run.id })}>run {run.id} · {runRef(run)}</a>}
      </div>
      <Untrusted label="Agent's question">{r.question}</Untrusted>
      {r.reason && <Untrusted label="Context">{r.reason}</Untrusted>}
      <fieldset className="question-options">
        <legend className="small muted">Answers suggested by the agent (untrusted)</legend>
        {r.options.map((o, i) => (
          <label key={i}><input type="radio" name={r.id} checked={pick === i} onChange={() => setPick(i)} /><span>{o}</span></label>
        ))}
        <label><input type="radio" name={r.id} checked={own} onChange={() => setPick("own")} /><span><em>Write your own answer</em></span></label>
      </fieldset>
      {pick !== undefined && (
        <label className="field">
          <span>{own ? "Your answer" : "Comment (optional)"}</span>
          <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
      )}
      <div className="actions">
        <button className="btn" onClick={() => actions.decide(r.id, { approve: false })}>Dismiss</button>
        <button className="btn primary" disabled={pick === undefined || (own && !words)} onClick={() => {
          actions.decide(r.id, own ? { approve: true, answer: words }
            : { approve: true, option: pick as number, note: words || undefined });
        }}>Send answer</button>
      </div>
      <p className="fine">An answer never gives the agent access to anything, whatever the question says. Don't include secrets.</p>
    </Card>
  );
}

function RequestCard({ r }: { r: AccessRequest }) {
  const [open, setOpen] = useState(false);
  const run = useStore((s) => s.runs.find((x) => x.id === r.runId));
  const k = KIND[r.kind];
  const warns = warnings(r);
  // No one-tap approval for wildcards, credentials or repo access, or when
  // there is no run for the access to end with.
  const risky = warns.length > 0 || r.kind !== "egress" || !r.runId;
  return (
    <Card className="request">
      <div className="row between">
        <div className="row gap-s muted small"><Icon name={k.icon} size={15} /> {k.title}</div>
        <span className="muted small">{relTime(r.created)}</span>
      </div>
      <div className="target mono">
        {r.kind === "egress" && r.domain}
        {r.kind === "secret" && <>{r.name}<span className="target-sub">{r.hosts.length ? `stored, for ${r.hosts.join(", ")}` : "not stored, or has no hosts"}</span></>}
        {r.kind === "variable" && r.name}
        {r.kind === "repo" && <>{r.repo}<span className="target-sub">{r.permission}</span></>}
      </div>
      <div className="row gap-s wrap small">
        <a className="chip" href={href({ name: "workbench", wb: r.workbench, tab: "overview" })}>
          <Icon name="bench" size={13} /> {r.workbench}
        </a>
        {run && <a className="chip" href={href({ name: "run", id: run.id })}>run {run.id} · {runRef(run)}</a>}
      </div>
      {r.kind === "secret" && <Untrusted label="Scope the agent asked for">{r.scope}</Untrusted>}
      {r.kind === "variable" && r.suggested && <Untrusted label="Suggested value">{r.suggested}</Untrusted>}
      <Untrusted>{r.reason}</Untrusted>
      {warns.map((w) => <p key={w} className="warn-line"><Icon name="alert" size={14} /> {w}</p>)}
      <div className="actions">
        <button className="btn" onClick={() => actions.decide(r.id, { approve: false })}>Deny</button>
        {risky ? (
          <button className="btn primary" onClick={() => setOpen(true)}>Review…</button>
        ) : (
          <>
            <button className="btn" onClick={() => setOpen(true)}>Change…</button>
            <button className="btn primary" onClick={() => actions.decide(r.id, { approve: true, expiry: "run" })}>
              Allow for this run
            </button>
          </>
        )}
      </div>
      <Sheet open={open} title={`${k.title} for ${r.workbench}`} onClose={() => setOpen(false)}>
        <DecideForm r={r} onDone={() => setOpen(false)} />
      </Sheet>
    </Card>
  );
}

function SecretEffect({ r }: { r: Extract<AgentRequest, { kind: "secret" }> }) {
  const cred = useStore((s) => s.credentials.find((c) => c.name === r.name));
  if (!cred) {
    return (
      <div className="field">
        <span>Not stored yet</span>
        <small className="warn-text">No credential named {r.name} exists. Store a narrowly scoped one in <a href={href({ name: "access", tab: "credentials" })}>Access → Credentials</a>, then approve.</small>
      </div>
    );
  }
  return (
    <div className="field">
      <span>Approving adds this to {r.workbench}</span>
      <div className="mono box small">{cred.envVar}={envValue(cred)}</div>
      <small className="muted">
        {cred.delivery === "injected"
          ? <>A placeholder. The gateway puts the real value in <span className="mono">{cred.header ?? "Authorization"}</span> on {cred.hosts.join(", ")} only.</>
          : <>The real value: readable by the agent and anything it runs.</>}
        {" "}Scope: {cred.scope}. Reaches the env on the next run; the gateway binding is live.
      </small>
    </div>
  );
}

function DecideForm({ r, onDone }: { r: AccessRequest; onDone: () => void }) {
  const requested = r.kind === "egress" ? r.domain : r.kind === "repo" ? r.permission : r.kind === "variable" ? r.suggested ?? "" : r.scope;
  const [value, setValue] = useState(requested);
  const [expiry, setExpiry] = useState<Expiry>(r.runId ? "run" : "1h");
  const missing = useStore((s) => r.kind === "secret" && !s.credentials.some((c) => c.name === r.name));
  const [note, setNote] = useState("");
  const egressError = r.kind === "egress" && (!validHost(value) || !withinPattern(value, r.domain))
    ? `Must be ${r.domain} or narrower` : undefined;
  const isVar = r.kind === "variable";
  const varError = isVar ? variableError({ name: r.name, value }, []) : undefined;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); }}>
      {r.kind === "egress" && (
        <label className="field">
          <span>Host to allow</span>
          <input className="mono" value={value} onChange={(e) => setValue(e.target.value.trim().toLowerCase())}
            autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <small className={egressError ? "error" : "muted"}>
            {egressError ?? "You can narrow a wildcard to one host, never widen it."}
          </small>
        </label>
      )}
      {r.kind === "repo" && (
        <label className="field">
          <span>Permission</span>
          <Segmented label="Permission" value={value} onChange={setValue}
            options={[{ value: "read", label: "Read" }, ...(r.permission === "write" ? [{ value: "write", label: "Write" }] : [])]} />
        </label>
      )}
      {isVar && (
        <label className="field">
          <span>Value for <span className="mono">{r.name}</span></span>
          <input className="mono" value={value} maxLength={500} onChange={(e) => setValue(e.target.value)}
            autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <small className={varError ? "error" : "muted"}>{varError ?? (r.suggested
            ? "Filled in with the agent's suggestion. Check it before you approve." : "Not a secret: the agent can read it.")}</small>
        </label>
      )}
      {r.kind === "secret" && <SecretEffect r={r} />}
      <div className="field">
        <span>Expires</span>
        <Segmented label="Expiry" value={expiry} onChange={setExpiry}
          options={(["run", "1h", "24h", "7d", "never"] as Expiry[]).filter((v) => v !== "run" || r.runId).map((v) => ({
            value: v, label: v === "run" ? "This run" : v === "never" ? "Never" : v,
          }))} />
        <small className="muted">Access lasts {EXPIRY_LABEL[expiry]}.</small>
      </div>
      <label className="field">
        <span>Note to the agent (optional)</span>
        <textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="actions">
        <button type="button" className="btn danger"
          onClick={() => { actions.decide(r.id, { approve: false, note: note || undefined }); onDone(); }}>Deny</button>
        <button type="button" className="btn primary" disabled={!!egressError || !!varError || missing}
          onClick={() => {
            actions.decide(r.id, { approve: true, expiry, note: note || undefined,
              ...(isVar ? { value: value.trim() } : { narrowed: value !== requested ? value : undefined }) });
            onDone();
          }}>
          Approve{!isVar && value !== requested ? " narrowed" : ""}
        </button>
      </div>
    </form>
  );
}

function BlockedCard({ run }: { run: Run }) {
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

function PrCard({ pr }: { pr: PullRequest }) {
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

/** A run that ended without a PR: the user checks the result and closes the issue. Nothing closes it for them. */
function FinishedCard({ plan, issue }: { plan: string; issue: PlanIssue }) {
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
