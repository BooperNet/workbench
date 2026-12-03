import { useState } from "react";
import type { Plan, PlanIssue, StandaloneIssue, UnplannedIssue, UsageReading, UsageSettings, Workbench } from "../../shared/types";
import { PlanIssuePill } from "../components/status";
import { RefineButton } from "./Proposals";
import { ClosePlanForm } from "../components/ClosePlanForm";
import { Card, Empty, Icon, Meter, Pill, Section, Segmented, Sheet, Untrusted } from "../components/ui";
import { githubIssue, hiddenCount, relTime, shortRef, shortRepo, showHidden, tokens } from "../format";
import { go, href } from "../router";
import { actions, approvalOf, isClosed, openProposals, queueOrder, quotaCheck, schedulable, useStore } from "../store";
import { ProposalCard } from "./Proposals";
import { Markdown } from "../components/Markdown";
import { actorLabel, ApprovalPill, IssueForm } from "./Issue";

export function UsagePanel({ usage }: { usage: UsageReading }) {
  const check = quotaCheck(usage);
  const max = usage.settings.maxRuns;
  return (
    <Card className="usage">
      <div className="row between">
        <strong>Usage</strong>
        {usage.source === "unknown" ? <Pill tone="neutral">not current</Pill> : <Pill tone="ok">reported</Pill>}
      </div>
      {usage.windows.map((w) => (
        <div key={w.label} className="usage-window">
          <div className="row between small">
            <span>{w.label}</span>
            <span className="muted">{w.usedPct}% used · resets {relTime(w.resetsAt)}</span>
          </div>
          <Meter label={`${w.label}: ${w.usedPct}% used, ${w.reservePct}% kept for interactive work`} segments={[
            { pct: w.usedPct, tone: w.usedPct >= 100 - w.reservePct ? "danger" : "info", label: `${w.usedPct}% used` },
            { pct: Math.max(0, 100 - w.usedPct - w.reservePct), tone: "neutral", label: "free for scheduled runs" },
            { pct: Math.min(w.reservePct, 100 - w.usedPct), tone: "warn", label: `${w.reservePct}% kept for you`, striped: true },
          ]} />
        </div>
      ))}
      {usage.updated && <p className="tiny muted">Read {relTime(usage.updated)}.</p>}
      <div className="legend tiny">
        <span><i className="sw tone-info" />used</span>
        <span><i className="sw tone-warn striped" />kept for you</span>
      </div>
      <p className="small">Runs going: <strong>{usage.running}</strong> of {max}</p>
      {/* No current reading is normal while nothing is waiting to run. */}
      <p className={`small ${check.ok ? "" : usage.source === "unknown" && !usage.holding ? "muted" : "error"}`}>
        <Icon name={check.ok ? "check" : "pause"} size={14} /> Scheduler: {check.reason}.
      </p>
      <p className="fine">A new scheduled run starts only below the line kept for you, and while fewer than {max} run{max === 1 ? "" : "s"} are going. A run that's going may use some of the reserve. “Run now” and interactive sessions are never held back.</p>
      <UsageSettingsForm key={JSON.stringify(usage.settings)} settings={usage.settings} />
    </Card>
  );
}

function UsageSettingsForm({ settings }: { settings: UsageSettings }) {
  const [v, setV] = useState({
    r5: String(settings.reservePct.five_hour), r7: String(settings.reservePct.seven_day), max: String(settings.maxRuns),
  });
  const field = (k: keyof typeof v, label: string) => (
    <label className="field"><span>{label}</span>
      <input inputMode="numeric" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value.replace(/[^0-9]/g, "") })} /></label>
  );
  // An empty field is not 0: that would remove the reserve.
  const n = (s: string) => (s === "" ? Number.NaN : Number(s));
  const ok = [v.r5, v.r7].every((x) => n(x) <= 100) && n(v.max) >= 1 && n(v.max) <= 10;
  return (
    <details>
      <summary className="small">Usage settings</summary>
      <div className="form">
        {field("max", "Scheduled runs at once (1 to 10)")}
        {field("r5", "Kept for you, 5-hour window (%)")}
        {field("r7", "Kept for you, weekly (%)")}
        <p className="fine">Runs in plans and standalone issues count; interactive sessions don't. One workbench runs one issue at a time.</p>
        <div className="actions">
          <button type="button" className="btn primary" disabled={!ok} onClick={() => actions.setUsageSettings({
            reservePct: { five_hour: n(v.r5), seven_day: n(v.r7) }, maxRuns: n(v.max),
          })}>Save usage settings</button>
        </div>
      </div>
    </details>
  );
}

function progress(p: Plan) {
  const done = p.issues.filter((i) => i.state === "done").length;
  const actual = p.issues.reduce((a, i) => a + (i.actual ?? 0), 0);
  return { done, actual };
}

export function PlanList() {
  const plans = useStore((s) => s.plans);
  const usage = useStore((s) => s.usage);
  const unplanned = useStore((s) => s.unplanned.length);
  const standalone = useStore((s) => s.standalone);
  const proposals = useStore(openProposals);
  return (
    <div className="screen">
      <header className="screen-head row between">
        <div>
          <h1>Plans</h1>
          <p className="muted">Parent issues with sub-issues on GitHub, run by the scheduler.</p>
        </div>
        <a className="btn primary" href={href({ name: "new-plan" })}><Icon name="plus" size={16} /> New</a>
      </header>
      {proposals.map((p) => <ProposalCard key={p.id} p={p} />)}
      {unplanned > 0 && (
        <Card href={href({ name: "unplanned" })} className="callout">
          <div className="row between gap-s"><strong>Unplanned issues</strong><span className="count">{unplanned}</span></div>
          <span className="small muted">Created by agents or on GitHub, waiting to be added to a plan, run on their own, or closed.</span>
        </Card>
      )}
      <UsagePanel usage={usage} />
      <Section title="Plans" count={plans.length}>
        {plans.length === 0 && <Empty>No plans yet.</Empty>}
        {plans.map((p) => {
          const { done, actual } = progress(p);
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
                {done}/{p.issues.length} done{actual > 0 && ` · ${tokens(actual)} output tokens`} · {p.workbench ? `workbench ${p.workbench}` : "no workbench"}
              </div>
              {p.error && <div className="small error">GitHub couldn't be read: {p.error}</div>}
              {p.note && <div className="small warn-text">{p.note}</div>}
              {next && <div className="small">Next: {shortRef(next.ref)} {showHidden(next.title)}</div>}
              {p.issues.some((i) => !isClosed(i) && approvalOf(i) !== "approved") && (
                <div className="small warn-text">{p.issues.filter((i) => !isClosed(i) && approvalOf(i) !== "approved").length} issue(s) need your approval</div>
              )}
            </Card>
          );
        })}
      </Section>
      <StandaloneList items={standalone} />
    </div>
  );
}

/** Issues outside any plan, each in the workbench you picked for it. */
function StandaloneList({ items }: { items: StandaloneIssue[] }) {
  if (!items.length) return null;
  return (
    <Section title="Standalone issues" count={items.length}>
      <ol className="issues">
        {items.map((q) => {
          const i = q.issue;
          const approval = i && approvalOf(i);
          return (
            <li key={q.id} className={`issue issue-${i?.state ?? "unapproved"}`}>
              <div className="row between gap-s wrap">
                <span className="row gap-s wrap">
                  <span className="prio">{q.priority}</span>
                  <a className="mono small" href={githubIssue(q.repo, q.number)} target="_blank" rel="noreferrer">{shortRepo(q.repo)}#{q.number}</a>
                  {i && approval !== "approved" && <ApprovalPill issue={i} />}
                </span>
                <span className="row gap-s">
                  {q.scheduler === "paused" && <Pill tone="neutral">on hold</Pill>}
                  {i && !(i.state === "unapproved" && approval !== "approved") && <PlanIssuePill issue={i} paused={q.scheduler === "paused"} />}
                </span>
              </div>
              <a className="title issue-link" href={href({ name: "issue", plan: q.id, ref: `${q.repo}#${q.number}` })}>{i ? showHidden(i.title) : "Not read from GitHub yet"}</a>
              <div className="row between tiny muted wrap gap-s">
                <span>runs in <a href={href({ name: "workbench", wb: q.workbench, tab: "overview" })}>{q.workbench}</a></span>
                <span className="row gap-s">
                  {q.error ? <span className="error">GitHub couldn't be read: {q.error}</span> : q.note ? <span className="warn-text">{q.note}</span> : i?.why && <span>{i.why}</span>}
                  {i?.runId && <a href={href({ name: "run", id: i.runId })}>run {i.runId}</a>}
                  {i?.pr && <a href={i.pr} target="_blank" rel="noreferrer">PR</a>}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
      <p className="fine">Queued like plan issues, by priority, and each runs in its own workbench when that workbench is free. Add one from <a href={href({ name: "unplanned" })}>Unplanned</a>, or move one out of a plan.</p>
    </Section>
  );
}

function IssueRow({ i, plan, first, last }: { i: PlanIssue; plan: Plan; first: boolean; last: boolean }) {
  const byRef = new Map(plan.issues.map((x) => [x.ref, x]));
  const waitingOn = i.blockedBy.filter((r) => byRef.get(r)?.state !== "done");
  const approval = approvalOf(i);
  const sched = schedulable(i);
  return (
    <li className={`issue issue-${i.state}${approval === "changed" ? " issue-changed" : ""}`}>
      <div className="row between gap-s wrap">
        <span className="row gap-s wrap">
          <span className="prio">{i.priority}</span>
          <a className="mono small" href={githubIssue(i.repo, i.number)} target="_blank" rel="noreferrer" title="Open on GitHub">{shortRef(i.ref)}</a>
          {approval !== "approved" && <ApprovalPill issue={i} />}
        </span>
        <span className="row gap-s">
          {/* The approval label already says why it isn't ready. */}
          {!(i.state === "unapproved" && approval !== "approved") && <PlanIssuePill issue={i} paused={plan.scheduler === "paused"} />}
          {!isClosed(i) && (
            <span className="reorder">
              <button className="icon-btn" aria-label={`Move ${shortRef(i.ref)} up`} disabled={first} onClick={() => actions.move(plan.id, i.ref, -1)}>↑</button>
              <button className="icon-btn" aria-label={`Move ${shortRef(i.ref)} down`} disabled={last} onClick={() => actions.move(plan.id, i.ref, 1)}>↓</button>
            </span>
          )}
        </span>
      </div>
      <a className="title issue-link" href={href({ name: "issue", plan: plan.id, ref: i.ref })}>{showHidden(i.title)}</a>
      {i.blockedBy.length > 0 && (
        <div className="row gap-s wrap tiny">
          <span className="muted">after</span>
          {i.blockedBy.map((r) => (
            <span key={r} className={`dep${byRef.get(r)?.state === "done" ? " met" : ""}`}>
              {byRef.get(r)?.state === "done" && <Icon name="check" size={11} />}{shortRef(r)}
            </span>
          ))}
        </div>
      )}
      {approval === "changed" && i.lastEdit && (
        <p className="tiny warn-text">Edited by {actorLabel(i.lastEdit.by)} {relTime(i.lastEdit.at)}. Runs use the approved version until you review.</p>
      )}
      <div className="row between tiny muted wrap gap-s">
        <span>
          {i.actual !== undefined && <>{tokens(i.actual)} output tokens</>}
          {i.state === "ready" && !sched.ok && <>{i.actual !== undefined && " · "}not scheduled: {sched.why}</>}
        </span>
        <span className="row gap-s">
          {i.why ? <span>{i.why}</span>
            : i.state === "waiting" && waitingOn.length > 0 && <span>waiting on {waitingOn.map(shortRef).join(", ")}</span>}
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
  const [newIssue, setNewIssue] = useState(false);
  const [completing, setCompleting] = useState(false);
  if (!plan) return <div className="screen"><Empty>Plan not found.</Empty></div>;
  const { done, actual } = progress(plan);
  const repos = (plan.recommended?.grants ?? []).map((g) => g.repo);
  const open = queueOrder(plan.issues.filter((i) => !isClosed(i)));
  const closed = plan.issues.filter(isClosed);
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
            <RefineButton refTo={`${plan.parent.repo}#${plan.parent.number}`} label="this plan" />
            <button className={open.length === 0 && plan.issues.length > 0 ? "btn primary" : "btn"} onClick={() => setCompleting(true)}>
              <Icon name="check" size={15} /> Complete…
            </button>
            {plan.scheduler === "running"
              ? <button className="btn" onClick={() => actions.setScheduler(plan.id, "paused")}><Icon name="pause" size={15} /> Pause</button>
              : <button className="btn primary" onClick={() => actions.setScheduler(plan.id, "running")}><Icon name="play" size={15} /> Resume</button>}
          </div>
        </div>
        <p className="muted small">
          <a href={`https://github.com/${plan.parent.repo}/issues/${plan.parent.number}`} target="_blank" rel="noreferrer">{shortRepo(plan.parent.repo)}#{plan.parent.number}</a> · Project {plan.projectUrl ? <a href={plan.projectUrl} target="_blank" rel="noreferrer">{plan.project}</a> : plan.project ? `“${plan.project}”` : "not read yet"} · {plan.workbench
            ? <>runs in <a href={href({ name: "workbench", wb: plan.workbench, tab: "overview" })}>{plan.workbench}</a></>
            : <span className="warn-text">no headless workbench</span>} · {done}/{plan.issues.length} done{actual > 0 && ` · ${tokens(actual)} output tokens`}
        </p>
        {plan.error && <p className="small error">GitHub couldn't be read, so this may be out of date and nothing is scheduled: {plan.error}</p>}
        {plan.note && <p className="small warn-text">{plan.note}</p>}
        {open.length === 0 && plan.issues.length > 0 && <p className="small fine">Every issue is closed. Complete the plan to close it on GitHub too.</p>}
      </header>
      <details className="plan-body">
        <summary className="small">Description</summary>
        <Markdown source={plan.body} />
      </details>
      <Section title="Queue" count={open.length} action={
        <button className="btn" onClick={() => setNewIssue(true)}><Icon name="plus" size={15} /> New issue</button>
      }>
        <ol className="issues">
          {open.map((i, k) => <IssueRow key={i.ref} i={i} plan={plan} {...neighbours(k)} />)}
        </ol>
        <p className="fine">Order: priority, then position (↑↓, saved to the GitHub Project). The scheduler starts the first issue that is ready, approved and unchanged since approval, and runs the approved version. A plan runs one issue at a time, in its workbench.</p>
      </Section>
      {closed.length > 0 && (
        <Section title="Closed" count={closed.length}>
          <ol className="issues">{closed.map((i) => <IssueRow key={i.ref} i={i} plan={plan} first last />)}</ol>
        </Section>
      )}
      <UsagePanel usage={usage} />
      <Sheet open={completing} title="Complete this plan?" onClose={() => setCompleting(false)}>
        {completing && <ClosePlanForm plan={plan} reason="completed" onCancel={() => setCompleting(false)} onDone={() => go({ name: "plans" })} />}
      </Sheet>
      <Sheet open={newIssue} title={`New issue in ${plan.title}`} onClose={() => setNewIssue(false)}>
        <IssueForm plan={plan} submitLabel="Create on GitHub" repoPicker={repos}
          onCancel={() => setNewIssue(false)}
          onSubmit={async (c, prio, repo) => {
            const ref = await actions.createIssue(plan.id, repo ?? repos[0]!, c, prio);
            if (!ref) return; // keep the form, and what was typed
            setNewIssue(false);
            go({ name: "issue", plan: plan.id, ref });
          }} />
      </Sheet>
    </div>
  );
}

export function Unplanned() {
  const items = useStore((s) => s.unplanned);
  const plans = useStore((s) => s.plans);
  const workbenches = useStore((s) => s.workbenches);
  const [triage, setTriage] = useState<UnplannedIssue>();
  const [single, setSingle] = useState<UnplannedIssue>();
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <h1>Unplanned</h1>
        <p className="muted small">Open issues in managed repos that aren't in a plan: created by agents, or on GitHub. Nothing runs them until you add them to a plan, or queue them on their own.</p>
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
            <p className="title">{showHidden(u.title)}</p>
            <div className="row gap-s wrap tiny">
              <Pill tone={agent ? "warn" : "neutral"}>by {actorLabel(u.origin.by)}</Pill>
              {u.origin.runId && <a className="chip" href={href({ name: "run", id: u.origin.runId })}>run {u.origin.runId}</a>}
              {u.labels.map((l) => <span key={l} className="chip">{l}</span>)}
            </div>
            {agent ? <Untrusted md label="Issue text">{u.body}</Untrusted> : <Markdown source={u.body} className="small" />}
            <div className="actions">
              <a className="btn" href={githubIssue(u.repo, u.number)} target="_blank" rel="noreferrer">GitHub <Icon name="external" size={13} /></a>
              <button className="btn danger" onClick={() => actions.triageDismiss(u.repo, u.number, u.hash)}>Close as not planned</button>
              <button className="btn" disabled={!headlessFor(workbenches, u.repo).length} title={headlessFor(workbenches, u.repo).length ? undefined : "No headless workbench can reach this repository"}
                onClick={() => setSingle(u)}>Run on its own…</button>
              <button className="btn primary" disabled={plans.length === 0} onClick={() => setTriage(u)}>Add to plan…</button>
            </div>
          </Card>
        );
      })}
      <Sheet open={!!triage} title="Add to a plan" onClose={() => setTriage(undefined)}>
        {triage && <TriageForm u={triage} plans={plans} onDone={() => setTriage(undefined)} />}
      </Sheet>
      <Sheet open={!!single} title="Run on its own" onClose={() => setSingle(undefined)}>
        {single && <StandaloneForm u={single} workbenches={headlessFor(workbenches, single.repo)} onDone={() => setSingle(undefined)} />}
      </Sheet>
    </div>
  );
}

/** Exactly what an approval covers: the source, with invisible characters shown. */
export function SourceText({ title, body }: { title: string; body: string }) {
  const hidden = hiddenCount(title) + hiddenCount(body);
  return (
    <>
      {hidden > 0 && <p className="warn-line"><Icon name="alert" size={14} /> Contains {hidden} invisible character{hidden > 1 ? "s" : ""}, shown as ⟨U+…⟩. Check what they're for.</p>}
      {/* Never cut off or scrolled: all of it is what gets approved. */}
      <figure className="source-text">
        <figcaption>Title and source. Approving covers exactly this text.</figcaption>
        <pre>{`${showHidden(title)}\n\n${showHidden(body)}`}</pre>
      </figure>
    </>
  );
}

/** Headless workbenches that can reach a repository: where an issue can run on its own. */
export function headlessFor(workbenches: Workbench[], repo: string): string[] {
  return workbenches.filter((w) => w.mode === "headless" && w.role !== "planner" && w.repos.some((r) => r.toLowerCase() === repo.toLowerCase())).map((w) => w.name);
}

function StandaloneForm({ u, workbenches, onDone }: { u: UnplannedIssue; workbenches: string[]; onDone: () => void }) {
  const [workbench, setWorkbench] = useState(workbenches[0] ?? "");
  const [priority, setPriority] = useState<PlanIssue["priority"]>("P2");
  const [busy, setBusy] = useState(false);
  return (
    <div className="form">
      <p className="small"><span className="mono">{shortRepo(u.repo)}#{u.number}</span></p>
      <SourceText title={u.title} body={u.body} />
      <label className="field"><span>Workbench</span>
        <select value={workbench} onChange={(e) => setWorkbench(e.target.value)}>
          {workbenches.map((w) => <option key={w}>{w}</option>)}
        </select>
        <small className="muted">Headless workbenches that can reach {u.repo}. It runs with that workbench's setup, when the workbench is free.</small></label>
      <div className="field"><span>Priority</span>
        <Segmented label="Priority" value={priority} onChange={setPriority}
          options={[{ value: "P0", label: "P0" }, { value: "P1", label: "P1" }, { value: "P2", label: "P2" }]} /></div>
      <p className="fine">This approves the text as shown and queues it at once. Dependencies it has on GitHub still count. Later edits on GitHub, by anyone, show up as changes to review.</p>
      <div className="actions">
        <button className="btn" onClick={onDone}>Cancel</button>
        <button className="btn primary" disabled={!workbench || busy} onClick={async () => {
          setBusy(true);
          const id = await actions.addStandalone(u.repo, u.number, workbench, priority, u.hash);
          setBusy(false);
          if (id) { onDone(); go({ name: "issue", plan: id, ref: `${u.repo}#${u.number}` }); }
        }}>{busy ? "Adding…" : "Approve and queue"}</button>
      </div>
    </div>
  );
}

function TriageForm({ u, plans, onDone }: { u: UnplannedIssue; plans: Plan[]; onDone: () => void }) {
  const fits = plans.filter((p) => p.issues.some((i) => i.repo === u.repo));
  const [planId, setPlanId] = useState((fits[0] ?? plans[0])?.id ?? "");
  const [priority, setPriority] = useState<PlanIssue["priority"]>("P2");
  const [blockedBy, setBlockedBy] = useState<string[]>([]);
  const plan = plans.find((p) => p.id === planId);
  return (
    <div className="form">
      <p className="small"><span className="mono">{shortRepo(u.repo)}#{u.number}</span></p>
      <SourceText title={u.title} body={u.body} />
      <label className="field"><span>Plan</span>
        <select value={planId} onChange={(e) => { setPlanId(e.target.value); setBlockedBy([]); }}>
          {plans.map((p) => <option key={p.id} value={p.id}>{p.title}{fits.includes(p) ? "" : " (different repo)"}</option>)}
        </select></label>
      <div className="field"><span>Priority</span>
        <Segmented label="Priority" value={priority} onChange={setPriority}
          options={[{ value: "P0", label: "P0" }, { value: "P1", label: "P1" }, { value: "P2", label: "P2" }]} /></div>
      {plan && (
        <div className="field"><span>Depends on</span>
          <div className="chips">
            {plan.issues.filter((i) => !isClosed(i)).map((i) => {
              const on = blockedBy.includes(i.ref);
              return <button type="button" key={i.ref} className={`chip toggle${on ? " on" : ""}`} aria-pressed={on}
                onClick={() => setBlockedBy(on ? blockedBy.filter((r) => r !== i.ref) : [...blockedBy, i.ref])}>{on && <Icon name="check" size={13} />} {shortRef(i.ref)}</button>;
            })}
          </div>
          <p className="fine">Dependencies it already has on GitHub are kept. You can remove them later by editing the issue.</p></div>
      )}
      <p className="fine">If it's a sub-issue of another issue in this plan, it moves directly under the plan.</p>
      <p className="fine">Adding it approves the text as shown. Later edits on GitHub, by anyone, show up as changes to review.</p>
      <div className="actions">
        <button className="btn" onClick={onDone}>Cancel</button>
        <button className="btn primary" disabled={!plan}
          onClick={() => { actions.triageAdd(u.repo, u.number, planId, priority, blockedBy, u.hash); onDone(); }}>
          Approve and add
        </button>
      </div>
    </div>
  );
}
