import { useState } from "react";
import type { Plan, PlanIssue, UnplannedIssue, UsageReading } from "../../shared/types";
import { IssuePill } from "../components/status";
import { Card, Empty, Icon, Meter, Pill, Section, Segmented, Sheet, Untrusted } from "../components/ui";
import { relTime, shortRepo, tokens } from "../format";
import { go, href } from "../router";
import { actions, approvalOf, queueOrder, quotaCheck, schedulable, useStore } from "../store";
import { Markdown } from "../components/Markdown";
import { actorLabel, ApprovalPill, IssueForm } from "./Issue";

export function UsagePanel({ usage }: { usage: UsageReading }) {
  const check = quotaCheck(usage);
  return (
    <Card className="usage">
      <div className="row between">
        <strong>Usage</strong>
        {usage.source === "estimated"
          ? <Pill tone="warn">estimate</Pill>
          : <Pill tone="ok">reported</Pill>}
      </div>
      {usage.windows.map((w) => (
        <div key={w.label} className="usage-window">
          <div className="row between small">
            <span>{w.label}</span>
            <span className="muted">{w.usedPct}% used · resets {relTime(w.resetsAt)}</span>
          </div>
          <Meter label={`${w.label}: ${w.usedPct}% used, ${w.reservePct}% reserved for interactive work`} segments={[
            { pct: w.usedPct, tone: w.usedPct > 80 ? "danger" : "info", label: `${w.usedPct}% used` },
            { pct: w.nextEstimatePct, tone: "accent", label: `next scheduled issue ~${w.nextEstimatePct}%`, striped: true },
            { pct: Math.max(0, 100 - w.usedPct - w.nextEstimatePct - w.reservePct), tone: "neutral", label: "free" },
            { pct: w.reservePct, tone: "warn", label: `${w.reservePct}% interactive reserve`, striped: true },
          ]} />
        </div>
      ))}
      <div className="legend tiny">
        <span><i className="sw tone-info" />used</span>
        <span><i className="sw tone-accent striped" />next issue</span>
        <span><i className="sw tone-warn striped" />interactive reserve</span>
      </div>
      <p className={`small ${check.ok ? "" : "error"}`}>
        <Icon name={check.ok ? "check" : "pause"} size={14} /> Scheduler: {check.reason}.
      </p>
      {usage.source === "estimated" && (
        <p className="fine">No reliable usage reading yet; these numbers come from recorded run usage against a configured budget. Updated {relTime(usage.updated)}.</p>
      )}
      <p className="fine">Quota checks apply only to scheduled work. Interactive sessions are never deferred.</p>
    </Card>
  );
}

function progress(p: Plan) {
  const done = p.issues.filter((i) => i.state === "done").length;
  const est = p.issues.reduce((a, i) => a + i.estimate, 0);
  const actual = p.issues.reduce((a, i) => a + (i.actual ?? 0), 0);
  return { done, est, actual };
}

export function PlanList() {
  const live = useStore((s) => !!s.live);
  if (live) {
    return (
      <div className="screen">
        <header className="screen-head"><h1>Plans</h1></header>
        <Card className="callout">
          <p className="small">Plans and the scheduler arrive in Phase 5. Until then, start runs on issues from a workbench.</p>
          <a className="btn" href="?mock#/plans">See the design (mock data)</a>
        </Card>
      </div>
    );
  }
  return <PlanListMock />;
}

function PlanListMock() {
  const plans = useStore((s) => s.plans);
  const usage = useStore((s) => s.usage);
  const unplanned = useStore((s) => s.unplanned.length);
  return (
    <div className="screen">
      <header className="screen-head row between">
        <div>
          <h1>Plans</h1>
          <p className="muted">Parent issues with sub-issues on GitHub, run by the scheduler.</p>
        </div>
        <a className="btn primary" href={href({ name: "new-plan" })}><Icon name="plus" size={16} /> New</a>
      </header>
      {unplanned > 0 && (
        <Card href={href({ name: "unplanned" })} className="callout">
          <div className="row between gap-s"><strong>Unplanned issues</strong><span className="count">{unplanned}</span></div>
          <span className="small muted">Created by agents or on GitHub, waiting to be added to a plan or closed.</span>
        </Card>
      )}
      <UsagePanel usage={usage} />
      <Section title="Plans" count={plans.length}>
        {plans.map((p) => {
          const { done, est, actual } = progress(p);
          const next = queueOrder(p.issues).find((i) => schedulable(i).ok);
          return (
            <Card key={p.id} href={href({ name: "plan", id: p.id })}>
              <div className="row between">
                <strong>{p.title}</strong>
                <Pill tone={p.scheduler === "running" ? "info" : "neutral"} dot={p.scheduler === "running"}>
                  {p.scheduler === "running" ? "Scheduling" : "Paused"}
                </Pill>
              </div>
              <Meter label={`${done} of ${p.issues.length} issues done`} segments={[
                { pct: p.issues.length ? (done / p.issues.length) * 100 : 0, tone: "ok", label: "done" },
              ]} />
              <div className="small muted">
                {done}/{p.issues.length} done · {tokens(actual)} of {tokens(est)} estimated · workbench {p.workbench}
              </div>
              {p.note && <div className="small warn-text">{p.note}</div>}
              {next && <div className="small">Next: #{next.number} {next.title}</div>}
              {p.issues.some((i) => i.state !== "done" && approvalOf(i) !== "approved") && (
                <div className="small warn-text">{p.issues.filter((i) => i.state !== "done" && approvalOf(i) !== "approved").length} issue(s) need your approval</div>
              )}
            </Card>
          );
        })}
      </Section>
    </div>
  );
}

function IssueRow({ i, plan, first, last }: { i: PlanIssue; plan: Plan; first: boolean; last: boolean }) {
  const byNumber = new Map(plan.issues.map((x) => [x.number, x]));
  const waitingOn = i.blockedBy.filter((n) => byNumber.get(n)?.state !== "done");
  const over = i.actual !== undefined && i.actual > i.estimate;
  const approval = approvalOf(i);
  const sched = schedulable(i);
  return (
    <li className={`issue issue-${i.state}${approval === "changed" ? " issue-changed" : ""}`}>
      <div className="row between gap-s">
        <span className="row gap-s">
          <span className="prio">{i.priority}</span><span className="mono small">#{i.number}</span>
          {approval !== "approved" && <ApprovalPill issue={i} />}
        </span>
        <span className="row gap-s">
          <IssuePill state={i.state} />
          {i.state !== "done" && (
            <span className="reorder">
              <button className="icon-btn" aria-label={`Move #${i.number} up`} disabled={first} onClick={() => actions.move(plan.id, i.number, -1)}>↑</button>
              <button className="icon-btn" aria-label={`Move #${i.number} down`} disabled={last} onClick={() => actions.move(plan.id, i.number, 1)}>↓</button>
            </span>
          )}
        </span>
      </div>
      <a className="title issue-link" href={href({ name: "issue", plan: plan.id, number: i.number })}>{i.title}</a>
      {i.blockedBy.length > 0 && (
        <div className="row gap-s wrap tiny">
          <span className="muted">after</span>
          {i.blockedBy.map((n) => (
            <span key={n} className={`dep${byNumber.get(n)?.state === "done" ? " met" : ""}`}>
              {byNumber.get(n)?.state === "done" && <Icon name="check" size={11} />}#{n}
            </span>
          ))}
        </div>
      )}
      {approval === "changed" && i.lastEdit && (
        <p className="tiny warn-text">Edited by {actorLabel(i.lastEdit.by)} {relTime(i.lastEdit.at)}. Runs use the approved version until you review.</p>
      )}
      <div className="row between tiny muted wrap gap-s">
        <span>
          estimate {tokens(i.estimate)}
          {i.actual !== undefined && <> · actual <span className={over ? "warn-text" : ""}>{tokens(i.actual)}</span></>}
          {i.state === "ready" && !sched.ok && <> · not scheduled: {sched.why}</>}
        </span>
        <span className="row gap-s">
          {i.state === "deferred" && <span>deferred: estimate doesn't fit above the reserve</span>}
          {i.state === "waiting" && waitingOn.length > 0 && <span>waiting on {waitingOn.map((n) => `#${n}`).join(", ")}</span>}
          {i.runId && <a href={href({ name: "run", id: i.runId })}>run {i.runId}</a>}
          {i.pr && <a href={i.pr} target="_blank" rel="noreferrer">PR</a>}
        </span>
      </div>
    </li>
  );
}

export function PlanDetail({ id }: { id: string }) {
  const plan = useStore((s) => s.plans.find((p) => p.id === id));
  const usage = useStore((s) => s.usage);
  const wbRepos = useStore((s) => s.workbenches.find((w) => w.name === plan?.workbench)?.repos ?? []);
  const [newIssue, setNewIssue] = useState(false);
  if (!plan) return <div className="screen"><Empty>Plan not found.</Empty></div>;
  const { done, est, actual } = progress(plan);
  const open = queueOrder(plan.issues.filter((i) => i.state !== "done"));
  const closed = plan.issues.filter((i) => i.state === "done");
  const neighbours = (k: number) => ({
    first: k === 0 || open[k - 1]!.priority !== open[k]!.priority,
    last: k === open.length - 1 || open[k + 1]!.priority !== open[k]!.priority,
  });
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <div className="row between wrap gap-s">
          <h1>{plan.title}</h1>
          <div className="row gap-s">
            <a className="btn" href={href({ name: "plan-settings", id: plan.id })}>Settings</a>
            {plan.scheduler === "running"
              ? <button className="btn" onClick={() => actions.setScheduler(plan.id, "paused")}><Icon name="pause" size={15} /> Pause</button>
              : <button className="btn primary" onClick={() => actions.setScheduler(plan.id, "running")}><Icon name="play" size={15} /> Resume</button>}
          </div>
        </div>
        <p className="muted small">
          <a href={`https://github.com/${plan.parent.repo}/issues/${plan.parent.number}`} target="_blank" rel="noreferrer">{shortRepo(plan.parent.repo)}#{plan.parent.number}</a> · Project “{plan.project}” · {plan.workbench
            ? <>runs in <a href={href({ name: "workbench", wb: plan.workbench, tab: "overview" })}>{plan.workbench}</a></>
            : <span className="warn-text">no headless workbench</span>} · {done}/{plan.issues.length} done · {tokens(actual)} of {tokens(est)} estimated
        </p>
        {plan.note && <p className="small warn-text">{plan.note}</p>}
      </header>
      <details className="plan-body">
        <summary className="small">Description</summary>
        <Markdown source={plan.body} />
      </details>
      <Section title="Queue" count={open.length} action={
        <button className="btn" onClick={() => setNewIssue(true)}><Icon name="plus" size={15} /> New issue</button>
      }>
        <ol className="issues">
          {open.map((i, k) => <IssueRow key={i.number} i={i} plan={plan} {...neighbours(k)} />)}
        </ol>
        <p className="fine">Order: priority, then position (↑↓, saved to the GitHub Project). The scheduler starts the first issue that is ready, approved and unchanged since approval, and runs the approved version.</p>
      </Section>
      {closed.length > 0 && (
        <Section title="Done" count={closed.length}>
          <ol className="issues">{closed.map((i) => <IssueRow key={i.number} i={i} plan={plan} first last />)}</ol>
        </Section>
      )}
      <UsagePanel usage={usage} />
      <Sheet open={newIssue} title={`New issue in ${plan.title}`} onClose={() => setNewIssue(false)}>
        <IssueForm plan={plan} submitLabel="Create on GitHub" repoPicker={wbRepos.length ? wbRepos : [plan.issues[0]?.repo ?? ""]}
          onCancel={() => setNewIssue(false)}
          onSubmit={(c, prio, repo) => {
            const n = actions.createIssue(plan.id, repo ?? plan.issues[0]!.repo, c, prio);
            setNewIssue(false);
            if (n) go({ name: "issue", plan: plan.id, number: n });
          }} />
      </Sheet>
    </div>
  );
}

export function Unplanned() {
  const items = useStore((s) => s.unplanned);
  const plans = useStore((s) => s.plans);
  const [triage, setTriage] = useState<UnplannedIssue>();
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <h1>Unplanned</h1>
        <p className="muted small">Open issues in managed repos that aren't in a plan: created by agents, or on GitHub. Nothing runs them until you add them to a plan.</p>
      </header>
      {items.length === 0 && <Empty>Nothing to triage.</Empty>}
      {items.map((u) => {
        const agent = u.origin.by.startsWith("agent:");
        return (
          <Card key={`${u.repo}#${u.number}`} className="unplanned">
            <div className="row between gap-s">
              <span className="mono small muted">{shortRepo(u.repo)}#{u.number}</span>
              <span className="tiny muted">{relTime(u.origin.at)}</span>
            </div>
            <p className="title">{u.title}</p>
            <div className="row gap-s wrap tiny">
              <Pill tone={agent ? "warn" : "neutral"}>by {actorLabel(u.origin.by)}</Pill>
              {u.origin.runId && <a className="chip" href={href({ name: "run", id: u.origin.runId })}>run {u.origin.runId}</a>}
              {u.labels.map((l) => <span key={l} className="chip">{l}</span>)}
            </div>
            {agent ? <Untrusted md label="Issue text">{u.body}</Untrusted> : <Markdown source={u.body} className="small" />}
            <div className="actions">
              <a className="btn" href={`https://github.com/${u.repo}/issues/${u.number}`} target="_blank" rel="noreferrer">GitHub <Icon name="external" size={13} /></a>
              <button className="btn danger" onClick={() => actions.triageDismiss(u.repo, u.number)}>Close as not planned</button>
              <button className="btn primary" onClick={() => setTriage(u)}>Add to plan…</button>
            </div>
          </Card>
        );
      })}
      <Sheet open={!!triage} title="Add to a plan" onClose={() => setTriage(undefined)}>
        {triage && <TriageForm u={triage} plans={plans} onDone={() => setTriage(undefined)} />}
      </Sheet>
    </div>
  );
}

function TriageForm({ u, plans, onDone }: { u: UnplannedIssue; plans: Plan[]; onDone: () => void }) {
  const fits = plans.filter((p) => p.issues.some((i) => i.repo === u.repo));
  const [planId, setPlanId] = useState((fits[0] ?? plans[0])?.id ?? "");
  const [priority, setPriority] = useState<PlanIssue["priority"]>("P2");
  const [blockedBy, setBlockedBy] = useState<number[]>([]);
  const [estimate, setEstimate] = useState("40");
  const plan = plans.find((p) => p.id === planId);
  return (
    <div className="form">
      <p className="small"><span className="mono">{shortRepo(u.repo)}#{u.number}</span> {u.title}</p>
      <label className="field"><span>Plan</span>
        <select value={planId} onChange={(e) => { setPlanId(e.target.value); setBlockedBy([]); }}>
          {plans.map((p) => <option key={p.id} value={p.id}>{p.title}{fits.includes(p) ? "" : " (different repo)"}</option>)}
        </select></label>
      <div className="field"><span>Priority</span>
        <Segmented label="Priority" value={priority} onChange={setPriority}
          options={[{ value: "P0", label: "P0" }, { value: "P1", label: "P1" }, { value: "P2", label: "P2" }]} /></div>
      <label className="field"><span>Estimate (thousand output tokens)</span>
        <input inputMode="numeric" value={estimate} onChange={(e) => setEstimate(e.target.value.replace(/[^0-9.]/g, ""))} /></label>
      {plan && (
        <div className="field"><span>Depends on</span>
          <div className="chips">
            {plan.issues.filter((i) => i.state !== "done").map((i) => {
              const on = blockedBy.includes(i.number);
              return <button type="button" key={i.number} className={`chip toggle${on ? " on" : ""}`} aria-pressed={on}
                onClick={() => setBlockedBy(on ? blockedBy.filter((n) => n !== i.number) : [...blockedBy, i.number])}>{on && <Icon name="check" size={13} />} #{i.number}</button>;
            })}
          </div></div>
      )}
      <p className="fine">Adding it approves the text as shown. Later edits on GitHub, by anyone, show up as changes to review.</p>
      <div className="actions">
        <button className="btn" onClick={onDone}>Cancel</button>
        <button className="btn primary" disabled={!plan || !(Number(estimate) > 0)}
          onClick={() => { actions.triageAdd(u.repo, u.number, planId, priority, blockedBy, Number(estimate) * 1000); onDone(); }}>
          Approve and add
        </button>
      </div>
    </div>
  );
}
