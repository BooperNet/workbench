import { useEffect, useState } from "react";
import type { Plan, Workbench, WorkbenchSpec } from "../../shared/types";
import { MarkdownEditor } from "../components/Markdown";
import { SetupEditor } from "../components/SetupEditor";
import { ClosePlanForm } from "../components/ClosePlanForm";
import { Card, Empty, Icon, Section, Segmented, Sheet } from "../components/ui";
import { shortRepo } from "../format";
import { sameSpec, summary, tokenGroups } from "../grants";
import { go, href } from "../router";
import { actions, isLive, useStore } from "../store";

const EMPTY: WorkbenchSpec = { grants: [], hosts: [], credentials: [], logOnly: false };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/, "");

/**
 * A workbench's own setup. Without access approved through requests: in a
 * plan's setup it would never expire.
 */
export function specOf(w?: Pick<Workbench, "grants" | "allow" | "credentials" | "variables" | "logOnly">): WorkbenchSpec {
  if (!w) return EMPTY;
  return {
    grants: w.grants, hosts: w.allow.filter((a) => a.addedBy !== "request").map((a) => a.host),
    credentials: w.credentials.filter((c) => c.addedBy !== "request").map(({ name, envVar }) => ({ name, envVar })),
    variables: w.variables ?? [], logOnly: w.logOnly,
  };
}

export function NewPlan() {
  const workbenches = useStore((s) => s.workbenches.filter((w) => w.mode === "headless" && !w.plan));
  const live = isLive();
  useEffect(() => { if (live) actions.loadProjects(); }, [live]);
  // Titles can repeat, so live Projects are picked by ID.
  const projects = useStore((s) => (s.live ? (s.projects ?? []).map((p) => ({ id: p.id, title: p.title }))
    : [...new Set(s.plans.map((p) => p.project))].map((title) => ({ id: title, title }))));
  const repos = useStore((s) => s.repos.filter((m) => !m.excluded).map((m) => m.repo));
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [repo, setRepo] = useState(repos[0] ?? "");
  const [projectMode, setProjectMode] = useState<"new" | "existing">("new");
  const [project, setProject] = useState("");
  const [wbMode, setWbMode] = useState<"new" | "existing">("new");
  const [wbName, setWbName] = useState("");
  const [wbExisting, setWbExisting] = useState(workbenches[0]?.name ?? "");
  const [spec, setSpecState] = useState<WorkbenchSpec>(EMPTY);
  const setSpec = (f: (s: WorkbenchSpec) => WorkbenchSpec) => setSpecState(f);
  const names = useStore((s) => s.workbenches.map((w) => w.name));

  const picked = projects.find((p) => p.id === project) ?? projects[0];
  const projectName = projectMode === "new" ? (project || title) : (picked?.title ?? "");
  const [saving, setSaving] = useState(false);
  const workbench = wbMode === "new" ? (wbName || slug(title)) : wbExisting;
  const wbError = wbMode === "new" && workbench && (!/^[a-z][a-z0-9-]{0,19}$/.test(workbench) ? "Lower-case letters, digits and dashes; max 20"
    : names.includes(workbench) ? "A workbench with this name exists" : "");
  const problems = [
    !title.trim() && "Give the plan a title",
    !repo && "Install the GitHub App on a repository first",
    !projectName && "Pick or name a Project",
    !workbench && "Name the workbench",
    wbError,
    spec.grants.length === 0 && "Give the workbench at least one repository",
  ].filter(Boolean) as string[];

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plans" })}><Icon name="back" size={16} /> Plans</a>
        <h1>New plan</h1>
        <p className="muted small">A plan is a parent issue on GitHub with sub-issues, a GitHub Project for priority and order, and the setup its runs use.</p>
        <Card href={href({ name: "ask-planner" })} className="callout">
          <strong>Ask the planner</strong>
          <span className="small muted">Describe what you want; an agent reads your repositories and proposes the issues and setup. You review and change it before anything is created.</span>
        </Card>
      </header>
      <div className="form">
        <label className="field"><span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Onboarding polish" /></label>
        <label className="field"><span>Parent issue in</span>
          <select value={repo} onChange={(e) => setRepo(e.target.value)}>{repos.map((r) => <option key={r}>{r}</option>)}</select>
          <small className="muted">Sub-issues can live in other repos too.</small></label>
        <div className="field"><span>Description</span>
          <MarkdownEditor value={body} onChange={setBody} label="Plan description" /></div>

        <div className="field">
          <span>GitHub Project</span>
          <Segmented label="Project" value={projectMode} onChange={(v) => { setProjectMode(v); setProject(""); }}
            options={[{ value: "new", label: "New project" }, { value: "existing", label: "Existing" }]} />
          {projectMode === "new"
            ? <input value={project} onChange={(e) => setProject(e.target.value)} placeholder={title || "Project name"} aria-label="Project name" />
            : <select value={picked?.id ?? ""} onChange={(e) => setProject(e.target.value)} aria-label="Existing project">
                {projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}</select>}
          <small className="muted">Holds the Priority field and the queue order.</small>
        </div>

        <div className="field">
          <span>Workbench</span>
          <Segmented label="Workbench" value={wbMode} onChange={(v) => {
            setWbMode(v);
            if (v === "existing") setSpecState(specOf(workbenches.find((w) => w.name === wbExisting)));
          }} options={[{ value: "new", label: "New workbench" }, { value: "existing", label: "Existing" }]} />
          {wbMode === "new"
            ? <input className="mono" value={wbName} onChange={(e) => setWbName(e.target.value.toLowerCase())} placeholder={slug(title) || "workbench name"} aria-label="Workbench name" autoCapitalize="off" />
            : <select value={wbExisting} onChange={(e) => { setWbExisting(e.target.value); setSpecState(specOf(workbenches.find((w) => w.name === e.target.value))); }} aria-label="Existing workbench">
                {workbenches.map((w) => <option key={w.name}>{w.name}</option>)}</select>}
          {wbError && <small className="error">{wbError}</small>}
          <small className="muted">Every issue in the plan runs here, each run in a fresh container.{wbMode === "existing" && " The setup below replaces its current one."}</small>
        </div>

        <h2 className="form-h">Setup for this plan's runs</h2>
        <SetupEditor spec={spec} setSpec={setSpec} />

        <Card className="summary">
          <p className="small muted">Will create</p>
          <ul className="tiny plain summary-list">
            <li>Parent issue in <span className="mono">{shortRepo(repo)}</span>, written as you: “{title || "…"}”</li>
            <li>{projectMode === "new" ? "New" : "Existing"} Project “{projectName || "…"}”</li>
            <li>{wbMode === "new" ? "New workbench" : "Workbench"} <span className="mono">{workbench || "…"}</span>: {spec.grants.length} repo(s), {tokenGroups(spec.grants).length} token(s), {spec.credentials.length} credential(s), {spec.hosts.length} extra host(s)</li>
            <li>Scheduler paused until you add issues</li>
          </ul>
        </Card>
        {problems.length > 0 && <p className="small muted">{problems[0]}.</p>}
        <div className="actions">
          <a className="btn" href={href({ name: "plans" })}>Cancel</a>
          <button className="btn primary" disabled={problems.length > 0 || saving} onClick={async () => {
            setSaving(true);
            const id = await actions.createPlan({ title: title.trim(), body: body.trim(), repo, project: projectName,
              projectId: live && projectMode === "existing" ? picked?.id : undefined,
              workbench, newWorkbench: wbMode === "new", setup: spec });
            setSaving(false);
            if (id) go({ name: "plan", id });
          }}>{saving ? "Creating…" : "Create plan"}</button>
        </div>
      </div>
    </div>
  );
}

export function PlanSettings({ id }: { id: string }) {
  const plan = useStore((s) => s.plans.find((p) => p.id === id));
  if (!plan) return <div className="screen"><Empty>Plan not found.</Empty></div>;
  return <PlanSettingsForm plan={plan} />;
}

function PlanSettingsForm({ plan }: { plan: Plan }) {
  const linked = useStore((s) => s.workbenches.filter((w) => w.plan === plan.id));
  const [title, setTitle] = useState(plan.title);
  const [body, setBody] = useState(plan.body);
  const [project, setProject] = useState(plan.project);
  // The version this form started from; the page keeps refreshing behind it.
  const [base, setBase] = useState({ title: plan.title, body: plan.body, hash: plan.hash });
  const stale = plan.hash !== base.hash;
  const live = isLive();
  const [closing, setClosing] = useState<"completed" | "not_planned">();
  const saved = plan.recommended ?? EMPTY;
  const [spec, setSpecState] = useState<WorkbenchSpec>({ logOnly: false, ...saved });
  const setSpec = (f: (s: WorkbenchSpec) => WorkbenchSpec) => setSpecState(f);
  const detailsDirty = title !== base.title || body !== base.body || project !== plan.project;
  const setupDirty = !sameSpec(spec, { logOnly: false, ...saved });

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "plan", id: plan.id })}><Icon name="back" size={16} /> {plan.title}</a>
        <h1>Plan settings</h1>
        <p className="muted small">Parent issue <a href={`https://github.com/${plan.parent.repo}/issues/${plan.parent.number}`} target="_blank" rel="noreferrer">{shortRepo(plan.parent.repo)}#{plan.parent.number}</a></p>
      </header>

      <Section title="Plan">
        <div className="form">
          <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <div className="field"><span>Description (the parent issue's body)</span>
            <MarkdownEditor value={body} onChange={setBody} label="Plan description" /></div>
          {live ? <p className="small muted">GitHub Project: {plan.projectUrl ? <a href={plan.projectUrl} target="_blank" rel="noreferrer">{plan.project}</a> : "not read yet"}</p>
            : <label className="field"><span>GitHub Project</span><input value={project} onChange={(e) => setProject(e.target.value)} /></label>}
          {stale && (
            <div className="row between gap-s wrap">
              <small className="warn-text">The plan has changed on GitHub since you opened this, so it can't be saved.</small>
              <button type="button" className="btn" onClick={() => {
                setBase({ title: plan.title, body: plan.body, hash: plan.hash }); setTitle(plan.title); setBody(plan.body);
              }}>Load the new version</button>
            </div>
          )}
          <div className="actions">
            <button className="btn primary" disabled={!detailsDirty || !title.trim() || stale}
              onClick={() => actions.updatePlan(plan.id, { title: title.trim(), body, project }, base.hash)}>Save to GitHub</button>
          </div>
        </div>
      </Section>

      <Section title="Linked workbenches" count={linked.length}>
        {linked.length === 0 ? <p className="small muted">None. <a href={href({ name: "new-workbench" })}>Create one</a>{live ? ", then link it" : " and pick this plan, or link a standalone one"} from its settings.</p> : (
          <ul className="list">
            {linked.map((w) => (
              <li key={w.name}><a className="list-row" href={href({ name: "workbench", wb: w.name, tab: "settings" })}>
                <Icon name="bench" size={15} /><span className="mono grow">{w.name}</span>
                <span className="small muted">{w.mode === "headless" ? "Headless" : "Interactive"}{plan.workbench === w.name && " · scheduler"}</span>
              </a></li>
            ))}
          </ul>
        )}
        {!plan.workbench && <p className="small warn-text">No headless workbench: the scheduler has nowhere to run this plan's issues.</p>}
      </Section>

      <Section title="Setup">
        <p className="fine">What every linked workbench gets. Saving applies it to {linked.length ? linked.map((w) => w.name).join(", ") : "linked workbenches"} at once; hosts approved by request stay until they expire. Single issues can add to it for their own runs.</p>
        <SetupEditor spec={spec} setSpec={setSpec} />
        <Card className="summary">
          <ul className="tiny plain summary-list">
            {spec.grants.map((g) => <li key={g.repo}><span className="mono">{shortRepo(g.repo)}</span>: {summary(g)}</li>)}
            {spec.credentials.map((c) => <li key={c.name}>Env <span className="mono">{c.envVar}</span> ← {c.name}</li>)}
            {spec.hosts.length > 0 && <li>Extra hosts: <span className="mono">{spec.hosts.join(", ")}</span></li>}
          </ul>
        </Card>
        <div className="actions">
          <button className="btn" disabled={!setupDirty} onClick={() => setSpecState({ logOnly: false, ...saved })}>Discard</button>
          <button className="btn primary" disabled={!setupDirty || spec.grants.length === 0}
            onClick={() => actions.updatePlanSetup(plan.id, spec)}>{linked.length ? `Save and apply to ${linked.map((w) => w.name).join(", ")}` : "Save"}</button>
        </div>
      </Section>

      <Section title="Scheduler">
        <div className="setting">
          <div><strong>{plan.scheduler === "running" ? "Scheduling" : "Paused"}</strong>
            <p className="muted small">Starts the next ready, approved issue when quota allows.</p></div>
          {plan.scheduler === "running"
            ? <button className="btn" onClick={() => actions.setScheduler(plan.id, "paused")}><Icon name="pause" size={15} /> Pause</button>
            : <button className="btn primary" onClick={() => actions.setScheduler(plan.id, "running")}><Icon name="play" size={15} /> Resume</button>}
        </div>
      </Section>

      <Section title="Finish">
        <p className="muted small">Complete closes the plan and its open issues on GitHub as completed. Delete closes them as not planned; issues already done stay completed. Both remove the plan from the control panel, and ask whether to keep its workbench. The Project stays.</p>
        <div className="actions">
          <button type="button" className="btn danger" onClick={() => setClosing("not_planned")}>Delete plan…</button>
          <button type="button" className="btn primary" onClick={() => setClosing("completed")}><Icon name="check" size={15} /> Complete plan…</button>
        </div>
      </Section>
      <Sheet open={!!closing} title={closing === "completed" ? "Complete this plan?" : "Delete this plan?"} onClose={() => setClosing(undefined)}>
        {closing && <ClosePlanForm plan={plan} reason={closing} onCancel={() => setClosing(undefined)} onDone={() => go({ name: "plans" })} />}
      </Sheet>
    </div>
  );
}
