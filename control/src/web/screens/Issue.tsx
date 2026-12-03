import { useState } from "react";
import type { IssueContent, PlanIssue } from "../../shared/types";
import { TextDiff } from "../components/Diff";
import { Markdown, MarkdownEditor } from "../components/Markdown";
import { PlanIssuePill } from "../components/status";
import { RefineButton } from "./Proposals";
import { Card, Empty, Icon, Pill, Section, Segmented, Sheet, Untrusted, type Tone } from "../components/ui";
import { githubIssue, hiddenCount, relTime, removeHidden, shortRef, shortRepo, showHidden, tokens } from "../format";
import { go, href } from "../router";
import { actions, approvalOf, isClosed, queueById, schedulable, useStore, type Approval, type IssueQueue, type MoveTarget } from "../store";

import { headlessFor, SourceText } from "./Plans";

const APPROVAL: Record<Approval, [Tone, string]> = {
  draft: ["neutral", "Not approved"], approved: ["ok", "Approved"], changed: ["warn", "Changed since approval"],
};

export function ApprovalPill({ issue }: { issue: PlanIssue }) {
  const [tone, label] = APPROVAL[approvalOf(issue)];
  return <Pill tone={tone}>{label}</Pill>;
}

export const actorLabel = (by: string) => (by === "you" ? "you" : by.startsWith("agent:") ? `agent ${by.slice(6)}` : by.replace("github:", "@"));

/** What the issue's own buttons can't do while its run is starting, going or waiting for you. */
const active = (i: PlanIssue) => ["running", "blocked"].includes(i.state);

export function IssueDetail({ planId, issueRef }: { planId: string; issueRef: string }) {
  const queue = useStore((s) => queueById(s, planId));
  const issue = queue?.issues.find((i) => i.ref === issueRef);
  const [view, setView] = useState<"changes" | "current">("changes");
  // The version the form was opened with. The page keeps refreshing behind it,
  // and saving must not cover an edit that came in since.
  const [editing, setEditing] = useState<{ hash?: string }>();
  const [starting, setStarting] = useState(false);
  const [sheet, setSheet] = useState<"done" | "delete" | "move" | "remove">();
  if (!queue || !issue) return <div className="screen"><Empty>Issue not found.</Empty></div>;

  const standalone = queue.kind === "standalone";
  const approval = approvalOf(issue);
  const sched = schedulable(issue);
  const a = issue.approved?.content;
  const editedByAgent = !!issue.lastEdit && issue.lastEdit.by !== "you";
  const back = standalone ? href({ name: "plans" }) : href({ name: "plan", id: queue.id });
  const finished = issue.state === "review" && issue.result === "done";
  const runIt = async () => {
    setStarting(true);
    const id = await actions.runIssue(queue.id, issue.ref);
    setStarting(false);
    if (id) go({ name: "run", id });
  };

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={back}><Icon name="back" size={16} /> {standalone ? "Plans" : queue.title}</a>
        <h1 className="run-title">{showHidden(issue.title)}</h1>
        <div className="row gap-s wrap">
          <a className="mono small" href={githubIssue(issue.repo, issue.number)} target="_blank" rel="noreferrer">
            {shortRepo(issue.repo)}#{issue.number} <Icon name="external" size={12} />
          </a>
          {standalone && <Pill tone="neutral">standalone</Pill>}
          {!(issue.state === "unapproved" && approval !== "approved") && <PlanIssuePill issue={issue} paused={queue.scheduler === "paused"} />}<ApprovalPill issue={issue} /><span className="prio">{issue.priority}</span>
        </div>
        <p className="muted tiny">
          Created by {actorLabel(issue.origin.by)} {relTime(issue.origin.at)}
          {issue.lastEdit && <> · edited by {actorLabel(issue.lastEdit.by)}{issue.lastEdit.runId && ` (run ${issue.lastEdit.runId})`} {relTime(issue.lastEdit.at)}</>}
          {issue.approved && <> · approved {relTime(issue.approved.at)}</>}
        </p>
      </header>

      {finished && (
        <Card className="outcome ok">
          <p className="small"><Icon name="check" size={14} /> Its run finished without a pull request. Check what it did{issue.runId && <> in <a href={href({ name: "run", id: issue.runId })}>run {issue.runId}</a></>}, then mark it as done. Nothing closes the issue for you.</p>
          <div className="actions">
            <button className="btn" disabled={starting} onClick={runIt}><Icon name="play" size={15} /> Run again</button>
            <button className="btn primary" onClick={() => setSheet("done")}><Icon name="check" size={15} /> Mark as done…</button>
          </div>
        </Card>
      )}
      {approval === "changed" && a && !editing && (
        <Card className="outcome warn">
          <p className="small"><Icon name="alert" size={14} /> Changed on GitHub since you approved it{issue.lastEdit && <>, by <strong>{actorLabel(issue.lastEdit.by)}</strong>{issue.lastEdit.runId && <> in <a href={href({ name: "run", id: issue.lastEdit.runId })}>run {issue.lastEdit.runId}</a></>}</>}. Runs keep using the approved version until you decide.</p>
          <div className="actions">
            <button className="btn" onClick={() => actions.revertIssue(queue.id, issue.ref, issue.hash)}>Revert on GitHub</button>
            <button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button>
            <button className="btn primary" onClick={() => actions.approveIssue(queue.id, issue.ref, issue.hash)}><Icon name="check" size={15} /> Approve changes</button>
          </div>
        </Card>
      )}
      {approval === "draft" && !editing && (
        <Card className="callout">
          <p className="small">Not approved yet, so nothing runs it. Check it reads right, then approve this version.</p>
          <Readiness issue={issue} />
          <div className="actions">
            <button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button>
            <button className="btn primary" onClick={() => actions.approveIssue(queue.id, issue.ref, issue.hash)}><Icon name="check" size={15} /> Approve</button>
          </div>
        </Card>
      )}

      {editing ? (
        <IssueForm plan={queue} initial={issue} self={issue.ref} submitLabel="Save to GitHub and approve"
          onCancel={() => setEditing(undefined)}
          onSubmit={async (c, prio) => {
            // If it fails, keep the form and what was typed.
            if (await actions.editIssue(queue.id, issue.ref, c, prio, editing.hash)) setEditing(undefined);
          }} />
      ) : (
        <>
          {approval === "changed" && a && (
            <Segmented label="View" value={view} onChange={setView}
              options={[{ value: "changes", label: "Changes" }, { value: "current", label: "Current version" }]} />
          )}
          {approval === "changed" && a && view === "changes" ? (
            <ChangesView approved={a} current={issue} queue={queue} />
          ) : (
            <ContentView issue={issue} queue={queue} untrusted={editedByAgent && approval !== "approved"} source={approval !== "approved"} />
          )}
          {approval !== "draft" && approval !== "changed" && (
            <div className="actions"><button className="btn" onClick={() => setEditing({ hash: issue.hash })}>Edit…</button></div>
          )}
        </>
      )}

      <Section title="Run">
        <Card>
          {queue.workbench
            ? <p className="small">Runs in workbench <a href={href({ name: "workbench", wb: queue.workbench, tab: "overview" })}>{queue.workbench}</a>{standalone ? ", with that workbench's setup," : ""} with the <strong>approved</strong> version of this issue{issue.recommended ? ", plus this issue's setup additions for that run only" : ""}.</p>
            : <p className="small warn-text">This plan has no headless workbench. Link or create one in <a href={href({ name: "plan-settings", id: queue.id })}>plan settings</a>.</p>}
          {standalone && queue.standalone?.note && <p className="small warn-text">{queue.standalone.note}</p>}
          <p className="small muted">
            Scheduler: {standalone && queue.scheduler === "paused" ? "on hold, so it won't start it." : sched.ok ? "will pick it up when its turn comes, a run slot is free and usage allows." : `won't start it: ${(sched.why ?? "").replace(/\.$/, "")}.`}
          </p>
          <div className="actions">
            <button className="btn primary" disabled={starting || !queue.workbench || !issue.approved || active(issue) || isClosed(issue)} onClick={runIt}>
              <Icon name="play" size={15} /> Run now
            </button>
            {issue.approved && !isClosed(issue) && <RefineButton refTo={issue.ref} label={shortRef(issue.ref)} />}
            {standalone && !isClosed(issue) && (queue.scheduler === "running"
              ? <button className="btn" onClick={() => actions.setScheduler(queue.id, "paused")}><Icon name="pause" size={15} /> Hold</button>
              : <button className="btn" onClick={() => actions.setScheduler(queue.id, "running")}><Icon name="play" size={15} /> Queue again</button>)}
          </div>
          {issue.runId && <p className="tiny muted">Last run: <a href={href({ name: "run", id: issue.runId })}>{issue.runId}</a>{issue.pr && <> · <a href={issue.pr} target="_blank" rel="noreferrer">PR</a></>}{issue.actual !== undefined && <> · {tokens(issue.actual)} output tokens</>}</p>}
        </Card>
      </Section>

      <Section title="Finish or move">
        <Card>
          {active(issue) && <p className="small muted">Its run hasn't ended. Answer or stop it first.</p>}
          <div className="actions wrap">
            {!isClosed(issue) && !finished && (
              <button className="btn" disabled={active(issue)} onClick={() => setSheet("done")}><Icon name="check" size={15} /> Mark as done…</button>
            )}
            {!isClosed(issue) && <button className="btn" disabled={active(issue)} onClick={() => setSheet("move")}>Move…</button>}
            <button className="btn" disabled={active(issue)} onClick={() => setSheet("remove")}>{standalone ? "Take out…" : "Remove from plan…"}</button>
            {!isClosed(issue) && <button className="btn danger" disabled={active(issue)} onClick={() => setSheet("delete")}>Delete…</button>}
          </div>
          <p className="fine">Mark as done and Delete close the issue on GitHub as you. Move and remove don't change the issue itself.</p>
        </Card>
      </Section>

      <Sheet open={sheet === "done" || sheet === "delete"} title={sheet === "done" ? "Mark as done?" : "Delete this issue?"} onClose={() => setSheet(undefined)}>
        {(sheet === "done" || sheet === "delete") && <CloseForm queue={queue} issue={issue} reason={sheet === "done" ? "completed" : "not_planned"}
          onCancel={() => setSheet(undefined)} onClosed={() => { setSheet(undefined); if (sheet === "delete") go(standalone ? { name: "plans" } : { name: "plan", id: queue.id }); }} />}
      </Sheet>
      <Sheet open={sheet === "move"} title="Move this issue" onClose={() => setSheet(undefined)}>
        {sheet === "move" && <MoveForm queue={queue} issue={issue} onCancel={() => setSheet(undefined)} />}
      </Sheet>
      <Sheet open={sheet === "remove"} title={standalone ? "Take it out of the queue?" : "Remove from the plan?"} onClose={() => setSheet(undefined)}>
        {sheet === "remove" && <RemoveForm queue={queue} issue={issue} onCancel={() => setSheet(undefined)} />}
      </Sheet>
    </div>
  );
}

/** Issues in the same plan that depend on this one. */
function dependents(queue: IssueQueue, ref: string): PlanIssue[] {
  return queue.issues.filter((i) => !isClosed(i) && i.blockedBy.includes(ref));
}

/** Mark as done, or delete (close as not planned): asks first, and says what it means for the issues that depend on it. */
export function CloseForm({ queue, issue, reason, onCancel, onClosed }: {
  queue: IssueQueue; issue: PlanIssue; reason: "completed" | "not_planned"; onCancel: () => void; onClosed: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const deps = dependents(queue, issue.ref);
  const done = reason === "completed";
  return (
    <div className="form">
      <p className="small">
        {done
          ? <>Closes <span className="mono">{shortRepo(issue.repo)}#{issue.number}</span> on GitHub as completed, as you. That's what makes it count as done.</>
          : <>Closes <span className="mono">{shortRepo(issue.repo)}#{issue.number}</span> on GitHub as not planned, as you, and takes it out of {queue.kind === "plan" ? queue.title : "the standalone queue"}. It can be reopened on GitHub.</>}
      </p>
      {deps.length > 0 && (
        <p className="small">
          {done
            ? <>These depend on it. Any that have no other open dependency can start{queue.scheduler === "running" ? "" : " once the plan runs"}: </>
            : <>These depend on it, and will keep waiting until you remove the dependency: </>}
          {deps.map((d) => <span key={d.ref} className="mono">{shortRef(d.ref)} </span>)}
        </p>
      )}
      {issue.pr && <p className="small warn-text">It has a pull request. Closing the issue doesn't merge or close the <a href={issue.pr} target="_blank" rel="noreferrer">PR</a>.</p>}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className={`btn ${done ? "primary" : "danger"}`} disabled={busy} onClick={async () => {
          setBusy(true);
          const ok = await actions.closeIssue(queue.id, issue.ref, reason, issue.hash);
          setBusy(false);
          if (ok) onClosed();
        }}>{busy ? "Closing…" : done ? "Mark as done" : "Delete"}</button>
      </div>
    </div>
  );
}

function MoveForm({ queue, issue, onCancel }: { queue: IssueQueue; issue: PlanIssue; onCancel: () => void }) {
  const plans = useStore((s) => s.plans);
  const workbenches = useStore((s) => s.workbenches);
  const targets = plans.filter((p) => p.id !== queue.id && (p.recommended?.grants ?? []).some((g) => g.repo.toLowerCase() === issue.repo.toLowerCase()));
  const benches = queue.kind === "standalone" ? [] : headlessFor(workbenches, issue.repo);
  const options = [...targets.map((p) => ({ value: `plan:${p.id}`, label: `Plan: ${p.title}` })),
    ...benches.map((w) => ({ value: `wb:${w}`, label: `On its own, in workbench ${w}` }))];
  const [to, setTo] = useState(options[0]?.value ?? "");
  const [priority, setPriority] = useState<PlanIssue["priority"]>(issue.priority);
  const [busy, setBusy] = useState(false);
  const approved = approvalOf(issue) === "approved";
  if (!options.length) {
    return (
      <div className="form">
        <p className="small">There's nowhere to move it: no other plan has {issue.repo} in its setup, and {queue.kind === "standalone" ? "it is already standalone" : "no headless workbench can reach it"}.</p>
        <div className="actions"><button className="btn" onClick={onCancel}>Close</button></div>
      </div>
    );
  }
  return (
    <div className="form">
      <label className="field"><span>Move to</span>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select></label>
      <div className="field"><span>Priority</span>
        <Segmented label="Priority" value={priority} onChange={setPriority}
          options={[{ value: "P0", label: "P0" }, { value: "P1", label: "P1" }, { value: "P2", label: "P2" }]} /></div>
      <p className="fine">
        {approved ? "It stays approved: the version you approved is the one on GitHub." : "It isn't approved as it is now, so it arrives unapproved: approve it in its new place."}
        {" "}Its dependencies on GitHub stay. {to.startsWith("wb:") ? "A standalone issue is queued at once." : "It takes the other plan's place in the queue by priority."}
      </p>
      <div className="actions">
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={!to || busy} onClick={async () => {
          setBusy(true);
          const target: MoveTarget = to.startsWith("plan:") ? { plan: to.slice(5), priority } : { workbench: to.slice(3), priority };
          const id = await actions.moveIssue(queue.id, issue.ref, target, issue.hash);
          setBusy(false);
          if (id) go({ name: "issue", plan: id, ref: issue.ref });
        }}>{busy ? "Moving…" : "Move"}</button>
      </div>
    </div>
  );
}

function RemoveForm({ queue, issue, onCancel }: { queue: IssueQueue; issue: PlanIssue; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const standalone = queue.kind === "standalone";
  return (
    <div className="form">
      <p className="small">
        {standalone
          ? <>Take {shortRepo(issue.repo)}#{issue.number} out of the standalone queue? It goes back to Unplanned, and its approval here is cleared.</>
          : <>Remove {shortRepo(issue.repo)}#{issue.number} from {queue.title}? This also clears its approval here.</>}
        {" "}The issue itself doesn't change on GitHub. If it has a pull request, the merge bot won't handle it any more.
      </p>
      <div className="actions">
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="btn danger" disabled={busy} onClick={async () => {
          setBusy(true);
          const ok = await actions.removeIssue(queue.id, issue.ref);
          setBusy(false);
          if (ok) go(standalone ? { name: "plans" } : { name: "plan", id: queue.id });
        }}>{busy ? "Removing…" : standalone ? "Take out" : "Remove"}</button>
      </div>
    </div>
  );
}

function Readiness({ issue }: { issue: PlanIssue }) {
  const checks: [boolean, string][] = [[!!issue.body.trim(), "Description"]];
  return (
    <ul className="readiness small">
      {checks.map(([ok, label]) => <li key={label} className={ok ? "ok" : "missing"}><Icon name={ok ? "check" : "x"} size={13} /> {label}</li>)}
    </ul>
  );
}

function deps(refs: string[], queue: { issues: PlanIssue[] }) {
  if (!refs.length) return <span className="muted">none</span>;
  return refs.map((r) => <span key={r} className={`dep${queue.issues.find((x) => x.ref === r)?.state === "done" ? " met" : ""}`}>{shortRef(r)}</span>);
}

/** Formatting can hide parts of the text, so what isn't approved yet starts as source. */
function ContentView({ issue, queue, untrusted, source }: { issue: PlanIssue; queue: { issues: PlanIssue[] }; untrusted: boolean; source: boolean }) {
  const [view, setView] = useState<"source" | "formatted">(source ? "source" : "formatted");
  return (
    <Card className="issue-content">
      <Segmented label="Text" value={view} onChange={setView}
        options={[{ value: "source", label: "Source" }, { value: "formatted", label: "Formatted" }]} />
      {view === "source" ? <SourceText title={issue.title} body={issue.body} /> : untrusted ? <Untrusted md label="Description (edited by an agent)">{issue.body}</Untrusted> : <Markdown source={issue.body} />}
      <div className="row gap-s wrap small"><span className="muted">After</span>{deps(issue.blockedBy, queue)}</div>
    </Card>
  );
}

function ChangesView({ approved, current, queue }: { approved: IssueContent; current: PlanIssue; queue: { issues: PlanIssue[] } }) {
  const rows: { label: string; changed: boolean; node: React.ReactNode }[] = [
    { label: "Title", changed: approved.title !== current.title, node: <TextDiff before={approved.title} after={current.title} /> },
    { label: "Description", changed: approved.body !== current.body,
      node: <div className="diff-source"><TextDiff before={approved.body} after={current.body} /></div> },
    { label: "Depends on", changed: JSON.stringify([...approved.blockedBy].sort()) !== JSON.stringify([...current.blockedBy].sort()),
      node: <div className="row gap-s wrap small"><del className="row gap-s">{deps(approved.blockedBy, queue)}</del> → {deps(current.blockedBy, queue)}</div> },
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

/**
 * Edit or create an issue. Dependencies are picked from the plan; cycles are
 * refused. A standalone issue's queue holds only itself, so it can keep or
 * drop the dependencies it has, but not add new ones.
 */
export function IssueForm({ plan, initial, self, submitLabel, onSubmit, onCancel, repoPicker }: {
  plan: { issues: PlanIssue[] }; initial?: Partial<PlanIssue>; self?: string; submitLabel: string;
  onSubmit: (c: IssueContent, priority: PlanIssue["priority"], repo?: string) => Promise<void>; onCancel: () => void;
  repoPicker?: string[];
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [blockedBy, setBlockedBy] = useState<string[]>(initial?.blockedBy ?? []);
  const [priority, setPriority] = useState<PlanIssue["priority"]>(initial?.priority ?? "P1");
  const [repo, setRepo] = useState(repoPicker?.[0] ?? "");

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
  const errors = [!title.trim() && "Title"].filter(Boolean) as string[];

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
      <p className="tiny muted">In a plan, priority is a field on the GitHub Project. Dependencies are GitHub “blocked by” links.</p>
      <div className="field">
        <span>Depends on</span>
        <div className="chips">
          {candidates.length === 0 && <span className="muted small">none</span>}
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
            await onSubmit({ title: title.trim(), body, blockedBy }, priority, repo || undefined);
            setSaving(false);
          }}>
          {saving ? "Saving…" : submitLabel}
        </button>
      </div>
      <p className="fine">Written to GitHub as you. Your own edits count as approved.</p>
    </div>
  );
}
