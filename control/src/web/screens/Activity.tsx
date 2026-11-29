import { useState } from "react";
import type { EgressEntry } from "../../shared/types";
import { EgressList } from "../components/EgressList";
import { Empty, Section, Segmented } from "../components/ui";
import { relTime } from "../format";
import { go } from "../router";
import { actions, useStore } from "../store";

/** ntfy settings. The topic is a secret: whoever has it can read the messages. */
function Notifications() {
  const n = useStore((s) => s.notify);
  if (!n) return null;
  return (
    <Section title="Phone notifications" action={n.enabled && <button className="link" onClick={() => actions.setNotify("off")}>Turn off</button>}>
      {n.enabled ? (
        <>
          <p className="small">In the ntfy app, subscribe to this topic on <span className="mono">{n.server}</span>:</p>
          <div className="mono box small">{n.topic}</div>
          <div className="actions">
            <button className="btn" onClick={() => actions.setNotify("new-topic")}>New topic</button>
            <button className="btn primary" onClick={() => actions.setNotify("test")}>Send test</button>
          </div>
        </>
      ) : (
        <div className="actions"><button className="btn primary" onClick={() => actions.setNotify("on")}>Turn on</button></div>
      )}
      {n.error && <p className="warn-line">Last message wasn't sent: {n.error}</p>}
      <p className="fine">Sent for new agent requests and blocked runs through ntfy. The server can read the messages, so they only hold the workbench name and the kind of event. Keep the topic private.</p>
    </Section>
  );
}

type Filter = "all" | "deny" | "inject";

export function Activity({ tab }: { tab: "audit" | "egress" }) {
  const audit = useStore((s) => s.audit);
  const egress = useStore((s) => s.egress);
  const workbenches = useStore((s) => s.workbenches.map((w) => w.name));
  const [filter, setFilter] = useState<Filter>("all");
  const [wb, setWb] = useState("all");
  const [actor, setActor] = useState("all");

  const shownEgress = egress.filter((e: EgressEntry) =>
    (filter === "all" || e.action === filter) && (wb === "all" || e.workbench === wb));
  const actorKind = (a: string) => (a === "you" ? "you" : a.split(":")[0] ?? a);
  const shownAudit = audit.filter((a) => actor === "all" || actorKind(a.actor) === actor);

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>Activity</h1>
        <Segmented label="Log" value={tab} onChange={(t) => go({ name: "activity", tab: t })}
          options={[{ value: "audit", label: "Audit" }, { value: "egress", label: "Egress" }]} />
      </header>
      {tab === "audit" && <Notifications />}
      {tab === "audit" ? (
        <Section title="Audit log" action={
          <select value={actor} onChange={(e) => setActor(e.target.value)} aria-label="Actor">
            <option value="all">Everyone</option><option value="you">You</option>
            <option value="agent">Agents</option><option value="scheduler">Scheduler</option>
            <option value="gateway">Gateways</option>
          </select>
        }>
          {shownAudit.length === 0 ? <Empty>Nothing recorded.</Empty> : (
            <ol className="audit">
              {shownAudit.map((a, i) => (
                <li key={i} className={`audit-row actor-${actorKind(a.actor)}`}>
                  <div className="row between gap-s">
                    <span><strong>{a.actor}</strong> {a.action}</span>
                    <span className="muted tiny nowrap">{relTime(a.ts)}</span>
                  </div>
                  <div className="mono small ellipsis">{a.target}</div>
                  {a.detail && <div className="tiny muted">{a.detail}</div>}
                </li>
              ))}
            </ol>
          )}
          <p className="fine">Append-only. Every request, decision, credential use and state change is recorded.</p>
        </Section>
      ) : (
        <Section title="Egress" action={
          <select value={wb} onChange={(e) => setWb(e.target.value)} aria-label="Workbench">
            <option value="all">All workbenches</option>
            {workbenches.map((n) => <option key={n}>{n}</option>)}
          </select>
        }>
          <Segmented label="Filter" value={filter} onChange={setFilter} options={[
            { value: "all", label: "All" }, { value: "deny", label: "Denied" }, { value: "inject", label: "Credential used" },
          ]} />
          <EgressList entries={shownEgress} showWorkbench />
        </Section>
      )}
    </div>
  );
}
