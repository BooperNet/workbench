import type { Plan, PlanIssue, UsageReading } from "../../shared/types";
import { IssuePill } from "../components/status";
import { Card, Empty, Icon, Meter, Pill, Section } from "../components/ui";
import { relTime, tokens } from "../format";
import { href } from "../router";
import { actions, quotaCheck, useStore } from "../store";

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
  const plans = useStore((s) => s.plans);
  const usage = useStore((s) => s.usage);
  return (
    <div className="screen">
      <header className="screen-head">
        <h1>Plans</h1>
        <p className="muted">GitHub issues with dependencies, run by the scheduler.</p>
      </header>
      <UsagePanel usage={usage} />
      <Section title="Plans" count={plans.length}>
        {plans.map((p) => {
          const { done, est, actual } = progress(p);
          const next = p.issues.find((i) => i.state === "ready");
          return (
            <Card key={p.id} href={href({ name: "plan", id: p.id })}>
              <div className="row between">
                <strong>{p.title}</strong>
                <Pill tone={p.scheduler === "running" ? "info" : "neutral"} dot={p.scheduler === "running"}>
                  {p.scheduler === "running" ? "Scheduling" : "Paused"}
                </Pill>
              </div>
              <Meter label={`${done} of ${p.issues.length} issues done`} segments={[
                { pct: (done / p.issues.length) * 100, tone: "ok", label: "done" },
              ]} />
              <div className="small muted">
                {done}/{p.issues.length} done · {tokens(actual)} of {tokens(est)} estimated · workbench {p.workbench}
              </div>
              {p.note && <div className="small warn-text">{p.note}</div>}
              {next && <div className="small">Next: #{next.number} {next.title}</div>}
            </Card>
          );
        })}
      </Section>
    </div>
  );
}

function IssueRow({ i, plan }: { i: PlanIssue; plan: Plan }) {
  const byNumber = new Map(plan.issues.map((x) => [x.number, x]));
  const waitingOn = i.blockedBy.filter((n) => byNumber.get(n)?.state !== "done");
  const over = i.actual !== undefined && i.actual > i.estimate;
  return (
    <li className={`issue issue-${i.state}`}>
      <div className="row between gap-s">
        <span className="row gap-s"><span className="prio">{i.priority}</span><span className="mono small">#{i.number}</span></span>
        <IssuePill state={i.state} />
      </div>
      <p className="title">{i.title}</p>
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
      <ul className="acceptance tiny">
        {i.acceptance.map((a) => <li key={a}>{a}</li>)}
      </ul>
      <div className="row between tiny muted wrap gap-s">
        <span>
          estimate {tokens(i.estimate)}
          {i.actual !== undefined && <> · actual <span className={over ? "warn-text" : ""}>{tokens(i.actual)}</span></>}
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
  if (!plan) return <div className="screen"><Empty>Plan not found.</Empty></div>;
  const { done, est, actual } = progress(plan);
  const order: PlanIssue["state"][] = ["running", "blocked", "ready", "waiting", "deferred", "failed", "done"];
  const issues = [...plan.issues].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <div className="row between wrap gap-s">
          <h1>{plan.title}</h1>
          {plan.scheduler === "running"
            ? <button className="btn" onClick={() => actions.setScheduler(plan.id, "paused")}><Icon name="pause" size={15} /> Pause</button>
            : <button className="btn primary" onClick={() => actions.setScheduler(plan.id, "running")}><Icon name="play" size={15} /> Resume</button>}
        </div>
        <p className="muted small">
          GitHub Project “{plan.project}” · workbench <a href={href({ name: "workbench", wb: plan.workbench, tab: "overview" })}>{plan.workbench}</a> · {done}/{plan.issues.length} done · {tokens(actual)} of {tokens(est)} estimated
        </p>
        {plan.note && <p className="small warn-text">{plan.note}</p>}
      </header>
      <Section title="Issues">
        <ol className="issues">
          {issues.map((i) => <IssueRow key={i.number} i={i} plan={plan} />)}
        </ol>
        <p className="fine">GitHub is the source of truth: sub-issues and “blocked by” links set the order, the Project sets priority. The scheduler only starts issues whose dependencies are closed.</p>
      </Section>
      <UsagePanel usage={usage} />
    </div>
  );
}
