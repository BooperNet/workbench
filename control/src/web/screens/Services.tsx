// Services: every Compose stack on the Podman machine, live or not. Stop,
// start and restart go through the Podman socket. Apps released through
// BooperNet/deploy also show their live commit and what main has since, and
// can ask the release bot for a release PR. Merging that PR is the approval.
import { useCallback, useEffect, useState } from "react";
import type { ServiceAction, ServiceRelease, ServicesView, ServiceView } from "../../shared/types";
import { Card, Empty, Icon, Pill, Section, Untrusted, type Tone } from "../components/ui";
import { relTime } from "../format";
import { services as api } from "../live";
import { mockServices } from "../mock";
import { actions, isLive } from "../store";

const STATE: Record<ServiceView["state"], [Tone, string]> = {
  live: ["ok", "Live"],
  starting: ["info", "Starting"],
  unhealthy: ["danger", "Unhealthy"],
  partial: ["warn", "Partly running"],
  stopped: ["neutral", "Stopped"],
  missing: ["danger", "No container"],
};

const short = (sha: string) => sha.slice(0, 12);
const repoUrl = (app: string) => `https://github.com/BooperNet/${app}`;

export function Services() {
  const live = isLive();
  const [view, setView] = useState<ServicesView | undefined>(live ? undefined : mockServices());
  const [error, setError] = useState<string>();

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

  const power = async (id: string, action: ServiceAction) => {
    if (!live) return actions.mockToast(`Mockup: would ${action} ${id}`);
    await api.power(id, action);
    await load();
  };
  const propose = async (app: string) => {
    if (!live) return actions.mockToast(`Mockup: would ask the release bot for a ${app} release PR`);
    await api.propose(app);
    await load();
  };

  const list = view?.services ?? [];
  const released = list.filter((s) => s.kind === "release");
  const stacks = list.filter((s) => s.kind === "stack");
  const up = list.filter((s) => s.state === "live").length;

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>Services</h1>
        <p className="muted">
          {view ? `${up} live · ${list.length - up} not live` : "Loading…"}
          {view?.deploy && <> · automatic deploys {view.deploy.paused
            ? <strong className="warn-text">paused</strong>
            : <>on{view.deploy.checked && `, checked ${relTime(view.deploy.checked)}`}</>}</>}
        </p>
      </header>

      {error && <div className="warn-line"><Icon name="alert" size={14} /> {error}</div>}
      {view?.errors.map((e) => <div key={e} className="warn-line"><Icon name="alert" size={14} /> {e}</div>)}

      <Section title="Released through deploy" count={released.length}>
        {released.length === 0 ? <Empty>{view ? "No releases recorded yet." : "Loading…"}</Empty> : (
          <div className="grid">
            {released.map((s) => <ServiceCard key={s.id} s={s} onPower={power} onPropose={propose} />)}
          </div>
        )}
      </Section>

      <Section title="Other stacks" count={stacks.length}>
        {stacks.length === 0 ? <Empty>{view ? "None." : "Loading…"}</Empty> : (
          <div className="grid">
            {stacks.map((s) => <ServiceCard key={s.id} s={s} onPower={power} onPropose={propose} />)}
          </div>
        )}
        <p className="fine">Workbench containers are on the Workbenches page. Stopping a released app keeps it stopped until you start it or the next release goes live.</p>
      </Section>
    </div>
  );
}

function ServiceCard({ s, onPower, onPropose }: {
  s: ServiceView;
  onPower: (id: string, a: ServiceAction) => Promise<void>;
  onPropose: (app: string) => Promise<void>;
}) {
  const [tone, label] = STATE[s.state];
  const [confirm, setConfirm] = useState<ServiceAction>();
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try { await f(); } finally { setBusy(false); setConfirm(undefined); }
  };
  const pick = (a: ServiceAction) => (a === "start" ? run(() => onPower(s.id, a)) : setConfirm(a));
  const r = s.release;

  return (
    <Card className="service-card">
      <div className="row between gap-s">
        <div className="row gap-s wrap">
          <strong className="wb-name">{s.name}</strong>
          {s.self && <Pill tone="accent">This page</Pill>}
          {s.tunnel && <Pill tone="info">Tunnel</Pill>}
        </div>
        <Pill tone={tone} dot={s.state === "starting"}>{label}</Pill>
      </div>

      {s.kind === "stack" && s.workdir && <div className="tiny muted ellipsis mono" title={s.workdir}>{s.workdir.replace(/^\/Users\/[^/]+/, "~")}</div>}

      {r && <ReleaseInfo app={s.name} r={r} />}

      <ul className="plain tiny">
        {s.containers.map((c) => (
          <li key={c.name} className="row gap-s">
            <span className={`dot dot-${c.state === "running" ? (c.health === "unhealthy" ? "danger" : "ok") : "neutral"}`} />
            <span className="mono ellipsis grow">{c.name}</span>
            <span className="muted nowrap">{c.status}</span>
          </li>
        ))}
      </ul>

      {confirm ? (
        <div className="row gap-s wrap">
          <span className="small grow">{confirm === "stop" ? `Stop ${s.name}?` : `Restart ${s.name}?`}
            {s.tunnel && " The page drops for a few seconds."}</span>
          <button className="btn" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</button>
          <button className={`btn ${confirm === "stop" ? "danger" : "primary"}`} disabled={busy}
            onClick={() => void run(() => onPower(s.id, confirm))}>{confirm === "stop" ? "Stop" : "Restart"}</button>
        </div>
      ) : (
        <div className="actions">
          {r && <ProposeButton app={s.name} r={r} busy={busy} onPropose={() => void run(() => onPropose(s.name))} />}
          {s.actions.includes("start") && <button className="btn" disabled={busy} onClick={() => void pick("start")}><Icon name="play" size={14} /> Start</button>}
          {s.actions.includes("stop") && <button className="btn" disabled={busy} onClick={() => void pick("stop")}><Icon name="pause" size={14} /> Pause</button>}
          {s.actions.includes("restart") && <button className="btn" disabled={busy} onClick={() => void pick("restart")}><Icon name="refresh" size={14} /> Reset</button>}
          {s.self && <span className="fine">Restart the control plane from the Mac.</span>}
        </div>
      )}
    </Card>
  );
}

function ProposeButton({ app, r, busy, onPropose }: { app: string; r: ServiceRelease; busy: boolean; onPropose: () => void }) {
  const nothingNew = r.main !== undefined && r.main.ahead === 0;
  const pending = !!r.request?.pending;
  const title = pending ? "Waiting for the release bot" : nothingNew ? `main has nothing new since the live release of ${app}` : undefined;
  return (
    <button className="btn primary" disabled={busy || pending || nothingNew} title={title} onClick={onPropose}>
      <Icon name="rocket" size={14} /> Propose release
    </button>
  );
}

function ReleaseInfo({ app, r }: { app: string; r: ServiceRelease }) {
  const req = r.request;
  const showReq = req && (req.pending || (req.result && Date.now() - Date.parse(req.result.at) < 24 * 3600_000));
  return (
    <div className="service-release small">
      <div>
        {r.live ? <>
          Live: <a className="mono" href={`${repoUrl(app)}/commit/${r.live.commit}`} target="_blank" rel="noreferrer">{short(r.live.commit)}</a>
          <span className="muted"> · since {relTime(r.live.since)}</span>
        </> : <span className="muted">Not deployed yet</span>}
      </div>
      {r.live && !r.live.asRecorded && <div className="warn-line"><Icon name="alert" size={14} /> No running container has the recorded image</div>}
      {r.approved && r.approved !== r.live?.commit && (
        <div className="warn-line"><Icon name="clock" size={14} />
          Approved <span className="mono">{short(r.approved)}</span>, {r.waiting ? "waiting for a run to end" : "deploys within 5 minutes"}</div>
      )}
      {r.failed && <Untrusted label="Last deploy failed">{r.failed}</Untrusted>}

      {r.main ? (r.main.ahead > 0 ? (
        <details className="service-changes">
          <summary>
            <a href={`${repoUrl(app)}/compare/${r.live?.commit ?? r.approved}...main`} target="_blank" rel="noreferrer">
              {r.main.ahead} new commit{r.main.ahead === 1 ? "" : "s"} on main</a>
            {r.main.recent[0]?.date && <span className="muted"> · newest {relTime(r.main.recent[0].date)}</span>}
          </summary>
          <Untrusted label={`Newest ${r.main.recent.length} commit messages`}>
            {r.main.recent.map((c) => `${short(c.sha)}  ${c.message}`).join("\n")}
          </Untrusted>
        </details>
      ) : <div className="muted">main has nothing new</div>) : r.mainError && <div className="muted">Couldn't compare with main: {r.mainError}</div>}

      {r.prs.map((pr) => (
        <div key={pr.number}><Icon name="pr" size={13} /> <a href={pr.url} target="_blank" rel="noreferrer">{pr.title} (#{pr.number})</a>
          <span className="muted"> · waiting for your approval</span></div>
      ))}

      {showReq && req && (req.pending ? (
        <div className="muted"><span className="live-dot" /> Asked {relTime(req.at)}; {req.queued ? "waiting for the deployer to pick it up" : "the release bot is working"}</div>
      ) : req.result?.ok ? (
        <div>{req.result.pr
          ? <><Icon name="check" size={13} /> Release bot: <a href={req.result.pr} target="_blank" rel="noreferrer">{req.result.message.split("\n")[0]}</a></>
          : <span className="muted">Release bot: {req.result.message.split("\n")[0]}</span>}</div>
      ) : req.result ? (
        <div className="error">Release bot failed: {req.result.message.split("\n").pop()}</div>
      ) : (
        <div className="warn-line"><Icon name="alert" size={14} /> No answer to the request from {relTime(req.at)}. Is the updated deployer installed?</div>
      ))}
    </div>
  );
}
