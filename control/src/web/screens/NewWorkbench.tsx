import { useMemo, useState } from "react";
import type { Plan, WorkbenchMode, WorkbenchSpec } from "../../shared/types";
import { SetupEditor } from "../components/SetupEditor";
import { IssuePill } from "../components/status";
import { credentialHosts } from "../credentials";
import { Card, Icon, Pill, Segmented } from "../components/ui";
import { shortRepo } from "../format";
import { recommendation, sameSpec, summary, tokenGroups } from "../grants";
import { MANAGED_REPOS, OPEN_ISSUES } from "../mock";
import { go, href } from "../router";
import { actions, baseHosts, useStore } from "../store";

interface IssueRef { repo: string; number: number; title: string }

const EMPTY: WorkbenchSpec = { grants: [], hosts: [], credentials: [], logOnly: false };

// --- Issue picker ----------------------------------------------------------------

function IssuePicker({ plans, value, onPick }: { plans: Plan[]; value?: IssueRef; onPick: (i: IssueRef) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(!value);
  const all = useMemo(() => MANAGED_REPOS.filter((r) => !r.excluded).flatMap((r) =>
    (OPEN_ISSUES[r.repo] ?? []).map((i) => {
      const plan = plans.find((p) => p.issues.some((pi) => pi.repo === r.repo && pi.number === i.number));
      const pi = plan?.issues.find((x) => x.repo === r.repo && x.number === i.number);
      return { ...i, repo: r.repo, plan, pi };
    })), [plans]);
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
          const waitingOn = i.pi?.blockedBy.filter((n) => i.plan?.issues.find((x) => x.number === n)?.state !== "done") ?? [];
          return (
            <li key={`${i.repo}#${i.number}`}>
              <button type="button" className={`list-row pick-row${value?.repo === i.repo && value.number === i.number ? " on" : ""}`}
                onClick={() => { onPick({ repo: i.repo, number: i.number, title: i.title }); setOpen(false); setQ(""); }}>
                <span className="grow">
                  <span className="pick-title">{i.title}</span>
                  <span className="tiny muted">
                    <span className="mono">{shortRepo(i.repo)}#{i.number}</span>
                    {i.plan && <> · {i.plan.title}</>}
                    {waitingOn.length > 0 && <span className="warn-text"> · waits on {waitingOn.map((n) => `#${n}`).join(", ")}</span>}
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

export function NewWorkbench() {
  const existing = useStore((s) => s.workbenches.map((w) => w.name));
  const plans = useStore((s) => s.plans);
  const [mode, setMode] = useState<WorkbenchMode>("run");
  const [issue, setIssue] = useState<IssueRef>();
  const [basePlan, setBasePlan] = useState<string>(""); // rc mode: plan to take the setup from
  const [spec, setSpec] = useState<WorkbenchSpec>(EMPTY);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [startNow, setStartNow] = useState(true);

  // What the plan (or the issue alone) recommends.
  const rec = useMemo(() => {
    if (mode === "run" && issue) return recommendation(issue.repo, issue.number, plans);
    if (mode === "rc" && basePlan) {
      const plan = plans.find((p) => p.id === basePlan);
      if (plan?.recommended) return { spec: { logOnly: false, ...plan.recommended }, source: { plan } };
    }
    return undefined;
  }, [mode, issue, basePlan, plans]);

  function apply(next: WorkbenchSpec, suggested?: string) {
    setSpec({ ...next, grants: [...next.grants], hosts: [...next.hosts] });
    if (!nameEdited && suggested) setName(suggested);
  }

  function pickIssue(i: IssueRef) {
    setIssue(i);
    const r = recommendation(i.repo, i.number, plans);
    apply(r.spec, `${shortRepo(i.repo)}-${i.number}`.slice(0, 20));
  }

  const changed = rec ? !sameSpec(spec, rec.spec) : false;
  const grantOf = (repo: string) => spec.grants.find((g) => g.repo === repo);

  const nameError = !name ? "" : !/^[a-z][a-z0-9-]{0,19}$/.test(name) ? "Lower-case letters, digits and dashes; max 20"
    : existing.includes(name) ? "Already exists" : "";
  const issueRepoMissing = mode === "run" && issue && !grantOf(issue.repo);
  const problems = [
    mode === "run" && !issue && "Pick the issue to work on",
    !name && "Give it a name",
    nameError,
    spec.grants.length === 0 && "Pick at least one repository",
    issueRepoMissing && "Include the issue's repository",
  ].filter(Boolean) as string[];
  const tokens = tokenGroups(spec.grants);
  const base = useStore(baseHosts);
  const allCreds = useStore((s) => s.credentials);
  const locked = new Map<string, string>();
  for (const c of allCreds) {
    if (spec.credentials.some((b) => b.name === c.name)) c.hosts.forEach((h) => { if (!locked.has(h)) locked.set(h, c.name); });
  }
  const credHostCount = credentialHosts(spec.credentials.map((c) => c.name), allCreds).filter((h) => !spec.hosts.includes(h)).length;

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbenches" })}><Icon name="back" size={16} /> Workbenches</a>
        <h1>New workbench</h1>
      </header>

      <form className="form" onSubmit={(e) => {
        e.preventDefault();
        if (problems.length) return;
        actions.createWorkbench({
          name, mode, grants: spec.grants, github: "app", allow: spec.hosts, logOnly: !!spec.logOnly,
          credentials: spec.credentials,
          startIssue: mode === "run" && startNow ? issue : undefined,
        });
        go({ name: "workbench", wb: name, tab: "overview" });
      }}>
        <div className="field">
          <span>What will it do?</span>
          <Segmented label="Mode" value={mode} onChange={(m) => { setMode(m); }} options={[
            { value: "run", label: "Work on an issue" }, { value: "rc", label: "Interactive" },
          ]} />
          <small className="muted">{mode === "run"
            ? "Runs Claude non-interactively on the issue in a fresh container. You review the PR."
            : "A persistent Remote Control session you drive from the Claude app. Needs a claude.ai login."}</small>
        </div>

        {mode === "run" ? (
          <div className="field">
            <span>Issue</span>
            <IssuePicker plans={plans} value={issue} onPick={pickIssue} />
          </div>
        ) : (
          <label className="field">
            <span>Start from a plan's setup (optional)</span>
            <select value={basePlan} onChange={(e) => {
              setBasePlan(e.target.value);
              const p = plans.find((x) => x.id === e.target.value);
              if (p?.recommended) apply({ logOnly: false, ...p.recommended }, nameEdited ? undefined : `${p.workbench}-pair`);
            }}>
              <option value="">No plan, set it up by hand</option>
              {plans.filter((p) => p.recommended).map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>
        )}

        {rec?.source && (
          <Card className={`rec${changed ? " changed" : ""}`}>
            <div className="row between gap-s">
              <span className="small"><Icon name="plan" size={14} /> {changed ? "Changed from" : "Recommended by"} plan <strong>{rec.source.plan.title}</strong></span>
              {changed && <button type="button" className="link small" onClick={() => apply(rec.spec)}>Reset</button>}
            </div>
            <p className="tiny muted">
              The plan's setup, stored in the control plane{rec.source.issue?.recommended ? `, plus #${rec.source.issue.number}'s additions` : ""}. Everything below can be changed.
            </p>
          </Card>
        )}

        <label className="field">
          <span>Name</span>
          <input className="mono" value={name} onChange={(e) => { setName(e.target.value.toLowerCase()); setNameEdited(true); }}
            placeholder="e.g. docs-bot" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          {nameError && <small className="error">{nameError}</small>}
        </label>

        <SetupEditor spec={spec} setSpec={setSpec} recommended={rec?.spec}
          issueRepo={mode === "run" ? issue?.repo : undefined} />

        {mode === "run" && issue && (
          <label className="setting">
            <div><strong>Start the run right away</strong><p className="muted small">Otherwise the workbench waits; start it from its page or let the plan's scheduler pick it up.</p></div>
            <input type="checkbox" className="switch" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
          </label>
        )}

        <Card className="summary">
          <p className="small muted">Will create</p>
          <ul className="tiny plain summary-list">
            <li><span className="mono">wb-{name || "…"}</span> internal network, gateway {spec.logOnly ? "log-only" : "enforcing"}, {base.length + spec.hosts.length + credHostCount} hosts</li>
            {tokens.map((t) => (
              <li key={t.key}>Token: {t.repos.map(shortRepo).join(", ")} — {summary({ repo: "", ...t.grant })}</li>
            ))}
            {spec.credentials.map((c) => {
              const cred = allCreds.find((x) => x.name === c.name);
              return <li key={c.name}>Env <span className="mono">{c.envVar}</span> — {cred?.name} ({cred?.delivery === "exposed" ? "real value" : "placeholder"})</li>;
            })}
            {mode === "rc" && <li>Interactive container, 1536 MB; log in from its console</li>}
            {mode === "run" && issue && <li>{startNow ? "Then runs" : "Ready to run"} {shortRepo(issue.repo)}#{issue.number}</li>}
          </ul>
        </Card>

        {problems.length > 0 && <p className="small muted">{problems[0]}.</p>}
        <div className="actions">
          <a className="btn" href={href({ name: "workbenches" })}>Cancel</a>
          <button className="btn primary" disabled={problems.length > 0}>
            {mode === "run" && issue && startNow ? <><Icon name="play" size={15} /> Create and run</> : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}
