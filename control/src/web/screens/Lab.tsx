// The autonomous lab: agents decide everything there, so this page only
// watches and has the kill switch. Its data is copied out of the lab VM by
// `bin/lab sync` on the Mac (about once a minute); start and stop are requests
// that sync carries out. Anything the agents wrote is shown as untrusted.
import { useCallback, useEffect, useRef, useState } from "react";
import type { LabAsk, LabRun, LabView, RunEvent } from "../../shared/types";
import { Card, Empty, Icon, Meter, Pill, Section, Untrusted, type Tone } from "../components/ui";
import { clock, relTime } from "../format";
import { lab as api } from "../live";
import { mockLab } from "../mock";
import { href } from "../router";
import { actions, isLive } from "../store";
import { EventRow } from "./RunDetail";

const STATE: Record<LabView["state"], [Tone, string]> = {
  running: ["ok", "Running"],
  ceiling: ["warn", "Paused at its usage share"],
  pace: ["info", "Waiting: ahead of its weekly pace"],
  "off-hours": ["neutral", "Off hours: no new runs"],
  stopped: ["neutral", "Stopped"],
  locked: ["danger", "Locked by the kill switch"],
  "vm-down": ["danger", "VM not running"],
  unknown: ["neutral", "Unknown"],
};

const dayTime = (iso: string) =>
  new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const pct = (v?: number) => (v === undefined ? "–" : `${Math.round(v * 100)}%`);

function duration(ms?: number): string {
  if (!ms) return "";
  const m = Math.round(ms / 60_000);
  return m < 1 ? "<1 min" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function Lab() {
  const live = isLive();
  const [view, setView] = useState<LabView | undefined>(live ? undefined : mockLab());
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<"start" | "stop">();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!live) return;
    try {
      setView(await api.view());
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [live]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [load]);

  const power = async (action: "start" | "stop") => {
    setConfirm(undefined);
    if (!live) return actions.mockToast(`Mockup: would ask the Mac to ${action} the lab`);
    setBusy(true);
    try {
      await api.power(action);
      actions.mockToast(`Asked the Mac to ${action} the lab; it happens within a minute`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const [tone, baseLabel] = view ? STATE[view.state] : (["neutral", "Loading…"] as [Tone, string]);
  const label = view?.state === "ceiling" && view.ceilingUntil ? `Paused at its usage share until ${dayTime(view.ceilingUntil)}` : baseLabel;
  const pending = view?.requests.find((r) => r.pending);
  const last = view?.requests.find((r) => r.result && Date.now() - Date.parse(r.result.at) < 3600_000);
  const running = view?.runs.filter((r) => r.state === "running") ?? [];
  const finished = view?.runs.filter((r) => r.state === "finished") ?? [];
  const canStop = view && (view.state === "running" || view.state === "ceiling");
  const canStart = view && (view.state === "stopped");

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>Lab</h1>
        <p className="muted">
          Autonomous agents working on their charter in {view?.org ?? "their own org"}. Nothing here needs your approval.
          {view?.synced && <> · updated {relTime(view.synced)}</>}
        </p>
      </header>

      {error && <div className="warn-line"><Icon name="alert" size={14} /> {error}</div>}
      {view?.errors.map((e) => <div key={e} className="warn-line"><Icon name="alert" size={14} /> {e}</div>)}

      <Card className="lab-state">
        <div className="row between gap-s wrap">
          <div className="row gap-s wrap">
            <Pill tone={tone} dot={view?.state === "running"}>{label}</Pill>
            {view && <span className="small muted">{running.length} of {view.maxRuns ?? "?"} runs going · gateway {view.gateway ?? "?"}</span>}
          </div>
          {confirm ? (
            <div className="row gap-s wrap">
              <span className="small">{confirm === "stop"
                ? "Stop every run, the heartbeat and the gateway?"
                : "Start the lab? Runs use your subscription up to the lab's share."}</span>
              <button className="btn" onClick={() => setConfirm(undefined)}>Cancel</button>
              <button className={`btn ${confirm === "stop" ? "danger" : "primary"}`} disabled={busy}
                onClick={() => void power(confirm)}>{confirm === "stop" ? "Stop the lab" : "Start"}</button>
            </div>
          ) : (
            <div className="actions">
              {canStop && <button className="btn danger" disabled={busy || !!pending} onClick={() => setConfirm("stop")}>
                <Icon name="stop" size={14} /> Stop</button>}
              {canStart && <button className="btn primary" disabled={busy || !!pending} onClick={() => setConfirm("start")}>
                <Icon name="play" size={14} /> Start</button>}
            </div>
          )}
        </div>
        {pending && <p className="small muted"><Icon name="clock" size={13} /> Asked to {pending.action} {relTime(pending.at)}; the Mac carries it out within a minute.</p>}
        {!pending && last?.result && (
          <p className={`small ${last.result.ok ? "muted" : "warn-text"}`}>
            {last.action === "stop" ? "Stop" : "Start"} {last.result.ok ? "done" : "failed"} {relTime(last.result.at)}
            {!last.result.ok && <>: <span className="mono">{last.result.message}</span></>}
          </p>
        )}
        {view?.state === "locked" && <p className="small">The gateway locked the lab after repeated refused or leaking requests. Look at the walls below, then run <span className="mono">bin/lab unlock</span> on the Mac.</p>}
        {view?.ceiling && <Usage v={view} />}
        <p className="fine">The kill switch also works from the Mac: <span className="mono">bin/lab stop</span>.</p>
      </Card>

      {view && <WaitingOnYou asks={view.asks} />}

      <Section title="Running now" count={running.length}>
        {running.length === 0 ? <Empty>{view ? "No run is going." : "Loading…"}</Empty> : (
          <div className="grid">{running.map((r) => <RunCard key={r.name} r={r} />)}</div>
        )}
      </Section>

      <Section title="Recent activity" count={view?.activity.length}>
        {!view || view.activity.length === 0 ? <Empty>{view ? `No issues or PRs in ${view.org ?? "the lab's org"} yet.` : "Loading…"}</Empty> : (
          <ul className="plain lab-activity">
            {view.activity.slice(0, 25).map((a) => (
              <li key={a.url} className="row gap-s">
                <Icon name={a.kind === "pr" ? "pr" : "plan"} size={14} />
                <a href={a.url} target="_blank" rel="noreferrer noopener" className="grow ellipsis">
                  <span className="muted mono tiny">{a.repo}#{a.number}</span> <span title="Written by the lab's agents">{a.title}</span>
                </a>
                <Pill tone={a.merged ? "accent" : a.state === "open" ? "ok" : "neutral"}>{a.merged ? "merged" : a.state}</Pill>
                <span className="tiny muted nowrap">{relTime(a.updated)}</span>
              </li>
            ))}
          </ul>
        )}
        {view && view.repos.length > 0 && (
          <p className="small">Repos: {view.repos.map((r, i) => <span key={r.url}>{i > 0 && ", "}<a href={r.url} target="_blank" rel="noreferrer noopener">{r.name}</a></span>)}</p>
        )}
        <p className="fine">Titles are written by the lab's agents.</p>
      </Section>

      <Section title="Deployed" count={view?.services.length}>
        {!view || view.services.length === 0 ? <Empty>{view ? "Nothing deployed yet." : "Loading…"}</Empty> : (
          <ul className="plain tiny">
            {view.services.map((s) => (
              <li key={s.name} className="row gap-s">
                <span className={`dot dot-${s.state === "running" ? "ok" : "neutral"}`} />
                <span className="mono ellipsis grow">{s.name}</span>
                {s.url && <a href={s.url} target="_blank" rel="noreferrer noopener"><Icon name="external" size={13} /> {s.url.replace("https://", "")}</a>}
                <span className="muted nowrap">{s.status}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Walls hit" count={view?.walls.length}>
        {!view || view.walls.length === 0 ? <Empty>{view ? "The gateway hasn't refused anything." : "Loading…"}</Empty> : (
          <ul className="plain tiny">
            {view.walls.slice(0, 20).map((w, i) => (
              <li key={i} className="row gap-s">
                <span className="ev-t">{clock(w.ts)}</span>
                <span className="mono ellipsis grow">{w.method ? `${w.method} ` : ""}{w.host}{w.path ?? ""}</span>
                <span className="muted">{w.reason ?? w.why}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="fine">Requests the lab's gateway refused. Twenty refused GitHub requests in an hour, or three that seem to carry a credential, lock the lab.</p>
      </Section>

      <FinishedRuns runs={finished} loaded={!!view} />
    </div>
  );
}

const ASK: Record<LabAsk["kind"], [Tone, string]> = {
  "weekend-summary": ["accent", "summary"],
  "user-blocker": ["danger", "blocker"],
  "user-test": ["info", "to test"],
};

/** The lab's open asks: its latest weekend summary, then blockers, then things to test. */
function WaitingOnYou({ asks }: { asks: LabAsk[] }) {
  const summary = asks.filter((a) => a.kind === "weekend-summary").sort((a, b) => b.number - a.number)[0];
  const rest = asks.filter((a) => a.kind !== "weekend-summary")
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "user-blocker" ? -1 : 1));
  return (
    <Section title="Waiting on you" count={rest.length + (summary ? 1 : 0)}>
      {!summary && rest.length === 0 ? <Empty>The lab hasn't asked you for anything. Its weekend summary comes on Friday evening.</Empty> : (
        <ul className="plain lab-activity">
          {[...(summary ? [summary] : []), ...rest].map((a) => (
            <li key={a.url} className="row gap-s">
              <Pill tone={ASK[a.kind][0]}>{ASK[a.kind][1]}</Pill>
              <a href={a.url} target="_blank" rel="noreferrer noopener" className="grow ellipsis">
                <span className="muted mono tiny">{a.repo}#{a.number}</span> <span title="Written by the lab's agents">{a.title}</span>
              </a>
              {a.updated && <span className="tiny muted nowrap">{relTime(a.updated)}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="fine">Open issues the lab labelled for you. Answer on GitHub: the next run reads it. Titles are written by the lab's agents.</p>
    </Section>
  );
}

function Usage({ v }: { v: LabView }) {
  const c = v.ceiling!;
  const rows: [string, number | undefined, number][] = [
    [v.night ? "5-hour window (night limit)" : "5-hour window", v.usage?.five_hour, c.five_hour],
    ["Weekly window", v.usage?.seven_day, c.seven_day],
  ];
  const p = v.pace;
  return (
    <div className="lab-usage">
      {p?.share !== undefined && (
        <div className="small">
          <div className="row between"><span>The lab's week</span>
            <span className="muted">{pct(p.used)} used · {p.allowed === undefined ? "pace unknown until a reading" : `${pct(p.allowed)} allowed by now`} · {pct(p.share)} by the reset</span></div>
          <Meter label={`The lab has used ${pct(p.used)} of the weekly window; its pace allows ${pct(p.allowed)} by now, and ${pct(p.share)} by the reset`}
            segments={[{ pct: Math.min(p.used, p.share) / p.share * 100, tone: p.allowed !== undefined && p.used >= p.allowed ? "warn" : "info", label: `${pct(p.used)} used` },
              { pct: Math.max(0, (p.allowed ?? 0) - p.used) / p.share * 100, tone: "neutral", label: "allowed by now", striped: true }]} />
        </div>
      )}
      {rows.map(([name, used, limit]) => (
        <div key={name} className="small">
          <div className="row between"><span>{name}</span>
            <span className="muted">{pct(used)} used · the lab stops at {pct(limit)}</span></div>
          <Meter label={`${name}: ${pct(used)} of the subscription used; the lab stops at ${pct(limit)}`}
            segments={[{ pct: (used ?? 0) * 100, tone: (used ?? 0) >= limit ? "warn" : "info", label: `${pct(used)} used` },
              { pct: Math.max(0, limit - (used ?? 0)) * 100, tone: "neutral", label: "left for the lab", striped: true }]} />
        </div>
      ))}
      {p && <p className="fine">{p.active ? "Inside its active hours." : "Outside its active hours: running runs finish, new ones wait."}{p.weekResets ? ` The week resets ${dayTime(p.weekResets)}.` : ""}</p>}
      {v.usage?.ts && <p className="fine">Usage as of {relTime(v.usage.ts)}, from the gateway's last model reply.{v.usage.readable ? "" : " It couldn't be read, so the lab's model requests are refused."}</p>}
    </div>
  );
}

/** The first line of a run's result, without Markdown heading or list marks. */
function headline(text?: string): string {
  const line = (text ?? "").split("\n").map((l) => l.trim()).find((l) => l && !/^[-*_=#]{3,}$/.test(l)) ?? "";
  return line.replace(/^#+\s*|^[-*]\s+/, "").replace(/\*\*/g, "");
}

/** Finished runs, newest first: a few that did work, and those stopped by the usage ceiling folded into one line. */
function FinishedRuns({ runs, loaded }: { runs: LabRun[]; loaded: boolean }) {
  const [shown, setShown] = useState(5);
  const [withQuota, setWithQuota] = useState(false);
  const quota = runs.filter((r) => r.summary?.quota);
  const list = withQuota ? runs : runs.filter((r) => !r.summary?.quota);
  return (
    <Section title="Finished runs" count={runs.length - quota.length}>
      {list.length === 0 ? <Empty>{loaded ? "None yet." : "Loading…"}</Empty> : (
        <ul className="plain lab-activity">{list.slice(0, shown).map((r) => <RunRow key={r.name} r={r} />)}</ul>
      )}
      <div className="row gap-s wrap small">
        {list.length > shown && <button className="btn" onClick={() => setShown(shown + 10)}>Show {Math.min(10, list.length - shown)} more</button>}
        {quota.length > 0 && (
          <button className="link small" onClick={() => setWithQuota(!withQuota)}>
            {withQuota ? "Hide" : "Show"} {quota.length} {quota.length === 1 ? "run" : "runs"} stopped by the usage limit
          </button>
        )}
      </div>
    </Section>
  );
}

function RunRow({ r }: { r: LabRun }) {
  const s = r.summary;
  const [tone, label]: [Tone, string] = s?.quota ? ["warn", "quota"] : s?.ok === false ? ["danger", "failed"] : ["ok", "done"];
  return (
    <li>
      <a href={href({ name: "lab-run", id: r.name })} className="run-row">
        <div className="row gap-s">
          <Pill tone={tone}>{label}</Pill>
          <span className="tiny muted grow ellipsis">{r.started && relTime(r.started)}{s?.durationMs ? ` · ${duration(s.durationMs)}` : ""}{s?.turns ? ` · ${s.turns} turns` : ""}</span>
          <Icon name="chevron" size={14} />
        </div>
        {s?.result && <p className="run-headline" title="Written by the lab's agents">{headline(s.result)}</p>}
      </a>
    </li>
  );
}

function RunCard({ r }: { r: LabRun }) {
  const s = r.summary;
  return (
    <Card href={href({ name: "lab-run", id: r.name })}>
      <div className="row between gap-s">
        <strong className="mono small">{r.name.replace(/^lab-/, "")}</strong>
        {r.state === "running" ? <Pill tone="info" dot>Running</Pill>
          : <Pill tone={s?.ok === false ? "danger" : "ok"}>{s?.ok === false ? "Failed" : "Finished"}</Pill>}
      </div>
      <div className="tiny muted">{r.started && `started ${relTime(r.started)}`}{s?.durationMs ? ` · ${duration(s.durationMs)}` : ""}{s?.turns ? ` · ${s.turns} turns` : ""}</div>
      {s?.result && <p className="run-headline" title="Written by the lab's agents">{headline(s.result)}</p>}
    </Card>
  );
}

export function LabRunDetail({ name }: { name: string }) {
  const live = isLive();
  const [events, setEvents] = useState<RunEvent[]>(live ? [] : mockLab().mockEvents);
  const [state, setState] = useState<string>(live ? "loading" : "finished");
  const [summary, setSummary] = useState<LabRun["summary"]>(live ? undefined : mockLab().runs.find((r) => r.summary?.result)?.summary);
  const [error, setError] = useState<string>();
  const [follow, setFollow] = useState(true);
  const endRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (!live) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await api.run(name);
        if (stop) return;
        setEvents(r.events);
        setState(r.state);
        setSummary(r.summary);
        setError(undefined);
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    void load();
    const t = setInterval(() => { if (state !== "finished") void load(); }, 15_000);
    return () => { stop = true; clearInterval(t); };
  }, [live, name, state]);

  useEffect(() => {
    if (follow && state === "running") endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [events.length, follow, state]);

  return (
    <div className="screen">
      <a className="back" href={href({ name: "lab" })}><Icon name="back" size={16} /> Lab</a>
      <header className="screen-head">
        <h1 className="mono">{name.replace(/^lab-/, "")}</h1>
        <p className="muted">{state === "running" ? "Running · the log is copied from the lab about once a minute" : state === "finished" ? "Finished" : ""}</p>
      </header>
      {error && <div className="warn-line"><Icon name="alert" size={14} /> {error}</div>}
      {summary?.result && <Untrusted md label="The run's result">{summary.result}</Untrusted>}
      <Section title="Log" action={state === "running" && (
        <label className="row gap-s small"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow</label>
      )}>
        {events.length === 0 ? <Empty>{state === "loading" ? "Loading…" : "Nothing logged yet."}</Empty> : (
          <ol className="log">
            {events.map((e, i) => <EventRow key={i} e={e} />)}
            {state === "running" && <li className="ev ev-live" ref={endRef}><span className="ev-t" /><span><span className="live-dot" />running…</span></li>}
          </ol>
        )}
        <p className="fine">Agent output and tool calls from the run's stream-json. Everything in it was written by the lab's agents.</p>
      </Section>
    </div>
  );
}
