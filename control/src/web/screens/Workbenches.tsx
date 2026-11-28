import { useMemo, useState } from "react";
import type { GithubAuth, Run, Workbench, WorkbenchMode } from "../../shared/types";
import { EgressList } from "../components/EgressList";
import { RunPill, runLabel, WorkbenchPill } from "../components/status";
import { Card, Empty, Icon, KeyVal, Pill, Section, Segmented, Sheet } from "../components/ui";
import { duration, relTime, shortRepo, tokens, validHost } from "../format";
import { BASE_ALLOW, MANAGED_REPOS, OPEN_ISSUES } from "../mock";
import { go, href, type Route } from "../router";
import { actions, useStore } from "../store";

export function WorkbenchList() {
  const wbs = useStore((s) => s.workbenches);
  const runs = useStore((s) => s.runs);
  return (
    <div className="screen">
      <header className="screen-head row between">
        <div>
          <h1>Workbenches</h1>
          <p className="muted">{wbs.filter((w) => w.state !== "stopped").length} active · {wbs.length} total</p>
        </div>
        <a className="btn primary" href={href({ name: "new-workbench" })}><Icon name="plus" size={16} /> New</a>
      </header>
      <div className="grid">
        {wbs.map((w) => {
          const current = runs.find((r) => r.id === w.currentRunId);
          const last = runs.find((r) => r.workbench === w.name);
          return (
            <Card key={w.name} href={href({ name: "workbench", wb: w.name, tab: "overview" })} className="wb-card">
              <div className="row between">
                <div className="row gap-s">
                  <strong className="wb-name">{w.name}</strong>
                  <Pill tone="neutral">{w.mode === "rc" ? "Interactive" : "Runs"}</Pill>
                </div>
                <WorkbenchPill state={w.state} />
              </div>
              <div className="small muted ellipsis">{w.repos.map(shortRepo).join(" · ")}</div>
              {current ? (
                <div className="small">
                  <span className="live-dot" /> #{current.issue} {current.issueTitle}
                  <span className="muted"> · {duration(current.started)}</span>
                </div>
              ) : w.mode === "rc" ? (
                <div className="small muted">{w.loggedIn ? "Remote Control ready" : "Needs claude.ai login"}</div>
              ) : last ? (
                <div className="small muted">Last: #{last.issue} · {runLabel(last.status).toLowerCase()} · {relTime(last.finished ?? last.started)}</div>
              ) : <div className="small muted">No runs yet</div>}
              <div className="row gap-s wrap tiny">
                <span className={`gw gw-${w.gateway}`}><Icon name="shield" size={12} /> gateway {w.gateway}</span>
                {w.logOnly && <Pill tone="warn">log-only</Pill>}
                <span className="muted">GitHub: {w.github}</span>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

function Tabs({ wb, tab }: { wb: string; tab: Extract<Route, { name: "workbench" }>["tab"] }) {
  const tabs = [["overview", "Overview"], ["runs", "Runs"], ["network", "Network"], ["settings", "Settings"]] as const;
  return (
    <nav className="tabs" aria-label="Workbench sections">
      {tabs.map(([t, label]) => (
        <a key={t} href={href({ name: "workbench", wb, tab: t })} className={t === tab ? "on" : ""}
          aria-current={t === tab ? "page" : undefined}>{label}</a>
      ))}
    </nav>
  );
}

export function WorkbenchDetail({ name, tab }: { name: string; tab: Extract<Route, { name: "workbench" }>["tab"] }) {
  const w = useStore((s) => s.workbenches.find((x) => x.name === name));
  const runs = useStore((s) => s.runs.filter((r) => r.workbench === name));
  const [runSheet, setRunSheet] = useState(false);
  if (!w) return <div className="screen"><Empty>No workbench named {name}. <a href="#/workbenches">Back</a></Empty></div>;
  const current = runs.find((r) => r.id === w.currentRunId);
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbenches" })}><Icon name="back" size={16} /> Workbenches</a>
        <div className="row between wrap gap-s">
          <h1 className="row gap-s">{w.name} <WorkbenchPill state={w.state} /></h1>
          <div className="row gap-s">
            {w.mode === "run" && (
              <button className="btn primary" disabled={!!current || w.state === "stopped"} onClick={() => setRunSheet(true)}>
                <Icon name="play" size={15} /> Run issue
              </button>
            )}
            {w.mode === "rc" && (
              <a className="btn primary" href={href({ name: "console", wb: w.name })}>
                <Icon name="terminal" size={15} /> {w.loggedIn ? "Console" : "Log in"}
              </a>
            )}
          </div>
        </div>
      </header>
      <Tabs wb={w.name} tab={tab} />
      {tab === "overview" && <Overview w={w} runs={runs} current={current} />}
      {tab === "runs" && <RunList runs={runs} />}
      {tab === "network" && <Network w={w} />}
      {tab === "settings" && <Settings w={w} />}
      <Sheet open={runSheet} title={`Run an issue in ${w.name}`} onClose={() => setRunSheet(false)}>
        <RunIssueForm w={w} onDone={() => setRunSheet(false)} />
      </Sheet>
    </div>
  );
}

function Overview({ w, runs, current }: { w: Workbench; runs: Run[]; current?: Run }) {
  return (
    <>
      {current && (
        <Card href={href({ name: "run", id: current.id })} className="current-run">
          <div className="row between"><span className="small muted">Running now</span><RunPill status={current.status} /></div>
          <p className="title">#{current.issue} {current.issueTitle}</p>
          <div className="small muted">{duration(current.started)} · {current.turns} turns · {tokens(current.usage?.outputTokens ?? 0)} output tokens</div>
        </Card>
      )}
      {w.mode === "rc" && !w.loggedIn && (
        <Card className="callout">
          <p><Icon name="terminal" size={15} /> This workbench needs a claude.ai login before Remote Control can start.</p>
          <a className="btn primary" href={href({ name: "console", wb: w.name })}>Open login console</a>
        </Card>
      )}
      <Section title="Repositories">
        <ul className="list">
          {w.repos.map((r) => (
            <li key={r} className="list-row"><Icon name="repo" size={15} /><span className="mono grow">{r}</span>
              <span className="muted small">{w.github === "none" ? "read-only (public)" : "contents, PRs, issues"}</span></li>
          ))}
        </ul>
      </Section>
      <Section title="Credentials">
        <KeyVal items={[
          ["GitHub", w.github === "app" ? "App installation token, these repos only, refreshed hourly"
            : w.github === "pat" ? "Shared PAT (fallback)" : "None"],
          ["In the workbench", <span className="mono">GH_TOKEN=wb-placeholder-github</span>],
          ["Claude", w.mode === "rc" ? (w.loggedIn ? "claude.ai login (home volume)" : "Not logged in") : "setup-token (model requests only)"],
          ["Never allowed", "merge, settings, secrets, workflow runs, deployments, DELETE, push to main"],
        ]} />
      </Section>
      <Section title="Recent runs" action={<a className="link" href={href({ name: "workbench", wb: w.name, tab: "runs" })}>All</a>}>
        <RunList runs={runs.slice(0, 3)} />
      </Section>
    </>
  );
}

function RunList({ runs }: { runs: Run[] }) {
  if (!runs.length) return <Empty>No runs yet.</Empty>;
  return (
    <ul className="list">
      {runs.map((r) => (
        <li key={r.id}>
          <a className="list-row" href={href({ name: "run", id: r.id })}>
            <RunPill status={r.status} />
            <span className="grow ellipsis">#{r.issue} {r.issueTitle}{r.kind === "resume" && <span className="muted"> (resume)</span>}</span>
            <span className="muted small nowrap">{relTime(r.started)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function Network({ w }: { w: Workbench }) {
  const egress = useStore((s) => s.egress.filter((e) => e.workbench === w.name));
  const [host, setHost] = useState("");
  const [showBase, setShowBase] = useState(false);
  const h = host.trim().toLowerCase();
  const valid = validHost(h);
  return (
    <>
      <Section title="Allowlist" action={w.logOnly ? <Pill tone="warn">log-only: everything allowed</Pill> : <Pill tone="ok">enforcing</Pill>}>
        <form className="row gap-s" onSubmit={(e) => { e.preventDefault(); if (valid) { actions.allowHost(w.name, h); setHost(""); } }}>
          <input className="mono grow" placeholder="host.example.com or *.example.com" value={host}
            onChange={(e) => setHost(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false}
            aria-label="Host to allow" />
          <button className="btn primary" disabled={!valid}>Allow</button>
        </form>
        <ul className="list">
          {w.allow.length === 0 && <li className="list-row muted small">No extra hosts beyond the shared base.</li>}
          {w.allow.map((a) => (
            <li key={a.host} className="list-row">
              <Icon name="globe" size={15} />
              <span className="mono grow ellipsis">{a.host}</span>
              <span className="muted tiny nowrap">{a.addedBy === "request" ? "by request" : "by you"}{a.expires && ` · ${relTime(a.expires)}`}</span>
              <button className="icon-btn" aria-label={`Remove ${a.host}`} onClick={() => actions.removeHost(w.name, a.host)}>
                <Icon name="x" size={15} />
              </button>
            </li>
          ))}
        </ul>
        <button className="link small" onClick={() => setShowBase(!showBase)}>
          {showBase ? "Hide" : "Show"} shared base ({BASE_ALLOW.length} hosts)
        </button>
        {showBase && <div className="base-hosts mono tiny">{BASE_ALLOW.join(" · ")}</div>}
        <p className="fine">Changes reach the gateway within a second, without restarting the workbench. GitHub hosts are decrypted for credential injection; everything else passes through.</p>
      </Section>
      <Section title="Egress" action={<a className="link" href={href({ name: "activity", tab: "egress" })}>All workbenches</a>}>
        <EgressList entries={egress} />
      </Section>
    </>
  );
}

function Settings({ w }: { w: Workbench }) {
  const [confirm, setConfirm] = useState("");
  return (
    <>
      <Section title="Gateway">
        <div className="setting">
          <div><strong>Log-only mode</strong><p className="muted small">Allow everything and record it, to measure what a workload needs. Turn off before real work.</p></div>
          <Segmented label="Gateway mode" value={w.logOnly ? "log" : "enforce"}
            onChange={(v) => actions.setLogOnly(w.name, v === "log")}
            options={[{ value: "enforce", label: "Enforce" }, { value: "log", label: "Log only" }]} />
        </div>
      </Section>
      <Section title="Resources">
        <KeyVal items={[
          ["Memory", `${w.memoryMb} MB per ${w.mode === "rc" ? "container" : "run"}`],
          ["Gateway", w.gateway],
          ["Created", relTime(w.created)],
          ["Networks", <span className="mono">wb-{w.name}, wb-{w.name}-egress</span>],
        ]} />
        <div className="actions">
          {w.state === "stopped"
            ? <button className="btn" onClick={() => actions.setPower(w.name, true)}><Icon name="play" size={15} /> Start</button>
            : <button className="btn" onClick={() => actions.setPower(w.name, false)}><Icon name="stop" size={15} /> Stop</button>}
        </div>
      </Section>
      <Section title="Destroy">
        <p className="muted small">Removes containers, volumes and networks. Run logs and the egress log are archived.</p>
        <div className="row gap-s">
          <input className="grow mono" placeholder={`type ${w.name} to confirm`} value={confirm}
            onChange={(e) => setConfirm(e.target.value)} aria-label="Confirm name" autoCapitalize="off" />
          <button className="btn danger" disabled={confirm !== w.name}
            onClick={() => { actions.destroyWorkbench(w.name); go({ name: "workbenches" }); }}>
            <Icon name="trash" size={15} /> Destroy
          </button>
        </div>
      </Section>
    </>
  );
}

function RunIssueForm({ w, onDone }: { w: Workbench; onDone: () => void }) {
  const issues = useMemo(() => w.repos.flatMap((r) => (OPEN_ISSUES[r] ?? []).map((i) => ({ ...i, repo: r }))), [w.repos]);
  const [pick, setPick] = useState(0);
  const issue = issues[pick];
  if (!issue) return <Empty>No open issues in this workbench's repos.</Empty>;
  return (
    <div className="form">
      <div className="field">
        <span>Open issues</span>
        <ul className="list pick">
          {issues.map((i, n) => (
            <li key={`${i.repo}#${i.number}`}>
              <label className="list-row">
                <input type="radio" name="issue" checked={pick === n} onChange={() => setPick(n)} />
                <span className="grow">{i.title}</span>
                <span className="muted small nowrap">{shortRepo(i.repo)}#{i.number}</span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <p className="fine">A fresh container clones {w.repos.map(shortRepo).join(", ")}, reads the issue, and runs Claude non-interactively. It stops with PR, BLOCKED or FAILED.</p>
      <div className="actions">
        <button className="btn" onClick={onDone}>Cancel</button>
        <button className="btn primary" onClick={() => {
          const id = actions.startRun(w.name, issue.repo, issue.number, issue.title);
          onDone();
          go({ name: "run", id });
        }}><Icon name="play" size={15} /> Start run</button>
      </div>
    </div>
  );
}

export function NewWorkbench() {
  const existing = useStore((s) => s.workbenches.map((w) => w.name));
  const [name, setName] = useState("");
  const [mode, setMode] = useState<WorkbenchMode>("run");
  const [repos, setRepos] = useState<string[]>([]);
  const [github, setGithub] = useState<GithubAuth>("app");
  const [hosts, setHosts] = useState("");
  const [logOnly, setLogOnly] = useState(false);

  const extra = hosts.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  const badHosts = extra.filter((h) => !validHost(h));
  const nameError = !name ? "" : !/^[a-z][a-z0-9-]{0,19}$/.test(name) ? "Lower-case letters, digits and dashes; max 20"
    : existing.includes(name) ? "Already exists" : "";
  const canCreate = name && !nameError && repos.length > 0 && badHosts.length === 0;

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbenches" })}><Icon name="back" size={16} /> Workbenches</a>
        <h1>New workbench</h1>
      </header>
      <form className="form" onSubmit={(e) => {
        e.preventDefault();
        if (!canCreate) return;
        actions.createWorkbench({ name, mode, repos, github, allow: extra, logOnly });
        go({ name: "workbench", wb: name, tab: "overview" });
      }}>
        <label className="field">
          <span>Name</span>
          <input className="mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase())}
            placeholder="e.g. docs-bot" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          {nameError && <small className="error">{nameError}</small>}
        </label>
        <div className="field">
          <span>Mode</span>
          <Segmented label="Mode" value={mode} onChange={setMode} options={[
            { value: "run", label: "Runs from issues" }, { value: "rc", label: "Interactive (Remote Control)" },
          ]} />
          <small className="muted">{mode === "run"
            ? "Each run is a fresh container with claude -p; you review the PR."
            : "A persistent session you drive from the Claude app. Needs a claude.ai login."}</small>
        </div>
        <div className="field">
          <span>Repositories</span>
          <div className="chips">
            {MANAGED_REPOS.map((r) => {
              const on = repos.includes(r);
              return (
                <button type="button" key={r} className={`chip toggle${on ? " on" : ""}`} aria-pressed={on}
                  onClick={() => setRepos(on ? repos.filter((x) => x !== r) : [...repos, r])}>
                  {on && <Icon name="check" size={13} />} {shortRepo(r)}
                </button>
              );
            })}
          </div>
          <small className="muted">Only repos the GitHub App is installed on. infra stays out while its PR workflows get secrets.</small>
        </div>
        <div className="field">
          <span>GitHub access</span>
          <Segmented label="GitHub access" value={github} onChange={setGithub} options={[
            { value: "app", label: "App token" }, { value: "none", label: "None" },
          ]} />
          <small className="muted">{github === "app"
            ? "Contents, PRs and issues (write) on the repos above; Actions and checks (read). Injected by the gateway."
            : "Public reads only. The agent can't push or open PRs."}</small>
        </div>
        <label className="field">
          <span>Extra hosts (optional)</span>
          <textarea className="mono" rows={2} value={hosts} onChange={(e) => setHosts(e.target.value)}
            placeholder="pypi.example.org, *.example.com" autoCapitalize="off" spellCheck={false} />
          {badHosts.length > 0 ? <small className="error">Not valid: {badHosts.join(", ")}</small>
            : <small className="muted">Added to the shared base of {BASE_ALLOW.length} hosts (Anthropic, GitHub, npm, PyPI).</small>}
        </label>
        <label className="setting">
          <div><strong>Start in log-only mode</strong><p className="muted small">Allows everything and records it. Use to find out what a new workload needs.</p></div>
          <input type="checkbox" className="switch" checked={logOnly} onChange={(e) => setLogOnly(e.target.checked)} />
        </label>
        <Card className="summary">
          <p className="small muted">Will create</p>
          <ul className="tiny mono plain">
            <li>network wb-{name || "…"} (internal) + wb-{name || "…"}-egress</li>
            <li>gateway wb-{name || "…"}-gw · {logOnly ? "log-only" : "enforcing"} · {BASE_ALLOW.length + extra.length} hosts</li>
            <li>volumes wb-{name || "…"}-home, wb-{name || "…"}-workspace</li>
            {mode === "rc" && <li>container wb-{name || "…"}-rc (1536 MB)</li>}
          </ul>
        </Card>
        <div className="actions">
          <a className="btn" href={href({ name: "workbenches" })}>Cancel</a>
          <button className="btn primary" disabled={!canCreate}>Create</button>
        </div>
      </form>
    </div>
  );
}
