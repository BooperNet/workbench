import { useEffect, useMemo, useState } from "react";
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN, type Run, type Workbench } from "../../shared/types";
import { CredentialList } from "../components/CredentialList";
import { EgressList } from "../components/EgressList";
import { VariablesEditor } from "../components/VariableList";
import { HostChecklist } from "../components/HostChecklist";
import { RepoGrantsEditor } from "../components/SetupEditor";
import { RunPill, runLabel, WorkbenchPill } from "../components/status";
import { Card, Empty, Icon, KeyVal, Pill, Section, Segmented, Sheet } from "../components/ui";
import { ModelPicker, modelLabel } from "../components/ModelPicker";
export { NewWorkbench } from "./NewWorkbench";
import { duration, relTime, runName, shortRepo, tokens, validPort } from "../format";
import { summary, tokenGroups } from "../grants";
import { go, href, type Route } from "../router";
import { actions, isLive, useStore, workbenchActions } from "../store";
import { BlockedCard } from "../components/BlockedCard";
import { DecidedList } from "../components/DecidedList";
import { FinishedCard } from "../components/FinishedCard";
import { PrCard } from "../components/PrCard";
import { QuestionCard } from "../components/QuestionCard";
import { RequestCard } from "../components/RequestCard";

export function WorkbenchList() {
  const wbs = useStore((s) => s.workbenches);
  const runs = useStore((s) => s.runs);
  const plans = useStore((s) => s.plans);
  const waiting = useStore((s) => Object.fromEntries(s.workbenches.map((w) => [w.name, workbenchActions(s, w.name).count])));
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
            <Card key={w.name} href={href({ name: "workbench", wb: w.name, tab: waiting[w.name] ? "actions" : "overview" })} className="wb-card">
              <div className="row between">
                <div className="row gap-s">
                  <strong className="wb-name">{w.name}</strong>
                  <Pill tone="neutral">{w.mode === "interactive" ? "Interactive" : "Headless"}</Pill>
                  {(waiting[w.name] ?? 0) > 0 && <Pill tone="warn"><span data-testid="wb-waiting">{waiting[w.name]} waiting</span></Pill>}
                </div>
                <WorkbenchPill state={w.state} />
              </div>
              <div className="small muted ellipsis">
                {w.plan ? <><Icon name="plan" size={12} /> {plans.find((p) => p.id === w.plan)?.title ?? w.plan}</> : "Standalone"} · {w.repos.map(shortRepo).join(" · ")}
              </div>
              {current ? (
                <div className="small">
                  <span className="live-dot" /> {runName(current)}
                  <span className="muted"> · {duration(current.started)}</span>
                </div>
              ) : w.mode === "interactive" ? (
                <div className="small muted">{w.loggedIn ? "Remote Control ready" : "Needs claude.ai login"}</div>
              ) : last ? (
                <div className="small muted">Last: {runName(last)} · {runLabel(last.status).toLowerCase()} · {relTime(last.finished ?? last.started)}</div>
              ) : <div className="small muted">No runs yet</div>}
              <div className="row gap-s wrap tiny">
                <span className={`gw gw-${w.gateway}`}><Icon name="shield" size={12} /> gateway {w.gateway}</span>
                {w.logOnly && <Pill tone="warn">log-only</Pill>}
                {w.preview && <Pill tone="info">preview :{w.preview.port}</Pill>}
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
  const count = useStore((s) => workbenchActions(s, wb).count);
  const tabs = [["overview", "Overview"], ["actions", "Actions"], ["runs", "Runs"], ["settings", "Settings"]] as const;
  return (
    <nav className="tabs" aria-label="Workbench sections">
      {tabs.map(([t, label]) => (
        <a key={t} href={href({ name: "workbench", wb, tab: t })} className={t === tab ? "on" : ""}
          aria-current={t === tab ? "page" : undefined}>{label}{t === "actions" && count > 0 && <span className="badge" data-testid="actions-badge">{count}</span>}</a>
      ))}
    </nav>
  );
}

export function WorkbenchDetail({ name, tab }: { name: string; tab: Extract<Route, { name: "workbench" }>["tab"] }) {
  const w = useStore((s) => s.workbenches.find((x) => x.name === name));
  const runs = useStore((s) => s.runs.filter((r) => r.workbench === name));
  const [runSheet, setRunSheet] = useState(false);
  const plan = useStore((s) => s.plans.find((p) => p.id === w?.plan));
  if (!w) return <div className="screen"><Empty>No workbench named {name}. <a href="#/workbenches">Back</a></Empty></div>;
  const current = runs.find((r) => r.id === w.currentRunId);
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbenches" })}><Icon name="back" size={16} /> Workbenches</a>
        <div className="row between wrap gap-s">
          <div>
            <h1 className="row gap-s">{w.name} <WorkbenchPill state={w.state} /></h1>
            <p className="small muted">
              {w.mode === "headless" ? "Headless" : "Interactive"} · {plan
                ? <>plan <a href={href({ name: "plan", id: plan.id })}>{plan.title}</a>{plan.workbench === w.name && " (scheduler)"}</>
                : "standalone"}
            </p>
          </div>
          <div className="row gap-s">
            {w.mode === "headless" && (
              <button className="btn primary" disabled={!!current || w.state === "stopped"} onClick={() => setRunSheet(true)}>
                <Icon name="play" size={15} /> New run
              </button>
            )}
            {w.mode === "interactive" && (
              <a className="btn primary" href={href({ name: "console", wb: w.name })}>
                <Icon name="terminal" size={15} /> {w.loggedIn ? "Console" : "Log in"}
              </a>
            )}
          </div>
        </div>
      </header>
      <Tabs wb={w.name} tab={tab} />
      {tab === "overview" && <Overview w={w} runs={runs} current={current} />}
      {tab === "actions" && <ActionsFeed wb={w.name} />}
      {tab === "runs" && <RunList runs={runs} />}
      {tab === "settings" && <Settings w={w} />}
      <Sheet open={runSheet} title={`New run in ${w.name}`} onClose={() => setRunSheet(false)}>
        <RunIssueForm w={w} onDone={() => setRunSheet(false)} />
      </Sheet>
    </div>
  );
}

/** Everything in this workbench that waits on you, each acted on in place, then what you have already decided. */
export function ActionsFeed({ wb }: { wb: string }) {
  const a = useStore((s) => workbenchActions(s, wb));
  return (
    <>
      {a.count === 0 && <Empty>Nothing waiting on you in this workbench.</Empty>}
      {a.pending.length > 0 && (
        <Section title="Agent requests" count={a.pending.length}>
          {a.pending.map((r) => (r.kind === "question" ? <QuestionCard key={r.id} r={r} /> : <RequestCard key={r.id} r={r} />))}
        </Section>
      )}
      {a.blocked.length > 0 && (
        <Section title="Blocked runs" count={a.blocked.length}>
          {a.blocked.map((r) => <BlockedCard key={r.id} run={r} />)}
        </Section>
      )}
      {a.pulls.length > 0 && (
        <Section title="Pull requests" count={a.pulls.length}>
          {a.pulls.map((p) => <PrCard key={`${p.repo}#${p.number}`} pr={p} />)}
        </Section>
      )}
      {a.finished.length > 0 && (
        <Section title="Finished without a PR" count={a.finished.length}>
          {a.finished.map((c) => <FinishedCard key={`${c.plan} ${c.issue.ref}`} plan={c.plan} issue={c.issue} />)}
        </Section>
      )}
      <Section title="History" count={a.decided.length}>
        {a.decided.length ? <DecidedList decided={a.decided} /> : <Empty>Nothing decided yet.</Empty>}
      </Section>
    </>
  );
}

function Overview({ w, runs, current }: { w: Workbench; runs: Run[]; current?: Run }) {
  return (
    <>
      {current && (
        <Card href={href({ name: "run", id: current.id })} className="current-run">
          <div className="row between"><span className="small muted">Running now</span><RunPill status={current.status} /></div>
          <p className="title">{runName(current)}</p>
          <div className="small muted">{duration(current.started)} · {current.turns} turns · {tokens(current.usage?.outputTokens ?? 0)} output tokens</div>
        </Card>
      )}
      {w.preview && (
        <Card className="callout">
          <p><Icon name="eye" size={15} /> Port {w.preview.port} is shown at <PreviewLink url={w.preview.url} />
            {w.state === "stopped" ? " when the workbench runs" : ""}.</p>
        </Card>
      )}
      {w.mode === "interactive" && !w.loggedIn && (
        <Card className="callout">
          <p><Icon name="terminal" size={15} /> This workbench needs a claude.ai login before Remote Control can start.</p>
          <a className="btn primary" href={href({ name: "console", wb: w.name })}>Open login console</a>
        </Card>
      )}
      {w.mode === "interactive" && w.loggedIn && (
        <Card className="callout">
          <p><Icon name="terminal" size={15} /> Remote Control runs as <span className="mono">{w.name}</span>{w.state === "stopped" ? " when the workbench runs" : ""}: open the Claude app → Code to start a session.</p>
          <a className="btn" href={href({ name: "console", wb: w.name })}>Its screen and prompts</a>
        </Card>
      )}
      <Section title="Repositories">
        <ul className="list">
          {w.grants.map((g) => (
            <li key={g.repo} className="list-row wrap-row"><Icon name="repo" size={15} /><span className="mono grow">{g.repo}</span>
              <span className="muted small">{w.github === "none" ? "public reads only" : summary(g)}</span></li>
          ))}
        </ul>
        {w.github !== "none" && (
          <p className="fine">{tokenGroups(w.grants).length} installation token{tokenGroups(w.grants).length > 1 ? "s" : ""}: one per distinct permission set, picked by the gateway per request.</p>
        )}
      </Section>
      {(w.additions ?? []).length > 0 && (
        <Section title="Approved requests" count={w.additions!.length}>
          <ul className="list">
            {w.additions!.map((a) => (
              <li key={a.requestId} className="list-row">
                <span className="grow"><span className="mono host">{a.what}</span>
                  <span className="tiny muted">{a.untilRun ? "until its run ends" : a.expires ? `expires ${relTime(a.expires)}` : "no expiry"}</span></span>
                <button className="btn" onClick={() => actions.revoke(w.name, a.requestId)}>Revoke</button>
              </li>
            ))}
          </ul>
          <p className="fine">Added on top of the setup. Connections that are already open aren't cut when access ends.</p>
        </Section>
      )}
      <Section title="Credentials">
        <KeyVal items={[
          ["GitHub", w.github === "app" ? "App installation token, these repos only, refreshed hourly"
            : w.github === "pat" ? "Shared PAT (fallback)" : "None"],
          ["Environment", <span className="mono env-list">
            {w.github !== "none" && <span>GH_TOKEN=wb-placeholder-github</span>}
            {w.credentials.map((c) => <span key={c.name}>{c.envVar} ← {c.name}</span>)}
            {(w.variables ?? []).map((v) => <span key={v.name}>{v.name}={v.value}</span>)}
          </span>],
          ["Claude", w.mode === "interactive" ? (w.loggedIn ? "claude.ai login (home volume)" : "Not logged in") : `setup-token, added by the gateway (model requests only) · ${modelLabel(w.model)}`],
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
            <span className="grow ellipsis">{runName(r)}{(r.rounds ?? 1) > 1 && <span className="muted"> · {r.rounds} rounds</span>}</span>
            <span className="muted small nowrap">{relTime(r.started)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function Settings({ w }: { w: Workbench }) {
  const egress = useStore((s) => s.egress.filter((e) => e.workbench === w.name));
  const creds = useStore((s) => s.credentials);
  const [confirm, setConfirm] = useState("");
  const locked = new Map<string, string>();
  for (const c of creds) {
    if (w.credentials.some((b) => b.name === c.name)) c.hosts.forEach((h) => { if (!locked.has(h)) locked.set(h, c.name); });
  }
  const plans = useStore((s) => s.plans);
  const plan = plans.find((p) => p.id === w.plan);
  const [linkTo, setLinkTo] = useState("");
  const additions = plan ? w.allow.filter((a) => a.addedBy === "request" && !(plan.recommended?.hosts ?? []).includes(a.host)) : [];
  const credAdditions = plan ? w.credentials.filter((c) => c.addedBy === "request") : [];
  const setup = plan?.recommended;
  return (
    <>
      {(plans.length > 0 || !isLive()) && <Section title="Plan">
        {plan ? (
          <Card className="rec">
            <div className="row between gap-s">
              <span className="small"><Icon name="plan" size={14} /> Setup from plan <a href={href({ name: "plan", id: plan.id })}><strong>{plan.title}</strong></a></span>
              <a className="small" href={href({ name: "plan-settings", id: plan.id })}>Edit plan setup</a>
            </div>
            <ul className="tiny plain summary-list">
              {(setup?.grants ?? []).map((g) => <li key={g.repo}><span className="mono">{shortRepo(g.repo)}</span>: {summary(g)}</li>)}
              {(setup?.credentials ?? []).map((c) => <li key={c.name}>Env <span className="mono">{c.envVar}</span> ← {c.name}</li>)}
              {(setup?.hosts.length ?? 0) > 0 && <li>Extra hosts: <span className="mono">{setup!.hosts.join(", ")}</span></li>}
            </ul>
            {(additions.length > 0 || credAdditions.length > 0) && (
              <div className="tiny additions">
                <strong>Additions on this workbench</strong>
                <ul className="plain">
                  {additions.map((a) => (
                    <li key={a.host} className="row gap-s"><span className="mono grow">{a.host}</span>
                      <span className="muted">approved request{a.expires && ` · expires ${relTime(a.expires)}`}</span>
                      <button className="icon-btn" aria-label={`Remove ${a.host}`} onClick={() => actions.disallowHost(w.name, a.host)}><Icon name="x" size={13} /></button>
                    </li>))}
                  {credAdditions.map((c) => (
                    <li key={c.name} className="row gap-s"><span className="mono grow">{c.envVar} ← {c.name}</span>
                      <span className="muted">approved request{c.expires && ` · expires ${relTime(c.expires)}`}</span>
                      <button className="icon-btn" aria-label={`Detach ${c.name}`} onClick={() => actions.detachCredential(w.name, c.name)}><Icon name="x" size={13} /></button>
                    </li>))}
                </ul>
              </div>
            )}
            <div className="actions">
              <button className="btn" onClick={() => actions.unlinkWorkbench(w.name)}>Unlink</button>
            </div>
            <p className="tiny muted">Unlinking keeps this setup as the workbench's own.{plan.workbench === w.name && " The plan then has no headless workbench until you link or create one."}</p>
          </Card>
        ) : (
          <div className="form">
            <p className="small muted">Standalone: this workbench has its own setup, below.</p>
            <div className="row gap-s">
              <select className="grow" value={linkTo} onChange={(e) => setLinkTo(e.target.value)} aria-label="Plan to link">
                <option value="">Link to a plan…</option>
                {plans.map((p) => {
                  const taken = w.mode === "headless" && !!p.workbench;
                  return <option key={p.id} value={p.id} disabled={taken || (isLive() && w.mode !== "headless")}>{p.title}{taken ? ` (runs in ${p.workbench})` : ""}</option>;
                })}
              </select>
              <button className="btn" disabled={!linkTo} onClick={() => { actions.linkWorkbench(w.name, linkTo); setLinkTo(""); }}>Link</button>
            </div>
            {linkTo && <small className="warn-text">Linking replaces this workbench's repositories, credentials and hosts with the plan's setup.</small>}
          </div>
        )}
      </Section>}

      {!plan && <>
      <Section title="Repositories and access">
        <RepoGrantsEditor key={JSON.stringify(w.grants)} grants={w.grants} onSave={(g) => actions.setGrants(w.name, g)}
          note={`The gateway uses new permissions within a second (fresh tokens on the next request). Added repositories are cloned from the next ${w.mode === "headless" ? "run" : "restart"}. Only repos the GitHub App is installed on are listed.`} />
      </Section>

      <Section title="Network" action={w.logOnly ? <Pill tone="warn">log-only: everything allowed</Pill> : <Pill tone="ok">enforcing</Pill>}>
        <HostChecklist selected={w.allow.map((a) => a.host)} entries={w.allow} locked={locked}
          onToggle={(h, on) => (on ? actions.allowHost(w.name, h) : actions.disallowHost(w.name, h))}
          onAdd={(h) => actions.allowHost(w.name, h)} />
        <p className="fine">Changes reach the gateway within a second, without restarting the workbench.</p>
      </Section>

      <Section title="Credentials">
        <CredentialList selected={w.credentials} github={w.github !== "none"}
          onToggle={(c, on) => (on ? actions.attachCredential(w.name, c.name, c.envVar) : actions.detachCredential(w.name, c.name))}
          onEnv={(n, v) => actions.renameCredentialEnv(w.name, n, v)} />
        <p className="fine">
          Injection changes immediately. Environment variables reach {w.mode === "headless" ? "the next run" : "the workbench after a restart (Stop, then Start below)"}.
          Detaching an injected credential makes its placeholder worthless at once.
        </p>
      </Section>

      <Section title="Variables">
        <VariablesEditor key={JSON.stringify(w.variables ?? [])} variables={w.variables ?? []}
          taken={w.credentials.map((c) => c.envVar)} onSave={(v) => actions.setVariables(w.name, v)} />
        <p className="fine">Changes reach {w.mode === "headless" ? "the next run, or the next round of a resumed one" : "the workbench when its container is recreated"}.</p>
      </Section>
      </>}

      {w.role !== "planner" && w.role !== "job" && (
        <Section title="Preview">
          <PreviewSetting key={`${w.preview?.addedBy}:${w.preview?.port}`} w={w} />
        </Section>
      )}

      <Section title="Recent egress" action={<a className="link" href={href({ name: "activity", tab: "egress" })}>All</a>}>
        <EgressList entries={egress.slice(0, 5)} />
      </Section>

      {w.mode === "headless" && (
        <Section title="Model">
          <div className="setting">
            <div><strong>{modelLabel(w.model)}</strong>
              <p className="muted small">For the next runs here, the scheduler's too. A run that is going keeps its model, and so does a run you resume.</p></div>
            <ModelSetting key={w.model ?? ""} w={w} />
          </div>
        </Section>
      )}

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
          ["Memory", `${w.memoryMb} MB per ${w.mode === "interactive" ? "container" : "run"}`],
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
            onClick={() => { void actions.destroyWorkbench(w.name).then((ok) => { if (ok) go({ name: "workbenches" }); }); }}>
            <Icon name="trash" size={15} /> Destroy
          </button>
        </div>
      </Section>
    </>
  );
}

/** The page is the agent's: no opener, no referrer back to the panel. */
function PreviewLink({ url }: { url: string }) {
  return <a className="link mono" href={url} target="_blank" rel="noopener noreferrer">{url.replace(/^https:\/\//, "")}</a>;
}

function PreviewSetting({ w }: { w: Workbench }) {
  const own = w.preview?.addedBy === "user" ? w.preview.port : undefined;
  const [on, setOn] = useState(own !== undefined);
  const [port, setPort] = useState(String(own ?? 5173));
  const ok = !on || validPort(port);
  const changed = on ? Number(port) !== own : own !== undefined;
  return (
    <>
      <div className="setting">
        <div><strong>Show a port</strong>
          <p className="muted small">
            A web server in the workbench, at its preview address, only to you (Cloudflare Access) and only while the workbench runs.
            The server must listen on 0.0.0.0. Agents can also ask for one.
          </p></div>
        <input type="checkbox" className="switch" aria-label="Show a port" checked={on} onChange={(e) => setOn(e.target.checked)} />
      </div>
      {on && (
        <label className="field">
          <span>Port</span>
          <input className="mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.trim())} />
          {!ok && <small className="error">A port from {PREVIEW_PORT_MIN} to {PREVIEW_PORT_MAX}</small>}
        </label>
      )}
      {w.preview && (
        <p className="small">Now: port {w.preview.port} at <PreviewLink url={w.preview.url} />
          {w.preview.addedBy === "request" ? " (approved request; revoke it under Approved requests)" : ""}</p>
      )}
      <p className="fine">The page is written by the agent. Don't sign in or approve anything on it.</p>
      <div className="actions">
        <button className="btn" disabled={!ok || !changed} onClick={() => actions.setPreview(w.name, on ? Number(port) : null)}>Save</button>
      </div>
    </>
  );
}

function ModelSetting({ w }: { w: Workbench }) {
  const [m, setM] = useState<{ id?: string; ok: boolean }>({ id: w.model, ok: true });
  return (
    <div className="row gap-s wrap">
      <ModelPicker value={m.id} onChange={(id, ok) => setM({ id, ok })} />
      <button className="btn" disabled={!m.ok || m.id === w.model} onClick={() => actions.setModel(w.name, m.id)}>Save</button>
    </div>
  );
}

function RunIssueForm({ w, onDone }: { w: Workbench; onDone: () => void }) {
  const open = useStore((s) => s.openIssues);
  useEffect(() => { w.repos.forEach((r) => actions.loadIssues(r)); }, [w.repos]);
  // Plan issues run from their plan, with the approved text.
  const planned = useStore((s) => (s.live ? s.plans.flatMap((p) => p.issues.map((i) => i.ref)) : []));
  const issues = useMemo(() => w.repos.flatMap((r) => (open[r] ?? []).map((i) => ({ ...i, repo: r })))
    .filter((i) => !planned.includes(`${i.repo}#${i.number}`)), [w.repos, open, planned]);
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState<{ id?: string; ok: boolean }>({ ok: true });
  const [pick, setPick] = useState(-1); // -1: no issue
  const [starting, setStarting] = useState(false);
  const issue = issues[pick];
  const ready = (!!prompt.trim() || !!issue) && model.ok;
  return (
    <div className="form">
      <label className="field">
        <span>Prompt</span>
        <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={8000}
          placeholder={issue ? "Optional: extra instructions for this issue" : "What should the agent do?"} />
        <small className="muted">{issue ? "Your instructions come first; the issue is context." : "Or attach an issue below; it's then the task."}</small>
      </label>
      <div className="field">
        <span>Issue (optional)</span>
        <ul className="list pick">
          <li>
            <label className="list-row">
              <input type="radio" name="issue" checked={pick === -1} onChange={() => setPick(-1)} />
              <span className="grow muted">No issue</span>
            </label>
          </li>
          {issues.map((i, n) => (
            <li key={`${i.repo}#${i.number}`}>
              <label className="list-row">
                <input type="radio" name="issue" checked={pick === n} onChange={() => setPick(n)} />
                <span className="grow">{i.title}</span>
                <span className="muted small nowrap">{shortRepo(i.repo)}#{i.number}</span>
              </label>
            </li>
          ))}
          {issues.length === 0 && <li className="list-row muted small">No open issues in this workbench's repos.</li>}
        </ul>
      </div>
      <div className="field">
        <span>Model</span>
        <ModelPicker value={model.id} onChange={(id, ok) => setModel({ id, ok })} fallback={`This workbench's: ${modelLabel(w.model)}`} />
      </div>
      <p className="fine">A fresh container clones {w.repos.map(shortRepo).join(", ")} and runs Claude non-interactively. It ends with PR, DONE, BLOCKED or FAILED.</p>
      <div className="actions">
        <button className="btn" onClick={onDone}>Cancel</button>
        <button className="btn primary" disabled={starting || !ready} onClick={() => {
          setStarting(true);
          void actions.startRun(w.name, {
            issue: issue && { repo: issue.repo, number: issue.number, title: issue.title },
            prompt: prompt.trim() || undefined,
            model: model.id,
          }).then((id) => {
            setStarting(false);
            onDone();
            if (id) go({ name: "run", id });
          });
        }}><Icon name="play" size={15} /> {starting ? "Starting…" : "Start run"}</button>
      </div>
    </div>
  );
}
