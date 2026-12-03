import { useEffect, useMemo, useState } from "react";
import type { AgentRequest, Credential, Run, WorkbenchSpec } from "../../shared/types";
import { QuestionCard } from "../components/QuestionCard";
import type { ProposalView } from "../../server/planner";
import { TextDiff } from "../components/Diff";
import { Markdown, MarkdownEditor } from "../components/Markdown";
import { SetupEditor } from "../components/SetupEditor";
import { RunPill } from "../components/status";
import { Card, Empty, Icon, KeyVal, Pill, Section, Segmented, Sheet, Untrusted } from "../components/ui";
import { hiddenCount, narrowings, relTime, removeHidden, shortRepo, showHidden } from "../format";
import { summary as grantSummary } from "../grants";
import {
  addIssue, answersFeedback, askedLogOnly, MAX_FEEDBACK, buildAccept, buildAcceptEdits, refineDraft, refineIgnored, refineProblems, type EditDraft, type NewDraft, type RefineDraft, changedFields, isWildcard, checklist, diffRevisions, draftFromProposal, dropIssue, FIELD_LABEL, groupByPhase, mergeIssue,
  PRIORITIES, previousRevision, problems, resetField, setNeededHost, proposedSetup, slug, specOfProposal, type Draft, type DraftIssue,
  type Priority,
} from "../proposal";
import { go, href } from "../router";
import { actions, isLive, useStore } from "../store";
import { RunLog } from "./RunDetail";
import { specOf } from "./PlanEdit";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The choices sent with Create plan, kept in this browser until the plan
 * exists. The server only finishes an interrupted create with the same
 * choices, so the page restores them. Credential values are never kept.
 */
const savedKey = (id: string) => `wb-proposal-accept:${id}`;
function saveChoices(id: string, d: Draft): void {
  const credentials = Object.fromEntries(Object.entries(d.credentials).map(([n, c]) => [n, { ...c, value: "" }]));
  try { localStorage.setItem(savedKey(id), JSON.stringify({ ...d, credentials })); } catch { /* storage off: retry by hand */ }
}
function savedChoices(id: string): Draft | undefined {
  try {
    const raw = localStorage.getItem(savedKey(id));
    return raw ? (JSON.parse(raw) as Draft) : undefined;
  } catch { return undefined; }
}
function forgetChoices(id: string): void {
  try { localStorage.removeItem(savedKey(id)); } catch { /* nothing kept */ }
}

/** A proposal's list entry: used in the Plans list and the Inbox. */
export function ProposalCard({ p }: { p: ProposalView }) {
  return (
    <Card href={href({ name: "proposal", id: p.id })} className="callout">
      <div className="row between gap-s">
        <strong>{showHidden(p.content.title)}</strong>
        <Pill tone="accent">revision {p.revision}</Pill>
      </div>
      <span className="small muted">
        {p.target
          ? <>Changes to {p.target.ref} from the planner · {plural(p.content.issues.length, "issue")} · {relTime(p.ts)}. Review them, change what you like, then apply them.</>
          : <>Plan proposal from the planner · {plural(p.content.issues.length, "issue")} · {relTime(p.ts)}. Review it, change what you like, then create the plan.</>}
      </span>
    </Card>
  );
}

// --- Ask the planner ------------------------------------------------------------

export function AskPlanner({ run: runId }: { run?: string }) {
  const run = useStore((s) => s.runs.find((r) => r.id === runId));
  if (runId) return run ? <PlannerRun run={run} /> : <div className="screen"><Empty>Run {runId} not found.</Empty></div>;
  return <BriefForm />;
}

function BriefForm() {
  const repos = useStore((s) => s.repos.filter((m) => !m.excluded));
  const planner = useStore((s) => s.planner);
  const [brief, setBrief] = useState("");
  const [picked, setPicked] = useState<string[]>(() => planner.repos.filter((r) => repos.some((m) => m.repo === r)));
  const [busy, setBusy] = useState(false);
  const ok = brief.trim().length > 0 && picked.length > 0;
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "new-plan" })}><Icon name="back" size={16} /> New plan</a>
        <h1>Ask the planner</h1>
        <p className="muted small">Describe what you want. The planner reads the repositories you pick (read-only) and proposes a plan. Nothing is created until you accept it.</p>
      </header>
      <div className="form">
        <div className="field"><span>Brief</span>
          <MarkdownEditor value={brief} onChange={setBrief} label="Brief" rows={8} />
          <small className="muted">What you want, what matters, what to leave alone. Don't include secrets.</small></div>
        <fieldset className="field">
          <span>Repositories to read</span>
          <ul className="repos">
            {repos.map((m) => (
              <li key={m.repo} className={`repo-row${picked.includes(m.repo) ? " on" : ""}`}>
                <label className="repo-head">
                  <input type="checkbox" checked={picked.includes(m.repo)}
                    onChange={(e) => setPicked((p) => (e.target.checked ? [...p, m.repo] : p.filter((x) => x !== m.repo)))} />
                  <div className="grow">
                    <span className="mono repo-name">{shortRepo(m.repo)}</span>
                    <div className="tiny muted">{m.description}</div>
                  </div>
                </label>
              </li>
            ))}
            {repos.length === 0 && <li className="muted small">No repositories: the GitHub App isn't installed on any yet.</li>}
          </ul>
        </fieldset>
        <p className="fine">The planner workbench can only read these. Questions it asks show up in your Inbox.</p>
        <div className="actions">
          <a className="btn" href={href({ name: "new-plan" })}>Cancel</a>
          <button className="btn primary" disabled={!ok || busy} onClick={async () => {
            setBusy(true);
            const id = await actions.startPlanner(brief.trim(), picked);
            setBusy(false);
            if (id) go({ name: "ask-planner", run: id });
          }}>{busy ? "Starting…" : "Start the planner"}</button>
        </div>
      </div>
    </div>
  );
}

function PlannerRun({ run }: { run: Run }) {
  const proposal = useStore((s) => s.proposals.find((p) => p.run === run.id));
  const questions = useStore((s) => s.requests.filter((r): r is Extract<AgentRequest, { kind: "question" }> =>
    r.state === "pending" && r.runId === run.id && r.kind === "question"));
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <div className="row between gap-s wrap">
          <h1 className="run-title">The planner</h1>
          <RunPill status={run.status} />
        </div>
        <p className="muted small">Run {run.id} · started {relTime(run.started)} · <a href={href({ name: "run", id: run.id })}>run details</a></p>
      </header>
      {run.prompt && <Section title="Brief"><Markdown source={run.prompt} /></Section>}
      {questions.length > 0 && (
        <Section title="The planner asks you" count={questions.length}>
          {questions.map((r) => <QuestionCard key={r.id} r={r} />)}
          <p className="fine">It goes on planning once every question is answered or dismissed. They're in your Inbox too.</p>
        </Section>
      )}
      {proposal && <ProposalCard p={proposal} />}
      {!proposal && run.status === "done" && <p className="small muted">The run ended without a proposal.</p>}
      {run.status === "failed" && run.detail && <p className="small error">{run.detail}</p>}
      <RunLog id={run.id} status={run.status} />
    </div>
  );
}

// --- Review ---------------------------------------------------------------------

export function ProposalReview({ id }: { id: string }) {
  const p = useStore((s) => s.proposals.find((x) => x.id === id));
  const newer = useStore((s) => {
    if (s.proposals.some((x) => x.id === id)) return undefined;
    const run = Object.values(s.proposalHistory).find((h) => h.some((x) => x.id === id))?.[0]?.run;
    return s.proposals.find((x) => x.run === run);
  });
  if (!p) {
    return (
      <div className="screen">
        <header className="screen-head"><a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a></header>
        {newer
          ? <Card className="callout" href={href({ name: "proposal", id: newer.id })}><strong>The planner revised this proposal</strong><span className="small muted">Open revision {newer.revision}.</span></Card>
          : <Empty>Proposal not found.</Empty>}
      </div>
    );
  }
  return p.target ? <RefineReview p={p} /> : <Review p={p} />;
}

function Review({ p }: { p: ProposalView }) {
  const managed = useStore((s) => s.repos);
  const stored = useStore((s) => s.credentials.map((c) => c.name));
  const wbs = useStore((s) => s.workbenches);
  const history = useStore((s) => s.proposalHistory);
  const projects = useStore((s) => (s.live ? (s.projects ?? []).map((x) => ({ id: x.id, title: x.title })) : []));
  const live = isLive();
  useEffect(() => { if (live) actions.loadProjects(); }, [live]);

  const repos = useMemo(() => managed.filter((m) => !m.excluded).map((m) => m.repo), [managed]);
  const [d, setD] = useState<Draft>(() => (p.accepting && savedChoices(p.id)) || draftFromProposal(p, { repos, stored }));
  const restored = useMemo(() => !!p.accepting && !!savedChoices(p.id), [p]);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const proposedSpec = useMemo(() => proposedSetup(p.content, d.hosts), [p, d.hosts]);
  const ownHosts = useMemo(() => specOfProposal(p.content).hosts, [p]);
  const free = wbs.filter((w) => w.mode === "headless" && !w.plan && w.role !== "planner").map((w) => w.name);
  const ctx = { repos, stored, workbenches: wbs.map((w) => w.name), free };
  const issues = problems(p, d, ctx);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectBusy, setRejectBusy] = useState(false);
  // An interrupted create stays open, so it can be finished with Create plan.
  const open = p.status === "draft";
  const prev = previousRevision(history, p);
  const content = p.content;

  return (
    <div className="screen proposal">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <div className="row between gap-s wrap">
          <h1>{showHidden(content.title)}</h1>
          <Pill tone={p.status === "accepted" ? "ok" : p.status === "rejected" ? "neutral" : "accent"}>
            {p.status === "draft" ? `revision ${p.revision}` : p.status}
          </Pill>
        </div>
        <p className="muted small">Plan proposal from the planner · {relTime(p.ts)} · <a href={href({ name: "run", id: p.run })}>run {p.run}</a></p>
      </header>

      {p.status === "accepted" && p.plan && <Card className="outcome ok"><a href={href({ name: "plan", id: p.plan })}>Open the plan</a></Card>}
      {p.status === "rejected" && <p className="small muted">You rejected this proposal.</p>}
      {p.accepting && (
        <p className="warn-line"><Icon name="alert" size={14} /> Creating this plan started but didn't finish. {restored
          ? "Your choices from last time are filled in again; don't change them."
          : "Make the same choices as last time; the server only finishes it with those."} Type the credential values again and press Create plan to continue.</p>
      )}

      <PlannerSays p={p} />

      {prev && <Revisions prev={prev} p={p} />}

      <Contents p={p} d={d} />

      <fieldset className="review-body" disabled={!open}>
        <Section title="Plan">
          <div className="form">
            <label className="field"><span>Title</span>
              <input value={d.title} onChange={(e) => set({ title: e.target.value })} /></label>
            <label className="field"><span>Parent issue in</span>
              <select value={d.repo} onChange={(e) => set({ repo: e.target.value })}>{repos.map((r) => <option key={r}>{r}</option>)}</select></label>
            <div className="field"><span>Description (the parent issue's body)</span>
              <MarkdownEditor value={d.body} onChange={(body) => set({ body })} label="Plan description" rows={6} />
              <small className="muted">Starts as the planner's summary; this text is yours once you edit it.</small></div>
            <div className="field">
              <span>GitHub Project</span>
              <Segmented label="Project" value={d.project.mode} onChange={(mode) => set({ project: { ...d.project, mode } })}
                options={[{ value: "new", label: "New project" }, { value: "existing", label: "Existing" }]} />
              {d.project.mode === "new"
                ? <input value={d.project.title} onChange={(e) => set({ project: { ...d.project, title: e.target.value } })} placeholder={d.title || "Project name"} aria-label="Project name" />
                : <select value={d.project.id} onChange={(e) => set({ project: { ...d.project, id: e.target.value } })} aria-label="Existing project">
                    <option value="">Pick a Project…</option>
                    {projects.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}</select>}
            </div>
          </div>
        </Section>

        <Section title="Edit the issues" count={d.issues.length} action={<button type="button" className="btn" onClick={() => set({ issues: addIssue(d.issues, d.repo) })}><Icon name="plus" size={14} /> Add</button>}>
          {groupByPhase(d.issues).map((g) => (
            <div key={g.phase || "none"} className="phase">
              <h3 className="phase-h">{g.phase ? <>{g.phase}</> : "No phase"}</h3>
              {g.issues.map((i) => (
                <IssueEditor key={i.key} issue={i} all={d.issues} repos={repos} original={content.issues.find((x) => x.key === i.key)?.body}
                  onChange={(next) => set({ issues: d.issues.map((x) => (x.key === i.key ? next : x)) })}
                  onDrop={() => set({ issues: dropIssue(d.issues, i.key) })}
                  onMerge={(into) => set({ issues: mergeIssue(d.issues, i.key, into) })} />
              ))}
              <button type="button" className="btn" onClick={() => set({ issues: addIssue(d.issues, d.repo, g.phase) })}><Icon name="plus" size={14} /> Add to {g.phase || "no phase"}</button>
            </div>
          ))}
          {d.issues.length === 0 && <Empty>No issues left. Add one, or reject the proposal.</Empty>}
          <p className="fine">Dropping an issue removes the dependencies on it. Merging adds its text to the other issue and moves what depended on it there.</p>
        </Section>

        <Section title="Edit the workbench">
          <div className="form">
            <div className="field">
              <Segmented label="Workbench" value={d.workbench.create ? "new" : "existing"} onChange={(v) => {
                if (v === "new") set({ workbench: { name: slug(d.title), create: true } });
                else set({ workbench: { name: free[0] ?? "", create: false } });
              }} options={[{ value: "new", label: "New workbench" }, { value: "existing", label: "Existing" }]} />
              {d.workbench.create
                ? <input className="mono" value={d.workbench.name} onChange={(e) => set({ workbench: { name: e.target.value.toLowerCase(), create: true } })} aria-label="Workbench name" autoCapitalize="off" />
                : <select value={d.workbench.name} onChange={(e) => set({ workbench: { name: e.target.value, create: false } })} aria-label="Existing workbench">
                    {free.map((n) => <option key={n}>{n}</option>)}</select>}
              <small className="muted">Every issue runs here, each run in a fresh container.{!d.workbench.create && " Its setup is replaced by the one below."}</small>
              {!d.workbench.create && free.length > 0 && (
                <button type="button" className="link tiny" onClick={() => set({ spec: specOf(wbs.find((w) => w.name === d.workbench.name)) })}>Start from this workbench's current setup</button>
              )}
            </div>
          </div>
          <ChangedFromPlan proposed={proposedSpec} spec={d.spec} onReset={(f) => set({ spec: resetField(proposedSpec, d.spec, f) })} />
          <SetupEditor spec={d.spec} setSpec={(f) => setD((x) => ({ ...x, spec: f(x.spec) }))} recommended={proposedSpec} />
        </Section>

        <Needs p={p} d={d} setD={setD} own={ownHosts} />

        {d.spec.logOnly && (
          <Card className="outcome bad">
            <p className="small"><Icon name="alert" size={14} /> <strong>Log-only mode is on:</strong> the workbench's gateway will allow every host and only record it. The network limits above won't apply to any run of this plan.</p>
            <label className="row gap-s small"><input type="checkbox" checked={!!d.logOnlyOk} onChange={(e) => set({ logOnlyOk: e.target.checked })} /> I want this workbench to run without network limits</label>
          </Card>
        )}
      </fieldset>

      {open && (
        <div className="review-actions">
          {issues.length > 0 && (
            <details className="problems" open={issues.length === 1}>
              <summary className="small warn-text">{plural(issues.length, "thing")} to fix before you can create the plan</summary>
              <ul className="plain tiny">{issues.map((x) => <li key={x}>{x}</li>)}</ul>
            </details>
          )}
          <div className="actions">
            {!p.accepting && <button className="btn danger" onClick={() => setRejecting(true)}>Reject</button>}
            {!p.accepting && <button className="btn" onClick={() => setAsking(true)}>Ask for changes</button>}
            <button className="btn primary" disabled={issues.length > 0 || saving} onClick={async () => {
              setSaving(true);
              saveChoices(p.id, d);
              const plan = await actions.acceptProposal(p.id, buildAccept(p, d));
              setSaving(false);
              if (plan) { forgetChoices(p.id); go({ name: "plan", id: plan }); }
            }}>{saving ? "Creating…" : "Create plan"}</button>
          </div>
          <p className="fine">Creates the Project, the parent issue and sub-issues as you, the plan with every issue approved, the hosts and credentials you chose, and the workbench.</p>
        </div>
      )}

      <FeedbackSheet open={asking} onClose={() => setAsking(false)} onSend={async (text) => {
        if (await actions.refineProposal(p.id, text)) go({ name: "ask-planner", run: p.run });
      }} />
      <Sheet open={rejecting} title="Reject this proposal?" onClose={() => setRejecting(false)}>
        <p className="small">Nothing was created, so nothing is undone. The proposal stays in the list as rejected.</p>
        <div className="actions">
          <button className="btn" onClick={() => setRejecting(false)}>Keep it</button>
          <button className="btn danger" disabled={rejectBusy} onClick={async () => {
            setRejectBusy(true);
            const ok = await actions.rejectProposal(p.id);
            setRejectBusy(false);
            if (ok) go({ name: "plans" });
          }}>{rejectBusy ? "Rejecting…" : "Reject"}</button>
        </div>
      </Sheet>
    </div>
  );
}

function ChangedFromPlan({ proposed, spec, onReset }: { proposed: WorkbenchSpec; spec: WorkbenchSpec; onReset: (f: ReturnType<typeof changedFields>[number]) => void }) {
  const fields = changedFields(proposed, spec);
  if (fields.length === 0) return <p className="small muted">The setup is as the planner proposed.</p>;
  return (
    <Card className="changed-from">
      <strong className="small">Changed from plan</strong>
      <ul className="plain">
        {fields.map((f) => (
          <li key={f} className="row between gap-s">
            <span className="small">{FIELD_LABEL[f]}</span>
            <button type="button" className="link tiny" onClick={() => onReset(f)}>Reset to the plan's</button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function IssueEditor({ issue: i, all, repos, original, onChange, onDrop, onMerge }: {
  issue: DraftIssue; all: DraftIssue[]; repos: string[];
  /** The planner's text, to tell it from the user's own edits. */
  original?: string;
  onChange: (i: DraftIssue) => void; onDrop: () => void; onMerge: (into: string) => void;
}) {
  const others = all.filter((x) => x.key !== i.key);
  const [mergeInto, setMergeInto] = useState("");
  const [editing, setEditing] = useState(false);
  const hidden = hiddenCount(i.title) + hiddenCount(i.body);
  const agents = original !== undefined && i.body === original;
  return (
    <Card className="draft-issue">
      <div className="form">
        <label className="field"><span>Title</span>
          <input value={i.title} onChange={(e) => onChange({ ...i, title: e.target.value })} /></label>
        <div className="field">
          <span className="row between gap-s">Description
            <button type="button" className="link tiny" onClick={() => setEditing(!editing)}>{editing ? "Done editing" : "Edit"}</button></span>
          {hidden > 0 && (
            <p className="warn-line"><Icon name="alert" size={14} /> Contains {hidden} invisible character{hidden > 1 ? "s" : ""}, shown as ⟨U+…⟩. Creating the plan approves them too.{" "}
              <button type="button" className="link tiny" onClick={() => onChange({ ...i, title: removeHidden(i.title), body: removeHidden(i.body) })}>Remove them</button></p>
          )}
          {editing
            ? <MarkdownEditor value={i.body} onChange={(body) => onChange({ ...i, body })} label={`Description of ${i.title || i.key}`} rows={8} />
            : !i.body.trim() ? <p className="small muted">Empty.</p>
            : hidden > 0 ? <figure className="source-text"><pre>{showHidden(i.body)}</pre></figure>
            : agents ? <Untrusted md label="Description">{i.body}</Untrusted> : <Markdown source={i.body} />}
          <small className="muted">Creating the plan approves this text as shown, and runs use exactly it.</small>
        </div>
        <div className="field"><span>Priority</span>
          <Segmented<Priority> label="Priority" value={i.priority} onChange={(priority) => onChange({ ...i, priority })}
            options={PRIORITIES.map((x) => ({ value: x, label: x }))} /></div>
        <div className="row gap-s wrap">
          <label className="field grow"><span>Repository</span>
            <select value={i.repo} onChange={(e) => onChange({ ...i, repo: e.target.value })}>
              {!repos.includes(i.repo) && <option>{i.repo}</option>}
              {repos.map((r) => <option key={r}>{r}</option>)}</select></label>
        </div>
        <details>
          <summary className="small">Depends on ({i.dependsOn.length})</summary>
          <ul className="plain deps">
            {others.length === 0 && <li className="muted small">No other issues.</li>}
            {others.map((o) => (
              <li key={o.key}><label className="row gap-s">
                <input type="checkbox" checked={i.dependsOn.includes(o.key)}
                  onChange={(e) => onChange({ ...i, dependsOn: e.target.checked ? [...i.dependsOn, o.key] : i.dependsOn.filter((k) => k !== o.key) })} />
                <span className="small">{o.title || o.key}</span></label></li>
            ))}
          </ul>
        </details>
        <div className="row gap-s wrap">
          <button type="button" className="btn danger" onClick={onDrop}>Drop</button>
          {others.length > 0 && (
            <>
              <select value={mergeInto} onChange={(e) => setMergeInto(e.target.value)} aria-label={`Merge ${i.title || i.key} into`}>
                <option value="">Merge into…</option>
                {others.map((o) => <option key={o.key} value={o.key}>{o.title || o.key}</option>)}
              </select>
              <button type="button" className="btn" disabled={!mergeInto} onClick={() => onMerge(mergeInto)}>Merge</button>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

function Needs({ p, d, setD, own }: { p: ProposalView; d: Draft; setD: (f: (d: Draft) => Draft) => void; own: string[] }) {
  const c = p.content.needs;
  const items = checklist(p.content);
  if (!c.credentials.length && !c.hosts.length && !items.length) return null;
  const tick = (id: string, on: boolean) => setD((x) => ({ ...x, ticked: on ? [...x.ticked, id] : x.ticked.filter((t) => t !== id) }));
  return (
    <Section title="What the plan needs">
      {c.credentials.map((n) => {
        const choice = d.credentials[n.name];
        return (
          <Card key={n.name} className="need">
            <div className="row between gap-s wrap"><strong className="mono">{n.name}</strong><Pill tone={n.delivery === "exposed" ? "warn" : "neutral"}>{n.delivery}</Pill></div>
            <Untrusted label="Scope it asked for">{n.scope}</Untrusted>
            <Untrusted label="Why">{n.reason}</Untrusted>
            <p className="tiny muted">Used on {n.hosts.join(", ") || "no hosts"}. {n.delivery === "injected" ? "The workbench only sees a placeholder." : "The agent can read the real value."}</p>
            {!choice ? <p className="small ok-text"><Icon name="check" size={13} /> Already stored; it's attached to the workbench.</p> : (
              <>
                <label className="field"><span>Value (write-only, never shown again)</span>
                  <input type="password" autoComplete="off" spellCheck={false} disabled={choice.later} value={choice.value}
                    onChange={(e) => setD((x) => ({ ...x, credentials: { ...x.credentials, [n.name]: { ...choice, value: e.target.value } } }))} /></label>
                <label className="row gap-s small"><input type="checkbox" checked={choice.later}
                  onChange={(e) => setD((x) => ({ ...x, credentials: { ...x.credentials, [n.name]: { value: "", later: e.target.checked } } }))} /> I'll add it later</label>
                {choice.later && <p className="tiny muted">It stays out of the workbench's setup until you store it under Access → Credentials and attach it.</p>}
              </>
            )}
          </Card>
        );
      })}

      {c.hosts.length > 0 && d.hosts.map((h, n) => (
        <Card key={n} className="need">
          {h.on && isWildcard(h.host) && <p className="warn-line"><Icon name="alert" size={14} /> Wildcard: covers every subdomain of {h.host.slice(2)}. Narrow it if you can.</p>}
          <label className="row gap-s"><input type="checkbox" checked={h.on} onChange={(e) => setD((x) => setNeededHost(x, n, { on: e.target.checked }, own))} />
            <span className="small"><strong>Allow this host</strong></span></label>
          <input className="mono" value={h.host} disabled={!h.on} aria-label={`Host (asked for ${h.proposed})`}
            onChange={(e) => setD((x) => setNeededHost(x, n, { host: e.target.value.trim().toLowerCase() }, own))} />
          {h.on && h.host !== h.proposed && <p className="tiny muted">Narrowed from {h.proposed}. <button type="button" className="link tiny" onClick={() => setD((x) => setNeededHost(x, n, { host: h.proposed }, own))}>Undo</button></p>}
          {h.on && narrowings(h.proposed).filter((x) => x !== h.proposed).length > 0 && (
            <div className="row gap-s wrap">{narrowings(h.proposed).filter((x) => x !== h.host).map((x) => (
              <button key={x} type="button" className="chip" onClick={() => setD((s) => setNeededHost(s, n, { host: x }, own))}>{x}</button>))}</div>
          )}
          <Untrusted label="Why">{h.reason}</Untrusted>
          <p className="tiny muted">Added to the network library as a rule from this plan, and to the workbench.</p>
        </Card>
      ))}

      {items.length > 0 && (
        <Card className="need">
          <strong className="small">Do these outside the workbench</strong>
          <ul className="plain checklist">
            {items.map((it) => (
              <li key={it.id}>
                <label className="row gap-s"><input type="checkbox" checked={d.ticked.includes(it.id)} onChange={(e) => tick(it.id, e.target.checked)} />
                  <span className="small">{showHidden(it.text)}</span></label>
                <div className="tiny muted need-reason">{showHidden(it.reason)}</div>
              </li>
            ))}
          </ul>
          <p className="fine">Written by the agent. They don't have to be done before the plan is created: they go into the plan's description on GitHub as a task list, to tick there when you get to them. Tick any that are already done.</p>
        </Card>
      )}
    </Section>
  );
}

function Revisions({ prev, p }: { prev: ProposalView; p: ProposalView }) {
  const changes = useMemo(() => diffRevisions(prev.content, p.content), [prev, p]);
  return (
    <Section title={`Changes since revision ${prev.revision}`} count={changes.length}>
      {changes.length === 0 && <p className="small muted">Nothing changed.</p>}
      <ul className="plain revisions">
        {changes.map((c, n) => (
          <li key={n}>
            <div className="small"><Pill tone={c.kind === "added" ? "ok" : c.kind === "removed" ? "danger" : "info"}>{c.kind}</Pill> {showHidden(c.label)}</div>
            {c.kind === "changed" ? <TextDiff before={c.before ?? ""} after={c.after ?? ""} />
              : <p className="diff-text">{c.kind === "added" ? <ins>{c.after}</ins> : <del>{c.before}</del>}</p>}
          </li>
        ))}
      </ul>
      <p className="fine">Compared with the revision this page saw before. Only the newest revision of a run is kept on the server.</p>
    </Section>
  );
}

function FeedbackSheet({ open, onClose, onSend }: { open: boolean; onClose: () => void; onSend: (text: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Sheet open={open} title="Ask for changes" onClose={onClose}>
      <label className="field"><span>What should change?</span>
        <textarea rows={5} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Split the settings page into two issues, and skip Sentry." /></label>
      <p className="fine">The planner revises this proposal and stores a new revision; the changes you made on this page aren't sent. Don't include secrets.</p>
      <div className="actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!text.trim() || busy} onClick={async () => {
          setBusy(true);
          await onSend(text.trim());
          setBusy(false);
          onClose();
        }}>{busy ? "Sending…" : "Send to the planner"}</button>
      </div>
    </Sheet>
  );
}

/**
 * Everything Create plan would set up, as the page stands now, in one place.
 * Nothing in it exists until then: the proposal is only data.
 */
function Contents({ p, d }: { p: ProposalView; d: Draft }) {
  const stored = useStore((s) => s.credentials);
  const known = new Map<string, Credential>(stored.map((c) => [c.name, c]));
  const needed = new Map(p.content.needs.credentials.map((c) => [c.name, c]));
  const setup = d.spec;
  const hosts = setup.hosts;
  const vars = setup.variables ?? [];
  const extra = d.hosts.filter((h) => h.on && !hosts.includes(h.host)).map((h) => h.host);
  return (
    <Section title="What Create plan sets up">
      <Card className="contents">
        <p className="small"><Icon name="check" size={14} /> <strong>Nothing here is active yet.</strong> The proposal is only data until you press Create plan; then exactly what's listed below is created, as it stands on this page.</p>
        {askedLogOnly(p.content) && <p className="warn-line"><Icon name="alert" size={14} /> The planner asked to turn the network limits off. That was ignored: only you can turn them off.</p>}

        <h3 className="phase-h">Issues ({d.issues.length}), approved as shown</h3>
        <ol className="plain small">
          {d.issues.map((i) => (
            <li key={i.key}><span className="prio">{i.priority}</span> {showHidden(i.title) || <em>no title</em>} <span className="muted mono tiny">{shortRepo(i.repo)}{i.dependsOn.length > 0 && ` · after ${i.dependsOn.join(", ")}`}</span></li>
          ))}
        </ol>

        <h3 className="phase-h">Workbench {d.workbench.name || "(no name)"}{d.workbench.create ? " (new)" : " (existing: its setup is replaced)"}</h3>
        <div className="small">
          <KeyVal items={[
          ["Repositories", <>{setup.grants.length ? setup.grants.map((g) => <div key={g.repo}><span className="mono">{g.repo}</span> <span className="muted">{grantSummary(g)}</span></div>) : <span className="muted">none</span>}</>],
          ["Network", <>{setup.logOnly
              ? <span className="error"><strong>Limits off</strong> (log-only): every host is allowed.</span>
              : <span>Limits on. Allowed besides the base hosts:</span>}
            {[...hosts, ...extra].length === 0 ? <div className="muted">no other hosts</div> : [...hosts, ...extra].map((h) => (
              <div key={h} className="mono">{h}{isWildcard(h) && <span className="warn-text"> (wildcard)</span>}</div>
            ))}</>],
          ["Credentials", <>{setup.credentials.length === 0 && <span className="muted">none</span>}
            {setup.credentials.map((c) => {
              const choice = d.credentials[c.name];
              const meta = known.get(c.name) ?? needed.get(c.name);
              const state = choice ? (choice.later ? "left out until you add it" : choice.value ? "new, with the value you typed" : "new: needs a value") : known.has(c.name) ? "stored already" : "not stored";
              return (
                <div key={c.name}>
                  <span className="mono">{c.name}</span> as <span className="mono">{c.envVar}</span> <span className="muted">· {state}</span>
                  {meta && <span className={meta.delivery === "exposed" ? "warn-text" : "muted"}> · {meta.delivery === "exposed" ? "the agent can read the real value" : "injected: the agent only sees a placeholder"}</span>}
                </div>
              );
            })}</>],
          ["Variables", <>{vars.length === 0 && <span className="muted">none</span>}
            {vars.map((v) => <div key={v.name} className="mono">{v.name}=<span className="break">{showHidden(v.value)}</span></div>)}
            {vars.length > 0 && <div className="tiny muted">Plain values: the agent can read them. They're as the planner proposed unless you changed them below.</div>}</>],
          ]} />
        </div>
        {(p.content.needs.manual.length + p.content.needs.outside.length) > 0 && (
          <p className="small muted">{p.content.needs.manual.length + p.content.needs.outside.length} step{p.content.needs.manual.length + p.content.needs.outside.length > 1 ? "s" : ""} to do outside the workbench yourself, listed in the plan's description; they aren't done for you.</p>
        )}
      </Card>
    </Section>
  );
}

function PlannerSays({ p }: { p: ProposalView }) {
  const content = p.content;
  return (
    <Section title="What the planner says">
      <Untrusted label="Summary">{content.summary}</Untrusted>
      {content.risks.length > 0 && <Untrusted label="Risks">{content.risks.map((r) => `• ${r}`).join("\n")}</Untrusted>}
      {content.questions.length > 0 && (p.status === "draft" && !p.accepting
        ? <OpenQuestions p={p} />
        : <Untrusted label="Open questions">{content.questions.map((r) => `• ${r}`).join("\n")}</Untrusted>)}
      <p className="fine">Written by the agent from what it read in your repositories. It can't give access to anything: only what you tick, type and {p.target ? "apply" : "create"} below does.</p>
    </Section>
  );
}

/** The proposal's open questions, each with a box for your answer. Answers go back as feedback for a new revision. */
function OpenQuestions({ p }: { p: ProposalView }) {
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const text = answersFeedback(p.content.questions, answers);
  const tooLong = text.length > MAX_FEEDBACK;
  return (
    <div className="form">
      <strong className="small">Open questions</strong>
      {p.content.questions.map((q, n) => (
        <div key={n} className="field">
          <Untrusted label={`Question ${n + 1}`}>{q}</Untrusted>
          <textarea rows={2} aria-label={`Your answer to question ${n + 1}`} value={answers[n] ?? ""}
            placeholder="Your answer (optional)" onChange={(e) => setAnswers((a) => ({ ...a, [n]: e.target.value }))} />
        </div>
      ))}
      {tooLong && <small className="warn-text">The answers are too long to send at once ({text.length} of {MAX_FEEDBACK} characters). Shorten them.</small>}
      <div className="actions">
        <button className="btn" disabled={!text || tooLong || busy} onClick={async () => {
          setBusy(true);
          const ok = await actions.refineProposal(p.id, text);
          setBusy(false);
          if (ok) go({ name: "ask-planner", run: p.run });
        }}>{busy ? "Sending…" : "Send answers to the planner"}</button>
      </div>
      <p className="fine">The planner revises the proposal with your answers and stores a new revision; changes you made on this page aren't sent. Don't include secrets.</p>
    </div>
  );
}

// --- Review a refinement ----------------------------------------------------------

/**
 * Changes to an existing plan or issue: edits shown as a diff against the
 * approved version the planner was shown, and new issues. Applying them saves
 * each edit to GitHub as you and approves exactly that version.
 */
function RefineReview({ p }: { p: ProposalView }) {
  const [d, setD] = useState<RefineDraft>(() => refineDraft(p)!);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectBusy, setRejectBusy] = useState(false);
  const history = useStore((s) => s.proposalHistory);
  const prev = previousRevision(history, p);
  const ignored = refineIgnored(p);
  const issues = refineProblems(d);
  const open = p.status === "draft";
  const target = p.target!;
  const setEdit = (e: EditDraft) => setD((x) => ({ ...x, edits: x.edits.map((y) => (y.ref === e.ref ? e : y)) }));
  const setNew = (c: NewDraft) => setD((x) => ({ ...x, creates: x.creates.map((y) => (y.key === c.key ? c : y)) }));
  const count = d.edits.filter((e) => e.include).length + d.creates.filter((c) => c.include).length;

  return (
    <div className="screen proposal">
      <header className="screen-head">
        <a className="back" href={href({ name: "plan", id: target.plan })}><Icon name="back" size={16} /> Plan</a>
        <div className="row between gap-s wrap">
          <h1>{showHidden(p.content.title)}</h1>
          <Pill tone={p.status === "accepted" ? "ok" : p.status === "rejected" ? "neutral" : "accent"}>
            {p.status === "draft" ? `revision ${p.revision}` : p.status === "accepted" ? "applied" : p.status}
          </Pill>
        </div>
        <p className="muted small">Changes to <span className="mono">{target.ref}</span> from the planner · {relTime(p.ts)} · <a href={href({ name: "run", id: p.run })}>run {p.run}</a></p>
      </header>

      {p.status === "accepted" && <Card className="outcome ok"><a href={href({ name: "plan", id: target.plan })}>Open the plan</a></Card>}
      {p.status === "rejected" && <p className="small muted">You rejected these changes.</p>}
      {p.accepting && <p className="warn-line"><Icon name="alert" size={14} /> Applying these changes started but didn't finish. Make the same choices as last time and press Apply changes; finished edits are skipped.</p>}

      <PlannerSays p={p} />
      {prev && <Revisions prev={prev} p={p} />}
      {ignored.length > 0 && (
        <p className="warn-line"><Icon name="alert" size={14} /> The planner also proposed edits to {ignored.join(", ")}, which it wasn't shown. They're left out.</p>
      )}

      <fieldset className="review-body" disabled={!open}>
        <Section title="Edits to existing issues" count={d.edits.length}>
          {d.edits.length === 0 && <p className="small muted">None.</p>}
          {d.edits.map((e) => <EditCard key={e.ref} e={e} onChange={setEdit} />)}
          <p className="fine">Each edit you keep is saved to GitHub as you, and that version is approved. If the issue changed on GitHub since the planner read it, nothing is applied.</p>
        </Section>
        <Section title="New issues" count={d.creates.length}>
          {d.creates.length === 0 && <p className="small muted">None.</p>}
          {d.creates.map((c) => <NewCard key={c.key} c={c} onChange={setNew} />)}
          <p className="fine">Created as you, added to the plan and approved as shown.</p>
        </Section>
      </fieldset>

      {open && (
        <div className="review-actions">
          {issues.length > 0 && (
            <details className="problems" open={issues.length === 1}>
              <summary className="small warn-text">{plural(issues.length, "thing")} to fix before you can apply the changes</summary>
              <ul className="plain tiny">{issues.map((x) => <li key={x}>{x}</li>)}</ul>
            </details>
          )}
          <div className="actions">
            {!p.accepting && <button className="btn danger" onClick={() => setRejecting(true)}>Reject</button>}
            {!p.accepting && <button className="btn" onClick={() => setAsking(true)}>Ask for changes</button>}
            <button className="btn primary" disabled={issues.length > 0 || saving} onClick={async () => {
              setSaving(true);
              const plan = await actions.acceptEdits(p.id, buildAcceptEdits(p, d));
              setSaving(false);
              if (plan) go({ name: "plan", id: plan });
            }}>{saving ? "Applying…" : `Apply ${plural(count, "change")}`}</button>
          </div>
        </div>
      )}

      <FeedbackSheet open={asking} onClose={() => setAsking(false)} onSend={async (text) => {
        if (await actions.refineProposal(p.id, text)) go({ name: "ask-planner", run: p.run });
      }} />
      <Sheet open={rejecting} title="Reject these changes?" onClose={() => setRejecting(false)}>
        <p className="small">Nothing was changed, so nothing is undone.</p>
        <div className="actions">
          <button className="btn" onClick={() => setRejecting(false)}>Keep them</button>
          <button className="btn danger" disabled={rejectBusy} onClick={async () => {
            setRejectBusy(true);
            const ok = await actions.rejectProposal(p.id);
            setRejectBusy(false);
            if (ok) go({ name: "plan", id: target.plan });
          }}>{rejectBusy ? "Rejecting…" : "Reject"}</button>
        </div>
      </Sheet>
    </div>
  );
}

function EditCard({ e, onChange }: { e: EditDraft; onChange: (e: EditDraft) => void }) {
  const [editing, setEditing] = useState(false);
  const hidden = hiddenCount(e.title) + hiddenCount(e.body);
  const depsBefore = e.base.blockedBy.join(", ") || "none";
  const depsAfter = e.blockedBy.join(", ") || "none";
  return (
    <Card className={`draft-issue${e.include ? "" : " muted"}`}>
      <label className="row gap-s"><input type="checkbox" checked={e.include} onChange={(x) => onChange({ ...e, include: x.target.checked })} />
        <span className="small"><strong>Apply this edit to <span className="mono">{e.ref}</span></strong></span></label>
      {e.include && (
        <div className="form">
          {hidden > 0 && (
            <p className="warn-line"><Icon name="alert" size={14} /> Contains {hidden} invisible character{hidden > 1 ? "s" : ""}, shown as ⟨U+…⟩. Applying approves them too.{" "}
              <button type="button" className="link tiny" onClick={() => onChange({ ...e, title: removeHidden(e.title), body: removeHidden(e.body) })}>Remove them</button></p>
          )}
          <div className="field"><span>Title</span>
            {e.title !== e.base.title ? <TextDiff before={showHidden(e.base.title)} after={showHidden(e.title)} /> : <p className="small muted">Unchanged.</p>}
            {editing && <input value={e.title} onChange={(x) => onChange({ ...e, title: x.target.value })} aria-label={`Title of ${e.ref}`} />}</div>
          <div className="field">
            <span className="row between gap-s">Description
              <button type="button" className="link tiny" onClick={() => setEditing(!editing)}>{editing ? "Done editing" : "Edit"}</button></span>
            {e.body !== e.base.body ? <TextDiff before={showHidden(e.base.body)} after={showHidden(e.body)} /> : <p className="small muted">Unchanged.</p>}
            {editing && <MarkdownEditor value={e.body} onChange={(body) => onChange({ ...e, body })} label={`Description of ${e.ref}`} rows={8} />}
            <small className="muted">Compared with the approved version the planner was shown. Applying approves the new text as shown.</small>
          </div>
          <div className="field"><span>Depends on</span>
            {depsBefore !== depsAfter ? <TextDiff before={depsBefore} after={depsAfter} /> : <p className="small muted">{depsAfter}</p>}</div>
          <div className="field"><span>Priority</span>
            <Segmented<Priority> label="Priority" value={e.priority} onChange={(priority) => onChange({ ...e, priority })}
              options={PRIORITIES.map((x) => ({ value: x, label: x }))} /></div>
        </div>
      )}
    </Card>
  );
}

function NewCard({ c, onChange }: { c: NewDraft; onChange: (c: NewDraft) => void }) {
  const [editing, setEditing] = useState(false);
  const hidden = hiddenCount(c.title) + hiddenCount(c.body);
  return (
    <Card className={`draft-issue${c.include ? "" : " muted"}`}>
      <label className="row gap-s"><input type="checkbox" checked={c.include} onChange={(x) => onChange({ ...c, include: x.target.checked })} />
        <span className="small"><strong>Create this issue</strong> in <span className="mono">{shortRepo(c.repo)}</span></span></label>
      {c.include && (
        <div className="form">
          <label className="field"><span>Title</span>
            <input value={c.title} onChange={(x) => onChange({ ...c, title: x.target.value })} /></label>
          <div className="field">
            <span className="row between gap-s">Description
              <button type="button" className="link tiny" onClick={() => setEditing(!editing)}>{editing ? "Done editing" : "Edit"}</button></span>
            {hidden > 0 && (
              <p className="warn-line"><Icon name="alert" size={14} /> Contains {hidden} invisible character{hidden > 1 ? "s" : ""}, shown as ⟨U+…⟩.{" "}
                <button type="button" className="link tiny" onClick={() => onChange({ ...c, title: removeHidden(c.title), body: removeHidden(c.body) })}>Remove them</button></p>
            )}
            {editing
              ? <MarkdownEditor value={c.body} onChange={(body) => onChange({ ...c, body })} label={`Description of ${c.title || c.key}`} rows={8} />
              : hidden > 0 ? <figure className="source-text"><pre>{showHidden(c.body)}</pre></figure>
              : <Untrusted md label="Description">{c.body}</Untrusted>}
          </div>
          {c.dependsOn.length > 0 && <p className="tiny muted">Depends on {c.dependsOn.join(", ")}.</p>}
          <div className="field"><span>Priority</span>
            <Segmented<Priority> label="Priority" value={c.priority} onChange={(priority) => onChange({ ...c, priority })}
              options={PRIORITIES.map((x) => ({ value: x, label: x }))} /></div>
        </div>
      )}
    </Card>
  );
}

/** Ask the planner to refine an existing plan (its parent issue) or one issue. */
export function RefineButton({ refTo, label }: { refTo: string; label: string }) {
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Refine with the planner</button>
      <Sheet open={open} title={`Refine ${label}`} onClose={() => setOpen(false)}>
        <label className="field"><span>What should change?</span>
          <textarea rows={5} maxLength={20000} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="e.g. Split the second issue in two, and add tests for the API." /></label>
        <p className="fine">The planner reads the approved text, its sub-issues and the repositories (read-only), then proposes edits and new issues. Nothing changes until you apply them. Don't include secrets.</p>
        <div className="actions">
          <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
          <button className="btn primary" disabled={!brief.trim() || busy} onClick={async () => {
            setBusy(true);
            const id = await actions.startRefinement(brief.trim(), refTo);
            setBusy(false);
            if (id) { setOpen(false); go({ name: "ask-planner", run: id }); }
          }}>{busy ? "Starting…" : "Start the planner"}</button>
        </div>
      </Sheet>
    </>
  );
}
