import { useState } from "react";
import type { IssueContent, Plan, PlanIssue } from "../../shared/types";
import { TextDiff } from "../components/Diff";
import { Markdown, MarkdownEditor } from "../components/Markdown";
import { IssuePill } from "../components/status";
import { Card, Empty, Icon, Pill, Section, Segmented, Untrusted, type Tone } from "../components/ui";
import { hiddenCount, relTime, removeHidden, shortRef, shortRepo, showHidden, tokens } from "../format";
import { go, href } from "../router";
import { actions, approvalOf, isClosed, schedulable, useStore, type Approval } from "../store";

import { SourceText } from "./Plans";

const APPROVAL: Record<Approval, [Tone, string]> = {
  draft: ["neutral", "Not approved"], approved: ["ok", "Approved"], changed: ["warn", "Changed since approval"],
};

export function ApprovalPill({ issue }: { issue: PlanIssue }) {
  const [tone, label] = APPROVAL[approvalOf(issue)];
  return <Pill tone={tone}>{label}</Pill>;
}

export const actorLabel = (by: string) => (by === "you" ? "you" : by.startsWith("agent:") ? `agent ${by.slice(6)}` : by.replace("github:", "@"));

export function IssueDetail({ planId, issueRef }: { planId: string; issueRef: string }) {
  const plan = useStore((s) => s.plans.find((p) => p.id === planId));
  const issue = plan?.issues.find((i) => i.ref === issueRef);
  const [view, setView] = useState<"changes" | "current">("changes");
  // The version the form was opened with. The page keeps refreshing behind it,
  // and saving must not cover an edit that came in since.
  const [editing, setEditing] = useState<{ hash?: string }>();
  const [starting, setStarting] = useState(false);
  const [removing, setRemoving] = useState<"ask" | "busy">();
  if (!plan || !issue) return <div className="screen"><Empty>Issue not found.</Empty></div>;

  const approval = approvalOf(issue);
  const sched = schedulable(issue);
  const a = issue.approved?.content;
  const editedByAgent = !!issue.lastEdit && issue.lastEdit.by !== "you";

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plan", id: plan.id })}><Icon name="back" size={16} /> {plan.title}</a>
        <h1 className="run-title">{showHidden(issue.title)}</h1>
        <div className="row gap-s wrap">
          <span className="mono small muted">{shortRepo(issue.repo)}#{issue.number}</span>
          {!(issue.state === "unapproved" && approval !== "approved") && <IssuePill state={issue.state} />}<ApprovalPill issue={issue} /><span className="prio">{issue.priority}</span>
        </div>
        <p className="muted tiny">
          Created by {actorLabel(issue.origin.by)} {relTime(issue.origin.at)}
          {issue.lastEdit && <> · edited by {actorLabel(issue.lastEdit.by)}{issue.lastEdit.runId && ` (run ${issue.lastEdit.runId})`} {relTime(issue.lastEdit.at)}</>}
          {issue.approved && <> · approved {relTime(issue.approved.at)}</>}
        </p>
      </header>

      {approval === "changed" && a && !editing && (
        <Card className="outcome warn">
          <p className="small"><Icon name="alert" size={14} /> Changed on GitHub since you approved it{issue.lastEdit && <>, by <strong>{actorLabel(issue.lastEdit.by)}</strong>{issue.lastEdit.runId && <> in <a href={href({ name: "run", id: issue.lastEdit.runId })}>run {issue.lastEdit.runId}</a></>}</>}. Runs keep using the approved version until you decide.</p>
          <div className="actions">
            <button className="btn" onClick={() => actions.revertIssue(plan.id, issue.ref, issue.hash)}>Revert on GitHub</button>
            <button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button>
            <button className="btn primary" onClick={() => actions.approveIssue(plan.id, issue.ref, issue.hash)}><Icon name="check" size={15} /> Approve changes</button>
          </div>
        </Card>
      )}
      {approval === "draft" && !editing && (
        <Card className="callout">
          <p className="small">Not approved yet, so nothing runs it. Check it reads right, then approve this version.</p>
          <Readiness issue={issue} />
          <div className="actions">
            <button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button>
            <button className="btn primary" onClick={() => actions.approveIssue(plan.id, issue.ref, issue.hash)}><Icon name="check" size={15} /> Approve</button>
          </div>
        </Card>
      )}

      {editing ? (
        <IssueForm plan={plan} initial={issue} self={issue.ref} submitLabel="Save to GitHub and approve"
          onCancel={() => setEditing(undefined)}
          onSubmit={async (c, prio) => {
            // If it fails, keep the form and what was typed.
            if (await actions.editIssue(plan.id, issue.ref, c, prio, editing.hash)) setEditing(undefined);
          }} />
      ) : (
        <>
          {approval === "changed" && a && (
            <Segmented label="View" value={view} onChange={setView}
              options={[{ value: "changes", label: "Changes" }, { value: "current", label: "Current version" }]} />
          )}
          {approval === "changed" && a && view === "changes" ? (
            <ChangesView approved={a} current={issue} plan={plan} />
          ) : (
            <ContentView issue={issue} plan={plan} untrusted={editedByAgent && approval !== "approved"} source={approval !== "approved"} />
          )}
          {approval !== "draft" && approval !== "changed" && (
            <div className="actions"><button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button></div>
          )}
        </>
      )}

      <Section title="Run">
        <Card>
          {plan.workbench
            ? <p className="small">Runs in workbench <a href={href({ name: "workbench", wb: plan.workbench, tab: "overview" })}>{plan.workbench}</a> with the <strong>approved</strong> version of this issue{issue.recommended ? ", plus this issue's setup additions for that run only" : ""}.</p>
            : <p className="small warn-text">This plan has no headless workbench. Link or create one in <a href={href({ name: "plan-settings", id: plan.id })}>plan settings</a>.</p>}
          <p className="small muted">
            Scheduler: {sched.ok ? "will pick it up when its turn comes and quota allows." : `won't start it: ${(sched.why ?? "").replace(/\.$/, "")}.`}
          </p>
          <div className="actions">
            <button className="btn primary" disabled={starting || !plan.workbench || !issue.approved || ["running", "blocked"].includes(issue.state) || isClosed(issue)}
              onClick={async () => {
                setStarting(true);
                const id = await actions.runIssue(plan.id, issue.ref);
                setStarting(false);
                if (id) go({ name: "run", id });
              }}>
              <Icon name="play" size={15} /> Run now
            </button>
          </div>
          {removing && (
            <p className="small">Remove {shortRepo(issue.repo)}#{issue.number} from {plan.title}? This also clears its approval here. The issue itself doesn't change on GitHub. If it has a pull request, the merge bot won't handle it any more.</p>
          )}
          <div className="actions">
            {removing ? (
              <>
                <button className="btn" disabled={removing === "busy"} onClick={() => setRemoving(undefined)}>Cancel</button>
                <button className="btn danger" disabled={removing === "busy"}
                  onClick={async () => {
                    setRemoving("busy");
                    if (await actions.removeIssue(plan.id, issue.ref)) go({ name: "plan", id: plan.id });
                    else setRemoving(undefined);
                  }}>Remove</button>
              </>
            ) : <button className="btn" disabled={["running", "blocked"].includes(issue.state)} onClick={() => setRemoving("ask")}>Remove from plan…</button>}
          </div>
          {issue.runId && <p className="tiny muted">Last run: <a href={href({ name: "run", id: issue.runId })}>{issue.runId}</a>{issue.pr && <> · <a href={issue.pr} target="_blank" rel="noreferrer">PR</a></>}</p>}
        </Card>
      </Section>
    </div>
  );
}

function Readiness({ issue }: { issue: PlanIssue }) {
  const checks: [boolean, string][] = [
    [!!issue.body.trim(), "Description"],
    [issue.estimate > 0, "Usage estimate"],
  ];
  return (
    <ul className="readiness small">
      {checks.map(([ok, label]) => <li key={label} className={ok ? "ok" : "missing"}><Icon name={ok ? "check" : "x"} size={13} /> {label}</li>)}
    </ul>
  );
}

function deps(refs: string[], plan: Plan) {
  if (!refs.length) return <span className="muted">none</span>;
  return refs.map((r) => <span key={r} className={`dep${plan.issues.find((x) => x.ref === r)?.state === "done" ? " met" : ""}`}>{shortRef(r)}</span>);
}

/** Formatting can hide parts of the text, so what isn't approved yet starts as source. */
function ContentView({ issue, plan, untrusted, source }: { issue: PlanIssue; plan: Plan; untrusted: boolean; source: boolean }) {
  const [view, setView] = useState<"source" | "formatted">(source ? "source" : "formatted");
  return (
    <Card className="issue-content">
      <Segmented label="Text" value={view} onChange={setView}
        options={[{ value: "source", label: "Source" }, { value: "formatted", label: "Formatted" }]} />
      {view === "source" ? <SourceText title={issue.title} body={issue.body} /> : untrusted ? <Untrusted md label="Description (edited by an agent)">{issue.body}</Untrusted> : <Markdown source={issue.body} />}
      <div className="row gap-s wrap small"><span className="muted">After</span>{deps(issue.blockedBy, plan)}</div>
      <div className="small muted">Estimate {tokens(issue.estimate)}{issue.actual !== undefined && ` · actual ${tokens(issue.actual)}`}</div>
    </Card>
  );
}

function ChangesView({ approved, current, plan }: { approved: IssueContent; current: PlanIssue; plan: Plan }) {
  const rows: { label: string; changed: boolean; node: React.ReactNode }[] = [
    { label: "Title", changed: approved.title !== current.title, node: <TextDiff before={approved.title} after={current.title} /> },
    { label: "Description", changed: approved.body !== current.body,
      node: <div className="diff-source"><TextDiff before={approved.body} after={current.body} /></div> },
    { label: "Depends on", changed: JSON.stringify([...approved.blockedBy].sort()) !== JSON.stringify([...current.blockedBy].sort()),
      node: <div className="row gap-s wrap small"><del className="row gap-s">{deps(approved.blockedBy, plan)}</del> → {deps(current.blockedBy, plan)}</div> },
    { label: "Estimate", changed: approved.estimate !== current.estimate,
      node: <p className="small"><del>{tokens(approved.estimate)}</del> → <ins>{tokens(current.estimate)}</ins></p> },
  ];
  return (
    <Card className="changes">
      <p className="tiny muted">Approved version → current GitHub version, on the Markdown source. Additions are <ins>marked</ins>, removals <del>struck</del>.</p>
      {rows.filter((r) => r.changed).map((r) => (
        <div key={r.label} className="change-block"><h2>{r.label}</h2>{r.node}</div>
      ))}
      <p className="tiny muted">Unchanged: {rows.filter((r) => !r.changed).map((r) => r.label.toLowerCase()).join(", ") || "nothing"}.</p>
    </Card>
  );
}

/** Edit or create an issue. Dependencies are picked from the plan; cycles are refused. */
export function IssueForm({ plan, initial, self, submitLabel, onSubmit, onCancel, repoPicker }: {
  plan: Plan; initial?: Partial<PlanIssue>; self?: string; submitLabel: string;
  onSubmit: (c: IssueContent, priority: PlanIssue["priority"], repo?: string) => Promise<void>; onCancel: () => void;
  repoPicker?: string[];
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [estimate, setEstimate] = useState(String((initial?.estimate || 50_000) / 1000));
  const [saving, setSaving] = useState(false);
  const [blockedBy, setBlockedBy] = useState<string[]>(initial?.blockedBy ?? []);
  const [priority, setPriority] = useState<PlanIssue["priority"]>(initial?.priority ?? "P1");
  const [repo, setRepo] = useState(repoPicker?.[0] ?? "");
  const est = Math.round(Number(estimate) * 1000);

  // A dependency on X is a cycle if X (transitively) depends on this issue.
  const dependsOnSelf = (r: string, seen = new Set<string>()): boolean => {
    if (self === undefined) return false;
    if (r === self) return true;
    if (seen.has(r)) return false;
    seen.add(r);
    return (plan.issues.find((i) => i.ref === r)?.blockedBy ?? []).some((m) => dependsOnSelf(m, seen));
  };
  // Dependencies from outside the plan can be kept or removed, but not added.
  const candidates = [...new Set([...plan.issues.map((i) => i.ref), ...(initial?.blockedBy ?? [])])].filter((r) => r !== self)
    .map((r) => ({ ref: r, title: plan.issues.find((i) => i.ref === r)?.title ?? r }));
  // Saving also approves, and a text box can't show these.
  const hidden = hiddenCount(title) + hiddenCount(body);
  const errors = [!title.trim() && "Title", !(est > 0) && "Estimate"].filter(Boolean) as string[];

  return (
    <div className="form">
      {repoPicker && (
        <label className="field"><span>Repository</span>
          <select value={repo} onChange={(e) => setRepo(e.target.value)}>{repoPicker.map((r) => <option key={r}>{r}</option>)}</select></label>
      )}
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <div className="field"><span>Description</span>
        <MarkdownEditor value={body} onChange={setBody} label="Description" /></div>
      <div className="field">
        <span>Priority</span>
        <Segmented label="Priority" value={priority} onChange={setPriority}
          options={[{ value: "P0", label: "P0" }, { value: "P1", label: "P1" }, { value: "P2", label: "P2" }]} />
      </div>
      <p className="tiny muted">Priority and estimate are fields on the GitHub Project; dependencies are GitHub “blocked by” links.</p>
      <label className="field"><span>Estimate (thousand output tokens)</span>
        <input inputMode="numeric" value={estimate} onChange={(e) => setEstimate(e.target.value.replace(/[^0-9.]/g, ""))} /></label>
      <div className="field">
        <span>Depends on</span>
        <div className="chips">
          {candidates.map((i) => {
            const on = blockedBy.includes(i.ref);
            const cycle = !on && dependsOnSelf(i.ref);
            return (
              <button type="button" key={i.ref} className={`chip toggle${on ? " on" : ""}`} aria-pressed={on} disabled={cycle}
                title={cycle ? "Would create a cycle" : i.title}
                onClick={() => setBlockedBy(on ? blockedBy.filter((r) => r !== i.ref) : [...blockedBy, i.ref])}>
                {on && <Icon name="check" size={13} />} {shortRef(i.ref)}
              </button>
            );
          })}
        </div>
        <small className="muted">Greyed out: would create a dependency cycle.</small>
      </div>
      {hidden > 0 && (
        <>
          <p className="warn-line"><Icon name="alert" size={14} /> The text contains {hidden} invisible character{hidden > 1 ? "s" : ""}. Saving approves the text below, including those.</p>
          <div><button type="button" className="btn" onClick={() => { setTitle(removeHidden(title)); setBody(removeHidden(body)); }}>Remove them</button></div>
          <SourceText title={title} body={body} />
        </>
      )}
      {errors.length > 0 && <p className="small muted">Needs: {errors.join(", ").toLowerCase()}.</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn primary" disabled={errors.length > 0 || saving}
          onClick={async () => {
            setSaving(true);
            // Not trimmed: opening and saving an issue shouldn't change its text.
            await onSubmit({ title: title.trim(), body, blockedBy, estimate: est }, priority, repo || undefined);
            setSaving(false);
          }}>
          {saving ? "Saving…" : submitLabel}
        </button>
      </div>
      <p className="fine">Written to GitHub as you. Your own edits count as approved.</p>
    </div>
  );
}
