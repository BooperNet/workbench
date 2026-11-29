import { useState } from "react";
import type { AllowEntry } from "../../shared/types";
import { relTime, validHost } from "../format";
import { href } from "../router";
import { baseHosts, hostUsers, useStore } from "../store";
import { Icon } from "./ui";

/**
 * Checklist of library hosts (plus any extra ones). Used by the create form
 * and by a workbench's settings. Base hosts are always on and only listed.
 */
export function HostChecklist({ selected, recommended = [], extra = [], locked = new Map(), entries = [], onToggle, onAdd }: {
  selected: string[];
  recommended?: string[];
  extra?: string[];
  /** host -> credential name, for hosts a credential brings with it */
  locked?: Map<string, string>;
  /** this workbench's allow entries, for "by request · expires" details */
  entries?: AllowEntry[];
  onToggle: (h: string, on: boolean) => void;
  onAdd: (h: string) => void;
}) {
  const rules = useStore((s) => s.rules);
  const base = useStore(baseHosts);
  const state = useStore((s) => s);
  const [input, setInput] = useState("");
  const [showBase, setShowBase] = useState(false);
  const h = input.trim().toLowerCase();
  const valid = validHost(h) && !base.includes(h);
  const add = () => { if (valid) { onAdd(h); setInput(""); } };
  const byHost = new Map(rules.map((r) => [r.host, r]));
  const library = rules.filter((r) => r.tier === "library").map((r) => r.host);
  const rows = [...new Set([...locked.keys(), ...recommended, ...selected, ...extra, ...library])].filter((x) => !base.includes(x));
  return (
    <>
      <ul className="list hosts">
        {rows.map((host) => {
          const r = byHost.get(host);
          const via = locked.get(host);
          const entry = entries.find((e) => e.host === host);
          const on = !!via || selected.includes(host);
          const users = hostUsers(state, host);
          return (
            <li key={host}>
              <label className="list-row">
                <input type="checkbox" checked={on} disabled={!!via} onChange={(e) => onToggle(host, e.target.checked)} />
                <span className="grow">
                  <span className="mono host">{host}</span>
                  {r?.note && <span className="tiny">{r.note}</span>}
                  <span className="tiny muted">
                    {via && <span className="accent-text">via credential {via} · </span>}
                    {recommended.includes(host) && <span className="accent-text">recommended by plan · </span>}
                    {entry?.addedBy === "request" && "approved request · "}
                    {entry?.untilRun && <span className="warn-text">until its run ends · </span>}
                    {entry?.expires && <span className="warn-text">expires {relTime(entry.expires)} · </span>}
                    {r ? <>{r.source}{users.length > 0 && ` · used by ${users.join(", ")}`}{r.lastUsed && ` · ${relTime(r.lastUsed)}`}</>
                      : extra.includes(host) ? "new" : ""}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {/* Not a <form>: this can sit inside the create form. */}
      <div className="row gap-s">
        <input className="mono grow" placeholder="add host or *.domain" value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="New host" enterKeyHint="done" />
        <button type="button" className="btn" disabled={!valid} onClick={add}><Icon name="plus" size={15} /> Add</button>
      </div>
      {h && !validHost(h) && <small className="error">Not a host name or *.domain pattern.</small>}
      {h && base.includes(h) && <small className="muted">Already allowed for every workbench.</small>}
      <div className="row between gap-s wrap">
        <button type="button" className="link small" onClick={() => setShowBase(!showBase)}>
          {showBase ? "Hide" : "Always on:"} {base.length} base hosts
        </button>
        <a className="small" href={href({ name: "access", tab: "network" })}>Manage rules</a>
      </div>
      {showBase && <div className="base-hosts mono tiny">{base.join(" · ")}</div>}
    </>
  );
}
