import { useMemo, useState } from "react";
import type { Access, ManagedRepo, Plan, RepoGrant, Scope, WorkbenchMode, WorkbenchSpec } from "../../shared/types";
import { CredentialList } from "../components/CredentialList";
import { IssuePill } from "../components/status";
import { credentialHosts } from "../credentials";
import { Card, Icon, Pill, Section, Segmented } from "../components/ui";
import { relTime, shortRepo, validHost } from "../format";
import {
  grantFor, grantWarnings, PRESETS, presetOf, recommendation, SCOPE_LABEL, sameSpec, setAccess, summary,
  tokenGroups, WRITABLE, type Preset,
} from "../grants";
import { BASE_ALLOW, KNOWN_HOSTS, MANAGED_REPOS, OPEN_ISSUES } from "../mock";
import { go, href } from "../router";
import { actions, useStore } from "../store";

interface IssueRef { repo: string; number: number; title: string }

const SCOPES: Scope[] = ["contents", "pullRequests", "issues", "actions", "checks"];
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

// --- Repo + permission rows ---------------------------------------------------------

function AccessControl({ scope, value, onChange }: { scope: Scope; value: Access; onChange: (a: Access) => void }) {
  const opts: { value: Access; label: string }[] = [{ value: "none", label: "None" }, { value: "read", label: "Read" }];
  if (WRITABLE[scope]) opts.push({ value: "write", label: "Write" });
  return (
    <div className="scope-row">
      <span className="small">{SCOPE_LABEL[scope]}</span>
      <Segmented label={`${SCOPE_LABEL[scope]} access`} value={value} onChange={onChange} options={opts} />
    </div>
  );
}

function RepoRow({ meta, grant, issueRepo, recommended, onChange }: {
  meta: ManagedRepo; grant?: RepoGrant; issueRepo: boolean; recommended?: RepoGrant;
  onChange: (g: RepoGrant | undefined) => void;
}) {
  const [details, setDetails] = useState(false);
  const on = !!grant;
  const preset = grant ? presetOf(grant) : "work";
  const showDetails = on && (details || preset === "custom");
  const warns = grant ? grantWarnings(grant, meta) : [];
  if (issueRepo && !on) warns.push("This is the issue's repo; the run needs it.");

  if (meta.excluded) {
    return (
      <li className="repo-row disabled">
        <div className="repo-head">
          <input type="checkbox" disabled aria-label={`${meta.repo} (excluded)`} />
          <div className="grow"><span className="mono">{shortRepo(meta.repo)}</span>
            <div className="tiny muted">{meta.excluded}</div></div>
        </div>
      </li>
    );
  }
  return (
    <li className={`repo-row${on ? " on" : ""}`}>
      <label className="repo-head">
        <input type="checkbox" checked={on}
          onChange={(e) => onChange(e.target.checked ? (recommended ?? grantFor(meta.repo)) : undefined)} />
        <div className="grow">
          <div className="row gap-s wrap">
            <span className="mono repo-name">{shortRepo(meta.repo)}</span>
            {meta.private ? <Pill>private</Pill> : <Pill>public</Pill>}
            {issueRepo && <Pill tone="accent">issue</Pill>}
          </div>
          <div className="tiny muted">{on ? summary(grant!) : meta.description}</div>
        </div>
      </label>
      {on && (
        <div className="repo-body">
          <Segmented<Preset> label={`${meta.repo} access`} value={preset}
            onChange={(p) => {
              if (p === "custom") { setDetails(true); return; }
              onChange(grantFor(meta.repo, p));
              setDetails(false);
            }}
            options={[
              { value: "read", label: "Read" },
              { value: "work", label: "Read & write" },
              { value: "custom", label: "Custom" },
            ]} />
          {preset !== "custom" && !details && <p className="tiny muted">{PRESETS[preset].hint}.</p>}
          {showDetails && (
            <div className="scopes">
              {SCOPES.map((s) => (
                <AccessControl key={s} scope={s} value={grant![s]} onChange={(a) => onChange(setAccess(grant!, s, a))} />
              ))}
              <p className="tiny muted">Actions and checks are read-only: re-running workflows is yours.</p>
            </div>
          )}
          {!showDetails && <button type="button" className="link tiny" onClick={() => setDetails(true)}>Show each permission</button>}
          {warns.map((w) => <p key={w} className="warn-line"><Icon name="alert" size={13} /> {w}</p>)}
        </div>
      )}
      {!on && issueRepo && <p className="warn-line repo-warn"><Icon name="alert" size={13} /> {warns[0]}</p>}
    </li>
  );
}

// --- Hosts --------------------------------------------------------------------

function HostList({ selected, recommended, extra, locked, onToggle, onAdd }: {
  selected: string[]; recommended: string[]; extra: string[];
  /** host -> credential name, for hosts a credential brings with it */
  locked: Map<string, string>;
  onToggle: (h: string, on: boolean) => void; onAdd: (h: string) => void;
}) {
  const [input, setInput] = useState("");
  const [showBase, setShowBase] = useState(false);
  const h = input.trim().toLowerCase();
  const valid = validHost(h) && !BASE_ALLOW.includes(h);
  const add = () => { if (valid) { onAdd(h); setInput(""); } };
  const known = new Map(KNOWN_HOSTS.map((k) => [k.host, k]));
  const rows = [...new Set([...locked.keys(), ...recommended, ...selected, ...extra, ...KNOWN_HOSTS.map((k) => k.host)])];
  return (
    <>
      <ul className="list hosts">
        {rows.map((host) => {
          const k = known.get(host);
          const via = locked.get(host);
          const on = !!via || selected.includes(host);
          return (
            <li key={host}>
              <label className="list-row">
                <input type="checkbox" checked={on} disabled={!!via} onChange={(e) => onToggle(host, e.target.checked)} />
                <span className="grow">
                  <span className="mono host">{host}</span>
                  <span className="tiny muted">
                    {via && <span className="accent-text">via credential {via} · </span>}
                    {recommended.includes(host) && <span className="accent-text">recommended by plan · </span>}
                    {k ? <>{k.source} · {k.usedBy.join(", ")} · {relTime(k.lastUsed)}</> : extra.includes(host) ? "new" : ""}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {/* Not a <form>: this sits inside the create form. */}
      <div className="row gap-s">
        <input className="mono grow" placeholder="add host or *.domain" value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="New host" enterKeyHint="done" />
        <button type="button" className="btn" disabled={!valid} onClick={add}><Icon name="plus" size={15} /> Add</button>
      </div>
      {h && !validHost(h) && <small className="error">Not a host name or *.domain pattern.</small>}
      {h && BASE_ALLOW.includes(h) && <small className="muted">Already in the shared base.</small>}
      <button type="button" className="link small" onClick={() => setShowBase(!showBase)}>
        {showBase ? "Hide" : "Always on:"} shared base of {BASE_ALLOW.length} hosts (Anthropic, GitHub, npm, PyPI)
      </button>
      {showBase && <div className="base-hosts mono tiny">{BASE_ALLOW.join(" · ")}</div>}
    </>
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
  const [extraHosts, setExtraHosts] = useState<string[]>([]);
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
  const setGrant = (repo: string, g: RepoGrant | undefined) => {
    const rest = spec.grants.filter((x) => x.repo !== repo);
    const order = MANAGED_REPOS.map((m) => m.repo);
    const grants = g ? [...rest, g].sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo)) : rest;
    setSpec({ ...spec, grants });
  };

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
              From the plan's <span className="mono">workbench</span> block in GitHub{rec.source.issue?.recommended ? `, plus #${rec.source.issue.number}'s additions` : ""}. Everything below can be changed.
            </p>
          </Card>
        )}

        <label className="field">
          <span>Name</span>
          <input className="mono" value={name} onChange={(e) => { setName(e.target.value.toLowerCase()); setNameEdited(true); }}
            placeholder="e.g. docs-bot" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          {nameError && <small className="error">{nameError}</small>}
        </label>

        <Section title="Repositories and access">
          <ul className="repos">
            {MANAGED_REPOS.map((m) => (
              <RepoRow key={m.repo} meta={m} grant={grantOf(m.repo)} issueRepo={mode === "run" && issue?.repo === m.repo}
                recommended={rec?.spec.grants.find((g) => g.repo === m.repo)}
                onChange={(g) => setGrant(m.repo, g)} />
            ))}
          </ul>
          <p className="fine">Only repos the GitHub App is installed on. Merging, settings, secrets, workflow runs, deployments and pushes to main are never allowed, whatever is picked here.</p>
        </Section>

        <Section title="Credentials">
          <CredentialList selected={spec.credentials} recommended={rec?.spec.credentials.map((c) => c.name) ?? []}
            onToggle={(c, on) => setSpec((s) => ({
              ...s,
              credentials: on
                ? [...s.credentials.filter((x) => x.name !== c.name),
                   rec?.spec.credentials.find((x) => x.name === c.name) ?? { name: c.name, envVar: c.envVar }]
                : s.credentials.filter((x) => x.name !== c.name),
            }))}
            onEnv={(n, envVar) => setSpec((s) => ({ ...s, credentials: s.credentials.map((x) => (x.name === n ? { ...x, envVar } : x)) }))} />
          <p className="fine">Each one becomes an environment variable. Injected credentials hold a placeholder; the gateway adds the real value on their hosts only.</p>
        </Section>

        <Section title="Network">
          <HostList selected={spec.hosts} recommended={rec?.spec.hosts ?? []} extra={extraHosts} locked={locked}
            onToggle={(h, on) => setSpec({ ...spec, hosts: on ? [...spec.hosts, h] : spec.hosts.filter((x) => x !== h) })}
            onAdd={(h) => { setExtraHosts((x) => (x.includes(h) ? x : [...x, h])); if (!spec.hosts.includes(h)) setSpec({ ...spec, hosts: [...spec.hosts, h] }); }} />
          <label className="setting">
            <div><strong>Log-only mode</strong><p className="muted small">Allow everything and record it, to learn what a new workload needs.</p></div>
            <input type="checkbox" className="switch" checked={!!spec.logOnly} onChange={(e) => setSpec({ ...spec, logOnly: e.target.checked })} />
          </label>
        </Section>

        {mode === "run" && issue && (
          <label className="setting">
            <div><strong>Start the run right away</strong><p className="muted small">Otherwise the workbench waits; start it from its page or let the plan's scheduler pick it up.</p></div>
            <input type="checkbox" className="switch" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
          </label>
        )}

        <Card className="summary">
          <p className="small muted">Will create</p>
          <ul className="tiny plain summary-list">
            <li><span className="mono">wb-{name || "…"}</span> internal network, gateway {spec.logOnly ? "log-only" : "enforcing"}, {BASE_ALLOW.length + spec.hosts.length + credHostCount} hosts</li>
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
