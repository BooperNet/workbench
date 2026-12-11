import { useEffect, useRef, useState } from "react";
import type { Run, RunEvent } from "../../shared/types";
import { RunPill } from "../components/status";
import { Card, Empty, Icon, KeyVal, Section, Untrusted } from "../components/ui";
import { clock, duration, relTime, runName, shortRepo, tokens } from "../format";
import { href } from "../router";
import { actions, isLive, useStore } from "../store";

export function EventRow({ e }: { e: RunEvent }) {
  switch (e.type) {
    case "workbench":
      return <li className="ev ev-wb"><span className="ev-t">{clock(e.t)}</span><span className="mono">[wb] {e.msg}</span></li>;
    case "text":
      return <li className="ev ev-text"><span className="ev-t">{clock(e.t)}</span><p>{e.text}</p></li>;
    case "tool":
      return (
        <li className="ev ev-tool"><span className="ev-t">{clock(e.t)}</span>
          <span className="mono"><span className="tool-name">{e.name}</span> {e.arg}</span></li>
      );
    case "tool_result":
      return (
        <li className={`ev ev-res ${e.ok ? "ok" : "bad"}`}><span className="ev-t" />
          <span className="mono">{e.ok ? "✓" : "✗"} {e.summary}</span></li>
      );
    case "status":
      return <li className="ev ev-text"><span className="ev-t">{clock(e.t)}</span><p>Agent status ({e.state}): {e.summary}</p></li>;
    case "gateway":
      return (
        <li className={`ev ev-gw gw-${e.action}`}><span className="ev-t">{clock(e.t)}</span>
          <span className="mono"><Icon name="shield" size={13} /> gateway {e.action === "deny" ? "denied" : "injected credential"} · {e.host}{e.path ?? ""}{e.why ? ` (${e.why})` : ""}</span></li>
      );
    case "result":
      return <li className="ev ev-result"><span className="ev-t">{clock(e.t)}</span><span className="mono">{e.text}</span></li>;
  }
}

/** The run's event log, kept fresh while the run is going. */
export function RunLog({ id, status }: { id: string; status: Run["status"] }) {
  const events = useStore((s) => s.runEvents[id] ?? []);
  const [follow, setFollow] = useState(true);
  const endRef = useRef<HTMLLIElement>(null);
  useEffect(() => actions.watchRun(id), [id]);
  useEffect(() => {
    if (follow && status === "running") endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [events.length, follow, status]);
  return (
    <Section title="Log" action={status === "running" && (
      <label className="row gap-s small"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow</label>
    )}>
      <ol className="log">
        {events.map((e, i) => <EventRow key={i} e={e} />)}
        {status === "running" && <li className="ev ev-live" ref={endRef}><span className="ev-t" /><span><span className="live-dot" />streaming…</span></li>}
      </ol>
      <p className="fine">Agent output, tool calls and gateway decisions from stream-json. Text in the log was written by the agent.</p>
    </Section>
  );
}

export function RunDetail({ id }: { id: string }) {
  const run = useStore((s) => s.runs.find((r) => r.id === id));
  const events = useStore((s) => s.runEvents[id] ?? []);
  const [answer, setAnswer] = useState("");
  if (!run) return <div className="screen"><Empty>Run {id} not found.</Empty></div>;
  const denied = events.filter((e) => e.type === "gateway" && e.action === "deny").length;

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbench", wb: run.workbench, tab: "runs" })}>
          <Icon name="back" size={16} /> {run.workbench}
        </a>
        <div className="row between gap-s wrap">
          <h1 className="run-title">{runName(run)}</h1>
          <RunPill status={run.status} />
        </div>
        {isLive() && run.status === "running" && (
          <div className="actions"><button className="btn" onClick={() => actions.stopRun(run.id)}><Icon name="stop" size={15} /> Stop run</button></div>
        )}
        <p className="muted small">
          {shortRepo(run.repo)} · run {run.id}{(run.rounds ?? 1) > 1 && ` · ${run.rounds} rounds`}{run.resumes && ` · resumes ${run.resumes}`} · started by {run.startedBy} {relTime(run.started)} · {duration(run.started, run.finished)}
        </p>
      </header>

      {run.status === "pr-opened" && run.pr && (
        <Card className="outcome ok">
          {(run.prs.length ? run.prs : [run.pr]).map((u) => (
            <p key={u}><Icon name="pr" size={15} /> Opened <a href={u} target="_blank" rel="noreferrer">{u.replace("https://github.com/", "")}</a></p>
          ))}
          <p className="muted small">The agent has not said it is done. Review the PR, or send it back with more to do.</p>
          <a className="btn" href={href({ name: "inbox" })}>Review in Inbox</a>
        </Card>
      )}
      {run.status === "blocked" && (
        <Card className="outcome warn">
          <Untrusted label="Agent's question">{run.detail ?? ""}</Untrusted>
          <label className="field">
            <span>Your answer</span>
            <textarea rows={3} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          </label>
          <div className="actions">
            <button className="btn primary" disabled={!answer.trim()} onClick={() => actions.resume(run.id, answer.trim())}>
              <Icon name="play" size={15} /> Resume session
            </button>
          </div>
        </Card>
      )}
      {run.status === "done" && run.detail && (
        <Card className="outcome ok"><Untrusted label="Done">{run.detail}</Untrusted></Card>
      )}
      {run.status === "failed" && (
        <Card className="outcome bad">
          <p><Icon name="alert" size={15} /> Run failed</p>
          {run.detail && <Untrusted label="The agent's result">{run.detail}</Untrusted>}
        </Card>
      )}

      <Section title="Usage">
        <KeyVal items={[
          ["Turns", String(run.turns ?? "–")],
          ["Input / output", run.usage ? `${tokens(run.usage.inputTokens)} / ${tokens(run.usage.outputTokens)}` : "–"],
          ["Cache read / write", run.usage ? `${tokens(run.usage.cacheReadTokens)} / ${tokens(run.usage.cacheWriteTokens)}` : "–"],
          ["Model", run.model ?? "–"],
          ["Session", <span className="mono">{run.sessionId ?? "–"}</span>],
          ["Gateway denials", String(denied)],
        ]} />
      </Section>

      <RunLog id={run.id} status={run.status} />
    </div>
  );
}
