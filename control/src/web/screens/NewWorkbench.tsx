import { useEffect, useMemo, useState } from "react";
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN, type Plan, type WorkbenchMode, type WorkbenchSpec } from "../../shared/types";
import { SetupEditor } from "../components/SetupEditor";
import { ModelPicker, modelLabel } from "../components/ModelPicker";
import { variablesError } from "../components/VariableList";
import { IssuePill } from "../components/status";
import { credentialHosts } from "../credentials";
import { Card, Icon, Pill, Segmented } from "../components/ui";
import { shortRef, shortRepo, validPort } from "../format";
import { recommendation, summary, tokenGroups } from "../grants";
import { go, href } from "../router";
import { actions, baseHosts, isLive, useStore } from "../store";

interface IssueRef { repo: string; number: number; title: string }

const EMPTY: WorkbenchSpec = { grants: [], hosts: [], credentials: [], logOnly: false };

// --- Issue picker ----------------------------------------------------------------

function IssuePicker({ plans, value, onPick }: { plans: Plan[]; value?: IssueRef; onPick: (i: IssueRef) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(!value);
  const repos = useStore((s) => s.repos);
  const openIssues = useStore((s) => s.openIssues);
  useEffect(() => { repos.filter((r) => !r.excluded).forEach((r) => actions.loadIssues(r.repo)); }, [repos]);
  const all = useMemo(() => repos.filter((r) => !r.excluded).flatMap((r) =>
    (openIssues[r.repo] ?? []).map((i) => {
      const plan = plans.find((p) => p.issues.some((pi) => pi.repo === r.repo && pi.number === i.number));
      const pi = plan?.issues.find((x) => x.repo === r.repo && x.number === i.number);
      return { ...i, repo: r.repo, plan, pi };
    })), [plans, repos, openIssues]);
  const needle = q.trim().toLowerCase();
  const shown = all.filter((i) => !needle || `${i.title} ${i.repo} #${i.number}`.toLowerCase().includes(needle));

  if (value && !open) {
    const cur = all.find((i) => i.repo === value.repo && i.number === value.number);
    return (
      <Card className="picked">
        <div className="row between gap-s">
          <span className="small muted mono">{shortRepo(value.repo)}#{value.number}</span>
          <button type="button" className="link" onClick={() => setOpen(true)}>Change</button>
        </div>
        <p className="title">{value.title}</p>
        {cur?.plan && <span className="small muted"><Icon name="plan" size={13} /> {cur.plan.title}{cur.pi && <> · <IssuePill state={cur.pi.state} /></>}</span>}
      </Card>
    );
  }
  return (
    <div className="picker">
      <input type="search" placeholder="Search open issues" value={q} onChange={(e) => setQ(e.target.value)}
        aria-label="Search issues" />
      <ul className="list pick">
        {shown.map((i) => {
          const waitingOn = i.pi?.blockedBy.filter((r) => i.plan?.issues.find((x) => x.ref === r)?.state !== "done") ?? [];
          return (
            <li key={`${i.repo}#${i.number}`}>
              <button type="button" className={`list-row pick-row${value?.repo === i.repo && value.number === i.number ? " on" : ""}`}
                onClick={() => { onPick({ repo: i.repo, number: i.number, title: i.title }); setOpen(false); setQ(""); }}>
                <span className="grow">
                  <span className="pick-title">{i.title}</span>
                  <span className="tiny muted">
                    <span className="mono">{shortRepo(i.repo)}#{i.number}</span>
                    {i.plan && <> · {i.plan.title}</>}
                    {waitingOn.length > 0 && <span className="warn-text"> · waits on {waitingOn.map(shortRef).join(", ")}</span>}
                  </span>
                </span>
                {i.plan?.recommended && <Pill tone="accent">setup</Pill>}
              </button>
            </li>
          );
        })}
        {shown.length === 0 && <li className="list-row muted small">No matching open issues.</li>}
      </ul>
    </div>
  );
}

// --- Screen ---------------------------------------------------------------------

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/, "");

export function NewWorkbench() {
  const existing = useStore((s) => s.workbenches.map((w) => w.name));
  const plans = useStore((s) => s.plans);
  const base = useStore(baseHosts);
  const allCreds = useStore((s) => s.credentials);
  const [mode, setMode] = useState<WorkbenchMode>("headless");
  const [planId, setPlanId] = useState(""); // "" = standalone
  const [issue, setIssue] = useState<IssueRef>();
  const [openOn, setOpenOn] = useState(""); // interactive + plan: issue to open on
  const [spec, setSpecState] = useState<WorkbenchSpec>(EMPTY);
  const setSpec = (f: (s: WorkbenchSpec) => WorkbenchSpec) => setSpecState(f);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [startNow, setStartNow] = useState(true);
  const [model, setModelState] = useState<{ id?: string; ok: boolean }>({ ok: true });
  const [preview, setPreview] = useState<{ on: boolean; port: string }>({ on: false, port: "5173" });
  const [firstPrompt, setFirstPrompt] = useState("");
  const [creating, setCreating] = useState(false);
  const live = isLive();

  const plan = plans.find((p) => p.id === planId);
  const linkedSetup = plan?.recommended ?? EMPTY;
  const effective = plan ? linkedSetup : spec;
  const suggest = (n: string) => { if (!nameEdited) setName(n.slice(0, 20)); };

  function choosePlan(id: string) {
    setPlanId(id);
    setIssue(undefined);
    const p = plans.find((x) => x.id === id);
    if (p) suggest(mode === "headless" ? slug(p.title) : `${slug(p.title).slice(0, 14).replace(/-+$/, "")}-pair`);
  }
  function chooseMode(m: WorkbenchMode) {
    setMode(m);
    if (m === "headless" && plan?.workbench) setPlanId("");
    setIssue(undefined);
  }
  function pickIssue(i: IssueRef) {
    setIssue(i);
    if (spec.grants.length === 0) setSpecState(recommendation(i.repo, i.number, []).spec);
    suggest(`${shortRepo(i.repo)}-${i.number}`);
  }
  const issuePlan = issue ? plans.find((p) => p.issues.some((x) => x.repo === issue.repo && x.number === issue.number)) : undefined;

  const nameError = !name ? "" : !/^[a-z][a-z0-9-]{0,19}$/.test(name) ? "Lower-case letters, digits and dashes; max 20"
    : existing.includes(name) ? "Already exists" : "";
  const problems = [
    live && mode === "interactive" && "Interactive workbenches come in Phase 6; create headless ones for now",
    !name && "Give it a name",
    nameError,
    !plan && spec.grants.length === 0 && "Pick at least one repository",
    !plan && variablesError(spec.variables ?? [], spec.credentials.map((c) => c.envVar)),
    !plan && issue && !spec.grants.some((g) => g.repo === issue.repo) && "Include the issue's repository",
    plan && linkedSetup.grants.length === 0 && "The plan has no setup yet; set it up in plan settings first",
    mode === "headless" && !model.ok && "Type a model ID or alias, or pick one from the list",
    preview.on && !validPort(preview.port) && `Preview: a port from ${PREVIEW_PORT_MIN} to ${PREVIEW_PORT_MAX}`,
  ].filter(Boolean) as string[];
  const tokens = tokenGroups(effective.grants);
  const credHosts = credentialHosts(effective.credentials.map((c) => c.name), allCreds).filter((h) => !effective.hosts.includes(h)).length;

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbenches" })}><Icon name="back" size={16} /> Workbenches</a>
        <h1>New workbench</h1>
      </header>

      <form className="form" onSubmit={(e) => {
        e.preventDefault();
        if (problems.length || creating) return;
        setCreating(true);
        void actions.createWorkbench({
          name, mode, grants: spec.grants, github: "app", allow: spec.hosts, logOnly: !!spec.logOnly,
          credentials: spec.credentials, variables: spec.variables ?? [], plan: planId || undefined,
          model: mode === "headless" ? model.id : undefined,
          preview: preview.on ? Number(preview.port) : undefined,
          startIssue: !plan && mode === "headless" && startNow ? issue : undefined,
          startPrompt: !plan && mode === "headless" && startNow && firstPrompt.trim() ? firstPrompt.trim() : undefined,
        }).then((ok) => {
          setCreating(false);
          if (ok) go({ name: "workbench", wb: name, tab: "overview" });
        });
      }}>
        <div className="field">
          <span>Mode</span>
          <Segmented label="Mode" value={mode} onChange={chooseMode} options={[
            { value: "headless", label: "Headless" }, { value: "interactive", label: "Interactive" },
          ]} />
          <small className="muted">{mode === "headless"
            ? "Runs Claude non-interactively on issues, a fresh container per run. You review the PRs."
            : "A Remote Control session you drive from the Claude app. Needs a claude.ai login."}</small>
        </div>

        {!live && <label className="field">
          <span>Plan</span>
          <select value={planId} onChange={(e) => (e.target.value ? choosePlan(e.target.value) : setPlanId(""))}>
            <option value="">Standalone: its own setup</option>
            {plans.map((p) => {
              const taken = mode === "headless" && !!p.workbench;
              return <option key={p.id} value={p.id} disabled={taken}>{p.title}{taken ? ` (runs in ${p.workbench})` : ""}</option>;
            })}
          </select>
          <small className="muted">{plan
            ? mode === "headless"
              ? "The plan's scheduler runs its ready, approved issues here. Setup comes from the plan."
              : "Uses the plan's setup, for working on its issues by hand. The scheduler never uses it."
            : mode === "headless"
              ? "You start runs on issues yourself. A plan has one headless workbench; plans that have one can't be picked."
              : "A general-purpose session with its own setup."}</small>
        </label>}

        {!plan && mode === "headless" && (
          <div className="field">
            <span>First run (optional)</span>
            <textarea rows={3} value={firstPrompt} onChange={(e) => setFirstPrompt(e.target.value)} maxLength={8000}
              placeholder={issue ? "Optional: extra instructions for the issue" : "A prompt, an issue below, or both"} aria-label="First run prompt" />
            <IssuePicker plans={plans} value={issue} onPick={pickIssue} />
            {issue && issuePlan && !issuePlan.workbench && (
              <p className="small">This issue is in plan <strong>{issuePlan.title}</strong>. <button type="button" className="link" onClick={() => choosePlan(issuePlan.id)}>Link to the plan instead</button></p>
            )}
          </div>
        )}

        {plan && mode === "interactive" && (
          <label className="field">
            <span>Open on an issue (optional)</span>
            <select value={openOn} onChange={(e) => setOpenOn(e.target.value)}>
              <option value="">No issue</option>
              {plan.issues.filter((i) => i.state !== "done" && i.approved).map((i) => <option key={i.number} value={i.number}>#{i.number} {i.title}</option>)}
            </select>
            <small className="muted">Its approved text is written to <span className="mono">ISSUE.md</span> in the workspace.</small>
          </label>
        )}

        <label className="field">
          <span>Name</span>
          <input className="mono" value={name} onChange={(e) => { setName(e.target.value.toLowerCase()); setNameEdited(true); }}
            placeholder="e.g. docs-bot" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          {nameError && <small className="error">{nameError}</small>}
        </label>

        {plan ? (
          <Card className="rec">
            <div className="row between gap-s">
              <span className="small"><Icon name="plan" size={14} /> Setup from plan <strong>{plan.title}</strong></span>
              <a className="small" href={href({ name: "plan-settings", id: plan.id })}>Edit in plan settings</a>
            </div>
            <ul className="tiny plain summary-list">
              {linkedSetup.grants.map((g) => <li key={g.repo}><span className="mono">{shortRepo(g.repo)}</span>: {summary(g)}</li>)}
              {linkedSetup.credentials.map((c) => <li key={c.name}>Env <span className="mono">{c.envVar}</span> ← {c.name}</li>)}
              {linkedSetup.hosts.length > 0 && <li>Extra hosts: <span className="mono">{linkedSetup.hosts.join(", ")}</span></li>}
              {linkedSetup.grants.length === 0 && <li>No setup yet.</li>}
            </ul>
            <p className="tiny muted">Changes to the plan's setup apply to every workbench linked to it.</p>
          </Card>
        ) : (
          <SetupEditor spec={spec} setSpec={setSpec} issueRepo={issue?.repo} />
        )}

        {mode === "headless" && (
          <div className="field">
            <span>Model</span>
            <ModelPicker value={model.id} onChange={(id, ok) => setModelState({ id, ok })} />
            <small className="muted">For every run here, including the scheduler's. Change it later in the workbench's settings, or pick another for one run.</small>
          </div>
        )}

        <label className="setting">
          <div><strong>Show a port</strong><p className="muted small">A web server in the workbench, at its preview address behind your sign-in, while it runs. Agents can also ask for one.</p></div>
          <input type="checkbox" className="switch" checked={preview.on} onChange={(e) => { const on = e.target.checked; setPreview((p) => ({ ...p, on })); }} />
        </label>
        {preview.on && (
          <label className="field">
            <span>Port</span>
            <input className="mono" inputMode="numeric" value={preview.port} onChange={(e) => { const port = e.target.value.trim(); setPreview((p) => ({ ...p, port })); }} />
            <small className="muted">The server must listen on 0.0.0.0. Shown at <span className="mono">pv-{name || "…"}.boopernet.dev</span>.</small>
          </label>
        )}

        {!plan && mode === "headless" && (issue || firstPrompt.trim()) && (
          <label className="setting">
            <div><strong>Start the run right away</strong><p className="muted small">Otherwise start it later from the workbench.</p></div>
            <input type="checkbox" className="switch" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
          </label>
        )}

        <Card className="summary">
          <p className="small muted">Will create</p>
          <ul className="tiny plain summary-list">
            <li>{mode === "headless" ? "Headless" : "Interactive"} workbench <span className="mono">{name || "…"}</span>, {plan ? `linked to ${plan.title}` : "standalone"}</li>
            <li>Internal network, gateway {effective.logOnly ? "log-only" : "enforcing"}, {base.length + effective.hosts.length + credHosts} hosts</li>
            {tokens.map((t) => <li key={t.key}>Token: {t.repos.map(shortRepo).join(", ")} — {summary({ repo: "", ...t.grant })}</li>)}
            {effective.credentials.map((c) => <li key={c.name}>Env <span className="mono">{c.envVar}</span> ← {c.name}</li>)}
            {(effective.variables ?? []).map((v, i) => <li key={i}>Env <span className="mono">{v.name}={v.value}</span></li>)}
            {mode === "headless" && <li>Model: {modelLabel(model.id)}</li>}
            {preview.on && <li>Preview of port {preview.port} at <span className="mono">pv-{name || "…"}.boopernet.dev</span></li>}
            {mode === "interactive" && <li>Interactive container, 1536 MB; log in from its console</li>}
            {!plan && mode === "headless" && (issue || firstPrompt.trim()) && <li>{startNow ? "Then runs" : "Ready to run"} {issue ? `${shortRepo(issue.repo)}#${issue.number}` : "your prompt"}{issue && firstPrompt.trim() ? " with your instructions" : ""}</li>}
            {plan && mode === "headless" && <li>Becomes the scheduler's workbench for {plan.title}</li>}
          </ul>
        </Card>

        {problems.length > 0 && <p className="small muted">{problems[0]}.</p>}
        <div className="actions">
          <a className="btn" href={href({ name: "workbenches" })}>Cancel</a>
          <button className="btn primary" disabled={problems.length > 0 || creating}>
            {creating ? "Creating…" : !plan && mode === "headless" && (issue || firstPrompt.trim()) && startNow ? <><Icon name="play" size={15} /> Create and run</> : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}
